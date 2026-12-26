package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func remoteTestLocalConfig(t *testing.T, dataDir string) config.Config {
	t.Helper()
	// Windows production uses the fixed protected CacheDir, but tests must
	// never write into the real ProgramData cache. Redirect cache paths into
	// the test-provided temporary dataDir on every platform.
	previousCachePath := remoteConfigCachePath
	fallbackDir := ""
	remoteConfigCachePath = func(cfgDataDir, fileName string) string {
		if strings.TrimSpace(cfgDataDir) == "" {
			if fallbackDir == "" {
				fallbackDir = t.TempDir()
			}
			cfgDataDir = fallbackDir
		}
		return filepath.Join(cfgDataDir, fileName)
	}
	t.Cleanup(func() { remoteConfigCachePath = previousCachePath })
	cfg := config.Defaults()
	cfg.ServerURL = "wss://monitoring.example.test/ws/agent"
	cfg.MachineID = "machine-remote-0001"
	cfg.Credential = strings.Repeat("c", 48)
	cfg.DataDir = dataDir
	cfg.EnabledCollectors = []string{protocol.CollectorCPU, protocol.CollectorMemory}
	cfg.Intervals = map[string]int{
		"cpu":       5000,
		"memory":    5000,
		"heartbeat": 10000,
	}
	cfg.MonitoredServices = []string{"ssh.service"}
	cfg.AccountingInterfaces = []string{"eth0"}
	cfg.DockerEnabled = true
	cfg.UpdatesEnabled = true
	cfg.LogLevel = "error"
	return cfg
}

func newRemoteTestRuntime(t *testing.T, cfg config.Config) (*Runtime, *agentSession) {
	t.Helper()
	runtime := New(cfg, logging.New("error"))
	ctx, cancel := context.WithCancel(context.Background())
	runtime.rootCtx = ctx
	runtime.cancel = cancel
	session := &agentSession{
		send: make(chan []byte, 64),
		done: make(chan struct{}),
	}
	session.announced.Store(true)
	runtime.mu.Lock()
	runtime.session = session
	runtime.mu.Unlock()
	runtime.loopProbe = func(name string) func(context.Context) error {
		return func(ctx context.Context) error {
			<-ctx.Done()
			return nil
		}
	}
	t.Cleanup(func() {
		runtime.loopsMu.Lock()
		if runtime.loopsCancel != nil {
			runtime.loopsCancel()
			runtime.loopsCancel = nil
		}
		runtime.loopsMu.Unlock()
		runtime.loopsWG.Wait()
		cancel()
		close(session.done)
	})
	return runtime, session
}

func readRemoteConfigAck(t *testing.T, session *agentSession) protocol.ConfigAppliedMessage {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		select {
		case data := <-session.send:
			var raw struct {
				Type string `json:"type"`
			}
			if err := json.Unmarshal(data, &raw); err != nil {
				t.Fatalf("decode server message: %v (%s)", err, data)
			}
			if raw.Type != "config_applied" {
				continue
			}
			var ack protocol.ConfigAppliedMessage
			if err := json.Unmarshal(data, &ack); err != nil {
				t.Fatalf("decode config_applied: %v (%s)", err, data)
			}
			return ack
		case <-deadline:
			t.Fatal("timed out waiting for config_applied")
			return protocol.ConfigAppliedMessage{}
		}
	}
}

func managedTestConfig(mutate func(*protocol.MonitoringConfig)) *protocol.MonitoringConfig {
	cfg := &protocol.MonitoringConfig{
		Intervals:            protocol.DefaultMonitoringIntervals(),
		EnabledCollectors:    []string{protocol.CollectorCPU, protocol.CollectorMemory, protocol.CollectorNetwork},
		MonitoredServices:    []string{"nginx.service"},
		AccountingInterfaces: []string{"eth0"},
	}
	if mutate != nil {
		mutate(cfg)
	}
	return cfg
}

func managedTestSnapshot(rev int64, generation string, cfg *protocol.MonitoringConfig) *protocol.MonitoringConfigSnapshot {
	normalized := protocol.NormalizeMonitoringConfig(cfg)
	digest, _ := protocol.MonitoringDigest("managed", &normalized)
	return &protocol.MonitoringConfigSnapshot{
		SchemaVersion: 1,
		Mode:          "managed",
		Revision:      rev,
		Generation:    generation,
		Digest:        digest,
		Config:        &normalized,
	}
}

func localTestSnapshot(rev int64, generation string) *protocol.MonitoringConfigSnapshot {
	digest, _ := protocol.MonitoringDigest("local", nil)
	return &protocol.MonitoringConfigSnapshot{
		SchemaVersion: 1,
		Mode:          "local",
		Revision:      rev,
		Generation:    generation,
		Digest:        digest,
		Config:        nil,
	}
}

func TestApplyMonitoringSnapshotLifecycle(t *testing.T) {
	dataDir := t.TempDir()
	local := remoteTestLocalConfig(t, dataDir)
	localPath := filepath.Join(t.TempDir(), "agent.json")
	if err := config.Save(localPath, local); err != nil {
		t.Fatal(err)
	}
	beforeLocalFile, err := os.ReadFile(localPath)
	if err != nil {
		t.Fatal(err)
	}

	runtime, session := newRemoteTestRuntime(t, local)
	if got := runtime.Config(); !monitoringFieldsEqual(got, local) {
		t.Fatalf("initial local config changed: %+v", got)
	}

	const generation = "generation-0001"
	first := managedTestSnapshot(2, generation, managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.Intervals["cpu"] = 6000
	}))
	runtime.applyMonitoringSnapshot(*first)
	ack := readRemoteConfigAck(t, session)
	if ack.Status != "applied" || ack.ReasonCode != "applied" || ack.Revision != 2 || ack.Generation != generation || ack.Digest != first.Digest {
		t.Fatalf("unexpected first ack: %+v", ack)
	}
	if ack.EffectiveConfig == nil || ack.EffectiveConfig.Intervals["cpu"] != 6000 {
		t.Fatalf("ack effective config = %+v", ack.EffectiveConfig)
	}
	if len(ack.SupportedCollectors) != len(runtime.supportedCollectors()) || len(ack.ActiveCollectors) != 3 {
		t.Fatalf("reported collectors = %+v / %+v", ack.SupportedCollectors, ack.ActiveCollectors)
	}
	got := runtime.Config()
	if got.Intervals["cpu"] != 6000 || got.ServerURL != local.ServerURL || got.Credential != local.Credential || got.EnabledCollectors == nil {
		t.Fatalf("effective runtime config = %+v", got)
	}
	if got.DataDir != local.DataDir || got.BufferLimit != local.BufferLimit || got.AllowInsecureTLS {
		t.Fatalf("remote changed local-only settings: %+v", got)
	}

	cachePath := remoteCachePath(local)
	info, err := os.Stat(cachePath)
	if err != nil {
		t.Fatalf("cache not persisted: %v", err)
	}
	if goruntime.GOOS == "windows" {
		if err := platform.VerifyProtectedFile(cachePath); err != nil {
			t.Fatalf("cache DACL not protected: %v", err)
		}
	} else if info.Mode().Perm() != 0o600 {
		t.Fatalf("cache permissions = %o", info.Mode().Perm())
	}
	if _, err := os.Stat(localPath); err != nil {
		t.Fatal(err)
	}
	afterLocalFile, _ := os.ReadFile(localPath)
	if string(beforeLocalFile) != string(afterLocalFile) {
		t.Fatal("remote configuration modified the local agent file")
	}

	generationBefore := runtime.loopsGeneration.Load()
	// Duplicate delivery is idempotent and never restarts loops.
	runtime.applyMonitoringSnapshot(*first)
	duplicateAck := readRemoteConfigAck(t, session)
	if duplicateAck.Status != "applied" || duplicateAck.Revision != 2 {
		t.Fatalf("duplicate ack = %+v", duplicateAck)
	}
	if got := runtime.loopsGeneration.Load(); got != generationBefore {
		t.Fatalf("equivalent duplicate restarted loops: %d -> %d", generationBefore, got)
	}

	// Same revision with different content is rejected.
	conflict := managedTestSnapshot(2, generation, managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.Intervals["cpu"] = 7000
	}))
	runtime.applyMonitoringSnapshot(*conflict)
	if ack := readRemoteConfigAck(t, session); ack.Status != "rejected" || ack.ReasonCode != "revision_conflict" {
		t.Fatalf("revision conflict ack = %+v", ack)
	}
	if ack := readRemoteConfigAck(t, session); ack.Status != "applied" || ack.Revision != 2 || ack.EffectiveConfig == nil || ack.EffectiveConfig.Intervals["cpu"] != 6000 {
		t.Fatalf("revision conflict reconciliation ack = %+v", ack)
	}

	// Older revision in the same generation is rejected and keeps last config.
	older := managedTestSnapshot(1, generation, managedTestConfig(nil))
	runtime.applyMonitoringSnapshot(*older)
	if ack := readRemoteConfigAck(t, session); ack.Status != "rejected" || ack.ReasonCode != "stale_revision" {
		t.Fatalf("stale ack = %+v", ack)
	}
	if ack := readRemoteConfigAck(t, session); ack.Status != "applied" || ack.Revision != 2 {
		t.Fatalf("stale reconciliation ack = %+v", ack)
	}
	if got := runtime.Config().Intervals["cpu"]; got != 6000 {
		t.Fatalf("rejected snapshot changed runtime: %d", got)
	}

	// A real interval change restarts the single loop generation.
	second := managedTestSnapshot(3, generation, managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.Intervals["cpu"] = 8000
		cfg.EnabledCollectors = []string{protocol.CollectorCPU}
	}))
	runtime.applyMonitoringSnapshot(*second)
	if ack := readRemoteConfigAck(t, session); ack.Status != "applied" || ack.Revision != 3 {
		t.Fatalf("second ack = %+v", ack)
	}
	if got := runtime.loopsGeneration.Load(); got <= generationBefore {
		t.Fatalf("interval change did not restart loops: %d <= %d", got, generationBefore)
	}
	if got := runtime.Config(); got.Intervals["cpu"] != 8000 || len(got.EnabledCollectors) != 1 || got.EnabledCollectors[0] != protocol.CollectorCPU {
		t.Fatalf("second effective config = %+v", got)
	}

	// Invalid semantic snapshots are rejected with stable codes.
	badDigest := managedTestSnapshot(3, generation, managedTestConfig(nil))
	badDigest.Digest = strings.Repeat("0", 64)
	runtime.applyMonitoringSnapshot(*badDigest)
	if ack := readRemoteConfigAck(t, session); ack.ReasonCode != "invalid_digest" {
		t.Fatalf("digest rejection = %+v", ack)
	}

	unsupportedVersion := managedTestSnapshot(3, generation, managedTestConfig(nil))
	unsupportedVersion.SchemaVersion = 2
	runtime.applyMonitoringSnapshot(*unsupportedVersion)
	if ack := readRemoteConfigAck(t, session); ack.ReasonCode != "unsupported_schema_version" {
		t.Fatalf("schema rejection = %+v", ack)
	}

	unsupportedCollector := managedTestSnapshot(3, generation, managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.EnabledCollectors = append(cfg.EnabledCollectors, "bogus")
	}))
	runtime.applyMonitoringSnapshot(*unsupportedCollector)
	if ack := readRemoteConfigAck(t, session); ack.ReasonCode != "unsupported_collector" {
		t.Fatalf("collector rejection = %+v", ack)
	}

	invalidInterval := managedTestSnapshot(3, generation, managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.Intervals["heartbeat"] = 1000
	}))
	runtime.applyMonitoringSnapshot(*invalidInterval)
	if ack := readRemoteConfigAck(t, session); ack.ReasonCode != "invalid_interval" {
		t.Fatalf("interval rejection = %+v", ack)
	}
	if got := runtime.Config(); got.Intervals["cpu"] != 8000 {
		t.Fatal("rejected snapshots replaced last working config")
	}

	// Returning to local restores the original local config, without rewriting it.
	localReturn := localTestSnapshot(4, generation)
	runtime.applyMonitoringSnapshot(*localReturn)
	if ack := readRemoteConfigAck(t, session); ack.Status != "applied" || ack.Revision != 4 || ack.EffectiveConfig != nil {
		t.Fatalf("local ack = %+v", ack)
	}
	restored := runtime.Config()
	if restored.Intervals["cpu"] != 5000 || restored.Intervals["memory"] != 5000 {
		t.Fatalf("local config not restored: %+v", restored)
	}
	if len(restored.EnabledCollectors) != 2 || restored.MonitoredServices[0] != "ssh.service" {
		t.Fatalf("local lists not restored: %+v", restored)
	}
	afterReturnFile, _ := os.ReadFile(localPath)
	if string(beforeLocalFile) != string(afterReturnFile) {
		t.Fatal("local return rewrote the local agent file")
	}

	// An old managed revision after local return is still stale in same generation.
	runtime.applyMonitoringSnapshot(*second)
	if ack := readRemoteConfigAck(t, session); ack.Status != "rejected" || ack.ReasonCode != "stale_revision" {
		t.Fatalf("post-local stale ack = %+v", ack)
	}
	if ack := readRemoteConfigAck(t, session); ack.Status != "applied" || ack.Revision != 4 || ack.EffectiveConfig != nil {
		t.Fatalf("post-local reconciliation ack = %+v", ack)
	}

	// A new generation resets precedence explicitly.
	newGeneration := managedTestSnapshot(1, "generation-0002", managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.Intervals["cpu"] = 9000
	}))
	runtime.applyMonitoringSnapshot(*newGeneration)
	if ack := readRemoteConfigAck(t, session); ack.Status != "applied" {
		t.Fatalf("new generation ack = %+v", ack)
	}
}

func TestRemoteConfigCacheRestartCorruptionAndBinding(t *testing.T) {
	dataDir := t.TempDir()
	local := remoteTestLocalConfig(t, dataDir)
	sessionConfig := managedTestSnapshot(4, "generation-cache", managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.Intervals["cpu"] = 11000
	}))

	first, firstSession := newRemoteTestRuntime(t, local)
	first.applyMonitoringSnapshot(*sessionConfig)
	if ack := readRemoteConfigAck(t, firstSession); ack.Status != "applied" {
		t.Fatalf("initial cache ack = %+v", ack)
	}

	// Restarting with the persisted cache restores the managed config before
	// any server connection, while local identity stays authoritative.
	restarted := New(local, logging.New("error"))
	restarted.loadRemoteConfigAtStartup()
	got := restarted.Config()
	if got.Intervals["cpu"] != 11000 || got.ServerURL != local.ServerURL || got.MachineID != local.MachineID {
		t.Fatalf("restart cache restore = %+v", got)
	}
	if got.EnabledCollectors == nil || len(got.EnabledCollectors) != 3 {
		t.Fatalf("restart enabled collectors = %#v", got.EnabledCollectors)
	}

	// Local admin changes while stopped win over cache for restrictions and
	// local-only settings.
	modifiedLocal := local.Clone()
	modifiedLocal.LogLevel = "warn"
	modifiedLocal.BufferLimit = 1200
	// Default struct has nil pointer; assign explicitly.
	allowed := []string{protocol.CollectorCPU}
	modifiedLocal.LocalRestrictions = &config.LocalRestrictions{
		AllowedCollectors: &allowed,
		MinimumIntervalMs: map[string]int{"cpu": 20000},
	}
	restarted2 := New(modifiedLocal, logging.New("error"))
	restarted2.loadRemoteConfigAtStartup()
	got2 := restarted2.Config()
	if got2.LogLevel != "warn" || got2.BufferLimit != 1200 {
		t.Fatalf("local-only edits lost: %+v", got2)
	}
	if len(got2.EnabledCollectors) != 1 || got2.EnabledCollectors[0] != protocol.CollectorCPU || got2.Intervals["cpu"] != 20000 {
		t.Fatalf("local restrictions not enforced from cache: %+v", got2)
	}

	// Cache bound to another machine or server is ignored.
	otherLocal := local.Clone()
	otherLocal.MachineID = "machine-other-0002"
	otherRuntime := New(otherLocal, logging.New("error"))
	otherRuntime.loadRemoteConfigAtStartup()
	if otherRuntime.remoteState != nil {
		t.Fatal("cache from another machine was accepted")
	}
	if got := otherRuntime.Config(); got.Intervals["cpu"] != 5000 {
		t.Fatalf("foreign cache changed config: %+v", got)
	}

	// Corrupted cache safely falls back to local config and can be repaired by
	// the next snapshots.
	if err := platform.SecureWriteFileAtomic(remoteCachePath(local), []byte("{not-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	corrupt := New(local, logging.New("error"))
	corrupt.loadRemoteConfigAtStartup()
	if corrupt.remoteState != nil {
		t.Fatal("corrupted cache was accepted")
	}
	if got := corrupt.Config(); got.Intervals["cpu"] != 5000 || got.EnabledCollectors[0] != protocol.CollectorCPU {
		t.Fatalf("corrupt cache did not fall back to local: %+v", got)
	}
	corruptRuntime, corruptSession := newRemoteTestRuntime(t, local)
	corruptRuntime.applyMonitoringSnapshot(*sessionConfig)
	if ack := readRemoteConfigAck(t, corruptSession); ack.Status != "applied" {
		t.Fatalf("repair snapshot ack = %+v", ack)
	}
}

func TestRemoteConfigLocalRestrictionsAndBlockedLocal(t *testing.T) {
	dataDir := t.TempDir()
	local := remoteTestLocalConfig(t, dataDir)
	allowed := []string{protocol.CollectorCPU, protocol.CollectorMemory, protocol.CollectorDocker}
	local.LocalRestrictions = &config.LocalRestrictions{
		AllowedCollectors: &allowed,
		MinimumIntervalMs: map[string]int{"cpu": 15000, "heartbeat": 12000},
	}
	local.DockerEnabled = false
	runtime, session := newRemoteTestRuntime(t, local)

	snapshot := managedTestSnapshot(1, "generation-limited", managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.EnabledCollectors = []string{protocol.CollectorCPU, protocol.CollectorMemory, protocol.CollectorNetwork, protocol.CollectorDocker}
		cfg.Intervals["cpu"] = 3000
		cfg.Intervals["heartbeat"] = 5000
	}))
	runtime.applyMonitoringSnapshot(*snapshot)
	ack := readRemoteConfigAck(t, session)
	if ack.Status != "limited" || ack.ReasonCode != "local_restriction" {
		t.Fatalf("limited ack = %+v", ack)
	}
	if ack.EffectiveConfig == nil || ack.EffectiveConfig.Intervals["cpu"] != 15000 || ack.EffectiveConfig.Intervals["heartbeat"] != 12000 {
		t.Fatalf("limited effective intervals = %+v", ack.EffectiveConfig)
	}
	enabled := ack.EffectiveConfig.EnabledCollectors
	if len(enabled) != 3 || enabled[0] != protocol.CollectorCPU || enabled[1] != protocol.CollectorMemory || enabled[2] != protocol.CollectorDocker {
		t.Fatalf("limited effective collectors = %v", enabled)
	}
	codes := map[string]bool{}
	for _, limitation := range ack.Limitations {
		codes[limitation.Code+"|"+limitation.Collector+"|"+limitation.Field] = true
	}
	if !codes["collector_blocked_by_local_restriction|network|"] ||
		codes["collector_blocked_by_local_restriction|docker|"] ||
		!codes["interval_raised_to_local_minimum||intervals.cpu"] ||
		!codes["interval_raised_to_local_minimum||intervals.heartbeat"] {
		t.Fatalf("limitations = %+v", ack.Limitations)
	}
	got := runtime.Config()
	if !got.DockerEnabled || got.Intervals["cpu"] != 15000 || len(got.EnabledCollectors) != 3 {
		t.Fatalf("limited effective runtime = %+v", got)
	}

	blocked := remoteTestLocalConfig(t, t.TempDir())
	blocked.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	blockedRuntime, blockedSession := newRemoteTestRuntime(t, blocked)
	blockedRuntime.applyMonitoringSnapshot(*managedTestSnapshot(1, "generation-blocked", managedTestConfig(nil)))
	if ack := readRemoteConfigAck(t, blockedSession); ack.Status != "rejected" || ack.ReasonCode != "blocked_local" {
		t.Fatalf("blocked local ack = %+v", ack)
	}
	if got := blockedRuntime.Config(); got.Intervals["cpu"] != 5000 || len(got.EnabledCollectors) != 2 {
		t.Fatalf("blocked local changed runtime: %+v", got)
	}
}

func TestRemoteConfigPersistenceFailurePreservesLastWorkingConfig(t *testing.T) {
	root := t.TempDir()
	notADir := filepath.Join(root, "not-a-directory")
	if err := os.WriteFile(notADir, []byte("file"), 0o600); err != nil {
		t.Fatal(err)
	}
	local := remoteTestLocalConfig(t, notADir)
	cachePath := remoteCachePath(local)
	if !strings.HasPrefix(filepath.Clean(cachePath), filepath.Clean(root)+string(filepath.Separator)) {
		t.Fatalf("test cache path escaped temporary root: %q", cachePath)
	}
	runtime, session := newRemoteTestRuntime(t, local)
	runtime.applyMonitoringSnapshot(*managedTestSnapshot(1, "generation-persist", managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.Intervals["cpu"] = 9000
	})))
	ack := readRemoteConfigAck(t, session)
	if ack.Status != "rejected" || ack.ReasonCode != "persistence_failure" {
		t.Fatalf("persistence failure ack = %+v", ack)
	}
	if got := runtime.Config(); got.Intervals["cpu"] != 5000 {
		t.Fatalf("unpersisted remote config was applied: %+v", got)
	}
}

func TestRemoteConfigNoOverlapDuringRepeatedApplies(t *testing.T) {
	dataDir := t.TempDir()
	local := remoteTestLocalConfig(t, dataDir)
	runtime, session := newRemoteTestRuntime(t, local)
	var mu sync.Mutex
	active := map[string]int{}
	maxActive := 0
	runtime.loopProbe = func(name string) func(context.Context) error {
		return func(ctx context.Context) error {
			mu.Lock()
			active[name]++
			if active[name] > maxActive {
				maxActive = active[name]
			}
			mu.Unlock()
			<-ctx.Done()
			mu.Lock()
			active[name]--
			mu.Unlock()
			return nil
		}
	}
	for index := 0; index < 30; index++ {
		enabled := []string{protocol.CollectorCPU}
		if index%2 == 0 {
			enabled = append(enabled, protocol.CollectorMemory)
		}
		snapshot := managedTestSnapshot(int64(index+1), "generation-repeat", managedTestConfig(func(cfg *protocol.MonitoringConfig) {
			cfg.EnabledCollectors = enabled
			cfg.Intervals["cpu"] = 5000 + (index%3)*1000
		}))
		runtime.applyMonitoringSnapshot(*snapshot)
		ack := readRemoteConfigAck(t, session)
		if ack.Status != "applied" && ack.Status != "limited" {
			t.Fatalf("apply %d ack = %+v", index, ack)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if maxActive > 1 {
		t.Fatalf("collector loops overlapped %d times", maxActive)
	}
	if active[protocol.CollectorCPU] != 1 && active[protocol.CollectorCPU] != 0 {
		t.Fatalf("cpu loops leaked: %d", active[protocol.CollectorCPU])
	}
}

func TestActiveMonitoringConfigSummary(t *testing.T) {
	dataDir := t.TempDir()
	runtime, session := newRemoteTestRuntime(t, remoteTestLocalConfig(t, dataDir))
	if got := runtime.activeMonitoringConfigSummary(); got != nil {
		t.Fatalf("initial summary = %+v", got)
	}
	managed := managedTestSnapshot(4, "generation-announce", managedTestConfig(nil))
	runtime.applyMonitoringSnapshot(*managed)
	_ = readRemoteConfigAck(t, session)
	summary := runtime.activeMonitoringConfigSummary()
	if summary == nil || summary.SchemaVersion != 1 || summary.Mode != "managed" ||
		summary.Revision != 4 || summary.Generation != "generation-announce" || summary.Digest != managed.Digest {
		t.Fatalf("managed summary = %+v", summary)
	}
	// Returning to local ownership clears the announced managed overlay.
	runtime.applyMonitoringSnapshot(*localTestSnapshot(5, "generation-local"))
	_ = readRemoteConfigAck(t, session)
	if got := runtime.activeMonitoringConfigSummary(); got != nil {
		t.Fatalf("local summary = %+v", got)
	}
	runtime.remoteMu.Lock()
	runtime.remoteState = &remoteCacheState{
		FormatVersion: remoteCacheFormatVersion,
		MachineID:     "machine-remote-0001",
		Mode:          "managed",
		SchemaVersion: 1,
		Revision:      6,
		Generation:    "generation-inactive",
		Digest:        managed.Digest,
		Config:        managed.Config,
		Inactive:      true,
	}
	runtime.remoteMu.Unlock()
	if got := runtime.activeMonitoringConfigSummary(); got != nil {
		t.Fatalf("inactive summary = %+v", got)
	}
}

func TestRemoteConfigDisabledBlocksCachedAndDuplicateSnapshots(t *testing.T) {
	dataDir := t.TempDir()
	local := remoteTestLocalConfig(t, dataDir)
	const generation = "generation-disabled"
	remote := managedTestSnapshot(3, generation, managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.Intervals["cpu"] = 12000
		cfg.EnabledCollectors = []string{protocol.CollectorCPU, protocol.CollectorMemory, protocol.CollectorNetwork}
	}))

	first, firstSession := newRemoteTestRuntime(t, local)
	first.applyMonitoringSnapshot(*remote)
	if ack := readRemoteConfigAck(t, firstSession); ack.Status != "applied" {
		t.Fatalf("seed managed ack = %+v", ack)
	}

	disabledLocal := local.Clone()
	disabledLocal.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	restarted := New(disabledLocal, logging.New("error"))
	restarted.loadRemoteConfigAtStartup()
	got := restarted.Config()
	if !monitoringFieldsEqual(got, disabledLocal) {
		t.Fatalf("disabled startup applied cached remote config: %+v", got)
	}
	if got.Intervals["cpu"] != 5000 || len(got.EnabledCollectors) != 2 ||
		got.EnabledCollectors[0] != protocol.CollectorCPU || got.EnabledCollectors[1] != protocol.CollectorMemory ||
		len(got.MonitoredServices) != 1 || got.MonitoredServices[0] != "ssh.service" ||
		len(got.AccountingInterfaces) != 1 || got.AccountingInterfaces[0] != "eth0" {
		t.Fatalf("disabled startup did not restore full local monitoring config: %+v", got)
	}
	if got.ServerURL != local.ServerURL || got.MachineID != local.MachineID || got.Credential != local.Credential {
		t.Fatalf("disabled startup changed identity settings: %+v", got)
	}

	cached, err := loadRemoteCache(disabledLocal)
	if err != nil {
		t.Fatalf("loading inactive cache: %v", err)
	}
	if cached == nil || !cached.Inactive || cached.Revision != 3 || cached.Config == nil {
		t.Fatalf("disabled startup cache state = %+v", cached)
	}

	disabledRuntime, disabledSession := newRemoteTestRuntime(t, disabledLocal)
	// Duplicate delivery of an already accepted revision must not reactivate
	// the overlay while centralized management is disabled.
	disabledRuntime.applyMonitoringSnapshot(*remote)
	if ack := readRemoteConfigAck(t, disabledSession); ack.Status != "rejected" || ack.ReasonCode != "blocked_local" {
		t.Fatalf("disabled duplicate ack = %+v", ack)
	}
	if got := disabledRuntime.Config(); !monitoringFieldsEqual(got, disabledLocal) {
		t.Fatalf("disabled duplicate applied remote config: %+v", got)
	}
	// A newer revision while disabled is also rejected without changing runtime.
	newer := managedTestSnapshot(4, generation, managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.Intervals["cpu"] = 13000
	}))
	disabledRuntime.applyMonitoringSnapshot(*newer)
	if ack := readRemoteConfigAck(t, disabledSession); ack.Status != "rejected" || ack.ReasonCode != "blocked_local" {
		t.Fatalf("disabled newer ack = %+v", ack)
	}
	if got := disabledRuntime.Config(); !monitoringFieldsEqual(got, disabledLocal) {
		t.Fatalf("disabled newer applied remote config: %+v", got)
	}

	// Explicit server local ownership restores local config and acks applied.
	localSnapshot := localTestSnapshot(5, generation)
	disabledRuntime.applyMonitoringSnapshot(*localSnapshot)
	if ack := readRemoteConfigAck(t, disabledSession); ack.Status != "applied" || ack.ReasonCode != "applied" || ack.EffectiveConfig != nil {
		t.Fatalf("disabled local ownership ack = %+v", ack)
	}
	if got := disabledRuntime.Config(); !monitoringFieldsEqual(got, disabledLocal) {
		t.Fatalf("disabled local ownership changed runtime: %+v", got)
	}
}

func TestRemoteConfigReenableRequiresExplicitServerSnapshot(t *testing.T) {
	dataDir := t.TempDir()
	local := remoteTestLocalConfig(t, dataDir)
	const generation = "generation-reenable"
	remote := managedTestSnapshot(3, generation, managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.Intervals["cpu"] = 14000
	}))
	seed, seedSession := newRemoteTestRuntime(t, local)
	seed.applyMonitoringSnapshot(*remote)
	if ack := readRemoteConfigAck(t, seedSession); ack.Status != "applied" {
		t.Fatalf("seed ack = %+v", ack)
	}

	disabledLocal := local.Clone()
	disabledLocal.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	disabled := New(disabledLocal, logging.New("error"))
	disabled.loadRemoteConfigAtStartup()
	if got := disabled.Config(); !monitoringFieldsEqual(got, disabledLocal) {
		t.Fatalf("disabled startup overlay applied: %+v", got)
	}

	// Removing the local disable must not silently reactivate the stale cache.
	enabledLocal := local.Clone()
	enabled := New(enabledLocal, logging.New("error"))
	enabled.loadRemoteConfigAtStartup()
	if got := enabled.Config(); !monitoringFieldsEqual(got, enabledLocal) {
		t.Fatalf("re-enabled startup silently applied inactive cache: %+v", got)
	}

	// An explicit server snapshot is required, and then applies normally.
	enabledRuntime, enabledSession := newRemoteTestRuntime(t, enabledLocal)
	// Preserve the inactive cache metadata for reconciliation before connecting.
	state, err := loadRemoteCache(enabledLocal)
	if err != nil || state == nil || !state.Inactive {
		t.Fatalf("inactive cache missing before reconnect: state=%+v err=%v", state, err)
	}
	enabledRuntime.remoteState = state
	enabledRuntime.applyMonitoringSnapshot(*remote)
	if ack := readRemoteConfigAck(t, enabledSession); ack.Status != "applied" || ack.Revision != 3 {
		t.Fatalf("re-enabled explicit snapshot ack = %+v", ack)
	}
	got := enabledRuntime.Config()
	if got.Intervals["cpu"] != 14000 || len(got.EnabledCollectors) != 3 {
		t.Fatalf("re-enabled explicit snapshot not applied: %+v", got)
	}
	activeState, err := loadRemoteCache(enabledLocal)
	if err != nil || activeState == nil || activeState.Inactive {
		t.Fatalf("cache did not return active after explicit snapshot: state=%+v err=%v", activeState, err)
	}
}

func TestRemoteConfigLocalCollectorRestrictions(t *testing.T) {
	dataDir := t.TempDir()
	local := remoteTestLocalConfig(t, dataDir)
	local.DockerEnabled = false
	local.UpdatesEnabled = false
	local.LocalRestrictions = &config.LocalRestrictions{
		MinimumIntervalMs: map[string]int{"cpu": 20000},
	}
	runtime, session := newRemoteTestRuntime(t, local)
	remote := managedTestSnapshot(2, "generation-restrictions", managedTestConfig(func(cfg *protocol.MonitoringConfig) {
		cfg.EnabledCollectors = []string{
			protocol.CollectorCPU,
			protocol.CollectorMemory,
			protocol.CollectorDocker,
			protocol.CollectorUpdates,
		}
		cfg.Intervals["cpu"] = 5000
	}))
	runtime.applyMonitoringSnapshot(*remote)
	ack := readRemoteConfigAck(t, session)
	if ack.Status != "limited" || ack.ReasonCode != "local_restriction" {
		t.Fatalf("restricted ack = %+v", ack)
	}
	if ack.EffectiveConfig == nil || !sameStrings(ack.EffectiveConfig.EnabledCollectors, []string{protocol.CollectorCPU, protocol.CollectorMemory, protocol.CollectorDocker, protocol.CollectorUpdates}) {
		t.Fatalf("effective collectors = %+v", ack.EffectiveConfig)
	}
	if ack.EffectiveConfig.Intervals["cpu"] != 20000 {
		t.Fatalf("local minimum interval not enforced: %+v", ack.EffectiveConfig.Intervals)
	}
	if len(ack.Limitations) != 1 || ack.Limitations[0].Code != "interval_raised_to_local_minimum" {
		t.Fatalf("limitations = %+v", ack.Limitations)
	}
	effective := runtime.Config()
	if !effective.DockerEnabled || !effective.UpdatesEnabled {
		t.Fatalf("centralized Docker/Updates desired not applied: docker=%v updates=%v", effective.DockerEnabled, effective.UpdatesEnabled)
	}
	if !sameStrings(effective.EnabledCollectors, []string{protocol.CollectorCPU, protocol.CollectorMemory, protocol.CollectorDocker, protocol.CollectorUpdates}) {
		t.Fatalf("runtime collectors = %v", effective.EnabledCollectors)
	}

	allowlisted := []string{protocol.CollectorCPU, protocol.CollectorMemory}
	allowlistedLocal := remoteTestLocalConfig(t, t.TempDir())
	allowlistedLocal.DockerEnabled = false
	allowlistedLocal.UpdatesEnabled = false
	allowlistedLocal.LocalRestrictions = &config.LocalRestrictions{AllowedCollectors: &allowlisted}
	allowlistedRuntime, allowlistedSession := newRemoteTestRuntime(t, allowlistedLocal)
	allowlistedRuntime.applyMonitoringSnapshot(*remote)
	allowlistedAck := readRemoteConfigAck(t, allowlistedSession)
	if allowlistedAck.Status != "limited" || allowlistedAck.EffectiveConfig == nil ||
		!sameStrings(allowlistedAck.EffectiveConfig.EnabledCollectors, []string{protocol.CollectorCPU, protocol.CollectorMemory}) {
		t.Fatalf("explicit allowlist ack = %+v", allowlistedAck)
	}
	allowlistedEffective := allowlistedRuntime.Config()
	if allowlistedEffective.DockerEnabled || allowlistedEffective.UpdatesEnabled {
		t.Fatalf("explicit allowlist did not block Docker/Updates: %+v", allowlistedEffective)
	}

	// Returning to local ownership restores the original local Docker/Updates baseline.
	localReturn := localTestSnapshot(7, "generation-local-restore")
	runtime.applyMonitoringSnapshot(*localReturn)
	localAck := readRemoteConfigAck(t, session)
	if localAck.Status != "applied" || localAck.ReasonCode != "applied" || localAck.EffectiveConfig != nil {
		t.Fatalf("local restore ack = %+v", localAck)
	}
	restored := runtime.Config()
	if restored.DockerEnabled || restored.UpdatesEnabled || !sameStrings(restored.EnabledCollectors, []string{protocol.CollectorCPU, protocol.CollectorMemory}) {
		t.Fatalf("local restoration lost Docker/Updates baseline: %+v", restored)
	}

	// An explicit empty local allowlist blocks every collector, including the
	// local fallback list, and remains a limited remote application.
	empty := []string{}
	emptyLocal := remoteTestLocalConfig(t, t.TempDir())
	emptyLocal.LocalRestrictions = &config.LocalRestrictions{AllowedCollectors: &empty}
	emptyRuntime, emptySession := newRemoteTestRuntime(t, emptyLocal)
	emptyRuntime.applyMonitoringSnapshot(*remote)
	emptyAck := readRemoteConfigAck(t, emptySession)
	if emptyAck.Status != "limited" || emptyAck.EffectiveConfig == nil || len(emptyAck.EffectiveConfig.EnabledCollectors) != 0 {
		t.Fatalf("empty allowlist ack = %+v", emptyAck)
	}
	if got := emptyRuntime.Config().EnabledCollectors; got == nil || len(got) != 0 {
		t.Fatalf("empty allowlist runtime collectors = %v", got)
	}
}
