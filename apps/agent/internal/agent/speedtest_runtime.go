package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
	"github.com/virgile953/rackonte/apps/agent/internal/speedtest"
)

const (
	speedtestMinBytes           = 1 << 20
	speedtestMaxBytes           = 4 << 30
	speedtestMinDurationMs      = 1000
	speedtestMaxDurationMs      = 15000
	speedtestMinDurationSeconds = 3
	speedtestMaxDurationSeconds = 30
	speedtestMaxDirectionSecs   = 60
	speedtestMinTimeout         = 5000
	speedtestMaxTimeout         = 420000
	speedtestMaxCandidates      = 20
	speedtestMaxCandidatePorts  = 128
)

// speedtestProbeDial is injectable for deterministic probe error tests.
var speedtestProbeDial = func(ctx context.Context, address string, timeout time.Duration) (net.Conn, error) {
	dialer := net.Dialer{Timeout: timeout}
	return dialer.DialContext(ctx, "tcp", address)
}

type speedtestCandidatePayload struct {
	ServerID           string   `json:"serverId"`
	Name               string   `json:"name"`
	Host               string   `json:"host"`
	Transport          string   `json:"transport"`
	Ports              []int    `json:"ports"`
	MaxDurationSeconds *int     `json:"maxDurationSeconds"`
	MaxStreams         *int     `json:"maxStreams"`
	MaxBitrateMbps     *int     `json:"maxBitrateMbps"`
	Directions         []string `json:"directions"`
}

type speedtestRetryPayload struct {
	OnBusy          bool `json:"onBusy"`
	OnRefused       bool `json:"onRefused"`
	OnTimeout       bool `json:"onTimeout"`
	MaxPortAttempts int  `json:"maxPortAttempts"`
	MinDelayMs      int  `json:"minDelayMs"`
	MaxDelayMs      int  `json:"maxDelayMs"`
}

type speedtestPayload struct {
	TestID             string `json:"testId"`
	Mode               string `json:"mode"`
	Target             string `json:"target"`
	TargetHost         string `json:"targetHost"`
	TargetPort         int    `json:"targetPort"`
	DurationSeconds    int    `json:"durationSeconds"`
	LatencyProbes      int    `json:"latencyProbes"`
	TotalTimeoutMs     int64  `json:"totalTimeoutMs"`
	LatencyURL         string `json:"latencyUrl"`
	DownloadURL        string `json:"downloadUrl"`
	UploadURL          string `json:"uploadUrl"`
	DownloadDurationMs int64  `json:"downloadDurationMs"`
	UploadDurationMs   int64  `json:"uploadDurationMs"`
	MaxDownloadBytes   int64  `json:"maxDownloadBytes"`
	MaxUploadBytes     int64  `json:"maxUploadBytes"`

	Provider              string                      `json:"provider"`
	Transport             string                      `json:"transport"`
	Candidates            []speedtestCandidatePayload `json:"candidates"`
	LastSuccessfulPorts   map[string]int              `json:"lastSuccessfulPorts"`
	PortStrategy          string                      `json:"portStrategy"`
	Retry                 speedtestRetryPayload       `json:"retry"`
	ServerFallbackEnabled bool                        `json:"serverFallbackEnabled"`
	MaxServersAttempted   int                         `json:"maxServersAttempted"`
	SelectionDeadlineMs   int64                       `json:"selectionDeadlineMs"`
	DownloadDurationSecs  int                         `json:"downloadDurationSeconds"`
	UploadDurationSecs    int                         `json:"uploadDurationSeconds"`
	WarmupSeconds         int                         `json:"warmupSeconds"`
	Streams               int                         `json:"streams"`
	ReportingIntervalMs   int                         `json:"reportingIntervalMs"`
	IPVersion             string                      `json:"ipVersion"`
	InterfaceName         string                      `json:"interfaceName"`
	ConnectionTimeoutMs   int64                       `json:"connectionTimeoutMs"`
	Direction             string                      `json:"direction"`
	MaxTestBytes          int64                       `json:"maxTestBytes"`
	MaxAggregateBitrate   *int                        `json:"maxAggregateBitrateMbps"`
	AllowPrivateTargets   bool                        `json:"allowPrivateTargets"`
	TrustedPrivateCidrs   []string                    `json:"trustedPrivateCidrs"`
}

func parseSpeedtestPayload(payload map[string]any) (speedtestPayload, error) {
	var parsed speedtestPayload
	encoded, err := json.Marshal(payload)
	if err != nil {
		return parsed, fmt.Errorf("invalid speedtest payload: %w", err)
	}
	decoder := json.NewDecoder(strings.NewReader(string(encoded)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&parsed); err != nil {
		return parsed, fmt.Errorf("invalid speedtest payload: %w", err)
	}
	if len(parsed.TestID) < 8 || len(parsed.TestID) > 128 {
		return parsed, fmt.Errorf("invalid speedtest testId")
	}
	if parsed.Mode == "" {
		// Older server payloads only carried the self-hosted HTTP URLs.
		if parsed.TargetHost != "" || parsed.TargetPort != 0 || parsed.DurationSeconds != 0 {
			parsed.Mode = "iperf3"
		} else {
			parsed.Mode = "http"
		}
	}
	switch parsed.Mode {
	case "iperf3":
		if err := normalizeIperf3Payload(&parsed); err != nil {
			return parsed, err
		}
	case "http":
		for name, value := range map[string]string{
			"latencyUrl":  parsed.LatencyURL,
			"downloadUrl": parsed.DownloadURL,
			"uploadUrl":   parsed.UploadURL,
		} {
			parsedURL, err := url.Parse(value)
			if err != nil || (parsedURL.Scheme != "http" && parsedURL.Scheme != "https") || parsedURL.Host == "" {
				return parsed, fmt.Errorf("invalid speedtest %s", name)
			}
		}
		if parsed.DownloadDurationMs < speedtestMinDurationMs ||
			parsed.DownloadDurationMs > speedtestMaxDurationMs {
			return parsed, fmt.Errorf(
				"speedtest downloadDurationMs must be between %d and %d",
				speedtestMinDurationMs,
				speedtestMaxDurationMs,
			)
		}
		if parsed.UploadDurationMs < speedtestMinDurationMs ||
			parsed.UploadDurationMs > speedtestMaxDurationMs {
			return parsed, fmt.Errorf(
				"speedtest uploadDurationMs must be between %d and %d",
				speedtestMinDurationMs,
				speedtestMaxDurationMs,
			)
		}
		if parsed.MaxDownloadBytes < speedtestMinBytes || parsed.MaxDownloadBytes > speedtestMaxBytes {
			return parsed, fmt.Errorf(
				"speedtest maxDownloadBytes must be between %d and %d",
				speedtestMinBytes,
				speedtestMaxBytes,
			)
		}
		if parsed.MaxUploadBytes < speedtestMinBytes || parsed.MaxUploadBytes > speedtestMaxBytes {
			return parsed, fmt.Errorf(
				"speedtest maxUploadBytes must be between %d and %d",
				speedtestMinBytes,
				speedtestMaxBytes,
			)
		}
	default:
		return parsed, fmt.Errorf("speedtest mode must be iperf3 or http")
	}
	if parsed.LatencyProbes < 3 || parsed.LatencyProbes > 10 {
		return parsed, fmt.Errorf("speedtest latencyProbes must be between 3 and 10")
	}
	if parsed.TotalTimeoutMs < speedtestMinTimeout || parsed.TotalTimeoutMs > speedtestMaxTimeout {
		return parsed, fmt.Errorf(
			"speedtest totalTimeoutMs must be between %d and %d",
			speedtestMinTimeout,
			speedtestMaxTimeout,
		)
	}
	if len(parsed.Target) > 320 {
		return parsed, fmt.Errorf("speedtest target is too long")
	}
	return parsed, nil
}

func normalizeIperf3Payload(parsed *speedtestPayload) error {
	if len(parsed.Candidates) == 0 {
		// Legacy single-target payload. The backend already validated the host.
		if err := speedtest.ValidateTarget(parsed.TargetHost, parsed.TargetPort); err != nil {
			return fmt.Errorf("invalid speedtest target: %w", err)
		}
		if parsed.DurationSeconds < speedtestMinDurationSeconds ||
			parsed.DurationSeconds > speedtestMaxDurationSeconds {
			return fmt.Errorf(
				"speedtest durationSeconds must be between %d and %d",
				speedtestMinDurationSeconds,
				speedtestMaxDurationSeconds,
			)
		}
		parsed.Candidates = []speedtestCandidatePayload{{
			ServerID:   "legacy",
			Name:       "Configured server",
			Host:       parsed.TargetHost,
			Transport:  speedtest.TransportTCP,
			Ports:      []int{parsed.TargetPort},
			Directions: []string{"download", "upload"},
		}}
		parsed.Transport = speedtest.TransportTCP
		parsed.Direction = "both"
		parsed.DownloadDurationSecs = parsed.DurationSeconds
		parsed.UploadDurationSecs = parsed.DurationSeconds
		parsed.Streams = 1
		parsed.ReportingIntervalMs = 1000
		parsed.ConnectionTimeoutMs = 3000
		parsed.SelectionDeadlineMs = 45000
		parsed.MaxServersAttempted = 1
		parsed.Retry = speedtestRetryPayload{
			OnBusy:          true,
			OnRefused:       true,
			OnTimeout:       true,
			MaxPortAttempts: 1,
			MinDelayMs:      250,
			MaxDelayMs:      1000,
		}
		parsed.PortStrategy = "sequential"
		// The backend validated this exact target before the command was queued.
		parsed.AllowPrivateTargets = true
		parsed.MaxTestBytes = 0
		return nil
	}
	if len(parsed.Candidates) > speedtestMaxCandidates {
		return fmt.Errorf("speedtest has too many server candidates")
	}
	if parsed.Transport == "" {
		parsed.Transport = speedtest.TransportTCP
	}
	if parsed.Transport != speedtest.TransportTCP && parsed.Transport != speedtest.TransportUDP {
		return fmt.Errorf("speedtest transport must be tcp or udp")
	}
	if parsed.Direction == "" {
		parsed.Direction = "both"
	}
	if parsed.Direction != "both" && parsed.Direction != "download" && parsed.Direction != "upload" {
		return fmt.Errorf("speedtest direction must be both, download or upload")
	}
	if parsed.DownloadDurationSecs == 0 {
		parsed.DownloadDurationSecs = parsed.DurationSeconds
	}
	if parsed.UploadDurationSecs == 0 {
		parsed.UploadDurationSecs = parsed.DurationSeconds
	}
	if parsed.Direction != "upload" &&
		(parsed.DownloadDurationSecs < 1 || parsed.DownloadDurationSecs > speedtestMaxDirectionSecs) {
		return fmt.Errorf("speedtest download duration is invalid")
	}
	if parsed.Direction != "download" &&
		(parsed.UploadDurationSecs < 1 || parsed.UploadDurationSecs > speedtestMaxDirectionSecs) {
		return fmt.Errorf("speedtest upload duration is invalid")
	}
	if parsed.WarmupSeconds < 0 || parsed.WarmupSeconds > 60 {
		return fmt.Errorf("speedtest warmup is invalid")
	}
	if parsed.Streams <= 0 {
		parsed.Streams = 1
	}
	if parsed.Streams > 256 {
		return fmt.Errorf("speedtest streams must be at most 256")
	}
	if parsed.ReportingIntervalMs == 0 {
		parsed.ReportingIntervalMs = 1000
	}
	if parsed.ReportingIntervalMs < 100 || parsed.ReportingIntervalMs > 5000 {
		return fmt.Errorf("speedtest reporting interval must be between 100 and 5000 ms")
	}
	if parsed.ConnectionTimeoutMs == 0 {
		parsed.ConnectionTimeoutMs = 3000
	}
	if parsed.ConnectionTimeoutMs < 500 || parsed.ConnectionTimeoutMs > 30000 {
		return fmt.Errorf("speedtest connection timeout must be between 500 and 30000 ms")
	}
	if parsed.SelectionDeadlineMs == 0 {
		parsed.SelectionDeadlineMs = 45000
	}
	if parsed.SelectionDeadlineMs < 1000 || parsed.SelectionDeadlineMs > 180000 {
		return fmt.Errorf("speedtest selection deadline is invalid")
	}
	if parsed.MaxServersAttempted == 0 {
		parsed.MaxServersAttempted = 1
	}
	if parsed.MaxServersAttempted < 1 || parsed.MaxServersAttempted > speedtestMaxCandidates {
		return fmt.Errorf("speedtest max servers is invalid")
	}
	if parsed.MaxTestBytes < 0 {
		return fmt.Errorf("speedtest maxTestBytes is invalid")
	}
	if parsed.IPVersion == "" {
		parsed.IPVersion = "auto"
	}
	if parsed.IPVersion != "auto" && parsed.IPVersion != "4" && parsed.IPVersion != "6" {
		return fmt.Errorf("speedtest ipVersion must be auto, 4 or 6")
	}
	if len(parsed.InterfaceName) > 64 {
		return fmt.Errorf("speedtest interface name is too long")
	}
	if parsed.Transport == speedtest.TransportUDP &&
		(parsed.MaxAggregateBitrate == nil || *parsed.MaxAggregateBitrate <= 0) {
		return fmt.Errorf("UDP speedtests require a configured bitrate limit")
	}
	if parsed.Retry.MaxPortAttempts <= 0 {
		parsed.Retry.MaxPortAttempts = 1
	}
	if parsed.Retry.MaxPortAttempts > 50 {
		return fmt.Errorf("speedtest max port attempts is invalid")
	}
	if parsed.Retry.MinDelayMs < 0 || parsed.Retry.MaxDelayMs < parsed.Retry.MinDelayMs ||
		parsed.Retry.MaxDelayMs > 10000 {
		return fmt.Errorf("speedtest retry delays are invalid")
	}
	switch parsed.PortStrategy {
	case "", "randomized", "sequential", "round-robin", "last-successful-first":
	default:
		return fmt.Errorf("speedtest port strategy is invalid")
	}
	for index := range parsed.Candidates {
		candidate := &parsed.Candidates[index]
		if candidate.ServerID == "" || len(candidate.ServerID) > 128 {
			return fmt.Errorf("speedtest candidate server id is invalid")
		}
		if len(candidate.Name) > 160 {
			return fmt.Errorf("speedtest candidate name is too long")
		}
		if candidate.Transport == "" {
			candidate.Transport = parsed.Transport
		}
		if candidate.Transport != parsed.Transport {
			return fmt.Errorf("speedtest candidate transport mismatch")
		}
		if len(candidate.Ports) == 0 || len(candidate.Ports) > speedtestMaxCandidatePorts {
			return fmt.Errorf("speedtest candidate ports are invalid")
		}
		seen := make(map[int]struct{}, len(candidate.Ports))
		for _, port := range candidate.Ports {
			if !speedtest.ValidPort(port) {
				return fmt.Errorf("speedtest candidate port is invalid")
			}
			if _, ok := seen[port]; ok {
				return fmt.Errorf("speedtest candidate contains a duplicate port")
			}
			seen[port] = struct{}{}
		}
		if err := speedtest.ValidateTarget(candidate.Host, candidate.Ports[0]); err != nil {
			return fmt.Errorf("invalid speedtest target: %w", err)
		}
		if candidate.MaxDurationSeconds != nil &&
			(*candidate.MaxDurationSeconds < 1 || *candidate.MaxDurationSeconds > speedtestMaxDirectionSecs) {
			return fmt.Errorf("speedtest candidate max duration is invalid")
		}
		if candidate.MaxStreams != nil && (*candidate.MaxStreams < 1 || *candidate.MaxStreams > 256) {
			return fmt.Errorf("speedtest candidate max streams is invalid")
		}
		if candidate.MaxBitrateMbps != nil && *candidate.MaxBitrateMbps < 1 {
			return fmt.Errorf("speedtest candidate max bitrate is invalid")
		}
	}
	return nil
}

func (runtime *Runtime) runSpeedtestCommand(ctx context.Context, command protocol.AgentCommand) (map[string]any, error) {
	payload, err := parseSpeedtestPayload(command.Payload)
	if err != nil {
		return nil, err
	}
	timeout := time.Duration(payload.TotalTimeoutMs) * time.Millisecond
	if remaining := time.Duration(command.Deadline-runtime.nowMillis()) * time.Millisecond; remaining > 0 && remaining < timeout {
		timeout = remaining
	}
	if timeout < time.Second {
		return nil, fmt.Errorf("speedtest deadline is too short")
	}

	runtime.speedtestMu.Lock()
	if runtime.speedtestID != "" || runtime.speedtestRun {
		runtime.speedtestMu.Unlock()
		return nil, fmt.Errorf("a speedtest is already running")
	}
	testCtx, cancel := context.WithCancelCause(ctx)
	runtime.speedtestID = payload.TestID
	runtime.speedtestStop = cancel
	runtime.speedtestRun = true
	runtime.speedtestMu.Unlock()

	timeoutCtx, timeoutCancel := context.WithTimeoutCause(testCtx, timeout, speedtest.ErrTimeout)
	defer timeoutCancel()
	defer func() {
		cancel(nil)
		runtime.speedtestMu.Lock()
		runtime.speedtestRun = false
		if runtime.speedtestID == payload.TestID {
			runtime.speedtestID = ""
			runtime.speedtestStop = nil
		}
		runtime.speedtestMu.Unlock()
	}()

	emit := func(event speedtest.Event) {
		progress := event.Progress
		if progress < 0 {
			progress = 0
		}
		if progress > 1 {
			progress = 1
		}
		message := protocol.SpeedtestProgressMessage{
			Type:                     "speedtest_progress",
			BootID:                   runtime.bootID,
			SessionID:                runtime.sessionID,
			TestID:                   payload.TestID,
			ObservedAt:               runtime.nowMillis(),
			Phase:                    event.Phase,
			Progress:                 progress,
			CurrentMbps:              event.CurrentMbps,
			LatencyMs:                event.LatencyMs,
			JitterMs:                 event.JitterMs,
			DownloadMbps:             event.DownloadMbps,
			UploadMbps:               event.UploadMbps,
			Bytes:                    event.Bytes,
			ElapsedMs:                event.ElapsedMs,
			Error:                    nil,
			ErrorCode:                optionalString(event.ErrorCode),
			ServerID:                 optionalString(event.ServerID),
			ServerName:               optionalString(event.ServerName),
			ServerHost:               optionalString(event.ServerHost),
			ResolvedIP:               optionalString(event.ResolvedIP),
			Transport:                optionalString(event.Transport),
			CurrentPort:              optionalInt(event.CurrentPort),
			DownloadPort:             optionalInt(event.DownloadPort),
			UploadPort:               optionalInt(event.UploadPort),
			EffectiveStreams:         optionalInt(event.EffectiveStreams),
			ActualDownloadDurationMs: optionalInt64(event.ActualDownloadDurationMs),
			ActualUploadDurationMs:   optionalInt64(event.ActualUploadDurationMs),
			Attempt:                  optionalInt(event.Attempt),
			MaxAttempts:              optionalInt(event.MaxAttempts),
			Endpoint:                 optionalString(event.Endpoint),
			SelectionMs:              optionalInt64(event.SelectionMs),
			Attempts:                 convertAttempts(event.Attempts),
			ServerFallbacks:          convertFallbacks(event.ServerFallbacks),
		}
		runtime.sendRaw(message)
	}

	var result speedtest.Result
	if payload.Mode == "iperf3" {
		candidates := make([]speedtest.Candidate, 0, len(payload.Candidates))
		for _, candidate := range payload.Candidates {
			candidates = append(candidates, speedtest.Candidate{
				ServerID:        candidate.ServerID,
				Name:            candidate.Name,
				Host:            candidate.Host,
				Transport:       candidate.Transport,
				Ports:           candidate.Ports,
				MaxDurationSecs: candidate.MaxDurationSeconds,
				MaxStreams:      candidate.MaxStreams,
				MaxBitrateMbps:  candidate.MaxBitrateMbps,
				Directions:      candidate.Directions,
			})
		}
		result = speedtest.RunExternal(timeoutCtx, speedtest.ExternalOptions{
			Binary:              runtime.iperf3Path,
			Candidates:          candidates,
			LastSuccessfulPorts: payload.LastSuccessfulPorts,
			Transport:           payload.Transport,
			Direction:           payload.Direction,
			DownloadDuration:    time.Duration(payload.DownloadDurationSecs) * time.Second,
			UploadDuration:      time.Duration(payload.UploadDurationSecs) * time.Second,
			Warmup:              time.Duration(payload.WarmupSeconds) * time.Second,
			Streams:             payload.Streams,
			ReportingInterval:   time.Duration(payload.ReportingIntervalMs) * time.Millisecond,
			IPVersion:           payload.IPVersion,
			InterfaceName:       payload.InterfaceName,
			ConnectionTimeout:   time.Duration(payload.ConnectionTimeoutMs) * time.Millisecond,
			LatencyProbes:       payload.LatencyProbes,
			PortStrategy:        payload.PortStrategy,
			Retry: speedtest.RetryPolicy{
				OnBusy:          payload.Retry.OnBusy,
				OnRefused:       payload.Retry.OnRefused,
				OnTimeout:       payload.Retry.OnTimeout,
				MaxPortAttempts: payload.Retry.MaxPortAttempts,
				MinDelayMs:      payload.Retry.MinDelayMs,
				MaxDelayMs:      payload.Retry.MaxDelayMs,
				Strategy:        payload.PortStrategy,
			},
			ServerFallbackEnabled: payload.ServerFallbackEnabled,
			MaxServers:            payload.MaxServersAttempted,
			SelectionDeadline:     time.Duration(payload.SelectionDeadlineMs) * time.Millisecond,
			MaxTestBytes:          payload.MaxTestBytes,
			MaxBitrateMbps:        payload.MaxAggregateBitrate,
			AllowPrivateTargets:   payload.AllowPrivateTargets,
			TrustedPrivateCidrs:   payload.TrustedPrivateCidrs,
		}, emit)
	} else {
		result = speedtest.Run(timeoutCtx, speedtest.Options{
			LatencyURL:       payload.LatencyURL,
			DownloadURL:      payload.DownloadURL,
			UploadURL:        payload.UploadURL,
			LatencyProbes:    payload.LatencyProbes,
			DownloadDuration: time.Duration(payload.DownloadDurationMs) * time.Millisecond,
			UploadDuration:   time.Duration(payload.UploadDurationMs) * time.Millisecond,
			MaxDownloadBytes: payload.MaxDownloadBytes,
			MaxUploadBytes:   payload.MaxUploadBytes,
			InsecureTLS:      runtime.cfg.Load().AllowInsecureTLS,
		}, emit)
	}
	var errorPointer *string
	if result.Error != "" {
		value := shared.TruncateBytes(result.Error, 500)
		errorPointer = &value
	}
	terminal := protocol.SpeedtestProgressMessage{
		Type:                     "speedtest_progress",
		BootID:                   runtime.bootID,
		SessionID:                runtime.sessionID,
		TestID:                   payload.TestID,
		ObservedAt:               runtime.nowMillis(),
		Phase:                    result.Status,
		Progress:                 1,
		CurrentMbps:              nil,
		LatencyMs:                result.LatencyMs,
		JitterMs:                 result.JitterMs,
		DownloadMbps:             result.DownloadMbps,
		UploadMbps:               result.UploadMbps,
		Bytes:                    result.Bytes,
		ElapsedMs:                result.Elapsed.Milliseconds(),
		Error:                    errorPointer,
		ErrorCode:                optionalString(result.ErrorCode),
		ServerID:                 optionalString(result.ServerID),
		ServerName:               optionalString(result.ServerName),
		ServerHost:               optionalString(result.ServerHost),
		ResolvedIP:               optionalString(result.ResolvedIP),
		Transport:                optionalString(result.Transport),
		DownloadPort:             optionalInt(result.DownloadPort),
		UploadPort:               optionalInt(result.UploadPort),
		EffectiveStreams:         optionalInt(result.EffectiveStreams),
		ActualDownloadDurationMs: optionalInt64(result.ActualDownloadDurationMs),
		ActualUploadDurationMs:   optionalInt64(result.ActualUploadDurationMs),
		SelectionMs:              optionalInt64(result.SelectionMs),
		Attempts:                 convertAttempts(result.Attempts),
		ServerFallbacks:          convertFallbacks(result.ServerFallbacks),
	}
	runtime.sendRaw(terminal)

	summary := map[string]any{
		"testId":                   payload.TestID,
		"mode":                     payload.Mode,
		"status":                   result.Status,
		"latencyMs":                result.LatencyMs,
		"jitterMs":                 result.JitterMs,
		"downloadMbps":             result.DownloadMbps,
		"uploadMbps":               result.UploadMbps,
		"bytes":                    result.Bytes,
		"elapsedMs":                result.Elapsed.Milliseconds(),
		"target":                   payload.Target,
		"targetHost":               payload.TargetHost,
		"targetPort":               payload.TargetPort,
		"durationSeconds":          payload.DurationSeconds,
		"errorCode":                result.ErrorCode,
		"serverId":                 result.ServerID,
		"serverName":               result.ServerName,
		"serverHost":               result.ServerHost,
		"resolvedIp":               result.ResolvedIP,
		"transport":                result.Transport,
		"downloadPort":             result.DownloadPort,
		"uploadPort":               result.UploadPort,
		"effectiveStreams":         result.EffectiveStreams,
		"actualDownloadDurationMs": result.ActualDownloadDurationMs,
		"actualUploadDurationMs":   result.ActualUploadDurationMs,
		"selectionMs":              result.SelectionMs,
		"attempts":                 convertAttempts(result.Attempts),
		"serverFallbacks":          convertFallbacks(result.ServerFallbacks),
	}
	if result.Status != speedtest.StatusComplete {
		message := result.Error
		if message == "" {
			message = "Speedtest did not complete"
		}
		return summary, fmt.Errorf("%s", message)
	}
	if result.Error != "" {
		summary["warning"] = result.Error
	}
	return summary, nil
}

type speedtestProbePayload struct {
	ServerID  string `json:"serverId"`
	Host      string `json:"host"`
	Ports     []int  `json:"ports"`
	TimeoutMs int64  `json:"timeoutMs"`
}

func (runtime *Runtime) runSpeedtestProbeCommand(ctx context.Context, command protocol.AgentCommand) (map[string]any, error) {
	var payload speedtestProbePayload
	encoded, err := json.Marshal(command.Payload)
	if err != nil {
		return nil, fmt.Errorf("invalid speedtest probe payload: %w", err)
	}
	decoder := json.NewDecoder(strings.NewReader(string(encoded)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&payload); err != nil {
		return nil, fmt.Errorf("invalid speedtest probe payload: %w", err)
	}
	if payload.ServerID == "" || len(payload.ServerID) > 128 {
		return nil, fmt.Errorf("speedtest probe server id is invalid")
	}
	if len(payload.Ports) == 0 || len(payload.Ports) > 10 {
		return nil, fmt.Errorf("speedtest probe ports are invalid")
	}
	for _, port := range payload.Ports {
		if !speedtest.ValidPort(port) {
			return nil, fmt.Errorf("speedtest probe port is invalid")
		}
	}
	if err := speedtest.ValidateTarget(payload.Host, payload.Ports[0]); err != nil {
		return nil, err
	}
	timeout := time.Duration(payload.TimeoutMs) * time.Millisecond
	if timeout <= 0 || timeout > 30*time.Second {
		timeout = 5 * time.Second
	}
	results := make([]map[string]any, 0, len(payload.Ports))
	for _, port := range payload.Ports {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		begin := time.Now()
		connection, dialErr := speedtestProbeDial(ctx, net.JoinHostPort(payload.Host, strconv.Itoa(port)), timeout)
		latencyMs := float64(time.Since(begin)) / float64(time.Millisecond)
		if dialErr == nil {
			_ = connection.Close()
			results = append(results, map[string]any{
				"port":      port,
				"connected": true,
				"latencyMs": latencyMs,
			})
			continue
		}
		code := speedtest.CodeUnknownError
		if failure := speedtest.ClassifyConnectionError(dialErr); failure != nil {
			code = failure.Code
		}
		results = append(results, map[string]any{
			"port":      port,
			"connected": false,
			"latencyMs": nil,
			"code":      code,
			"error":     shared.TruncateBytes(dialErr.Error(), 320),
		})
	}
	return map[string]any{
		"serverId": payload.ServerID,
		"host":     payload.Host,
		"results":  results,
	}, nil
}

func convertAttempts(attempts []speedtest.Attempt) []protocol.SpeedtestAttempt {
	if len(attempts) == 0 {
		return nil
	}
	result := make([]protocol.SpeedtestAttempt, 0, len(attempts))
	for _, attempt := range attempts {
		result = append(result, protocol.SpeedtestAttempt{
			ServerID:   attempt.ServerID,
			ServerName: attempt.ServerName,
			Host:       attempt.Host,
			Port:       attempt.Port,
			Phase:      attempt.Phase,
			Reason:     attempt.Reason,
			Code:       optionalString(attempt.Code),
			At:         attempt.At,
			Connected:  attempt.Connected,
		})
	}
	return result
}

func convertFallbacks(fallbacks []speedtest.FallbackEvent) []protocol.SpeedtestFallback {
	if len(fallbacks) == 0 {
		return nil
	}
	result := make([]protocol.SpeedtestFallback, 0, len(fallbacks))
	for _, fallback := range fallbacks {
		result = append(result, protocol.SpeedtestFallback{
			FromServerID:   fallback.FromServerID,
			FromServerName: fallback.FromServerName,
			ToServerID:     fallback.ToServerID,
			ToServerName:   fallback.ToServerName,
			Reason:         fallback.Reason,
			At:             fallback.At,
		})
	}
	return result
}

func optionalString(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func optionalInt(value int) *int {
	if value <= 0 {
		return nil
	}
	return &value
}

func optionalInt64(value int64) *int64 {
	if value <= 0 {
		return nil
	}
	return &value
}

func (runtime *Runtime) cancelSpeedtest(testID string) bool {
	runtime.speedtestMu.Lock()
	matched := runtime.speedtestID == testID && runtime.speedtestStop != nil
	cancel := runtime.speedtestStop
	if matched {
		runtime.speedtestID = ""
		runtime.speedtestStop = nil
	}
	runtime.speedtestMu.Unlock()
	if !matched || cancel == nil {
		return false
	}
	cancel(speedtest.ErrCanceled)
	return true
}
