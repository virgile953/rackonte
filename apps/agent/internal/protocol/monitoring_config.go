package protocol

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

const (
	MonitoringConfigCapability    = "monitoring_config.v1"
	MonitoringConfigSchemaVersion = 1
)

// MonitoringConfig is the complete, centrally managed monitoring preference
// set. Identity, credentials, server URL, TLS, paths and buffering are never
// part of this type.
type MonitoringConfig struct {
	Intervals            map[string]int `json:"intervals"`
	EnabledCollectors    []string       `json:"enabledCollectors"`
	MonitoredServices    []string       `json:"monitoredServices"`
	AccountingInterfaces []string       `json:"accountingInterfaces"`
}

// MonitoringConfigSnapshot is the versioned full snapshot carried by hello_ok
// and live config messages. A local snapshot has a null config and instructs
// the agent to remove its remote overlay and restore the local configuration.
type MonitoringConfigSnapshot struct {
	SchemaVersion int               `json:"schemaVersion"`
	Mode          string            `json:"mode"`
	Revision      int64             `json:"revision"`
	Generation    string            `json:"generation"`
	Digest        string            `json:"digest"`
	Config        *MonitoringConfig `json:"config"`
}

type ConfigLimitation struct {
	Code      string `json:"code"`
	Collector string `json:"collector,omitempty"`
	Field     string `json:"field,omitempty"`
}

// ConfigAppliedMessage is the truthful application acknowledgement. It is not a
// telemetry acknowledgement and does not advance the telemetry queue.
type ConfigAppliedMessage struct {
	Type                string             `json:"type"`
	Seq                 int64              `json:"seq"`
	BootID              string             `json:"bootId"`
	SessionID           string             `json:"sessionId"`
	SchemaVersion       int                `json:"schemaVersion"`
	Revision            int64              `json:"revision"`
	Generation          string             `json:"generation"`
	Digest              string             `json:"digest"`
	AppliedAt           int64              `json:"appliedAt"`
	Status              string             `json:"status"`
	ReasonCode          string             `json:"reasonCode"`
	Limitations         []ConfigLimitation `json:"limitations,omitempty"`
	EffectiveConfig     *MonitoringConfig  `json:"effectiveConfig,omitempty"`
	SupportedCollectors []string           `json:"supportedCollectors,omitempty"`
	ActiveCollectors    []string           `json:"activeCollectors,omitempty"`
}

// Catalog metadata mirrors packages/protocol/src/agent-configuration.ts. The
// cross-language contract test compares the JSON snapshot against the shared
// fixture so the dashboard and agent cannot drift apart.
type CatalogCollector struct {
	ID                   string   `json:"id"`
	DisplayName          string   `json:"displayName"`
	Description          string   `json:"description"`
	Category             string   `json:"category"`
	Platforms            []string `json:"platforms"`
	DefaultEnabled       bool     `json:"defaultEnabled"`
	DefaultIntervalMs    int      `json:"defaultIntervalMs"`
	MinIntervalMs        int      `json:"minIntervalMs"`
	MaxIntervalMs        int      `json:"maxIntervalMs"`
	ConfigurableInterval bool     `json:"configurableInterval"`
	Dependencies         []string `json:"dependencies"`
	ResourceImpact       string   `json:"resourceImpact"`
	LocalPermissions     string   `json:"localPermissions"`
}

type CatalogHeartbeat struct {
	Key                  string `json:"key"`
	DisplayName          string `json:"displayName"`
	Description          string `json:"description"`
	DefaultIntervalMs    int    `json:"defaultIntervalMs"`
	MinIntervalMs        int    `json:"minIntervalMs"`
	MaxIntervalMs        int    `json:"maxIntervalMs"`
	ConfigurableInterval bool   `json:"configurableInterval"`
}

type CatalogSnapshot struct {
	Capability    string             `json:"capability"`
	SchemaVersion int                `json:"schemaVersion"`
	Collectors    []CatalogCollector `json:"collectors"`
	Heartbeat     CatalogHeartbeat   `json:"heartbeat"`
}

const (
	CollectorIntervalMin = 2000
	CollectorIntervalMax = 86400000
	HeartbeatIntervalMin = 5000
	HeartbeatIntervalMax = 60000
	HeartbeatKey         = "heartbeat"
)

var catalogCollectors = []CatalogCollector{
	{"cpu", "CPU", "CPU utilization, load averages and per-core usage.", "compute", []string{"linux", "windows"}, true, 5000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "low", "none"},
	{"memory", "Memory", "RAM, cache, buffers and swap usage.", "compute", []string{"linux", "windows"}, true, 5000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "low", "none"},
	{"network", "Network", "Interface throughput, link state and accounting counters.", "network", []string{"linux", "windows"}, true, 5000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "low", "none"},
	{"diskio", "Disk I/O", "Block device read/write throughput, operations and latency.", "storage", []string{"linux", "windows"}, true, 5000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "low", "none"},
	{"filesystem", "Filesystems", "Mounted filesystem capacity and usage.", "storage", []string{"linux", "windows"}, true, 30000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "low", "none"},
	{"docker", "Docker", "Docker container inventory and resource usage.", "containers", []string{"linux", "windows"}, true, 15000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "medium", "docker socket access"},
	{"systemd", "Systemd services", "Systemd unit state for monitored services.", "system", []string{"linux", "windows"}, true, 30000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "medium", "systemd D-Bus access"},
	{"temperature", "Temperature", "Hardware and CPU thermal sensor temperatures.", "hardware", []string{"linux", "windows"}, true, 15000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "low", "thermal sysfs access"},
	{"hardware", "Hardware inventory", "CPU, memory module, motherboard, BIOS and storage inventory.", "hardware", []string{"linux", "windows"}, true, 86400000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "medium", "read-only hardware interfaces"},
	{"updates", "Package updates", "Pending operating system package updates and reboot state.", "software", []string{"linux"}, true, 21600000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "high", "package manager metadata access"},
	{"gpu", "GPU", "GPU utilization, memory, temperature and power.", "hardware", []string{"linux", "windows"}, true, 15000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "medium", "GPU driver tooling access"},
	{"tailscale", "Tailscale", "Tailscale node identity and peer summary.", "network", []string{"linux", "windows"}, true, 60000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "low", "tailscale CLI access"},
	{"processes", "Processes", "Process list and per-process resource snapshots.", "system", []string{"linux", "windows"}, true, 5000, CollectorIntervalMin, CollectorIntervalMax, true, []string{}, "medium", "procfs read access"},
}

var catalogHeartbeat = CatalogHeartbeat{
	"heartbeat", "Heartbeat interval", "How often agents send an authenticated heartbeat and presence update.", 10000, HeartbeatIntervalMin, HeartbeatIntervalMax, true,
}

// SnapshotCatalog returns a deep copy of the canonical collector catalog.
func SnapshotCatalog() CatalogSnapshot {
	collectors := make([]CatalogCollector, len(catalogCollectors))
	for index, item := range catalogCollectors {
		collectors[index] = item
		collectors[index].Platforms = append([]string{}, item.Platforms...)
		collectors[index].Dependencies = append([]string{}, item.Dependencies...)
	}
	return CatalogSnapshot{
		Capability:    MonitoringConfigCapability,
		SchemaVersion: MonitoringConfigSchemaVersion,
		Collectors:    collectors,
		Heartbeat:     catalogHeartbeat,
	}
}

// DefaultMonitoringIntervals returns the default interval for every configurable
// collector plus the heartbeat interval.
func DefaultMonitoringIntervals() map[string]int {
	defaults := make(map[string]int, len(catalogCollectors)+1)
	for _, item := range catalogCollectors {
		defaults[item.ID] = item.DefaultIntervalMs
	}
	defaults[HeartbeatKey] = catalogHeartbeat.DefaultIntervalMs
	return defaults
}

// IntervalBounds returns the allowed range for a collector or heartbeat key.
func IntervalBounds(key string) (int, int, bool) {
	if key == HeartbeatKey {
		return HeartbeatIntervalMin, HeartbeatIntervalMax, true
	}
	for _, item := range catalogCollectors {
		if item.ID == key {
			return item.MinIntervalMs, item.MaxIntervalMs, true
		}
	}
	return 0, 0, false
}

func IsKnownCollector(key string) bool {
	for _, item := range CollectorKeys {
		if item == key {
			return true
		}
	}
	return false
}

// NormalizeMonitoringConfig canonicalizes ordering so equivalent configs have
// the same digest and stable runtime behavior. Nil slices become empty slices.
func NormalizeMonitoringConfig(input *MonitoringConfig) MonitoringConfig {
	result := MonitoringConfig{
		Intervals:            map[string]int{},
		EnabledCollectors:    []string{},
		MonitoredServices:    []string{},
		AccountingInterfaces: []string{},
	}
	if input == nil {
		return result
	}
	for key, value := range input.Intervals {
		result.Intervals[key] = value
	}
	enabledSet := map[string]bool{}
	for _, key := range input.EnabledCollectors {
		enabledSet[key] = true
	}
	for _, key := range CollectorKeys {
		if enabledSet[key] {
			result.EnabledCollectors = append(result.EnabledCollectors, key)
		}
	}
	// Unknown collectors are preserved only if validation already failed; do not
	// silently drop them here because callers use this before validation too.
	for _, key := range input.EnabledCollectors {
		if !IsKnownCollector(key) {
			result.EnabledCollectors = append(result.EnabledCollectors, key)
		}
	}
	result.MonitoredServices = append(result.MonitoredServices, input.MonitoredServices...)
	sort.Strings(result.MonitoredServices)
	result.AccountingInterfaces = append(result.AccountingInterfaces, input.AccountingInterfaces...)
	sort.Strings(result.AccountingInterfaces)
	return result
}

// ValidateMonitoringConfig returns a stable protocol reason code in the second
// return value (empty when valid).
func ValidateMonitoringConfig(config *MonitoringConfig) (string, error) {
	if config == nil {
		return "invalid_config", fmt.Errorf("monitoring config is missing")
	}
	if config.Intervals == nil {
		return "invalid_config", fmt.Errorf("intervals are missing")
	}
	for _, key := range append(append([]string{}, CollectorKeys...), HeartbeatKey) {
		value, ok := config.Intervals[key]
		if !ok {
			return "invalid_config", fmt.Errorf("interval %q is missing", key)
		}
		min, max, _ := IntervalBounds(key)
		if value < min || value > max {
			return "invalid_interval", fmt.Errorf("interval %q must be between %d and %d ms", key, min, max)
		}
	}
	for key := range config.Intervals {
		if _, _, ok := IntervalBounds(key); !ok {
			return "invalid_config", fmt.Errorf("unknown interval %q", key)
		}
	}
	if len(config.EnabledCollectors) > len(CollectorKeys) {
		return "invalid_config", fmt.Errorf("too many enabled collectors")
	}
	seen := map[string]bool{}
	for _, key := range config.EnabledCollectors {
		if !IsKnownCollector(key) {
			return "unsupported_collector", fmt.Errorf("unsupported collector %q", key)
		}
		if seen[key] {
			return "invalid_config", fmt.Errorf("duplicate collector %q", key)
		}
		seen[key] = true
	}
	if len(config.MonitoredServices) > 128 {
		return "invalid_config", fmt.Errorf("too many monitored services")
	}
	seenService := map[string]bool{}
	for _, name := range config.MonitoredServices {
		if strings.TrimSpace(name) != name || name == "" || len(name) > 256 {
			return "invalid_config", fmt.Errorf("invalid monitored service name")
		}
		if seenService[name] {
			return "invalid_config", fmt.Errorf("duplicate monitored service %q", name)
		}
		seenService[name] = true
	}
	if len(config.AccountingInterfaces) > 32 {
		return "invalid_config", fmt.Errorf("too many accounting interfaces")
	}
	seenInterface := map[string]bool{}
	for _, name := range config.AccountingInterfaces {
		if strings.TrimSpace(name) != name || name == "" || len(name) > 64 {
			return "invalid_config", fmt.Errorf("invalid accounting interface name")
		}
		if seenInterface[name] {
			return "invalid_config", fmt.Errorf("duplicate accounting interface %q", name)
		}
		seenInterface[name] = true
	}
	return "", nil
}

func IsLowerHexDigest(value string) bool {
	if len(value) != 64 {
		return false
	}
	for _, char := range value {
		if (char < '0' || char > '9') && (char < 'a' || char > 'f') {
			return false
		}
	}
	return true
}

// MonitoringDigest computes the canonical reconciliation digest. It is not an
// authentication mechanism.
func MonitoringDigest(mode string, config *MonitoringConfig) (string, error) {
	var configValue any
	if mode == "managed" && config != nil {
		normalized := NormalizeMonitoringConfig(config)
		configValue = map[string]any{
			"intervals":            normalized.Intervals,
			"enabledCollectors":    normalized.EnabledCollectors,
			"monitoredServices":    normalized.MonitoredServices,
			"accountingInterfaces": normalized.AccountingInterfaces,
		}
	} else {
		mode = "local"
		configValue = nil
	}
	payload, err := canonicalJSON(map[string]any{"mode": mode, "config": configValue})
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(payload))
	return hex.EncodeToString(sum[:]), nil
}

func canonicalJSON(value any) (string, error) {
	encoded, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	var decoded any
	decoder := json.NewDecoder(strings.NewReader(string(encoded)))
	decoder.UseNumber()
	if err := decoder.Decode(&decoded); err != nil {
		return "", err
	}
	var builder strings.Builder
	if err := writeCanonical(&builder, decoded); err != nil {
		return "", err
	}
	return builder.String(), nil
}

func writeCanonical(builder *strings.Builder, value any) error {
	switch typed := value.(type) {
	case nil:
		builder.WriteString("null")
	case bool:
		if typed {
			builder.WriteString("true")
		} else {
			builder.WriteString("false")
		}
	case string:
		// Match JSON.stringify string escaping without HTML escaping.
		var buffer strings.Builder
		encoder := json.NewEncoder(&buffer)
		encoder.SetEscapeHTML(false)
		if err := encoder.Encode(typed); err != nil {
			return err
		}
		builder.WriteString(strings.TrimSuffix(buffer.String(), "\n"))
	case json.Number:
		builder.WriteString(typed.String())
	case []any:
		builder.WriteByte('[')
		for index, item := range typed {
			if index > 0 {
				builder.WriteByte(',')
			}
			if err := writeCanonical(builder, item); err != nil {
				return err
			}
		}
		builder.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for key := range typed {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		builder.WriteByte('{')
		for index, key := range keys {
			if index > 0 {
				builder.WriteByte(',')
			}
			if err := writeCanonical(builder, key); err != nil {
				return err
			}
			builder.WriteByte(':')
			if err := writeCanonical(builder, typed[key]); err != nil {
				return err
			}
		}
		builder.WriteByte('}')
	default:
		return fmt.Errorf("unsupported canonical JSON value %T", value)
	}
	return nil
}
