package speedtest

import (
	"context"
	"fmt"
	"math/rand"
	"net"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	TransportTCP = "tcp"
	TransportUDP = "udp"

	DirectionBoth     = "both"
	DirectionDownload = "download"
	DirectionUpload   = "upload"

	StatusSelecting = "selecting"
)

// Candidate is one backend-approved external iperf3 server.
type Candidate struct {
	ServerID        string
	Name            string
	Host            string
	Transport       string
	Ports           []int
	MaxDurationSecs *int
	MaxStreams      *int
	MaxBitrateMbps  *int
	Directions      []string
}

// RetryPolicy controls bounded port retries and jittered delays.
type RetryPolicy struct {
	OnBusy          bool
	OnRefused       bool
	OnTimeout       bool
	MaxPortAttempts int
	MinDelayMs      int
	MaxDelayMs      int
	Strategy        string
}

// Attempt is one observable port attempt shown in the dashboard log.
type Attempt struct {
	ServerID   string `json:"serverId"`
	ServerName string `json:"serverName"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Phase      string `json:"phase"`
	Reason     string `json:"reason"`
	Code       string `json:"code"`
	At         int64  `json:"at"`
	Connected  bool   `json:"connected"`
}

// FallbackEvent is a server-level switch.
type FallbackEvent struct {
	FromServerID   string `json:"fromServerId"`
	FromServerName string `json:"fromServerName"`
	ToServerID     string `json:"toServerId"`
	ToServerName   string `json:"toServerName"`
	Reason         string `json:"reason"`
	At             int64  `json:"at"`
}

// ExternalOptions describes a complete selection/fallback run. The backend
// validates all values; the agent validates them again before exec.
type ExternalOptions struct {
	Binary                string
	Candidates            []Candidate
	LastSuccessfulPorts   map[string]int
	Transport             string
	Direction             string
	DownloadDuration      time.Duration
	UploadDuration        time.Duration
	Warmup                time.Duration
	Streams               int
	ReportingInterval     time.Duration
	IPVersion             string
	InterfaceName         string
	ConnectionTimeout     time.Duration
	LatencyProbes         int
	PortStrategy          string
	Retry                 RetryPolicy
	ServerFallbackEnabled bool
	MaxServers            int
	SelectionDeadline     time.Duration
	MaxTestBytes          int64
	MaxBitrateMbps        *int
	AllowPrivateTargets   bool
	TrustedPrivateCidrs   []string
}

type resolvedCandidate struct {
	candidate   Candidate
	address     string
	bindAddress string
	streams     int
}

// RunExternal selects a server and port locally, retries busy/refused/timed-out
// ports, falls back to another server when allowed, and then measures download
// and upload. It never runs two attempts simultaneously.
func RunExternal(ctx context.Context, options ExternalOptions, emit Emitter) Result {
	started := time.Now()
	lockedEmit := lockedEmitter(started, emit)
	result := Result{
		Status:          StatusFailed,
		Transport:       options.Transport,
		Attempts:        []Attempt{},
		ServerFallbacks: []FallbackEvent{},
	}
	if result.Transport == "" {
		result.Transport = TransportTCP
	}
	fail := func(failure *Iperf3Failure) Result {
		if failure == nil {
			failure = newFailure(CodeUnknownError, "speedtest failed")
		}
		result.Status = statusFromFailure(ctx, failure)
		result.ErrorCode = failure.Code
		result.Error = truncateError(failure.Detail)
		result.Elapsed = time.Since(started)
		return result
	}

	if failure := validateExternalOptions(&options); failure != nil {
		return fail(failure)
	}
	binary, failure := resolveIperf3Binary(options.Binary)
	if failure != nil {
		return fail(failure)
	}
	options.Binary = binary
	if options.SelectionDeadline <= 0 {
		options.SelectionDeadline = 45 * time.Second
	}
	if options.MaxServers <= 0 {
		options.MaxServers = 1
	}
	if options.MaxServers > len(options.Candidates) {
		options.MaxServers = len(options.Candidates)
	}
	selectionCtx, selectionCancel := context.WithTimeout(ctx, options.SelectionDeadline)
	defer selectionCancel()

	emitSelecting := func(current *resolvedCandidate, port int, attemptsCount int) {
		event := Event{
			Phase:           StatusSelecting,
			Progress:        0.01,
			Bytes:           result.Bytes,
			Attempts:        append([]Attempt(nil), result.Attempts...),
			ServerFallbacks: append([]FallbackEvent(nil), result.ServerFallbacks...),
			CurrentPort:     port,
			Attempt:         attemptsCount,
			MaxAttempts:     options.Retry.MaxPortAttempts,
			Transport:       result.Transport,
		}
		if current != nil {
			event.ServerID = current.candidate.ServerID
			event.ServerName = current.candidate.Name
			event.ServerHost = current.candidate.Host
			event.ResolvedIP = current.address
			event.Endpoint = net.JoinHostPort(current.candidate.Host, strconv.Itoa(port))
			event.EffectiveStreams = current.streams
		}
		lockedEmit(event)
	}

	var selected *resolvedCandidate
	var selectedPort int
	var lastFailure *Iperf3Failure
	var latencyEndpoint string
	attemptsOnServer := 0

	for candidateIndex := range options.Candidates {
		if candidateIndex >= options.MaxServers {
			break
		}
		if candidateIndex > 0 && !options.ServerFallbackEnabled {
			break
		}
		candidate := options.Candidates[candidateIndex]
		resolved, failure := resolveCandidate(candidate, options)
		if failure != nil {
			lastFailure = failure
			if candidateIndex+1 >= len(options.Candidates) || !options.ServerFallbackEnabled {
				break
			}
			appendServerFallback(&result, candidate, options.Candidates[candidateIndex+1], failure.Code)
			lockedEmit(Event{
				Phase:           StatusSelecting,
				Progress:        0.01,
				Attempts:        append([]Attempt(nil), result.Attempts...),
				ServerFallbacks: append([]FallbackEvent(nil), result.ServerFallbacks...),
				Transport:       result.Transport,
			})
			continue
		}
		if latencyEndpoint == "" {
			if latency, jitter, probeFailure := measureLatency(
				ctx,
				resolved.address,
				firstPort(candidate, options),
				normalizeProbes(options.LatencyProbes),
				options.ConnectionTimeout,
				lockedEmit,
			); probeFailure == nil {
				result.LatencyMs = latency
				result.JitterMs = jitter
				latencyEndpoint = net.JoinHostPort(resolved.address, strconv.Itoa(firstPort(candidate, options)))
			}
		}
		ports := orderPorts(candidate, options.PortStrategy, options.LastSuccessfulPorts[candidate.ServerID])
		attemptsOnServer = 0
		for _, port := range ports {
			if attemptsOnServer >= options.Retry.MaxPortAttempts {
				break
			}
			if selectionCtx.Err() != nil || ctx.Err() != nil {
				break
			}
			attemptsOnServer++
			emitSelecting(&resolved, port, attemptsOnServer)
			preflight := tcpProbe(selectionCtx, resolved.address, port, options.ConnectionTimeout)
			if preflight != nil {
				result.Attempts = append(result.Attempts, attemptFor(resolved, port, "selecting", preflight, false))
				lastFailure = preflight
				lockedEmit(Event{
					Phase:           StatusSelecting,
					Progress:        0.01,
					Attempts:        append([]Attempt(nil), result.Attempts...),
					ServerFallbacks: append([]FallbackEvent(nil), result.ServerFallbacks...),
					CurrentPort:     port,
					Attempt:         attemptsOnServer,
					MaxAttempts:     options.Retry.MaxPortAttempts,
					Transport:       result.Transport,
					ErrorCode:       preflight.Code,
					Endpoint:        net.JoinHostPort(resolved.candidate.Host, strconv.Itoa(port)),
				})
				if !preflight.RetryableOnPort(options.Retry) {
					if preflight.RetryableOnServer(options.Retry) && options.ServerFallbackEnabled {
						break
					}
					return finishExternal(ctx, &result, &resolved, started, startFailure(lastFailure))
				}
				if !waitRetry(selectionCtx, options.Retry) {
					break
				}
				continue
			}

			includeDownload := options.Direction != DirectionUpload
			includeUpload := options.Direction != DirectionDownload
			if includeDownload {
				// The selection deadline bounds retries/preflight; once a
				// measured transfer starts it must get its own transfer
				// budget instead of being cut off by the selection deadline.
				phaseResult, phaseFailure := runPhaseForAttempt(
					ctx,
					options,
					resolved,
					port,
					"download",
					true,
					result.Bytes,
					result.Attempts,
					result.ServerFallbacks,
					lockedEmit,
				)
				if phaseFailure == nil {
					result.Attempts = append(result.Attempts, attemptFor(resolved, port, "download", nil, true))
					selected = &resolved
					selectedPort = port
					result.SelectionMs = time.Since(started).Milliseconds()
					result.ServerID = resolved.candidate.ServerID
					result.ServerName = resolved.candidate.Name
					result.ServerHost = resolved.candidate.Host
					result.ResolvedIP = resolved.address
					result.DownloadPort = port
					result.DownloadMbps = ptrFloat(phaseResult.Mbps)
					result.DownloadBytes = phaseResult.Bytes
					result.ActualDownloadDurationMs = phaseResult.Elapsed.Milliseconds()
					result.Bytes += phaseResult.Bytes
					result.EffectiveStreams = resolved.streams
					if includeUpload {
						// Continue below with upload on the same server.
					}
					break
				}
				result.Attempts = append(result.Attempts, attemptFor(resolved, port, "download", phaseFailure, false))
				lastFailure = phaseFailure
				if phaseFailure.Bytes > 0 {
					result.DownloadBytes = phaseFailure.Bytes
					result.Bytes += phaseFailure.Bytes
				}
				emitSelecting(&resolved, port, attemptsOnServer)
				if phaseFailure.Traffic || !phaseFailure.RetryableOnPort(options.Retry) {
					if phaseFailure.RetryableOnServer(options.Retry) && options.ServerFallbackEnabled {
						break
					}
					return finishExternal(ctx, &result, &resolved, started, startFailure(lastFailure))
				}
				if !waitRetry(selectionCtx, options.Retry) {
					break
				}
				continue
			}

			// Upload-only selection: the upload measurement is the negotiation.
			phaseResult, phaseFailure := runPhaseForAttempt(
				ctx,
				options,
				resolved,
				port,
				"upload",
				false,
				result.Bytes,
				result.Attempts,
				result.ServerFallbacks,
				lockedEmit,
			)
			if phaseFailure == nil {
				result.Attempts = append(result.Attempts, attemptFor(resolved, port, "upload", nil, true))
				selected = &resolved
				selectedPort = port
				result.SelectionMs = time.Since(started).Milliseconds()
				result.ServerID = resolved.candidate.ServerID
				result.ServerName = resolved.candidate.Name
				result.ServerHost = resolved.candidate.Host
				result.ResolvedIP = resolved.address
				result.UploadPort = port
				result.UploadMbps = ptrFloat(phaseResult.Mbps)
				result.UploadBytes = phaseResult.Bytes
				result.ActualUploadDurationMs = phaseResult.Elapsed.Milliseconds()
				result.Bytes += phaseResult.Bytes
				result.EffectiveStreams = resolved.streams
				result.Status = StatusComplete
				return finishExternal(ctx, &result, &resolved, started, nil)
			}
			result.Attempts = append(result.Attempts, attemptFor(resolved, port, "upload", phaseFailure, false))
			lastFailure = phaseFailure
			if phaseFailure.Bytes > 0 {
				result.UploadBytes = phaseFailure.Bytes
				result.Bytes += phaseFailure.Bytes
			}
			emitSelecting(&resolved, port, attemptsOnServer)
			if phaseFailure.Traffic || !phaseFailure.RetryableOnPort(options.Retry) {
				if phaseFailure.RetryableOnServer(options.Retry) && options.ServerFallbackEnabled {
					break
				}
				return finishExternal(ctx, &result, &resolved, started, startFailure(lastFailure))
			}
			if !waitRetry(selectionCtx, options.Retry) {
				break
			}
		}
		if selected != nil {
			break
		}
		if lastFailure != nil && !lastFailure.RetryableOnServer(options.Retry) {
			return finishExternal(ctx, &result, &resolved, started, startFailure(lastFailure))
		}
		if candidateIndex+1 < len(options.Candidates) && options.ServerFallbackEnabled {
			appendServerFallback(&result, candidate, options.Candidates[candidateIndex+1], failureCode(lastFailure))
			lockedEmit(Event{
				Phase:           StatusSelecting,
				Progress:        0.01,
				Attempts:        append([]Attempt(nil), result.Attempts...),
				ServerFallbacks: append([]FallbackEvent(nil), result.ServerFallbacks...),
				Transport:       result.Transport,
			})
			continue
		}
		break
	}

	if selected == nil {
		if selectionCtx.Err() != nil && ctx.Err() == nil {
			lastFailure = newFailure(CodeTestTimeout, "server selection deadline exceeded")
		}
		return finishExternal(ctx, &result, nil, started, startFailure(lastFailure))
	}

	// Correct latency when selection landed on another server or port.
	selectedEndpoint := net.JoinHostPort(selected.address, strconv.Itoa(selectedPort))
	if latencyEndpoint != selectedEndpoint {
		if latency, jitter, probeFailure := measureLatency(
			ctx,
			selected.address,
			selectedPort,
			normalizeProbes(options.LatencyProbes),
			options.ConnectionTimeout,
			lockedEmit,
		); probeFailure == nil {
			result.LatencyMs = latency
			result.JitterMs = jitter
		}
	}
	result.SelectionMs = time.Since(started).Milliseconds()

	if options.Direction != DirectionDownload {
		uploadPorts := orderPorts(selected.candidate, options.PortStrategy, selectedPort)
		uploadPorts = moveFirst(uploadPorts, selectedPort)
		attempts := 0
		uploadSucceeded := false
		for _, port := range uploadPorts {
			if attempts >= options.Retry.MaxPortAttempts {
				break
			}
			if ctx.Err() != nil {
				break
			}
			attempts++
			emitSelecting(selected, port, attempts)
			phaseResult, phaseFailure := runPhaseForAttempt(
				ctx,
				options,
				*selected,
				port,
				"upload",
				false,
				result.Bytes,
				result.Attempts,
				result.ServerFallbacks,
				lockedEmit,
			)
			if phaseFailure == nil {
				result.Attempts = append(result.Attempts, attemptFor(*selected, port, "upload", nil, true))
				result.UploadPort = port
				result.UploadMbps = ptrFloat(phaseResult.Mbps)
				result.UploadBytes = phaseResult.Bytes
				result.ActualUploadDurationMs = phaseResult.Elapsed.Milliseconds()
				result.Bytes += phaseResult.Bytes
				uploadSucceeded = true
				break
			}
			result.Attempts = append(result.Attempts, attemptFor(*selected, port, "upload", phaseFailure, false))
			lastFailure = phaseFailure
			if phaseFailure.Bytes > 0 {
				result.UploadBytes = phaseFailure.Bytes
				result.Bytes += phaseFailure.Bytes
			}
			emitSelecting(selected, port, attempts)
			if phaseFailure.Traffic || !phaseFailure.RetryableOnPort(options.Retry) {
				break
			}
			if !waitRetry(ctx, options.Retry) {
				break
			}
		}
		if !uploadSucceeded {
			// Preserve the completed download result and report the upload error.
			if lastFailure == nil {
				lastFailure = newFailure(CodeUnknownError, "upload did not complete")
			}
			result.Status = statusFromFailure(ctx, lastFailure)
			result.ErrorCode = lastFailure.Code
			result.Error = truncateError(lastFailure.Detail)
			result.Elapsed = time.Since(started)
			return result
		}
	}
	result.Status = StatusComplete
	result.Elapsed = time.Since(started)
	return result
}

func validateExternalOptions(options *ExternalOptions) *Iperf3Failure {
	if options.Transport == "" {
		options.Transport = TransportTCP
	}
	if options.Transport != TransportTCP && options.Transport != TransportUDP {
		return newFailure(CodeInvalidConfiguration, "transport must be tcp or udp")
	}
	if options.Direction == "" {
		options.Direction = DirectionBoth
	}
	if options.Direction != DirectionBoth &&
		options.Direction != DirectionDownload &&
		options.Direction != DirectionUpload {
		return newFailure(CodeInvalidConfiguration, "direction must be both, download or upload")
	}
	if len(options.Candidates) == 0 {
		return newFailure(CodeInvalidConfiguration, "no speedtest server candidates were provided")
	}
	if options.DownloadDuration <= 0 && options.Direction != DirectionUpload {
		return newFailure(CodeInvalidConfiguration, "download duration must be positive")
	}
	if options.UploadDuration <= 0 && options.Direction != DirectionDownload {
		return newFailure(CodeInvalidConfiguration, "upload duration must be positive")
	}
	if options.Streams <= 0 {
		options.Streams = 1
	}
	if options.ConnectionTimeout <= 0 {
		options.ConnectionTimeout = 3 * time.Second
	}
	if options.Retry.MaxPortAttempts <= 0 {
		options.Retry.MaxPortAttempts = 1
	}
	if options.Retry.Strategy == "" {
		options.Retry.Strategy = "randomized"
	}
	if options.Retry.MinDelayMs < 0 {
		options.Retry.MinDelayMs = 0
	}
	if options.Retry.MaxDelayMs < options.Retry.MinDelayMs {
		options.Retry.MaxDelayMs = options.Retry.MinDelayMs
	}
	for index := range options.Candidates {
		candidate := &options.Candidates[index]
		if candidate.Transport == "" {
			candidate.Transport = options.Transport
		}
		if candidate.Transport != options.Transport {
			return newFailure(CodeInvalidConfiguration, "candidate transport does not match the selected transport")
		}
		if len(candidate.Ports) == 0 {
			return newFailure(CodeInvalidConfiguration, "candidate has no ports")
		}
		if err := ValidateTarget(candidate.Host, firstPort(*candidate, *options)); err != nil {
			return newFailure(CodeInvalidConfiguration, err.Error())
		}
		for _, port := range candidate.Ports {
			if !ValidPort(port) {
				return newFailure(CodeInvalidConfiguration, "candidate has an invalid port")
			}
		}
	}
	if options.Transport == TransportUDP && options.MaxBitrateMbps == nil {
		return newFailure(CodeInvalidConfiguration, "UDP requires an explicit bitrate limit")
	}
	return nil
}

func firstPort(candidate Candidate, options ExternalOptions) int {
	if len(candidate.Ports) == 0 {
		return 0
	}
	if port, ok := options.LastSuccessfulPorts[candidate.ServerID]; ok && ValidPort(port) {
		for _, candidatePort := range candidate.Ports {
			if candidatePort == port {
				return port
			}
		}
	}
	return candidate.Ports[0]
}

func resolveCandidate(candidate Candidate, options ExternalOptions) (resolvedCandidate, *Iperf3Failure) {
	resolved := resolvedCandidate{candidate: candidate, streams: options.Streams}
	if blockedTargetHostname(candidate.Host) {
		return resolved, newFailure(
			CodeInvalidConfiguration,
			fmt.Sprintf("target hostname %s is a local or metadata endpoint and is not allowed", candidate.Host),
		)
	}
	if candidate.MaxStreams != nil && resolved.streams > *candidate.MaxStreams {
		resolved.streams = *candidate.MaxStreams
	}
	if resolved.streams < 1 {
		resolved.streams = 1
	}
	addresses, failure := resolveHost(candidate.Host, options.IPVersion)
	if failure != nil {
		return resolved, failure
	}
	if len(addresses) == 0 {
		return resolved, newFailure(CodeDNSFailure, fmt.Sprintf("no addresses resolved for %s", candidate.Host))
	}
	chosen := addresses[0]
	if metadataAddress(chosen) {
		return resolved, newFailure(
			CodeInvalidConfiguration,
			fmt.Sprintf("target address %s is a cloud metadata endpoint and is never allowed", chosen),
		)
	}
	if !options.AllowPrivateTargets && reservedAddress(chosen) {
		return resolved, newFailure(
			CodeInvalidConfiguration,
			fmt.Sprintf("target address %s is private or reserved; enable trusted private targets to allow it", chosen),
		)
	}
	if options.AllowPrivateTargets && len(options.TrustedPrivateCidrs) > 0 && reservedAddress(chosen) {
		if !addressInCidrs(chosen, options.TrustedPrivateCidrs) {
			return resolved, newFailure(
				CodeInvalidConfiguration,
				fmt.Sprintf("target address %s is outside the configured trusted private ranges", chosen),
			)
		}
	}
	resolved.address = chosen
	if options.InterfaceName != "" {
		bind, bindFailure := interfaceAddress(options.InterfaceName, addressFamily(chosen))
		if bindFailure != nil {
			return resolved, bindFailure
		}
		resolved.bindAddress = bind
	}
	return resolved, nil
}

func resolveHost(host string, ipVersion string) ([]string, *Iperf3Failure) {
	parsed, err := netip.ParseAddr(host)
	if err == nil {
		if ipVersion == "4" && !parsed.Is4() {
			return nil, newFailure(CodeInvalidConfiguration, "target is not IPv4")
		}
		if ipVersion == "6" && !parsed.Is6() {
			return nil, newFailure(CodeInvalidConfiguration, "target is not IPv6")
		}
		return []string{parsed.String()}, nil
	}
	addresses, err := net.LookupIP(host)
	if err != nil {
		return nil, newFailure(CodeDNSFailure, fmt.Sprintf("unable to resolve %s: %v", host, err))
	}
	var result []string
	// Prefer IPv4 for automatic mode: it is the least surprising default.
	for _, address := range addresses {
		value := address.String()
		if ipVersion == "4" && address.To4() == nil {
			continue
		}
		if ipVersion == "6" && address.To4() != nil {
			continue
		}
		result = append(result, value)
	}
	sort.SliceStable(result, func(left, right int) bool {
		leftV4 := strings.Contains(result[left], ".")
		rightV4 := strings.Contains(result[right], ".")
		return leftV4 && !rightV4
	})
	return result, nil
}

func addressFamily(address string) int {
	parsed, err := netip.ParseAddr(address)
	if err != nil {
		return 4
	}
	if parsed.Is4() {
		return 4
	}
	return 6
}

func tcpProbe(ctx context.Context, host string, port int, timeout time.Duration) *Iperf3Failure {
	dialer := net.Dialer{Timeout: timeout}
	connection, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err == nil {
		_ = connection.Close()
		return nil
	}
	if ctx.Err() != nil {
		return contextFailure(ctx)
	}
	return ClassifyConnectionError(err)
}

func orderPorts(candidate Candidate, strategy string, lastSuccessful int) []int {
	ports := append([]int(nil), candidate.Ports...)
	switch strategy {
	case "sequential":
		return ports
	case "round-robin":
		if len(ports) == 0 {
			return ports
		}
		offset := 0
		if lastSuccessful > 0 {
			for index, port := range ports {
				if port == lastSuccessful {
					offset = index
					break
				}
			}
		}
		return append(ports[offset:], ports[:offset]...)
	case "last-successful-first":
		return moveFirst(ports, lastSuccessful)
	case "randomized":
		fallthrough
	default:
		rng := rand.New(rand.NewSource(time.Now().UnixNano() + int64(len(ports))))
		rng.Shuffle(len(ports), func(left, right int) {
			ports[left], ports[right] = ports[right], ports[left]
		})
		return ports
	}
}

func moveFirst(ports []int, first int) []int {
	if first <= 0 {
		return ports
	}
	found := false
	for _, port := range ports {
		if port == first {
			found = true
			break
		}
	}
	if !found {
		return ports
	}
	result := make([]int, 0, len(ports))
	result = append(result, first)
	for _, port := range ports {
		if port != first {
			result = append(result, port)
		}
	}
	return result
}

func waitRetry(ctx context.Context, policy RetryPolicy) bool {
	minimum := policy.MinDelayMs
	maximum := policy.MaxDelayMs
	if maximum < minimum {
		maximum = minimum
	}
	delay := minimum
	if maximum > minimum {
		delay += rand.Intn(maximum - minimum + 1)
	}
	if delay <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(time.Duration(delay) * time.Millisecond)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func runPhaseForAttempt(
	ctx context.Context,
	options ExternalOptions,
	candidate resolvedCandidate,
	port int,
	phase string,
	reverse bool,
	priorBytes int64,
	attempts []Attempt,
	fallbacks []FallbackEvent,
	emit func(Event),
) (iperf3PhaseResult, *Iperf3Failure) {
	duration := options.DownloadDuration
	if phase == "upload" {
		duration = options.UploadDuration
	}
	durationSeconds := int(duration / time.Second)
	if durationSeconds < 1 {
		durationSeconds = 1
	}
	if candidate.candidate.MaxDurationSecs != nil && durationSeconds > *candidate.candidate.MaxDurationSecs {
		durationSeconds = *candidate.candidate.MaxDurationSecs
	}
	warmupSeconds := int(options.Warmup / time.Second)
	if warmupSeconds >= durationSeconds {
		warmupSeconds = durationSeconds - 1
	}
	if warmupSeconds < 0 {
		warmupSeconds = 0
	}
	bitrate := lowerBitrate(options.MaxBitrateMbps, candidate.candidate.MaxBitrateMbps)
	progressBase, progressSpan := 0.15, 0.4
	if phase == "upload" {
		if options.Direction == DirectionUpload {
			progressBase, progressSpan = 0.15, 0.8
		} else {
			progressBase, progressSpan = 0.6, 0.38
		}
	}
	emitFor := func(event Event) {
		event.ServerID = candidate.candidate.ServerID
		event.ServerName = candidate.candidate.Name
		event.ServerHost = candidate.candidate.Host
		event.ResolvedIP = candidate.address
		event.Transport = options.Transport
		event.CurrentPort = port
		event.EffectiveStreams = candidate.streams
		event.Attempt = len(attempts) + 1
		event.MaxAttempts = options.Retry.MaxPortAttempts
		event.Endpoint = net.JoinHostPort(candidate.candidate.Host, strconv.Itoa(port))
		event.Attempts = append([]Attempt(nil), attempts...)
		event.ServerFallbacks = append([]FallbackEvent(nil), fallbacks...)
		emit(event)
	}
	spec := phaseSpec{
		Binary:            options.Binary,
		Host:              candidate.address,
		Port:              port,
		Phase:             phase,
		Reverse:           reverse,
		DurationSeconds:   durationSeconds,
		WarmupSeconds:     warmupSeconds,
		Streams:           candidate.streams,
		Transport:         options.Transport,
		IPVersion:         options.IPVersion,
		BindAddress:       candidate.bindAddress,
		BitrateMbps:       bitrate,
		ReportingInterval: options.ReportingInterval,
		ProgressBase:      progressBase,
		ProgressSpan:      progressSpan,
		PriorBytes:        priorBytes,
		MaxBytes:          options.MaxTestBytes,
		ConnectionTimeout: options.ConnectionTimeout,
	}
	return runPhase(ctx, spec, emitFor)
}

func lowerBitrate(values ...*int) *int {
	var result *int
	for _, value := range values {
		if value == nil {
			continue
		}
		if result == nil || *value < *result {
			copy := *value
			result = &copy
		}
	}
	return result
}

func appendServerFallback(result *Result, from Candidate, to Candidate, reason string) {
	result.ServerFallbacks = append(result.ServerFallbacks, FallbackEvent{
		FromServerID:   from.ServerID,
		FromServerName: from.Name,
		ToServerID:     to.ServerID,
		ToServerName:   to.Name,
		Reason:         reason,
		At:             time.Now().UnixMilli(),
	})
}

func attemptFor(candidate resolvedCandidate, port int, phase string, failure *Iperf3Failure, connected bool) Attempt {
	attempt := Attempt{
		ServerID:   candidate.candidate.ServerID,
		ServerName: candidate.candidate.Name,
		Host:       candidate.candidate.Host,
		Port:       port,
		Phase:      phase,
		Reason:     "Connected",
		Connected:  connected,
		At:         time.Now().UnixMilli(),
	}
	if failure != nil {
		attempt.Code = failure.Code
		attempt.Reason = failureLabel(failure.Code)
		attempt.Connected = false
	}
	return attempt
}

func failureLabel(code string) string {
	switch code {
	case CodeServerBusy:
		return "Busy"
	case CodeConnectionRefused:
		return "Connection refused"
	case CodeConnectionTimeout:
		return "Timeout"
	case CodeHostUnreachable:
		return "Host unreachable"
	case CodeDNSFailure:
		return "DNS failure"
	case CodeProtocolMismatch:
		return "Protocol mismatch"
	case CodeAuthenticationRequired:
		return "Authentication required"
	case CodeServerRejectedParameters:
		return "Server rejected parameters"
	case CodeIperf3NotInstalled:
		return "iperf3 not installed"
	case CodeUnsupportedIperf3Version:
		return "Unsupported iperf3 version"
	case CodeInvalidConfiguration:
		return "Invalid configuration"
	case CodeTrafficLimitReached:
		return "Traffic limit reached"
	case CodeCancelled:
		return "Cancelled"
	case CodeTestTimeout:
		return "Test timeout"
	default:
		return "Unknown error"
	}
}

func failureCode(failure *Iperf3Failure) string {
	if failure == nil {
		return CodeUnknownError
	}
	return failure.Code
}

func startFailure(failure *Iperf3Failure) *Iperf3Failure {
	if failure == nil {
		return newFailure(CodeUnknownError, "no server accepted the speedtest")
	}
	return failure
}

func finishExternal(
	ctx context.Context,
	result *Result,
	resolved *resolvedCandidate,
	started time.Time,
	failure *Iperf3Failure,
) Result {
	if resolved != nil {
		result.ServerHost = resolved.candidate.Host
		result.ResolvedIP = resolved.address
	}
	if ctx.Err() != nil {
		failure = contextFailure(ctx)
	}
	if failure != nil {
		result.Status = statusFromFailure(ctx, failure)
		result.ErrorCode = failure.Code
		result.Error = truncateError(failure.Detail)
	}
	result.Elapsed = time.Since(started)
	return *result
}

func ptrFloat(value float64) *float64 {
	return &value
}

var reservedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/128"),
	netip.MustParsePrefix("::1/128"),
	netip.MustParsePrefix("fc00::/7"),
	netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("ff00::/8"),
	netip.MustParsePrefix("2001:db8::/32"),
}

func blockedTargetHostname(host string) bool {
	lower := strings.ToLower(strings.TrimSpace(host))
	switch lower {
	case "localhost", "metadata", "metadata.google.internal", "instance-data", "instance-data.ec2.internal":
		return true
	}
	return strings.HasSuffix(lower, ".localhost") ||
		strings.HasSuffix(lower, ".local") ||
		strings.HasSuffix(lower, ".internal") ||
		strings.HasSuffix(lower, ".home.arpa")
}

var metadataAddresses = map[string]struct{}{
	"169.254.169.254": {},
	"169.254.170.2":   {},
	"100.100.100.200": {},
	"fd00:ec2::254":   {},
}

func metadataAddress(value string) bool {
	address, err := netip.ParseAddr(value)
	if err != nil {
		return false
	}
	_, ok := metadataAddresses[address.Unmap().String()]
	return ok
}

func reservedAddress(value string) bool {
	address, err := netip.ParseAddr(value)
	if err != nil {
		return true
	}
	address = address.Unmap()
	for _, prefix := range reservedPrefixes {
		if prefix.Contains(address) {
			return true
		}
	}
	return address.IsPrivate()
}

func addressInCidrs(value string, cidrs []string) bool {
	address, err := netip.ParseAddr(value)
	if err != nil {
		return false
	}
	for _, cidr := range cidrs {
		prefix, parseErr := netip.ParsePrefix(strings.TrimSpace(cidr))
		if parseErr != nil {
			continue
		}
		if prefix.Contains(address) {
			return true
		}
	}
	return false
}

func interfaceAddress(name string, family int) (string, *Iperf3Failure) {
	iface, err := net.InterfaceByName(name)
	if err != nil {
		return "", newFailure(CodeInvalidConfiguration, fmt.Sprintf("network interface %s not found", name))
	}
	addresses, err := iface.Addrs()
	if err != nil {
		return "", newFailure(CodeInvalidConfiguration, fmt.Sprintf("network interface %s has no addresses", name))
	}
	for _, address := range addresses {
		value := address.String()
		if slash := strings.Index(value, "/"); slash >= 0 {
			value = value[:slash]
		}
		parsed, parseErr := netip.ParseAddr(value)
		if parseErr != nil {
			continue
		}
		if family == 4 && !parsed.Is4() {
			continue
		}
		if family == 6 && !parsed.Is6() {
			continue
		}
		return parsed.String(), nil
	}
	return "", newFailure(
		CodeInvalidConfiguration,
		fmt.Sprintf("network interface %s has no IPv%d address", name, family),
	)
}
