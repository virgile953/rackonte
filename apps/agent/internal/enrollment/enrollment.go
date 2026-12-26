// Package enrollment performs the one-shot HTTP enrollment exchange and
// persists the returned machine identity in the agent configuration.
package enrollment

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/buildinfo"
	"github.com/virgile953/rackonte/apps/agent/internal/collectors"
	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

// HTTPBaseFromServerURL maps a WebSocket server URL to its HTTP origin,
// discarding any WebSocket path, query or fragment.
func HTTPBaseFromServerURL(serverURL string) (string, error) {
	parsed, err := url.Parse(serverURL)
	if err != nil {
		return "", err
	}
	switch parsed.Scheme {
	case "ws":
		parsed.Scheme = "http"
	case "wss":
		parsed.Scheme = "https"
	case "http", "https":
	default:
		return "", fmt.Errorf("unsupported server URL scheme %q", parsed.Scheme)
	}
	parsed.Path = ""
	parsed.RawPath = ""
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return strings.TrimSuffix(parsed.String(), "/"), nil
}

// WebSocketURL maps an HTTP(S) server URL to its WebSocket endpoint. A bare
// origin defaults to /ws/agent; an explicit path is preserved.
func WebSocketURL(serverURL string) (string, error) {
	parsed, err := url.Parse(serverURL)
	if err != nil {
		return "", err
	}
	switch parsed.Scheme {
	case "http":
		parsed.Scheme = "ws"
	case "https":
		parsed.Scheme = "wss"
	case "ws", "wss":
	default:
		return "", fmt.Errorf("unsupported server URL scheme %q", parsed.Scheme)
	}
	if parsed.Path == "" || parsed.Path == "/" {
		parsed.Path = "/ws/agent"
		parsed.RawPath = ""
	}
	return parsed.String(), nil
}

// Enroll registers this host and writes machineId/credential back to path.
func Enroll(ctx context.Context, cfg config.Config, path string) (config.Config, error) {
	return enrollTo(ctx, cfg, path, "", nil)
}

// EnrollReplace performs an explicit credential-recovery enrollment for an
// already-enrolled config. The enrollment token must be bound to the existing
// machine identity on the server; other config fields are preserved.
func EnrollReplace(ctx context.Context, cfg config.Config, path string) (config.Config, error) {
	return enrollToWithOptions(ctx, cfg, path, "", nil, true)
}

func enrollTo(ctx context.Context, cfg config.Config, path, baseOverride string, client *http.Client) (config.Config, error) {
	return enrollToWithOptions(ctx, cfg, path, baseOverride, client, false)
}

func enrollToWithOptions(ctx context.Context, cfg config.Config, path, baseOverride string, client *http.Client, allowReplace bool) (config.Config, error) {
	if cfg.EnrollmentToken == "" {
		return cfg, fmt.Errorf("Enrollment token missing")
	}
	if allowReplace && (cfg.MachineID == "" || cfg.Credential == "") {
		return cfg, fmt.Errorf("Replacing identity requires an existing enrolled configuration")
	}
	if cfg.MachineID != "" && cfg.Credential != "" && !allowReplace {
		return cfg, fmt.Errorf("Agent is already enrolled; refusing to overwrite local identity")
	}
	collectorSet := collectors.NewSet()
	system, err := collectorSet.System()
	if err != nil {
		return cfg, err
	}
	hardware, err := collectorSet.Hardware(ctx)
	if err != nil {
		return cfg, err
	}
	summary, err := json.Marshal(collectors.HardwareSummary(hardware))
	if err != nil {
		return cfg, err
	}
	platform := system.Platform
	if platform == "" {
		platform = collectors.PlatformName()
	}
	request := protocol.EnrollmentRequest{
		Token:           cfg.EnrollmentToken,
		Platform:        platform,
		MachineID:       cfg.MachineID,
		Hostname:        system.Hostname,
		OS:              system.Distribution,
		OSVersion:       system.DistributionVersion,
		Kernel:          system.Kernel,
		Arch:            system.Arch,
		AgentVersion:    buildinfo.Version,
		ProtocolVersion: protocol.ProtocolVersion,
		HardwareSummary: string(summary),
		BootID:          nil,
	}
	payload, err := json.Marshal(request)
	if err != nil {
		return cfg, err
	}
	base := baseOverride
	if base == "" {
		base, err = HTTPBaseFromServerURL(cfg.ServerURL)
		if err != nil {
			return cfg, err
		}
	}
	if client == nil {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		if cfg.AllowInsecureTLS {
			transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} // #nosec G402 -- explicitly opt-in for self-signed agent ingress.
		}
		client = &http.Client{Transport: transport, Timeout: 20 * time.Second}
	}
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSuffix(base, "/")+"/api/v1/agents/enroll", strings.NewReader(string(payload)))
	if err != nil {
		return cfg, err
	}
	httpRequest.Header.Set("content-type", "application/json")
	httpRequest.Header.Set("user-agent", "monitoring-agent/"+buildinfo.Version)
	response, err := client.Do(httpRequest)
	if err != nil {
		return cfg, fmt.Errorf("Enrollment request failed: %w", err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		return cfg, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		var failure struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(body, &failure)
		message := failure.Error.Message
		if message == "" {
			message = response.Status
		}
		return cfg, fmt.Errorf("Enrollment failed (%d): %s", response.StatusCode, message)
	}
	var result protocol.EnrollmentResponse
	if err := json.Unmarshal(body, &result); err != nil {
		return cfg, fmt.Errorf("Enrollment response was invalid: %w", err)
	}
	if result.MachineID == "" || len(result.Credential) < 20 {
		return cfg, fmt.Errorf("Enrollment response was invalid")
	}
	if result.Status != "online" && result.Status != "pending" {
		return cfg, fmt.Errorf("Enrollment response was invalid")
	}
	if allowReplace && result.MachineID != cfg.MachineID {
		return cfg, fmt.Errorf("Credential recovery returned a different machine identity; local identity was preserved")
	}
	updated := cfg.Enrolled(result.MachineID, result.Credential)
	if err := config.Save(path, updated); err != nil {
		return cfg, fmt.Errorf("persist enrollment: %w", err)
	}
	return updated, nil
}
