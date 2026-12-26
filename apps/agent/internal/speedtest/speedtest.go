// Package speedtest performs bounded speedtests from the agent: either the
// self-hosted HTTP transfer path or an external iperf3 server. It measures the
// path from the machine running the agent, never from the browser.
package speedtest

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

const (
	StatusComplete = "complete"
	StatusFailed   = "failed"
	StatusCanceled = "cancelled"
	StatusTimedOut = "timed_out"
)

var (
	// ErrCanceled is used as the cancel cause when an administrator cancels a test.
	ErrCanceled = errors.New("speedtest cancelled")
	// ErrTimeout is used as the timeout cause when the bounded test duration expires.
	ErrTimeout = errors.New("speedtest timed out")
)

const (
	progressInterval = 200 * time.Millisecond
	readBufferBytes  = 64 * 1024
	patternBytes     = 256 * 1024
)

// Event is one progress observation. CurrentMbps is the instantaneous rate of
// the active phase; the final metrics are only present on the Result.
type Event struct {
	Phase        string
	Progress     float64
	CurrentMbps  *float64
	LatencyMs    *float64
	JitterMs     *float64
	DownloadMbps *float64
	UploadMbps   *float64
	Bytes        int64
	ElapsedMs    int64

	ErrorCode                string
	ServerID                 string
	ServerName               string
	ServerHost               string
	ResolvedIP               string
	Transport                string
	CurrentPort              int
	DownloadPort             int
	UploadPort               int
	EffectiveStreams         int
	Attempt                  int
	MaxAttempts              int
	Endpoint                 string
	SelectionMs              int64
	ActualDownloadDurationMs int64
	ActualUploadDurationMs   int64
	Attempts                 []Attempt
	ServerFallbacks          []FallbackEvent
}

type Emitter func(Event)

// Options are bounded by the server before they reach the agent.
type Options struct {
	LatencyURL       string
	DownloadURL      string
	UploadURL        string
	LatencyProbes    int
	DownloadDuration time.Duration
	UploadDuration   time.Duration
	MaxDownloadBytes int64
	MaxUploadBytes   int64
	InsecureTLS      bool
}

type Result struct {
	Status       string
	LatencyMs    *float64
	JitterMs     *float64
	DownloadMbps *float64
	UploadMbps   *float64
	Bytes        int64
	Elapsed      time.Duration
	Error        string

	ErrorCode                string
	ServerID                 string
	ServerName               string
	ServerHost               string
	ResolvedIP               string
	Transport                string
	DownloadPort             int
	UploadPort               int
	EffectiveStreams         int
	DownloadBytes            int64
	UploadBytes              int64
	ActualDownloadDurationMs int64
	ActualUploadDurationMs   int64
	SelectionMs              int64
	Attempts                 []Attempt
	ServerFallbacks          []FallbackEvent
}

// Run executes latency, download and upload phases in order. It never panics on
// caller input: invalid options produce a failed result.
func Run(ctx context.Context, options Options, emit Emitter) Result {
	started := time.Now()
	result := Result{Status: StatusFailed}
	var emitMu sync.Mutex
	lockedEmit := func(event Event) {
		if emit == nil {
			return
		}
		emitMu.Lock()
		defer emitMu.Unlock()
		event.ElapsedMs = time.Since(started).Milliseconds()
		emit(event)
	}
	fail := func(message string) Result {
		result.Status = statusFromContext(ctx)
		result.Error = message
		result.Elapsed = time.Since(started)
		return result
	}
	if err := validate(options); err != nil {
		result.Error = err.Error()
		result.Elapsed = time.Since(started)
		return result
	}
	client := newClient(options.InsecureTLS)
	probes := options.LatencyProbes
	if probes < 3 {
		probes = 3
	}
	if probes > 10 {
		probes = 10
	}

	// Phase 1: HTTP latency / jitter.
	var rtts []time.Duration
	var lastProbeError error
	for index := 0; index < probes; index++ {
		if ctx.Err() != nil {
			return fail(contextError(ctx).Error())
		}
		probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		begin := time.Now()
		probeError := func() error {
			request, err := http.NewRequestWithContext(probeCtx, http.MethodGet, options.LatencyURL, nil)
			if err != nil {
				return err
			}
			request.Header.Set("accept-encoding", "identity")
			response, err := client.Do(request)
			if err != nil {
				return err
			}
			defer response.Body.Close()
			if response.StatusCode < 200 || response.StatusCode >= 300 {
				return fmt.Errorf("latency endpoint returned HTTP %d", response.StatusCode)
			}
			_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
			return nil
		}()
		cancel()
		if probeError != nil {
			lastProbeError = probeError
			if ctx.Err() != nil {
				return fail(contextError(ctx).Error())
			}
			continue
		}
		rtts = append(rtts, time.Since(begin))
		latency := milliseconds(averageDuration(rtts))
		jitter := milliseconds(jitterDuration(rtts))
		lockedEmit(Event{
			Phase:     "latency",
			Progress:  0.05 + 0.15*float64(index+1)/float64(probes),
			LatencyMs: latency,
			JitterMs:  jitter,
		})
	}
	if ctx.Err() != nil {
		return fail(contextError(ctx).Error())
	}
	if len(rtts) == 0 {
		message := "Latency probe failed"
		if lastProbeError != nil {
			message += ": " + lastProbeError.Error()
		}
		return fail(message)
	}
	averageRTT := averageDuration(rtts)
	jitterRTT := jitterDuration(rtts)
	result.LatencyMs = milliseconds(averageRTT)
	result.JitterMs = milliseconds(jitterRTT)
	if len(rtts) < probes {
		// Partial probe loss is not fatal, but it is visible in the result.
		result.Error = fmt.Sprintf("%d of %d latency probes failed", probes-len(rtts), probes)
	}

	// Phase 2: download.
	downloadBytes, downloadElapsed, downloadError := download(
		ctx,
		client,
		options.DownloadURL,
		options.DownloadDuration,
		options.MaxDownloadBytes,
		func(current float64, bytes int64, progress float64) {
			value := current
			lockedEmit(Event{
				Phase:        "download",
				Progress:     progress,
				CurrentMbps:  &value,
				LatencyMs:    result.LatencyMs,
				JitterMs:     result.JitterMs,
				DownloadMbps: &value,
				Bytes:        bytes,
			})
		},
	)
	if downloadError != nil {
		return fail(downloadError.Error())
	}
	downloadMbps := bitsPerSecond(downloadBytes, downloadElapsed)
	result.DownloadMbps = &downloadMbps
	result.Bytes += downloadBytes

	// Phase 3: upload.
	uploadBytes, uploadElapsed, uploadError := upload(
		ctx,
		client,
		options.UploadURL,
		options.UploadDuration,
		options.MaxUploadBytes,
		func(current float64, bytes int64, progress float64) {
			value := current
			lockedEmit(Event{
				Phase:        "upload",
				Progress:     progress,
				CurrentMbps:  &value,
				LatencyMs:    result.LatencyMs,
				JitterMs:     result.JitterMs,
				DownloadMbps: result.DownloadMbps,
				UploadMbps:   &value,
				Bytes:        bytes,
			})
		},
	)
	if uploadError != nil {
		return fail(uploadError.Error())
	}
	uploadMbps := bitsPerSecond(uploadBytes, uploadElapsed)
	result.UploadMbps = &uploadMbps
	result.Bytes += uploadBytes
	result.Status = StatusComplete
	result.Elapsed = time.Since(started)
	return result
}

func validate(options Options) error {
	for name, value := range map[string]string{
		"latency":  options.LatencyURL,
		"download": options.DownloadURL,
		"upload":   options.UploadURL,
	} {
		if value == "" {
			return fmt.Errorf("Speedtest %s URL is required", name)
		}
	}
	if options.DownloadDuration <= 0 || options.UploadDuration <= 0 {
		return errors.New("Speedtest durations must be positive")
	}
	if options.MaxDownloadBytes <= 0 || options.MaxUploadBytes <= 0 {
		return errors.New("Speedtest byte caps must be positive")
	}
	return nil
}

func download(
	ctx context.Context,
	client *http.Client,
	url string,
	duration time.Duration,
	maxBytes int64,
	progress func(currentMbps float64, bytes int64, progress float64),
) (int64, time.Duration, error) {
	phaseCtx, cancel := context.WithTimeout(ctx, duration+2*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(phaseCtx, http.MethodGet, url, nil)
	if err != nil {
		return 0, 0, err
	}
	request.Header.Set("accept-encoding", "identity")
	response, err := client.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return 0, 0, contextError(ctx)
		}
		return 0, 0, fmt.Errorf("Download failed: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return 0, 0, fmt.Errorf("download endpoint returned HTTP %d", response.StatusCode)
	}
	buffer := make([]byte, readBufferBytes)
	started := time.Now()
	lastTick := started
	lastBytes := int64(0)
	var total int64
	for {
		elapsed := time.Since(started)
		if elapsed >= duration || total >= maxBytes {
			break
		}
		remaining := maxBytes - total
		if remaining <= 0 {
			break
		}
		readBuffer := buffer
		if int64(len(readBuffer)) > remaining {
			readBuffer = buffer[:int(remaining)]
		}
		read, readError := response.Body.Read(readBuffer)
		if read > 0 {
			total += int64(read)
			if time.Since(lastTick) >= progressInterval {
				current := bitsPerSecond(total-lastBytes, time.Since(lastTick))
				progress(current, total, 0.2+0.5*math.Min(1, float64(elapsed)/float64(duration)))
				lastTick = time.Now()
				lastBytes = total
			}
		}
		if readError != nil {
			if errors.Is(readError, io.EOF) {
				break
			}
			if ctx.Err() != nil {
				return total, time.Since(started), contextError(ctx)
			}
			if phaseCtx.Err() != nil && total > 0 {
				// The phase budget ended while the body was still streaming.
				break
			}
			return total, time.Since(started), fmt.Errorf("Download failed: %w", readError)
		}
	}
	elapsed := time.Since(started)
	if total <= 0 {
		return 0, elapsed, errors.New("Download received no bytes")
	}
	current := bitsPerSecond(total-lastBytes, time.Since(lastTick))
	progress(current, total, 0.7)
	return total, elapsed, nil
}

func upload(
	ctx context.Context,
	client *http.Client,
	url string,
	duration time.Duration,
	maxBytes int64,
	progress func(currentMbps float64, bytes int64, progress float64),
) (int64, time.Duration, error) {
	pattern := make([]byte, patternBytes)
	if _, err := rand.Read(pattern); err != nil {
		return 0, 0, fmt.Errorf("Upload pattern generation failed: %w", err)
	}
	reader := &generatorReader{
		pattern:  pattern,
		maxBytes: maxBytes,
		deadline: time.Now().Add(duration),
		ctx:      ctx,
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, url, reader)
	if err != nil {
		return 0, 0, err
	}
	request.Header.Set("content-type", "application/octet-stream")
	request.Header.Set("accept-encoding", "identity")
	started := time.Now()
	done := make(chan struct{})
	tickerDone := make(chan struct{})
	var progressMu sync.Mutex
	go func() {
		defer close(tickerDone)
		ticker := time.NewTicker(progressInterval)
		defer ticker.Stop()
		lastBytes := int64(0)
		lastTick := started
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				total := reader.sent.Load()
				elapsed := time.Since(started)
				progressMu.Lock()
				current := bitsPerSecond(total-lastBytes, time.Since(lastTick))
				progress(current, total, 0.7+0.3*math.Min(1, float64(elapsed)/float64(duration)))
				progressMu.Unlock()
				lastBytes = total
				lastTick = time.Now()
			}
		}
	}()
	response, err := client.Do(request)
	close(done)
	<-tickerDone
	if err != nil {
		if ctx.Err() != nil {
			return reader.sent.Load(), time.Since(started), contextError(ctx)
		}
		return reader.sent.Load(), time.Since(started), fmt.Errorf("Upload failed: %w", err)
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64*1024))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return reader.sent.Load(), time.Since(started), fmt.Errorf("upload endpoint returned HTTP %d", response.StatusCode)
	}
	total := reader.sent.Load()
	elapsed := time.Since(started)
	if total <= 0 {
		return 0, elapsed, errors.New("Upload sent no bytes")
	}
	progressMu.Lock()
	progress(bitsPerSecond(total, elapsed), total, 1)
	progressMu.Unlock()
	return total, elapsed, nil
}

type generatorReader struct {
	pattern  []byte
	offset   int
	maxBytes int64
	deadline time.Time
	ctx      context.Context
	sent     atomic.Int64
}

func (reader *generatorReader) Read(target []byte) (int, error) {
	if err := reader.ctx.Err(); err != nil {
		return 0, err
	}
	remaining := reader.maxBytes - reader.sent.Load()
	if remaining <= 0 || time.Now().After(reader.deadline) {
		return 0, io.EOF
	}
	if int64(len(target)) > remaining {
		target = target[:remaining]
	}
	for index := range target {
		target[index] = reader.pattern[reader.offset]
		reader.offset++
		if reader.offset >= len(reader.pattern) {
			reader.offset = 0
		}
	}
	reader.sent.Add(int64(len(target)))
	return len(target), nil
}

func newClient(insecureTLS bool) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DisableCompression = true
	transport.MaxIdleConns = 4
	transport.MaxIdleConnsPerHost = 2
	if insecureTLS {
		transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} // #nosec G402 -- explicit agent opt-in.
	}
	return &http.Client{Transport: transport}
}

func statusFromContext(ctx context.Context) string {
	cause := context.Cause(ctx)
	if errors.Is(cause, ErrCanceled) {
		return StatusCanceled
	}
	if errors.Is(cause, ErrTimeout) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return StatusTimedOut
	}
	return StatusFailed
}

func contextError(ctx context.Context) error {
	status := statusFromContext(ctx)
	if status == StatusCanceled {
		return ErrCanceled
	}
	if status == StatusTimedOut {
		return ErrTimeout
	}
	return ctx.Err()
}

func averageDuration(values []time.Duration) time.Duration {
	if len(values) == 0 {
		return 0
	}
	var total time.Duration
	for _, value := range values {
		total += value
	}
	return total / time.Duration(len(values))
}

func jitterDuration(values []time.Duration) time.Duration {
	if len(values) < 2 {
		return 0
	}
	var total time.Duration
	for index := 1; index < len(values); index++ {
		difference := values[index] - values[index-1]
		if difference < 0 {
			difference = -difference
		}
		total += difference
	}
	return total / time.Duration(len(values)-1)
}

func milliseconds(value time.Duration) *float64 {
	result := float64(value) / float64(time.Millisecond)
	return &result
}

func bitsPerSecond(bytes int64, elapsed time.Duration) float64 {
	if elapsed <= 0 || bytes <= 0 {
		return 0
	}
	return float64(bytes) * 8 / elapsed.Seconds() / 1_000_000
}
