package speedtest

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	Iperf3PortMin          = 1
	Iperf3PortMax          = 65535
	Iperf3MinDuration      = 1 * time.Second
	Iperf3MaxDuration      = 120 * time.Second
	Iperf3MinLatencyProbes = 3
	iperf3ProbeTimeout     = 5 * time.Second
	iperf3ErrorLimit       = 320
)

// ErrIperf3Unavailable is reported when the iperf3 executable cannot be found.
var ErrIperf3Unavailable = errors.New("iperf3 executable not found")

// Iperf3Options describes a legacy single-target external iperf3 run against a
// TCP control port. New callers use ExternalOptions and RunExternal.
type Iperf3Options struct {
	Host          string
	Port          int
	Duration      time.Duration
	LatencyProbes int
	// Binary is an explicit iperf3 path. It is normally empty, which makes the
	// agent resolve iperf3 from PATH. Tests use it to point at a fake binary.
	Binary string
}

type iperf3Report struct {
	Start    float64
	End      float64
	Bytes    int64
	Mbps     float64
	Summary  bool
	Interval bool
	Sum      bool
}

type iperf3PhaseResult struct {
	Mbps      float64
	Bytes     int64
	Intervals int
	Parsed    bool
	Elapsed   time.Duration
}

// phaseSpec is one bounded iperf3 invocation.
type phaseSpec struct {
	Binary            string
	Host              string
	Port              int
	Phase             string
	Reverse           bool
	DurationSeconds   int
	WarmupSeconds     int
	Streams           int
	Transport         string
	IPVersion         string
	BindAddress       string
	BitrateMbps       *int
	ReportingInterval time.Duration
	ProgressBase      float64
	ProgressSpan      float64
	LatencyMs         *float64
	JitterMs          *float64
	DownloadMbps      *float64
	PriorBytes        int64
	MaxBytes          int64
	ConnectionTimeout time.Duration
}

var iperf3ResultLine = regexp.MustCompile(
	`^\s*\[\s*(SUM|\d+)\]\s+([0-9]+(?:\.[0-9]+)?)\s*-\s*([0-9]+(?:\.[0-9]+)?)\s+sec\s+` +
		`([0-9]+(?:\.[0-9]+)?)\s+([KMGTPE]?Bytes)\s+` +
		`([0-9]+(?:\.[0-9]+)?)\s+([KMGTPE]?bits/sec)`,
)

// ValidateTarget checks an iperf3 host and TCP port before it reaches exec.
func ValidateTarget(host string, port int) error {
	if host == "" || len(host) > 253 {
		return errors.New("iperf3 target hostname is required")
	}
	if host != strings.TrimSpace(host) || strings.ContainsAny(host, " \t\r\n/?#") {
		return fmt.Errorf("invalid iperf3 target hostname %q", host)
	}
	if strings.HasPrefix(host, "-") {
		return fmt.Errorf("invalid iperf3 target hostname %q", host)
	}
	if net.ParseIP(host) == nil {
		for _, label := range strings.Split(host, ".") {
			if label == "" || len(label) > 63 {
				return fmt.Errorf("invalid iperf3 target hostname %q", host)
			}
			if strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
				return fmt.Errorf("invalid iperf3 target hostname %q", host)
			}
			for _, character := range label {
				if (character >= 'a' && character <= 'z') ||
					(character >= 'A' && character <= 'Z') ||
					(character >= '0' && character <= '9') ||
					character == '-' {
					continue
				}
				return fmt.Errorf("invalid iperf3 target hostname %q", host)
			}
		}
	}
	if port < Iperf3PortMin || port > Iperf3PortMax {
		return fmt.Errorf("iperf3 target port must be between %d and %d", Iperf3PortMin, Iperf3PortMax)
	}
	return nil
}

// RunIperf3 measures TCP latency to the server, then runs a reverse (download)
// and a forward (upload) iperf3 test of the requested duration. It is the
// legacy single-target entry point; RunExternal adds port and server fallback.
func RunIperf3(ctx context.Context, options Iperf3Options, emit Emitter) Result {
	started := time.Now()
	result := Result{Status: StatusFailed}
	lockedEmit := lockedEmitter(started, emit)
	fail := func(failure *Iperf3Failure) Result {
		result.Status = statusFromFailure(ctx, failure)
		result.ErrorCode = failure.Code
		result.Error = failure.Detail
		result.Elapsed = time.Since(started)
		return result
	}
	if err := ValidateTarget(options.Host, options.Port); err != nil {
		return fail(newFailure(CodeInvalidConfiguration, err.Error()))
	}
	duration := options.Duration
	if duration < Iperf3MinDuration || duration > Iperf3MaxDuration {
		return fail(newFailure(
			CodeInvalidConfiguration,
			fmt.Sprintf(
				"iperf3 duration must be between %d and %d seconds",
				int(Iperf3MinDuration/time.Second),
				int(Iperf3MaxDuration/time.Second),
			),
		))
	}
	probes := normalizeProbes(options.LatencyProbes)
	binary, failure := resolveIperf3Binary(options.Binary)
	if failure != nil {
		return fail(failure)
	}
	result.Transport = TransportTCP

	latency, jitter, probesErr := measureLatency(
		ctx,
		options.Host,
		options.Port,
		probes,
		iperf3ProbeTimeout,
		lockedEmit,
	)
	if probesErr != nil {
		return fail(probesErr)
	}
	result.LatencyMs = latency
	result.JitterMs = jitter

	download, failure := runPhase(ctx, phaseSpec{
		Binary:            binary,
		Host:              options.Host,
		Port:              options.Port,
		Phase:             "download",
		Reverse:           true,
		DurationSeconds:   int(math.Ceil(duration.Seconds())),
		Streams:           1,
		Transport:         TransportTCP,
		ReportingInterval: time.Second,
		ProgressBase:      0.15,
		ProgressSpan:      0.45,
		LatencyMs:         latency,
		JitterMs:          jitter,
		ConnectionTimeout: iperf3ProbeTimeout,
	}, lockedEmit)
	if failure != nil {
		return fail(failure)
	}
	downloadMbps := download.Mbps
	result.DownloadMbps = &downloadMbps
	result.Bytes += download.Bytes
	result.DownloadBytes = download.Bytes
	result.DownloadPort = options.Port
	result.Elapsed = time.Since(started)

	upload, failure := runPhase(ctx, phaseSpec{
		Binary:            binary,
		Host:              options.Host,
		Port:              options.Port,
		Phase:             "upload",
		DurationSeconds:   int(math.Ceil(duration.Seconds())),
		Streams:           1,
		Transport:         TransportTCP,
		ReportingInterval: time.Second,
		ProgressBase:      0.6,
		ProgressSpan:      0.38,
		LatencyMs:         latency,
		JitterMs:          jitter,
		DownloadMbps:      result.DownloadMbps,
		PriorBytes:        result.Bytes,
		ConnectionTimeout: iperf3ProbeTimeout,
	}, lockedEmit)
	if failure != nil {
		return fail(failure)
	}
	uploadMbps := upload.Mbps
	result.UploadMbps = &uploadMbps
	result.Bytes += upload.Bytes
	result.UploadBytes = upload.Bytes
	result.UploadPort = options.Port
	result.Status = StatusComplete
	result.Elapsed = time.Since(started)
	return result
}

func lockedEmitter(started time.Time, emit Emitter) func(Event) {
	var mutex sync.Mutex
	return func(event Event) {
		if emit == nil {
			return
		}
		mutex.Lock()
		defer mutex.Unlock()
		event.ElapsedMs = time.Since(started).Milliseconds()
		emit(event)
	}
}

func normalizeProbes(probes int) int {
	if probes < Iperf3MinLatencyProbes {
		return Iperf3MinLatencyProbes
	}
	if probes > 10 {
		return 10
	}
	return probes
}

func measureLatency(
	ctx context.Context,
	host string,
	port int,
	probes int,
	timeout time.Duration,
	emit func(Event),
) (*float64, *float64, *Iperf3Failure) {
	target := net.JoinHostPort(host, strconv.Itoa(port))
	var rtts []time.Duration
	var lastProbeError error
	for index := 0; index < probes; index++ {
		if ctx.Err() != nil {
			return nil, nil, contextFailure(ctx)
		}
		dialer := net.Dialer{Timeout: timeout}
		begin := time.Now()
		connection, err := dialer.DialContext(ctx, "tcp", target)
		if err != nil {
			lastProbeError = err
			if ctx.Err() != nil {
				return nil, nil, contextFailure(ctx)
			}
			continue
		}
		_ = connection.Close()
		rtts = append(rtts, time.Since(begin))
		latency := milliseconds(averageDuration(rtts))
		jitter := milliseconds(jitterDuration(rtts))
		emit(Event{
			Phase:     "latency",
			Progress:  0.02 + 0.13*float64(index+1)/float64(probes),
			LatencyMs: latency,
			JitterMs:  jitter,
			Bytes:     0,
		})
	}
	if ctx.Err() != nil {
		return nil, nil, contextFailure(ctx)
	}
	if len(rtts) == 0 {
		detail := fmt.Sprintf("TCP latency to %s failed", target)
		if lastProbeError != nil {
			detail += ": " + lastProbeError.Error()
		}
		failure := ClassifyIperf3Error(detail, lastProbeError)
		if failure.Code == CodeUnknownError {
			failure.Code = CodeConnectionTimeout
		}
		return nil, nil, failure
	}
	return milliseconds(averageDuration(rtts)), milliseconds(jitterDuration(rtts)), nil
}

func runPhase(ctx context.Context, spec phaseSpec, emit func(Event)) (iperf3PhaseResult, *Iperf3Failure) {
	if spec.Transport == "" {
		spec.Transport = TransportTCP
	}
	if spec.Transport == TransportUDP && spec.BitrateMbps == nil {
		return iperf3PhaseResult{}, newFailure(
			CodeInvalidConfiguration,
			"UDP iperf3 requires an explicit bitrate limit",
		)
	}
	if spec.DurationSeconds < 1 {
		return iperf3PhaseResult{}, newFailure(
			CodeInvalidConfiguration,
			"iperf3 duration must be at least one second",
		)
	}
	args := buildPhaseArgs(spec)
	phaseBudget := time.Duration(spec.ConnectionTimeout) +
		time.Duration(spec.DurationSeconds+spec.WarmupSeconds)*time.Second + 10*time.Second
	phaseCtx, cancel := context.WithTimeout(ctx, phaseBudget)
	defer cancel()

	attempt := func(arguments []string) (iperf3PhaseResult, string, bool, error) {
		return iperf3Attempt(phaseCtx, spec, arguments, emit)
	}
	result, stderr, capReached, err := attempt(args)
	if capReached {
		failure := newFailure(CodeTrafficLimitReached, "speedtest traffic limit reached")
		failure.Bytes = result.Bytes
		failure.Traffic = result.Bytes > 0
		return result, failure
	}
	if err == nil {
		return result, nil
	}
	if ctx.Err() != nil {
		return iperf3PhaseResult{}, contextFailure(ctx)
	}
	if capReached {
		failure := newFailure(CodeTrafficLimitReached, "speedtest traffic limit reached")
		failure.Bytes = result.Bytes
		failure.Traffic = result.Bytes > 0
		return result, failure
	}
	// Old iperf3 builds may not know --forceflush or -O. Retry once without the
	// unsupported option before classifying the failure.
	if forceflushUnsupported(stderr) || omitUnsupported(stderr) {
		fallback := make([]string, 0, len(args))
		dropOmit := omitUnsupported(stderr)
		for _, argument := range args {
			if argument == "--forceflush" {
				continue
			}
			fallback = append(fallback, argument)
		}
		if dropOmit {
			fallback = withoutOmit(fallback)
			if spec.WarmupSeconds > 0 {
				spec.WarmupSeconds = 0
			}
		}
		result, stderr, capReached, err = attempt(fallback)
		if capReached {
			failure := newFailure(CodeTrafficLimitReached, "speedtest traffic limit reached")
			failure.Bytes = result.Bytes
			failure.Traffic = result.Bytes > 0
			return result, failure
		}
		if err == nil {
			return result, nil
		}
		if ctx.Err() != nil {
			return iperf3PhaseResult{}, contextFailure(ctx)
		}
		if capReached {
			failure := newFailure(CodeTrafficLimitReached, "speedtest traffic limit reached")
			failure.Bytes = result.Bytes
			failure.Traffic = result.Bytes > 0
			return result, failure
		}
	}
	if phaseCtx.Err() != nil && ctx.Err() == nil {
		failure := newFailure(CodeConnectionTimeout, "iperf3 connection or measurement timed out")
		failure.Bytes = result.Bytes
		failure.Traffic = result.Bytes > 0
		return result, failure
	}
	failure := ClassifyIperf3Error(stderr, err)
	failure.Bytes = result.Bytes
	failure.Traffic = result.Bytes > 0
	if failure.Code == CodeUnknownError && result.Intervals == 0 && result.Bytes == 0 {
		failure = newFailure(CodeProtocolMismatch, "could not negotiate an iperf3 measurement: "+failure.Detail)
	}
	return result, failure
}

func buildPhaseArgs(spec phaseSpec) []string {
	totalSeconds := spec.DurationSeconds + spec.WarmupSeconds
	interval := spec.ReportingInterval
	if interval <= 0 {
		interval = time.Second
	}
	args := []string{
		"-c", spec.Host,
		"-p", strconv.Itoa(spec.Port),
		"-t", strconv.Itoa(totalSeconds),
		"-i", strconv.FormatFloat(interval.Seconds(), 'f', -1, 64),
	}
	if spec.Streams > 1 {
		args = append(args, "-P", strconv.Itoa(spec.Streams))
	}
	if spec.Transport == TransportUDP {
		args = append(args, "-u")
	}
	if spec.BitrateMbps != nil {
		args = append(args, "-b", fmt.Sprintf("%dM", *spec.BitrateMbps))
	}
	if spec.Reverse {
		args = append(args, "-R")
	}
	if spec.WarmupSeconds > 0 {
		args = append(args, "-O", strconv.Itoa(spec.WarmupSeconds))
	}
	if spec.IPVersion == "4" {
		args = append(args, "-4")
	} else if spec.IPVersion == "6" {
		args = append(args, "-6")
	}
	if spec.BindAddress != "" {
		args = append(args, "-B", spec.BindAddress)
	}
	args = append(args, "--forceflush")
	return args
}

func withoutOmit(args []string) []string {
	result := make([]string, 0, len(args))
	skipNext := false
	for _, argument := range args {
		if skipNext {
			skipNext = false
			continue
		}
		if argument == "-O" || argument == "--omit" {
			skipNext = true
			continue
		}
		result = append(result, argument)
	}
	return result
}

func iperf3Attempt(
	ctx context.Context,
	spec phaseSpec,
	args []string,
	emit func(Event),
) (iperf3PhaseResult, string, bool, error) {
	command := exec.Command(spec.Binary, args...) // #nosec G204 -- validated targets and fixed arguments.
	prepareIperf3Command(command)
	startedAt := time.Now()
	command.Env = iperf3Environment()
	stdout, err := command.StdoutPipe()
	if err != nil {
		return iperf3PhaseResult{}, "", false, fmt.Errorf("iperf3 stdout pipe failed: %w", err)
	}
	stderrPipe, err := command.StderrPipe()
	if err != nil {
		return iperf3PhaseResult{}, "", false, fmt.Errorf("iperf3 stderr pipe failed: %w", err)
	}
	tree, err := startProcessTree(command)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, exec.ErrNotFound) {
			return iperf3PhaseResult{}, "", false, fmt.Errorf("iperf3 is not installed or could not start: %w", err)
		}
		return iperf3PhaseResult{}, "", false, fmt.Errorf("iperf3 could not start: %w", err)
	}

	finished := make(chan struct{})
	watcherDone := make(chan struct{})
	go func() {
		defer close(watcherDone)
		select {
		case <-ctx.Done():
			tree.kill()
		case <-finished:
		}
	}()

	var waitGroup sync.WaitGroup
	waitGroup.Add(2)
	var stderrBuilder strings.Builder
	var stdoutErrors strings.Builder
	var intervalRate float64
	var intervalBytes int64
	var streamIntervalBytes int64
	var summaryRate float64
	var summaryBytes int64
	var parsed bool
	var intervals int
	var haveSummary bool
	var summaryIsSum bool
	var haveSum bool
	var capReached atomic.Bool

	go func() {
		defer waitGroup.Done()
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			line := scanner.Text()
			report, ok := parseIperf3Line(line, float64(spec.DurationSeconds+spec.WarmupSeconds))
			if !ok {
				if strings.Contains(strings.ToLower(line), "error") && stdoutErrors.Len() < iperf3ErrorLimit*2 {
					stdoutErrors.WriteString(line)
					stdoutErrors.WriteByte('\n')
				}
				continue
			}
			parsed = true
			if report.Summary {
				if spec.MaxBytes > 0 && spec.PriorBytes+report.Bytes >= spec.MaxBytes {
					capReached.Store(true)
					tree.kill()
				}
				if !haveSummary || report.Sum {
					summaryRate = report.Mbps
					summaryBytes = report.Bytes
					haveSummary = true
					summaryIsSum = report.Sum
				}
				continue
			}
			if report.Sum {
				if !haveSum {
					// Reset per-stream counters when the aggregated SUM stream starts.
					intervalBytes = 0
					intervals = 0
				}
				haveSum = true
				intervalRate = report.Mbps
				intervalBytes += report.Bytes
			} else {
				if haveSum {
					continue
				}
				streamIntervalBytes += report.Bytes
			}
			intervals++
			if spec.MaxBytes > 0 && spec.PriorBytes+intervalBytes+streamIntervalBytes >= spec.MaxBytes {
				capReached.Store(true)
				tree.kill()
			}
			if emit == nil {
				continue
			}
			current := report.Mbps
			event := Event{
				Phase:        spec.Phase,
				Progress:     spec.ProgressBase + spec.ProgressSpan*math.Min(1, report.End/float64(maxInt(1, spec.DurationSeconds+spec.WarmupSeconds))),
				CurrentMbps:  &current,
				LatencyMs:    spec.LatencyMs,
				JitterMs:     spec.JitterMs,
				DownloadMbps: spec.DownloadMbps,
				Bytes:        spec.PriorBytes + intervalBytes + streamIntervalBytes,
			}
			if spec.Phase == "upload" {
				event.UploadMbps = &current
			} else {
				event.DownloadMbps = &current
			}
			emit(event)
		}
	}()
	go func() {
		defer waitGroup.Done()
		scanner := bufio.NewScanner(stderrPipe)
		scanner.Buffer(make([]byte, 64*1024), 1024*1024)
		for scanner.Scan() {
			if stderrBuilder.Len() < iperf3ErrorLimit*4 {
				stderrBuilder.WriteString(scanner.Text())
				stderrBuilder.WriteByte('\n')
			}
		}
	}()

	waitGroup.Wait()
	// The process has exited (or its pipes are closed); stop the cancellation
	// watcher before Wait reaps the PID so it can never signal a recycled group.
	close(finished)
	<-watcherDone
	waitError := command.Wait()
	tree.close()
	stderr := stderrBuilder.String()
	if stdoutErrors.Len() > 0 {
		stderr += stdoutErrors.String()
	}
	if waitError == nil && !parsed && !capReached.Load() {
		waitError = errors.New("could not parse iperf3 output")
	}

	phaseResult := iperf3PhaseResult{
		Mbps:      intervalRate,
		Bytes:     intervalBytes + streamIntervalBytes,
		Intervals: intervals,
		Parsed:    parsed,
		Elapsed:   time.Since(startedAt),
	}
	if haveSummary {
		phaseResult.Mbps = summaryRate
		phaseResult.Bytes = summaryBytes
		if !summaryIsSum && haveSum && intervalBytes > 0 {
			phaseResult.Bytes = intervalBytes
		}
	}
	if emit != nil && parsed {
		current := phaseResult.Mbps
		event := Event{
			Phase:        spec.Phase,
			Progress:     spec.ProgressBase + spec.ProgressSpan,
			CurrentMbps:  &current,
			LatencyMs:    spec.LatencyMs,
			JitterMs:     spec.JitterMs,
			DownloadMbps: spec.DownloadMbps,
			Bytes:        spec.PriorBytes + phaseResult.Bytes,
		}
		if spec.Phase == "upload" {
			event.UploadMbps = &current
		} else {
			event.DownloadMbps = &current
		}
		emit(event)
	}
	return phaseResult, stderr, capReached.Load(), waitError
}

func maxInt(left, right int) int {
	if left > right {
		return left
	}
	return right
}

// parseIperf3Line parses an interval or summary line from iperf3's text output.
// Summary lines start at 0 and span the whole requested duration.
func parseIperf3Line(line string, durationSeconds float64) (iperf3Report, bool) {
	match := iperf3ResultLine.FindStringSubmatch(line)
	if match == nil {
		return iperf3Report{}, false
	}
	start, err := strconv.ParseFloat(match[2], 64)
	if err != nil {
		return iperf3Report{}, false
	}
	end, err := strconv.ParseFloat(match[3], 64)
	if err != nil {
		return iperf3Report{}, false
	}
	transfer, err := strconv.ParseFloat(match[4], 64)
	if err != nil {
		return iperf3Report{}, false
	}
	rate, err := strconv.ParseFloat(match[6], 64)
	if err != nil {
		return iperf3Report{}, false
	}
	report := iperf3Report{
		Start: start,
		End:   end,
		Bytes: int64(transfer * byteMultiplier(match[5])),
		Mbps:  rate * rateMultiplier(match[7]),
		Sum:   match[1] == "SUM",
	}
	report.Summary = start <= 0.001 && end >= durationSeconds-0.25
	report.Interval = !report.Summary && end > start
	return report, true
}

func byteMultiplier(unit string) float64 {
	switch strings.TrimSuffix(unit, "Bytes") {
	case "K":
		return 1024
	case "M":
		return 1024 * 1024
	case "G":
		return 1024 * 1024 * 1024
	case "T":
		return 1024 * 1024 * 1024 * 1024
	case "P":
		return 1024 * 1024 * 1024 * 1024 * 1024
	case "E":
		return 1024 * 1024 * 1024 * 1024 * 1024 * 1024
	default:
		return 1
	}
}

func rateMultiplier(unit string) float64 {
	switch strings.TrimSuffix(unit, "bits/sec") {
	case "K":
		return 1e-3
	case "M":
		return 1
	case "G":
		return 1e3
	case "T":
		return 1e6
	case "P":
		return 1e9
	default:
		return 1e-6
	}
}

func iperf3Environment() []string {
	environment := make([]string, 0, len(os.Environ())+1)
	for _, entry := range os.Environ() {
		upper := strings.ToUpper(entry)
		if strings.HasPrefix(upper, "LC_ALL=") ||
			strings.HasPrefix(upper, "LC_NUMERIC=") ||
			strings.HasPrefix(upper, "LANG=") {
			continue
		}
		environment = append(environment, entry)
	}
	return append(environment, "LC_ALL=C")
}

func forceflushUnsupported(stderr string) bool {
	lower := strings.ToLower(stderr)
	return strings.Contains(lower, "forceflush") &&
		(strings.Contains(lower, "unrecognized option") ||
			strings.Contains(lower, "unknown option") ||
			strings.Contains(lower, "illegal option") ||
			strings.Contains(lower, "invalid option"))
}

func omitUnsupported(stderr string) bool {
	lower := strings.ToLower(stderr)
	return (strings.Contains(lower, "-o") || strings.Contains(lower, "omit")) &&
		(strings.Contains(lower, "unrecognized option") ||
			strings.Contains(lower, "unknown option") ||
			strings.Contains(lower, "illegal option") ||
			strings.Contains(lower, "invalid option"))
}

func iperf3ErrorDetail(stderr string, waitError error) string {
	return ClassifyIperf3Error(stderr, waitError).Detail
}

func truncateError(value string) string {
	if len(value) <= iperf3ErrorLimit {
		return value
	}
	return value[:iperf3ErrorLimit] + "…"
}

// statusFromFailure maps a classified failure to the terminal status.
func statusFromFailure(ctx context.Context, failure *Iperf3Failure) string {
	if ctx.Err() != nil {
		return statusFromContext(ctx)
	}
	if failure != nil {
		switch failure.Code {
		case CodeCancelled:
			return StatusCanceled
		case CodeTestTimeout:
			return StatusTimedOut
		case CodeConnectionTimeout:
			if ctx.Err() == nil {
				return StatusFailed
			}
		}
	}
	if ctx.Err() != nil {
		return statusFromContext(ctx)
	}
	return StatusFailed
}
