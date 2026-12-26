// Package latency implements the TCP, ICMP and Tailscale probes requested by
// the server's latency plan.
package latency

import (
	"context"
	"errors"
	"math"
	"net"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

const (
	icmpProbeAttempts  = 3
	icmpAttemptTimeout = time.Second
	maxProbeErrorBytes = 200
)

var (
	icmpTimePattern = regexp.MustCompile(`(?i)\btime[=<]([\d.]+)\s*ms`)
	lossPattern     = regexp.MustCompile(`(?i)([\d.]+)%\s*packet loss`)
	tsTimePattern   = regexp.MustCompile(`(?i)\bin\s+([\d.]+)\s*ms`)
	viaPattern      = regexp.MustCompile(`(?i)\bvia\s+(\S+)`)
)

// CommandRunner runs a resolved executable without a shell and returns its
// combined stdout and stderr. Nil uses the platform default runner, which
// hides console windows on Windows and tears down the process tree on
// cancellation or timeout.
type CommandRunner func(ctx context.Context, path string, args ...string) ([]byte, error)

// ICMPOutcome is the result of one ICMP probe batch.
type ICMPOutcome struct {
	Samples       []float64
	PacketLossPct *float64
	// Error describes why no sample was received. It is ignored when Samples
	// is non-empty, matching the existing partial-success semantics.
	Error string
	// Unsupported marks a missing platform probe capability. When set the
	// measurement reports an explicit unsupported error and no packet loss.
	Unsupported bool
}

// ICMPProbeFunc performs one ICMP probe batch. It is injectable so Windows
// native ICMP handling can be exercised with fixture providers.
type ICMPProbeFunc func(ctx context.Context, address string) ICMPOutcome

// Prober performs latency measurements without blocking the agent's WebSocket
// or heartbeat goroutines.
type Prober struct {
	Now      func() time.Time
	LookPath func(string) (string, error)
	// RunCommand overrides child-process execution for CLI-backed probes.
	RunCommand CommandRunner
	// ICMP overrides the platform ICMP probe implementation.
	ICMP ICMPProbeFunc
	// DialContext overrides TCP dialing in tests.
	DialContext func(ctx context.Context, network, address string) (net.Conn, error)
}

// New creates a prober using the host clock and platform executable discovery.
func New() *Prober {
	return &Prober{Now: time.Now, LookPath: defaultLookPath()}
}

func (prober *Prober) nowMillis() int64 {
	if prober.Now == nil {
		return time.Now().UnixMilli()
	}
	return prober.Now().UnixMilli()
}

func (prober *Prober) lookPath(name string) (string, error) {
	if prober.LookPath == nil {
		return defaultLookPath()(name)
	}
	return prober.LookPath(name)
}

func (prober *Prober) runCommand(ctx context.Context, path string, args ...string) ([]byte, error) {
	if prober.RunCommand != nil {
		return prober.RunCommand(ctx, path, args...)
	}
	return runPlatformCommand(ctx, path, args...)
}

func (prober *Prober) probeICMP(ctx context.Context, address string) ICMPOutcome {
	if prober.ICMP != nil {
		return prober.ICMP(ctx, address)
	}
	return prober.platformICMPProbe(ctx, address)
}

func baseMeasurement(target protocol.LatencyPlanTarget, observedAt int64) protocol.LatencyMeasurement {
	return protocol.LatencyMeasurement{
		TargetMachineID: target.TargetMachineID,
		Transport:       target.Transport,
		Method:          target.Method,
		Address:         target.Address,
		ObservedAt:      observedAt,
		ProbeCount:      3,
		SuccessCount:    0,
		Reachable:       false,
	}
}

// Measure runs one target's probe and always returns a report, including
// explicit errors for unsupported or unavailable probe methods.
func (prober *Prober) Measure(ctx context.Context, target protocol.LatencyPlanTarget) protocol.LatencyMeasurement {
	base := baseMeasurement(target, prober.nowMillis())
	switch target.Method {
	case "tcp":
		if target.Port == nil {
			base.Error = shared.Ptr("unsupported: TCP port is not configured")
			return base
		}
		return prober.measureTCP(ctx, target, base)
	case "icmp":
		return prober.measureICMP(ctx, target, base)
	case "tailscale":
		return prober.measureTailscale(ctx, target, base)
	default:
		base.Error = shared.Ptr("unsupported: unknown latency method")
		return base
	}
}

func (prober *Prober) measureTCP(ctx context.Context, target protocol.LatencyPlanTarget, base protocol.LatencyMeasurement) protocol.LatencyMeasurement {
	address := net.JoinHostPort(target.Address, strconv.Itoa(*target.Port))
	samples := make([]float64, 0, 3)
	for attempt := 0; attempt < 3; attempt++ {
		start := time.Now()
		var connection net.Conn
		var err error
		if prober.DialContext != nil {
			connection, err = prober.DialContext(ctx, "tcp", address)
		} else {
			dialer := net.Dialer{Timeout: 2 * time.Second}
			connection, err = dialer.DialContext(ctx, "tcp", address)
		}
		if err != nil {
			continue
		}
		samples = append(samples, float64(time.Since(start))/float64(time.Millisecond))
		_ = connection.Close()
	}
	base.ObservedAt = prober.nowMillis()
	base.MinRTTMs = minOf(samples)
	base.AvgRTTMs = averageOf(samples)
	base.MaxRTTMs = maxOf(samples)
	base.JitterMs = JitterOf(samples)
	loss := (float64(3-len(samples)) / 3) * 100
	base.PacketLossPct = &loss
	base.SuccessCount = len(samples)
	base.Reachable = len(samples) > 0
	if len(samples) == 0 {
		base.Error = shared.Ptr("TCP connection failed")
	}
	return base
}

func (prober *Prober) measureICMP(ctx context.Context, target protocol.LatencyPlanTarget, base protocol.LatencyMeasurement) protocol.LatencyMeasurement {
	if !validCommandTarget(target.Address) {
		base.Error = shared.Ptr("invalid ICMP target address")
		return base
	}
	probeCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	outcome := prober.probeICMP(probeCtx, target.Address)
	if outcome.Unsupported {
		errorText := strings.TrimSpace(outcome.Error)
		if errorText == "" {
			errorText = "unsupported: ICMP probe is unavailable"
		}
		base.Error = shared.Ptr(truncateProbeError(errorText))
		return base
	}
	samples := outcome.Samples
	loss := 100.0
	if outcome.PacketLossPct != nil {
		loss = *outcome.PacketLossPct
	} else if len(samples) > 0 {
		loss = (float64(icmpProbeAttempts-len(samples)) / icmpProbeAttempts) * 100
	}
	if loss < 0 {
		loss = 0
	}
	if loss > 100 {
		loss = 100
	}
	base.ObservedAt = prober.nowMillis()
	base.MinRTTMs = minOf(samples)
	base.AvgRTTMs = averageOf(samples)
	base.MaxRTTMs = maxOf(samples)
	base.JitterMs = JitterOf(samples)
	base.PacketLossPct = &loss
	base.SuccessCount = len(samples)
	base.Reachable = len(samples) > 0
	if len(samples) == 0 {
		errorText := strings.TrimSpace(outcome.Error)
		if errorText == "" {
			errorText = "ICMP probe failed"
		}
		errorText = truncateProbeError(errorText)
		base.Error = &errorText
	}
	return base
}

// icmpOutcomeFromPingOutput preserves the Unix ping output parsing behavior.
func icmpOutcomeFromPingOutput(text string) ICMPOutcome {
	samples := parseICMPTimes(text)
	loss := 100.0
	if match := lossPattern.FindStringSubmatch(text); match != nil {
		if parsed, err := strconv.ParseFloat(match[1], 64); err == nil {
			loss = parsed
		}
	} else if len(samples) > 0 {
		loss = 0
	}
	if loss < 0 {
		loss = 0
	}
	if loss > 100 {
		loss = 100
	}
	outcome := ICMPOutcome{Samples: samples, PacketLossPct: &loss}
	if len(samples) == 0 {
		errorText := strings.TrimSpace(text)
		if errorText == "" {
			errorText = "ICMP probe failed"
		}
		outcome.Error = truncateProbeError(errorText)
	}
	return outcome
}

// runICMPAttempts runs up to three echo attempts with a bounded per-attempt
// timeout and aggregates the samples into the latency measurement fields.
func runICMPAttempts(ctx context.Context, send func(ctx context.Context, timeout time.Duration) (float64, error)) ICMPOutcome {
	samples := make([]float64, 0, icmpProbeAttempts)
	var lastErr error
	for attempt := 0; attempt < icmpProbeAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			lastErr = icmpContextError(err)
			break
		}
		timeout := icmpAttemptTimeout
		if deadline, ok := ctx.Deadline(); ok {
			remaining := time.Until(deadline)
			if remaining <= 0 {
				lastErr = icmpContextError(context.DeadlineExceeded)
				break
			}
			if remaining < timeout {
				timeout = remaining
			}
		}
		rtt, err := send(ctx, timeout)
		if err != nil {
			if ctx.Err() != nil {
				lastErr = icmpContextError(ctx.Err())
				break
			}
			lastErr = err
			continue
		}
		if rtt < 0 {
			rtt = 0
		}
		samples = append(samples, rtt)
	}
	loss := (float64(icmpProbeAttempts-len(samples)) / icmpProbeAttempts) * 100
	outcome := ICMPOutcome{Samples: samples, PacketLossPct: &loss}
	if len(samples) == 0 {
		errorText := "ICMP probe failed"
		if lastErr != nil && strings.TrimSpace(lastErr.Error()) != "" {
			errorText = lastErr.Error()
		}
		outcome.Error = truncateProbeError(errorText)
	}
	return outcome
}

func icmpContextError(err error) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return errors.New("ICMP probe timed out")
	}
	if errors.Is(err, context.Canceled) {
		return errors.New("ICMP probe cancelled")
	}
	if err != nil {
		return err
	}
	return errors.New("ICMP probe failed")
}

func (prober *Prober) measureTailscale(ctx context.Context, target protocol.LatencyPlanTarget, base protocol.LatencyMeasurement) protocol.LatencyMeasurement {
	if !validCommandTarget(target.Address) {
		base.Error = shared.Ptr("invalid Tailscale target address")
		return base
	}
	tailscale, err := prober.discoverTailscale()
	if err != nil {
		base.Error = shared.Ptr(truncateProbeError(err.Error()))
		return base
	}
	commandCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	output, _ := prober.runCommand(commandCtx, tailscale, "ping", "--c", "3", target.Address)
	text := string(output)
	samples := parseTailscaleTimes(text)
	direct, relayed := tailscalePath(text)
	loss := (float64(3-len(samples)) / 3) * 100
	base.ObservedAt = prober.nowMillis()
	base.MinRTTMs = minOf(samples)
	base.AvgRTTMs = averageOf(samples)
	base.MaxRTTMs = maxOf(samples)
	base.JitterMs = JitterOf(samples)
	base.PacketLossPct = &loss
	base.SuccessCount = len(samples)
	base.Reachable = len(samples) > 0
	if len(samples) > 0 {
		base.DirectConnection = &direct
		base.Relayed = &relayed
	}
	if len(samples) == 0 {
		errorText := strings.TrimSpace(text)
		if errorText == "" {
			errorText = "Tailscale probe failed"
		}
		errorText = truncateProbeError(errorText)
		base.Error = &errorText
	}
	return base
}

func validCommandTarget(address string) bool {
	if address == "" || strings.HasPrefix(address, "-") {
		return false
	}
	return !strings.ContainsAny(address, "\x00\r\n")
}

func truncateProbeError(text string) string {
	text = strings.TrimSpace(text)
	if len(text) <= maxProbeErrorBytes {
		return text
	}
	cut := maxProbeErrorBytes
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}

func parseICMPTimes(output string) []float64 {
	samples := make([]float64, 0, 3)
	for _, match := range icmpTimePattern.FindAllStringSubmatch(output, -1) {
		if value, err := strconv.ParseFloat(match[1], 64); err == nil {
			samples = append(samples, value)
		}
	}
	return samples
}

func parseTailscaleTimes(output string) []float64 {
	samples := make([]float64, 0, 3)
	for _, match := range tsTimePattern.FindAllStringSubmatch(output, -1) {
		if value, err := strconv.ParseFloat(match[1], 64); err == nil {
			samples = append(samples, value)
		}
	}
	return samples
}

func tailscalePath(output string) (direct, relayed bool) {
	for _, match := range viaPattern.FindAllStringSubmatch(output, -1) {
		if strings.HasPrefix(strings.ToUpper(match[1]), "DERP") {
			relayed = true
		} else {
			direct = true
		}
	}
	return direct, relayed
}

// JitterOf is the mean absolute difference between consecutive samples.
func JitterOf(samples []float64) *float64 {
	if len(samples) < 2 {
		return nil
	}
	var total float64
	for index := 1; index < len(samples); index++ {
		total += math.Abs(samples[index] - samples[index-1])
	}
	value := total / float64(len(samples)-1)
	return &value
}

func minOf(samples []float64) *float64 {
	if len(samples) == 0 {
		return nil
	}
	value := samples[0]
	for _, sample := range samples[1:] {
		if sample < value {
			value = sample
		}
	}
	return &value
}

func maxOf(samples []float64) *float64 {
	if len(samples) == 0 {
		return nil
	}
	value := samples[0]
	for _, sample := range samples[1:] {
		if sample > value {
			value = sample
		}
	}
	return &value
}

func averageOf(samples []float64) *float64 {
	if len(samples) == 0 {
		return nil
	}
	var total float64
	for _, sample := range samples {
		total += sample
	}
	value := total / float64(len(samples))
	return &value
}
