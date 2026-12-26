package agent

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/collectors"
	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

const remoteConfigCacheFile = "monitoring-config-cache.json"

// remoteCacheState is the last accepted remote monitoring snapshot. It is
// persisted separately from the local agent.json and contains no secrets.
type remoteCacheState struct {
	FormatVersion int                        `json:"formatVersion"`
	MachineID     string                     `json:"machineId"`
	ServerURL     string                     `json:"serverUrl"`
	SchemaVersion int                        `json:"schemaVersion"`
	Mode          string                     `json:"mode"`
	Revision      int64                      `json:"revision"`
	Generation    string                     `json:"generation"`
	Digest        string                     `json:"digest"`
	Config        *protocol.MonitoringConfig `json:"config,omitempty"`
	// Inactive marks a cached managed overlay that local policy no longer
	// permits. It is retained as historical metadata for reconciliation but is
	// never applied until the server explicitly delivers a new snapshot.
	Inactive bool `json:"inactive,omitempty"`
}

const remoteCacheFormatVersion = 1

// remoteConfigCachePath resolves the protected cache path. Production uses the
// platform policy (on Windows this is the fixed protected CacheDir even when a
// custom dataDir is configured); tests may override the seam to redirect cache
// writes into isolated temporary directories.
var remoteConfigCachePath = platform.RemoteConfigCachePath

func remoteCachePath(cfg config.Config) string {
	return remoteConfigCachePath(cfg.DataDir, remoteConfigCacheFile)
}

func writeAtomicFile(path string, data []byte) error {
	return platform.SecureWriteFileAtomic(path, data, 0o600)
}

func saveRemoteCache(cfg config.Config, state *remoteCacheState) error {
	if strings.TrimSpace(cfg.DataDir) == "" {
		return errors.New("agent dataDir is empty")
	}
	payload, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	return writeAtomicFile(remoteCachePath(cfg), payload)
}

// validateSnapshotShape validates the snapshot metadata and digest. It never
// clamps values: out-of-range intervals and unknown collectors are rejected.
func validateSnapshot(snapshot protocol.MonitoringConfigSnapshot) (normalized *protocol.MonitoringConfig, reason string, err error) {
	if snapshot.Mode != "managed" && snapshot.Mode != "local" {
		return nil, "invalid_snapshot", fmt.Errorf("invalid mode %q", snapshot.Mode)
	}
	if snapshot.SchemaVersion != protocol.MonitoringConfigSchemaVersion {
		return nil, "unsupported_schema_version", fmt.Errorf("unsupported schema version %d", snapshot.SchemaVersion)
	}
	if snapshot.Revision < 0 || (snapshot.Mode == "managed" && snapshot.Revision < 1) {
		return nil, "invalid_snapshot", fmt.Errorf("invalid revision %d", snapshot.Revision)
	}
	if strings.TrimSpace(snapshot.Generation) == "" || len(snapshot.Generation) > 64 {
		return nil, "invalid_snapshot", fmt.Errorf("invalid generation")
	}
	if !protocol.IsLowerHexDigest(snapshot.Digest) {
		return nil, "invalid_digest", fmt.Errorf("invalid digest")
	}
	if snapshot.Mode == "local" {
		if snapshot.Config != nil {
			return nil, "invalid_config", fmt.Errorf("local snapshot must not carry configuration")
		}
		expected, digestErr := protocol.MonitoringDigest("local", nil)
		if digestErr != nil || expected != snapshot.Digest {
			return nil, "invalid_digest", fmt.Errorf("digest does not match local snapshot")
		}
		return nil, "", nil
	}
	if snapshot.Config == nil {
		return nil, "invalid_config", fmt.Errorf("managed snapshot requires configuration")
	}
	raw := *snapshot.Config
	if code, err := protocol.ValidateMonitoringConfig(&raw); err != nil {
		return nil, code, err
	}
	norm := protocol.NormalizeMonitoringConfig(&raw)
	expected, digestErr := protocol.MonitoringDigest("managed", &norm)
	if digestErr != nil || expected != snapshot.Digest {
		return nil, "invalid_digest", fmt.Errorf("digest does not match configuration")
	}
	return &norm, "", nil
}

func buildCacheState(cfg config.Config, snapshot protocol.MonitoringConfigSnapshot, normalized *protocol.MonitoringConfig) *remoteCacheState {
	state := &remoteCacheState{
		FormatVersion: remoteCacheFormatVersion,
		MachineID:     cfg.MachineID,
		ServerURL:     cfg.ServerURL,
		SchemaVersion: snapshot.SchemaVersion,
		Mode:          snapshot.Mode,
		Revision:      snapshot.Revision,
		Generation:    snapshot.Generation,
		Digest:        snapshot.Digest,
	}
	if normalized != nil {
		copy := *normalized
		copy.EnabledCollectors = append([]string{}, normalized.EnabledCollectors...)
		copy.MonitoredServices = append([]string{}, normalized.MonitoredServices...)
		copy.AccountingInterfaces = append([]string{}, normalized.AccountingInterfaces...)
		copy.Intervals = make(map[string]int, len(normalized.Intervals))
		for key, value := range normalized.Intervals {
			copy.Intervals[key] = value
		}
		state.Config = &copy
	}
	return state
}

func validateCacheState(cfg config.Config, state remoteCacheState) error {
	if state.FormatVersion != remoteCacheFormatVersion {
		return fmt.Errorf("unsupported cache format")
	}
	if state.MachineID == "" || state.MachineID != cfg.MachineID {
		return fmt.Errorf("cache is bound to another machine identity")
	}
	if state.ServerURL == "" || state.ServerURL != cfg.ServerURL {
		return fmt.Errorf("cache is bound to another server URL")
	}
	snapshot := protocol.MonitoringConfigSnapshot{
		SchemaVersion: state.SchemaVersion,
		Mode:          state.Mode,
		Revision:      state.Revision,
		Generation:    state.Generation,
		Digest:        state.Digest,
		Config:        state.Config,
	}
	_, _, err := validateSnapshot(snapshot)
	return err
}

func loadRemoteCache(cfg config.Config) (*remoteCacheState, error) {
	path := remoteCachePath(cfg)
	if _, err := os.Stat(path); err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("read remote configuration cache: %w", err)
	}
	if err := platform.VerifyProtectedFile(path); err != nil {
		return nil, fmt.Errorf("remote configuration cache permissions are not secure: %w", err)
	}
	raw, err := platform.ReadProtectedFile(path, 1<<20)
	if err != nil {
		return nil, fmt.Errorf("read remote configuration cache: %w", err)
	}
	var state remoteCacheState
	if err := json.Unmarshal(raw, &state); err != nil {
		return nil, fmt.Errorf("decode remote configuration cache: %w", err)
	}
	if err := validateCacheState(cfg, state); err != nil {
		return nil, err
	}
	return &state, nil
}

func copyStringSlice(values []string) []string {
	if values == nil {
		return nil
	}
	result := make([]string, len(values))
	copy(result, values)
	return result
}

func containsString(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}

func monitoringFieldsEqual(left, right config.Config) bool {
	if !reflect.DeepEqual(left.Intervals, right.Intervals) {
		return false
	}
	if !sameStrings(left.EnabledCollectors, right.EnabledCollectors) {
		return false
	}
	if !sameStrings(left.MonitoredServices, right.MonitoredServices) {
		return false
	}
	if !sameStrings(left.AccountingInterfaces, right.AccountingInterfaces) {
		return false
	}
	return left.DockerEnabled == right.DockerEnabled && left.UpdatesEnabled == right.UpdatesEnabled
}

func (runtime *Runtime) localBaseConfig() config.Config {
	runtime.remoteMu.Lock()
	defer runtime.remoteMu.Unlock()
	return runtime.localConfig.Clone()
}

// loadRemoteConfig applies a valid cached remote overlay during startup.
// Corrupt, unbound or invalid caches are ignored safely: the agent starts from
// its local configuration and will re-ack a fresh server snapshot when one is
// delivered. Local disablement always wins and keeps an otherwise valid cache
// as inactive metadata; removing the disable later still requires an explicit
// server snapshot instead of silently reactivating stale cached values.
func (runtime *Runtime) loadRemoteConfigAtStartup() {
	runtime.remoteMu.Lock()
	defer runtime.remoteMu.Unlock()
	local := runtime.cfg.Load().Clone()
	runtime.localConfig = local
	policy := newLocalMonitoringPolicy(local)
	state, err := loadRemoteCache(local)
	if err != nil {
		runtime.log.Warn("ignoring remote monitoring configuration cache", map[string]any{"error": err.Error()})
		return
	}
	if state == nil {
		return
	}
	if !policy.centralizedPermitted() {
		if state.Mode == "managed" && state.Config != nil && !state.Inactive {
			state.Inactive = true
			if err := saveRemoteCache(local, state); err != nil {
				runtime.log.Warn("persisting inactive remote configuration cache failed", map[string]any{"error": err.Error()})
			}
		}
		runtime.remoteState = state
		effective := local.Clone()
		runtime.cfg.Store(&effective)
		runtime.log.Info("centralized monitoring configuration disabled locally; keeping local configuration", map[string]any{
			"mode": state.Mode, "revision": state.Revision, "generation": state.Generation, "cacheInactive": state.Inactive,
		})
		return
	}
	if state.Inactive {
		runtime.remoteState = state
		effective := local.Clone()
		runtime.cfg.Store(&effective)
		runtime.log.Info("remote monitoring configuration cache is inactive; waiting for explicit server snapshot", map[string]any{
			"revision": state.Revision, "generation": state.Generation,
		})
		return
	}
	resolution := policy.resolve(state)
	runtime.remoteState = state
	runtime.cfg.Store(&resolution.effective)
	runtime.log.Info("loaded remote monitoring configuration cache", map[string]any{
		"mode": state.Mode, "revision": state.Revision, "generation": state.Generation, "status": resolution.status,
	})
	if len(resolution.limitations) > 0 {
		runtime.log.Warn("remote monitoring configuration limited by local restrictions", map[string]any{"limitations": resolution.limitations})
	}
}

func (runtime *Runtime) supportedCollectors() []string {
	catalog := protocol.SnapshotCatalog()
	keys := make([]string, 0, len(catalog.Collectors))
	for _, entry := range catalog.Collectors {
		if collectors.IsCollectorSupported(entry.ID) {
			keys = append(keys, entry.ID)
		}
	}
	return keys
}

func (runtime *Runtime) activeCollectorKeys() []string {
	cfg := runtime.cfg.Load()
	active := make([]string, 0, len(protocol.CollectorKeys))
	for _, key := range protocol.CollectorKeys {
		if !runtime.collectorEnabled(key) {
			continue
		}
		if key == protocol.CollectorDocker && !cfg.DockerEnabled {
			continue
		}
		if key == protocol.CollectorUpdates && !cfg.UpdatesEnabled {
			continue
		}
		active = append(active, key)
	}
	return active
}

func (runtime *Runtime) sendConfigApplied(snapshot protocol.MonitoringConfigSnapshot, status, reason string, limitations []protocol.ConfigLimitation, effective *protocol.MonitoringConfig) bool {
	if limitations == nil {
		limitations = []protocol.ConfigLimitation{}
	}
	return runtime.sendWithSeq(func(seq int64) any {
		message := protocol.ConfigAppliedMessage{
			Type:                "config_applied",
			Seq:                 seq,
			BootID:              runtime.bootID,
			SessionID:           runtime.sessionID,
			SchemaVersion:       snapshot.SchemaVersion,
			Revision:            snapshot.Revision,
			Generation:          snapshot.Generation,
			Digest:              snapshot.Digest,
			AppliedAt:           runtime.nowMillis(),
			Status:              status,
			ReasonCode:          reason,
			Limitations:         limitations,
			EffectiveConfig:     effective,
			SupportedCollectors: runtime.supportedCollectors(),
			ActiveCollectors:    runtime.activeCollectorKeys(),
		}
		return message
	})
}

func (runtime *Runtime) rejectSnapshot(snapshot protocol.MonitoringConfigSnapshot, reason string) {
	runtime.sendConfigApplied(snapshot, "rejected", reason, nil, nil)
}

// activeMonitoringConfigSummary reports an actively applied managed overlay
// for the connection announcement. Local ownership, inactive caches and
// locally-blocked overlays are intentionally omitted so legacy servers keep
// their existing behavior.
func (runtime *Runtime) activeMonitoringConfigSummary() *protocol.ActiveMonitoringConfig {
	runtime.remoteMu.Lock()
	defer runtime.remoteMu.Unlock()
	state := runtime.remoteState
	if state == nil || state.Inactive || state.Mode != "managed" {
		return nil
	}
	local := runtime.localConfig.Clone()
	if local.MachineID == "" {
		local = runtime.cfg.Load().Clone()
	}
	resolution := newLocalMonitoringPolicy(local).resolve(state)
	if resolution.status == "rejected" {
		return nil
	}
	schemaVersion := state.SchemaVersion
	if schemaVersion == 0 {
		schemaVersion = protocol.MonitoringConfigSchemaVersion
	}
	return &protocol.ActiveMonitoringConfig{
		SchemaVersion: schemaVersion,
		Mode:          "managed",
		Revision:      state.Revision,
		Generation:    state.Generation,
		Digest:        state.Digest,
	}
}

// reportActiveMonitoringState tells the server which configuration is
// actually active when it offers an older or conflicting snapshot (for
// example after the server database was restored from an older backup). The
// rejection and this reconciliation are separate protocol messages so
// historical servers keep ignoring the unknown snapshot while current servers
// can show the discrepancy instead of claiming the old desired revision is
// running.
func (runtime *Runtime) reportActiveMonitoringState() {
	state := runtime.remoteState
	if state == nil {
		return
	}
	local := runtime.localConfig.Clone()
	if local.MachineID == "" {
		local = runtime.cfg.Load().Clone()
	}
	schemaVersion := state.SchemaVersion
	if schemaVersion == 0 {
		schemaVersion = protocol.MonitoringConfigSchemaVersion
	}
	base := protocol.MonitoringConfigSnapshot{
		SchemaVersion: schemaVersion,
		Mode:          state.Mode,
		Revision:      state.Revision,
		Generation:    state.Generation,
		Digest:        state.Digest,
	}
	if state.Mode == "local" || state.Inactive {
		base.Mode = "local"
		base.Revision = state.Revision
		runtime.sendConfigApplied(base, "applied", "applied", nil, nil)
		return
	}
	policy := newLocalMonitoringPolicy(local)
	resolution := policy.resolve(state)
	if resolution.status == "rejected" {
		runtime.sendConfigApplied(base, "rejected", resolution.reasonCode, nil, nil)
		return
	}
	base.Config = state.Config
	runtime.sendConfigApplied(base, resolution.status, resolution.reasonCode, resolution.limitations, resolution.effectiveRemote)
}

// applyMonitoringSnapshot validates, persists before applying, swaps runtime
// configuration atomically (restarting loops only when monitoring behavior
// changed) and sends a truthful config_applied acknowledgement. Every path
// consults localMonitoringPolicy before a managed overlay can affect runtime
// state, including duplicate deliveries.
func (runtime *Runtime) applyMonitoringSnapshot(snapshot protocol.MonitoringConfigSnapshot) {
	runtime.remoteMu.Lock()
	defer runtime.remoteMu.Unlock()

	normalized, reason, err := validateSnapshot(snapshot)
	if err != nil {
		runtime.log.Warn("rejected remote monitoring configuration", map[string]any{
			"reason": reason, "revision": snapshot.Revision, "error": err.Error(),
		})
		runtime.sendConfigApplied(snapshot, "rejected", reason, nil, nil)
		return
	}
	local := runtime.localConfig.Clone()
	if local.MachineID == "" {
		local = runtime.cfg.Load().Clone()
	}
	policy := newLocalMonitoringPolicy(local)

	if snapshot.Mode == "managed" && !policy.centralizedPermitted() {
		runtime.log.Warn("rejected remote monitoring configuration because centralized management is disabled locally", map[string]any{
			"revision": snapshot.Revision, "generation": snapshot.Generation,
		})
		runtime.sendConfigApplied(snapshot, "rejected", "blocked_local", nil, nil)
		return
	}

	if runtime.remoteState != nil && runtime.remoteState.Generation == snapshot.Generation {
		current := runtime.remoteState
		if snapshot.Revision < current.Revision {
			runtime.sendConfigApplied(snapshot, "rejected", "stale_revision", nil, nil)
			runtime.reportActiveMonitoringState()
			return
		}
		if snapshot.Revision == current.Revision && snapshot.Digest != current.Digest {
			runtime.sendConfigApplied(snapshot, "rejected", "revision_conflict", nil, nil)
			runtime.reportActiveMonitoringState()
			return
		}
		if snapshot.Revision == current.Revision && snapshot.Digest == current.Digest && snapshot.Mode == current.Mode {
			// Duplicate delivery: idempotently recompute the effective view
			// under current local restrictions and re-ack without a restart.
			// An inactive cache is only reactivated by an explicit server
			// snapshot, persisted before it can affect runtime state.
			nextState := current
			if current.Inactive {
				candidate := *current
				candidate.Inactive = false
				if err := saveRemoteCache(local, &candidate); err != nil {
					runtime.log.Error("persisting remote monitoring configuration failed", map[string]any{"error": err.Error()})
					runtime.sendConfigApplied(snapshot, "rejected", "persistence_failure", nil, nil)
					return
				}
				nextState = &candidate
			}
			var resolution monitoringResolution
			if snapshot.Mode == "local" {
				resolution = policy.resolveLocal()
			} else {
				resolution = policy.resolve(nextState)
			}
			if resolution.status == "rejected" {
				runtime.sendConfigApplied(snapshot, "rejected", resolution.reasonCode, nil, nil)
				return
			}
			changed := !monitoringFieldsEqual(*runtime.cfg.Load(), resolution.effective)
			runtime.remoteState = nextState
			if changed {
				runtime.cfg.Store(&resolution.effective)
				runtime.syncDisabledCollectors()
				runtime.queueCollectorStatus()
				runtime.startLoops()
			}
			if current.Inactive {
				runtime.log.Info("explicit server snapshot reactivated remote monitoring configuration", map[string]any{
					"revision": snapshot.Revision, "generation": snapshot.Generation,
				})
			}
			runtime.sendConfigApplied(snapshot, resolution.status, resolution.reasonCode, resolution.limitations, resolution.effectiveRemote)
			return
		}
	}

	if snapshot.Mode == "local" {
		nextState := buildCacheState(local, snapshot, nil)
		if err := saveRemoteCache(local, nextState); err != nil {
			runtime.log.Error("persisting remote monitoring configuration failed", map[string]any{"error": err.Error()})
			runtime.sendConfigApplied(snapshot, "rejected", "persistence_failure", nil, nil)
			return
		}
		resolution := policy.resolveLocal()
		changed := !monitoringFieldsEqual(*runtime.cfg.Load(), resolution.effective)
		runtime.remoteState = nextState
		if changed {
			runtime.cfg.Store(&resolution.effective)
			runtime.log.Info("restored local monitoring configuration", map[string]any{"revision": snapshot.Revision})
			runtime.syncDisabledCollectors()
			runtime.queueCollectorStatus()
			runtime.startLoops()
		}
		runtime.sendConfigApplied(snapshot, resolution.status, resolution.reasonCode, nil, nil)
		return
	}

	nextState := buildCacheState(local, snapshot, normalized)
	resolution := policy.resolve(nextState)
	if resolution.status == "rejected" {
		runtime.sendConfigApplied(snapshot, "rejected", resolution.reasonCode, nil, nil)
		return
	}
	if err := saveRemoteCache(local, nextState); err != nil {
		runtime.log.Error("persisting remote monitoring configuration failed", map[string]any{"error": err.Error()})
		runtime.sendConfigApplied(snapshot, "rejected", "persistence_failure", nil, nil)
		return
	}
	changed := !monitoringFieldsEqual(*runtime.cfg.Load(), resolution.effective)
	runtime.remoteState = nextState
	if changed {
		runtime.cfg.Store(&resolution.effective)
		runtime.log.Info("applying remote monitoring configuration", map[string]any{
			"revision": snapshot.Revision, "generation": snapshot.Generation, "status": resolution.status,
		})
		runtime.syncDisabledCollectors()
		runtime.queueCollectorStatus()
		runtime.startLoops()
	} else {
		runtime.log.Info("remote monitoring configuration is equivalent; keeping active loops", map[string]any{
			"revision": snapshot.Revision, "generation": snapshot.Generation,
		})
	}
	if resolution.status == "limited" {
		runtime.log.Warn("remote monitoring configuration limited by local restrictions", map[string]any{"limitations": resolution.limitations})
	}
	runtime.sendConfigApplied(snapshot, resolution.status, resolution.reasonCode, resolution.limitations, resolution.effectiveRemote)
}

// currentEffectiveMonitoring returns the actual monitoring settings currently
// in effect, used by tests and status inspection.
func (runtime *Runtime) currentEffectiveMonitoring() protocol.MonitoringConfig {
	cfg := runtime.cfg.Load()
	intervals := make(map[string]int, len(cfg.Intervals))
	for key, value := range cfg.Intervals {
		intervals[key] = value
	}
	enabled := copyStringSlice(cfg.EnabledCollectors)
	if enabled == nil {
		enabled = append([]string{}, protocol.CollectorKeys...)
	}
	// Keep catalog order for deterministic comparisons.
	set := map[string]bool{}
	for _, key := range enabled {
		set[key] = true
	}
	ordered := make([]string, 0, len(set))
	for _, key := range protocol.CollectorKeys {
		if set[key] {
			ordered = append(ordered, key)
		}
	}
	input := protocol.MonitoringConfig{
		Intervals:            intervals,
		EnabledCollectors:    ordered,
		MonitoredServices:    append([]string{}, cfg.MonitoredServices...),
		AccountingInterfaces: append([]string{}, cfg.AccountingInterfaces...),
	}
	return protocol.NormalizeMonitoringConfig(&input)
}
