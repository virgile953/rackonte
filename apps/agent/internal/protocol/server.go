package protocol

import (
	"encoding/json"
	"fmt"
	"strings"
)

// Valid command names accepted from the server.
var commandKinds = map[string]bool{
	"refresh_inventory":  true,
	"refresh_collectors": true,
	"refresh_services":   true,
	"refresh_containers": true,
	"refresh_updates":    true,
	"latency_refresh":    true,
	"speedtest_start":    true,
	"speedtest_cancel":   true,
	"speedtest_probe":    true,
	"self_uninstall":     true,
	"agent_update":       true,
}

var errorCodes = map[string]bool{
	"protocol_mismatch": true,
	"invalid_message":   true,
	"rate_limited":      true,
	"machine_mismatch":  true,
	"unauthorized":      true,
	"internal":          true,
}

var latencyMethods = map[string]bool{"icmp": true, "tcp": true, "tailscale": true}

var latencyTransports = map[string]bool{
	"tailscale": true,
	"lan":       true,
	"private":   true,
	"public":    true,
}

// ParseServerMessage validates and decodes a server->agent message. The
// protocol's server messages are a discriminated union; unknown types and
// malformed fields are rejected rather than guessed at.
func ParseServerMessage(data []byte) (any, error) {
	var raw RawServerMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}
	switch raw.Type {
	case "hello_ok":
		var message ServerHello
		if err := json.Unmarshal(data, &message); err != nil {
			return nil, err
		}
		if message.ProtocolVersion <= 0 || message.ServerTime < 0 || message.MachineID == "" {
			return nil, fmt.Errorf("invalid hello_ok")
		}
		if err := ValidateCollectorConfig(&message.Config); err != nil {
			return nil, err
		}
		return &message, nil
	case "ack":
		var message ServerAck
		if err := json.Unmarshal(data, &message); err != nil {
			return nil, err
		}
		if message.AckSeq < 0 || message.ServerTime < 0 {
			return nil, fmt.Errorf("invalid ack")
		}
		return &message, nil
	case "config":
		var message ServerConfig
		if err := json.Unmarshal(data, &message); err != nil {
			return nil, err
		}
		if err := ValidateCollectorConfig(&message.Config); err != nil {
			return nil, err
		}
		return &message, nil
	case "error":
		var message ServerError
		if err := json.Unmarshal(data, &message); err != nil {
			return nil, err
		}
		if !errorCodes[message.Code] || len(message.Message) > 512 {
			return nil, fmt.Errorf("invalid error message")
		}
		return &message, nil
	case "revoked":
		var message ServerRevoked
		if err := json.Unmarshal(data, &message); err != nil {
			return nil, err
		}
		if len(message.Reason) > 512 {
			return nil, fmt.Errorf("invalid revoked message")
		}
		return &message, nil
	case "command":
		var message AgentCommand
		if err := json.Unmarshal(data, &message); err != nil {
			return nil, err
		}
		if len(message.RequestID) < 8 || len(message.RequestID) > 128 {
			return nil, fmt.Errorf("invalid command request id")
		}
		if !commandKinds[message.Command] {
			return nil, fmt.Errorf("unsupported command %q", message.Command)
		}
		if message.Payload == nil || message.Deadline < 0 {
			return nil, fmt.Errorf("invalid command payload or deadline")
		}
		return &message, nil
	case "latency_plan":
		var message LatencyPlan
		if err := json.Unmarshal(data, &message); err != nil {
			return nil, err
		}
		if len(message.Revision) < 1 || len(message.Revision) > 128 {
			return nil, fmt.Errorf("invalid latency plan revision")
		}
		if len(message.Targets) > MaxLatencyTargets {
			return nil, fmt.Errorf("too many latency targets")
		}
		for _, target := range message.Targets {
			if len(target.TargetMachineID) < 8 || len(target.TargetMachineID) > 128 {
				return nil, fmt.Errorf("invalid latency target machine id")
			}
			if !latencyMethods[target.Method] || !latencyTransports[target.Transport] {
				return nil, fmt.Errorf("invalid latency method or transport")
			}
			if target.Address == "" || len(target.Address) > 255 {
				return nil, fmt.Errorf("invalid latency address")
			}
			if target.Port != nil && (*target.Port < 1 || *target.Port > 65535) {
				return nil, fmt.Errorf("invalid latency port")
			}
			if target.IntervalSeconds < 30 || target.IntervalSeconds > 3600 {
				return nil, fmt.Errorf("invalid latency interval")
			}
			if target.OffsetSeconds < 0 || target.OffsetSeconds > 3600 {
				return nil, fmt.Errorf("invalid latency offset")
			}
		}
		return &message, nil
	default:
		if strings.TrimSpace(raw.Type) == "" {
			return nil, fmt.Errorf("server message has no type")
		}
		return nil, fmt.Errorf("unknown server message type %q", raw.Type)
	}
}

// ValidateCollectorConfig applies the protocol bounds that are relevant to
// live configuration updates.
func ValidateCollectorConfig(config *CollectorConfig) error {
	for key, value := range config.Intervals {
		if strings.TrimSpace(key) == "" || value <= 0 {
			return fmt.Errorf("invalid collector interval %q", key)
		}
	}
	if config.EnabledCollectors != nil {
		for _, key := range *config.EnabledCollectors {
			if key == "" {
				return fmt.Errorf("empty collector key")
			}
		}
	}
	if config.MonitoredServices != nil {
		if len(*config.MonitoredServices) > 128 {
			return fmt.Errorf("too many monitored services")
		}
		for _, name := range *config.MonitoredServices {
			if len(name) > 256 {
				return fmt.Errorf("monitored service name too long")
			}
		}
	}
	if config.AccountingInterfaces != nil {
		if len(*config.AccountingInterfaces) > 32 {
			return fmt.Errorf("too many accounting interfaces")
		}
		for _, name := range *config.AccountingInterfaces {
			if len(name) > 64 {
				return fmt.Errorf("accounting interface name too long")
			}
		}
	}
	return nil
}
