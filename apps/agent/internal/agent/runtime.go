package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/buildinfo"
	"github.com/virgile953/rackonte/apps/agent/internal/collectors"
	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/latency"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// Runtime is the Go agent. All long-running work is split into independent
// loops: heartbeat, snapshot emission, one loop per collector, latency probes,
// and the WebSocket session. No collector call runs on the read loop.
type Runtime struct {
	log         *logging.Logger
	set         *collectors.Set
	prober      *latency.Prober
	cfg         atomic.Pointer[config.Config]
	localConfig config.Config
	remoteMu    sync.Mutex
	remoteState *remoteCacheState

	bootID    string
	sessionID string
	startedAt int64

	rootCtx context.Context
	cancel  context.CancelFunc
	done    chan struct{}

	stopping atomic.Bool
	stopOnce sync.Once

	loopsMu         sync.Mutex
	loopsCancel     context.CancelFunc
	loopsGeneration atomic.Int64
	loopsWG         sync.WaitGroup
	// loopProbe is a test instrumentation seam. When set, it may replace a
	// scheduled task by name; production leaves it nil.
	loopProbe func(name string) func(context.Context) error

	sendMu       sync.Mutex
	flushMu      sync.Mutex
	latencyRunMu sync.Mutex
	speedtestMu  sync.Mutex

	mu             sync.Mutex
	seq            int64
	session        *agentSession
	outstandingSeq int64
	ackTimer       *time.Timer
	state          runtimeState
	collectors     map[string]*protocol.CollectorState
	retryAfter     map[string]time.Time
	queue          *telemetryQueue
	commands       map[string]struct{}
	latency        latencyState
	speedtestID    string
	speedtestStop  context.CancelCauseFunc
	speedtestRun   bool
	iperf3Path     string
}

type runtimeState struct {
	system           *protocol.SystemInventory
	hardware         *protocol.HardwareInventory
	tailscale        *protocol.TailscaleInfo
	cpu              *protocol.CpuSample
	memory           *protocol.MemorySample
	filesystems      []protocol.FilesystemSample
	disks            []protocol.DiskSample
	network          []protocol.NetworkInterfaceSample
	temperatures     []protocol.TemperatureSample
	gpus             []protocol.GpuSample
	containers       []protocol.Container
	services         []protocol.Service
	updates          *protocol.Updates
	processReport    collectors.ProcessCollection
	hasProcessReport bool
}

// New creates an unstarted runtime.
func New(cfg config.Config, logger *logging.Logger) *Runtime {
	if logger == nil {
		logger = logging.New(cfg.LogLevel)
	}
	pointer := cfg.Clone()
	runtime := &Runtime{
		log:        logger,
		set:        collectors.NewSet(),
		prober:     latency.New(),
		iperf3Path: strings.TrimSpace(cfg.Iperf3Path),
		bootID:     "unknown-boot",
		sessionID:  shared.NewUUID(),
		startedAt:  time.Now().UnixMilli(),
		done:       make(chan struct{}),
		collectors: make(map[string]*protocol.CollectorState, len(protocol.CollectorKeys)),
		retryAfter: make(map[string]time.Time, len(protocol.CollectorKeys)),
		queue:      newTelemetryQueue(cfg.BufferLimit),
		commands:   make(map[string]struct{}),
		latency: latencyState{
			due:     make(map[string]int64),
			reports: make([]protocol.LatencyMeasurement, 0, protocol.MaxLatencyMeasurements),
		},
	}
	runtime.cfg.Store(&pointer)
	runtime.localConfig = cfg.Clone()
	runtime.state.filesystems = make([]protocol.FilesystemSample, 0)
	runtime.state.disks = make([]protocol.DiskSample, 0)
	runtime.state.network = make([]protocol.NetworkInterfaceSample, 0)
	runtime.state.temperatures = make([]protocol.TemperatureSample, 0)
	runtime.state.gpus = make([]protocol.GpuSample, 0)
	runtime.state.containers = make([]protocol.Container, 0)
	runtime.state.services = make([]protocol.Service, 0)
	runtime.state.processReport = collectors.ProcessCollection{Processes: []protocol.ProcessSample{}}
	for _, key := range protocol.CollectorKeys {
		state := &protocol.CollectorState{
			Key:    key,
			Detail: shared.Ptr("Awaiting first collection"),
			Reason: shared.Ptr(protocol.CollectorReasonTemporarilyUnavailable),
		}
		if !collectors.IsCollectorSupported(key) {
			unsupported := false
			state.Available = false
			state.Supported = &unsupported
			state.Reason = shared.Ptr(protocol.CollectorReasonUnsupportedPlatform)
			state.Detail = shared.Ptr("Unsupported on Windows")
		}
		runtime.collectors[key] = state
	}
	return runtime
}

// Done is closed once the runtime has stopped.
func (runtime *Runtime) Done() <-chan struct{} { return runtime.done }

// Config returns a copy of the current configuration.
func (runtime *Runtime) Config() config.Config { return runtime.cfg.Load().Clone() }

// Start performs the initial inventory read, starts collector loops, and starts
// connecting. It returns as soon as the runtime is running; use Done to wait for
// a fatal/revoked shutdown.
func (runtime *Runtime) Start(parent context.Context) error {
	cfg := runtime.cfg.Load()
	if cfg.MachineID == "" || cfg.Credential == "" {
		return fmt.Errorf("Agent is not enrolled")
	}
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithCancel(parent)
	runtime.rootCtx = ctx
	runtime.cancel = cancel
	runtime.bootID = shared.TruncateBytes(runtime.set.BootID(), 128)
	runtime.loadRemoteConfigAtStartup()
	cfg = runtime.cfg.Load()
	runtime.log.Info("agent starting", map[string]any{
		"machineId": cfg.MachineID,
		"bootId":    runtime.bootID,
		"sessionId": runtime.sessionID,
		"version":   buildinfo.Version,
		"commit":    buildinfo.Commit,
		"builtAt":   buildinfo.BuildTimestamp,
	})

	var system protocol.SystemInventory
	if err := runBounded(ctx, 10*time.Second, func(context.Context) error {
		value, collectErr := runtime.set.System()
		system = value
		return collectErr
	}); err != nil {
		return fmt.Errorf("Unable to collect base system inventory: %w", err)
	}
	var hardware protocol.HardwareInventory
	if err := runBounded(ctx, 30*time.Second, func(taskCtx context.Context) error {
		value, collectErr := runtime.set.Hardware(taskCtx)
		hardware = value
		return collectErr
	}); err != nil {
		return fmt.Errorf("Unable to collect base hardware inventory: %w", err)
	}
	var tailscale *protocol.TailscaleInfo
	if err := runBounded(ctx, 15*time.Second, func(taskCtx context.Context) error {
		value, collectErr := runtime.set.Tailscale(taskCtx)
		tailscale = value
		return collectErr
	}); err != nil {
		if _, classified := collectors.UnavailableReason(err); !classified {
			runtime.log.Warn("tailscale unavailable at startup", map[string]any{"error": err.Error()})
		}
		runtime.markFailure(protocol.CollectorTailscale, err)
	} else {
		runtime.markSuccess(protocol.CollectorTailscale)
	}
	runtime.mu.Lock()
	runtime.state.system = &system
	runtime.state.hardware = &hardware
	runtime.state.tailscale = tailscale
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorHardware)
	runtime.syncDisabledCollectors()
	runtime.startLoops()
	go runtime.connectionLoop()
	return nil
}

// Stop shuts the runtime down, sends a shutdown message when connected, and
// closes Done. It is idempotent.
func (runtime *Runtime) Stop(reason string) {
	runtime.stopOnce.Do(func() {
		switch reason {
		case "service-stop", "signal", "manual", "system":
		default:
			reason = "manual"
		}
		runtime.stopping.Store(true)
		runtime.loopsMu.Lock()
		if runtime.loopsCancel != nil {
			runtime.loopsCancel()
			runtime.loopsCancel = nil
		}
		runtime.loopsMu.Unlock()
		runtime.loopsWG.Wait()
		if runtime.cancel != nil {
			runtime.cancel()
		}
		runtime.mu.Lock()
		session := runtime.session
		if runtime.ackTimer != nil {
			runtime.ackTimer.Stop()
			runtime.ackTimer = nil
		}
		runtime.outstandingSeq = 0
		announced := session != nil && session.announced.Load()
		runtime.mu.Unlock()
		if session != nil {
			if announced {
				runtime.sendShutdownMessage(session, reason)
				time.Sleep(shutdownGrace)
			}
			session.shutdown(1000, "agent shutdown")
		}
		close(runtime.done)
		runtime.log.Info("agent stopped", map[string]any{"reason": reason})
	})
}

// sendShutdownMessage allocates the shutdown sequence and enqueues it while
// holding the same send lock as ordinary messages, preserving sequence order.
func (runtime *Runtime) sendShutdownMessage(session *agentSession, reason string) bool {
	runtime.sendMu.Lock()
	defer runtime.sendMu.Unlock()
	runtime.mu.Lock()
	seq := runtime.nextSeqLocked()
	runtime.mu.Unlock()
	data, err := json.Marshal(protocol.ShutdownMessage{
		Type:      "shutdown",
		Seq:       seq,
		BootID:    runtime.bootID,
		SessionID: runtime.sessionID,
		At:        runtime.nowMillis(),
		Reason:    reason,
	})
	if err != nil || len(data) > protocol.AgentMessageMaxBytes {
		return false
	}
	return session.enqueue(data)
}

func (runtime *Runtime) nowMillis() int64 { return time.Now().UnixMilli() }

func (runtime *Runtime) isEnabled(key string) bool {
	cfg := runtime.cfg.Load()
	if cfg.EnabledCollectors == nil {
		return true
	}
	for _, enabled := range cfg.EnabledCollectors {
		if enabled == key {
			return true
		}
	}
	return false
}

// collectorEnabled reports whether key should be scheduled: both selected by
// configuration and implemented on this platform.
func (runtime *Runtime) collectorEnabled(key string) bool {
	return collectors.IsCollectorSupported(key) && runtime.isEnabled(key)
}

// dependencyRetryDelay bounds retries of collectors whose optional external
// dependency is missing or inaccessible. Transient-unavailable failures retry
// at the collector's normal interval instead. Manual refresh commands bypass
// this backoff.
const dependencyRetryDelay = 5 * time.Minute

func (runtime *Runtime) collectorBackoffActive(key string) bool {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	until, ok := runtime.retryAfter[key]
	return ok && time.Now().Before(until)
}

func copyBool(value *bool) *bool {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

func (runtime *Runtime) nextSeqLocked() int64 {
	runtime.seq++
	return runtime.seq
}

// sendWithSeq serializes sequence allocation with enqueue order. The server
// drops a top-level message whose seq is not greater than the last one it saw,
// so allocation and sending must be atomic across goroutines.
func (runtime *Runtime) sendWithSeq(build func(seq int64) any) bool {
	runtime.sendMu.Lock()
	defer runtime.sendMu.Unlock()
	runtime.mu.Lock()
	session := runtime.session
	if session == nil || !session.announced.Load() || runtime.stopping.Load() {
		runtime.mu.Unlock()
		return false
	}
	seq := runtime.nextSeqLocked()
	runtime.mu.Unlock()
	message := build(seq)
	data, err := json.Marshal(message)
	if err != nil {
		runtime.log.Warn("message encoding failed", map[string]any{"error": err.Error()})
		return false
	}
	if len(data) > protocol.AgentMessageMaxBytes {
		runtime.log.Warn("refusing to send oversized message", map[string]any{"length": len(data)})
		return false
	}
	if !session.enqueue(data) {
		runtime.log.Warn("websocket send queue full", map[string]any{"sessionId": runtime.sessionID})
		go session.shutdown(1011, "send queue full")
		return false
	}
	return true
}

// sendRaw serializes sends but does not allocate a sequence. It is used for
// telemetry batches, command results and latency reports, whose schemas have no
// top-level seq field.
func (runtime *Runtime) sendRaw(message any) bool {
	data, err := json.Marshal(message)
	if err != nil {
		runtime.log.Warn("message encoding failed", map[string]any{"error": err.Error()})
		return false
	}
	if len(data) > protocol.AgentMessageMaxBytes {
		runtime.log.Warn("refusing to send oversized message", map[string]any{"length": len(data)})
		return false
	}
	runtime.sendMu.Lock()
	defer runtime.sendMu.Unlock()
	runtime.mu.Lock()
	session := runtime.session
	announced := session != nil && session.announced.Load()
	runtime.mu.Unlock()
	if !announced || runtime.stopping.Load() {
		return false
	}
	if !session.enqueue(data) {
		runtime.log.Warn("websocket send queue full", map[string]any{"sessionId": runtime.sessionID})
		go session.shutdown(1011, "send queue full")
		return false
	}
	return true
}

func (runtime *Runtime) sendOnSessionRaw(session *agentSession, message any) bool {
	data, err := json.Marshal(message)
	if err != nil {
		return false
	}
	if len(data) > protocol.AgentMessageMaxBytes {
		runtime.log.Warn("refusing to send oversized message", map[string]any{"length": len(data)})
		return false
	}
	runtime.sendMu.Lock()
	defer runtime.sendMu.Unlock()
	return session.enqueue(data)
}

func (runtime *Runtime) markSuccess(key string) {
	runtime.mu.Lock()
	state := runtime.collectors[key]
	if state == nil || (state.Supported != nil && !*state.Supported) {
		runtime.mu.Unlock()
		return
	}
	changed := !state.Available || state.LastError != nil || state.Reason != nil
	now := runtime.nowMillis()
	state.Available = true
	state.Detail = nil
	state.Reason = nil
	state.LastSuccessAt = &now
	state.LastError = nil
	delete(runtime.retryAfter, key)
	runtime.mu.Unlock()
	if changed {
		runtime.queueCollectorStatus()
	}
}

func (runtime *Runtime) markUnavailable(key, detail string) {
	runtime.markUnavailableWithReason(key, detail, protocol.CollectorReasonTemporarilyUnavailable)
}

func (runtime *Runtime) markUnavailableWithReason(key, detail, reason string) {
	detail = shared.TruncateBytes(detail, 500)
	runtime.mu.Lock()
	state := runtime.collectors[key]
	if state == nil || (state.Supported != nil && !*state.Supported) {
		runtime.mu.Unlock()
		return
	}
	changed := state.Available || state.Detail == nil || *state.Detail != detail || state.Reason == nil || *state.Reason != reason
	state.Available = false
	state.Detail = &detail
	state.Reason = &reason
	if reason == protocol.CollectorReasonMissingDependency || reason == protocol.CollectorReasonPermissionDenied {
		runtime.retryAfter[key] = time.Now().Add(dependencyRetryDelay)
	} else {
		delete(runtime.retryAfter, key)
	}
	runtime.mu.Unlock()
	if changed {
		runtime.log.Info("collector unavailable", map[string]any{"collector": key, "detail": detail, "reason": reason})
		runtime.queueCollectorStatus()
	}
}

func (runtime *Runtime) markFailure(key string, failure error) {
	if errors.Is(failure, context.Canceled) {
		// A loop restart or shutdown cancels in-flight collector work; that is
		// not a collector fault and should not overwrite its last status.
		return
	}
	if reason, ok := collectors.UnavailableReason(failure); ok {
		runtime.markUnavailableWithReason(key, failure.Error(), reason)
		return
	}
	message := shared.TruncateBytes(failure.Error(), 500)
	runtime.mu.Lock()
	state := runtime.collectors[key]
	if state == nil || (state.Supported != nil && !*state.Supported) {
		runtime.mu.Unlock()
		return
	}
	changed := state.Available || state.LastError == nil || *state.LastError != message ||
		state.Reason == nil || *state.Reason != protocol.CollectorReasonFailed || state.Detail != nil
	now := runtime.nowMillis()
	state.Available = false
	state.Detail = nil
	state.LastErrorAt = &now
	state.LastError = &message
	reason := protocol.CollectorReasonFailed
	state.Reason = &reason
	delete(runtime.retryAfter, key)
	runtime.mu.Unlock()
	runtime.log.Warn("collector failed", map[string]any{"collector": key, "error": message})
	if changed {
		runtime.queueCollectorStatus()
	}
}

func (runtime *Runtime) queueCollectorStatus() {
	runtime.sendCollectorStatus()
}

func (runtime *Runtime) collectorsSnapshot() []protocol.CollectorState {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	states := make([]protocol.CollectorState, 0, len(protocol.CollectorKeys))
	for _, key := range protocol.CollectorKeys {
		if !runtime.isEnabled(key) {
			continue
		}
		state := runtime.collectors[key]
		if state == nil {
			continue
		}
		states = append(states, protocol.CollectorState{
			Key:           state.Key,
			Available:     state.Available,
			Supported:     copyBool(state.Supported),
			Reason:        copyString(state.Reason),
			Detail:        copyString(state.Detail),
			LastSuccessAt: copyInt64(state.LastSuccessAt),
			LastErrorAt:   copyInt64(state.LastErrorAt),
			LastError:     copyString(state.LastError),
		})
	}
	return states
}

func (runtime *Runtime) sendCollectorStatus() {
	states := runtime.collectorsSnapshot()
	runtime.sendWithSeq(func(seq int64) any {
		return protocol.CollectorStatusMessage{
			Type:       "collector_status",
			Seq:        seq,
			BootID:     runtime.bootID,
			SessionID:  runtime.sessionID,
			ObservedAt: runtime.nowMillis(),
			Collectors: states,
		}
	})
}

func (runtime *Runtime) sendInventory() {
	runtime.mu.Lock()
	system := runtime.state.system
	hardware := runtime.state.hardware
	tailscale := runtime.state.tailscale
	runtime.mu.Unlock()
	if system == nil || hardware == nil {
		return
	}
	runtime.sendWithSeq(func(seq int64) any {
		return protocol.InventoryMessage{
			Type:       "inventory",
			Seq:        seq,
			BootID:     runtime.bootID,
			SessionID:  runtime.sessionID,
			ObservedAt: runtime.nowMillis(),
			Inventory: protocol.Inventory{
				Hardware:    *hardware,
				System:      *system,
				CollectedAt: runtime.nowMillis(),
			},
			Tailscale: tailscale,
		}
	})
}

func (runtime *Runtime) sendUpdates() {
	runtime.mu.Lock()
	updates := runtime.state.updates
	runtime.mu.Unlock()
	if updates == nil {
		return
	}
	runtime.sendWithSeq(func(seq int64) any {
		return protocol.UpdatesMessage{
			Type:       "updates",
			Seq:        seq,
			BootID:     runtime.bootID,
			SessionID:  runtime.sessionID,
			ObservedAt: runtime.nowMillis(),
			Updates:    *updates,
		}
	})
}

func (runtime *Runtime) sendContainers() {
	runtime.mu.Lock()
	containers := append([]protocol.Container{}, runtime.state.containers...)
	runtime.mu.Unlock()
	runtime.sendWithSeq(func(seq int64) any {
		return protocol.ContainersMessage{
			Type:       "containers",
			Seq:        seq,
			BootID:     runtime.bootID,
			SessionID:  runtime.sessionID,
			ObservedAt: runtime.nowMillis(),
			Containers: containers,
		}
	})
}

func (runtime *Runtime) sendServices() {
	runtime.mu.Lock()
	services := append([]protocol.Service{}, runtime.state.services...)
	runtime.mu.Unlock()
	runtime.sendWithSeq(func(seq int64) any {
		return protocol.ServicesMessage{
			Type:       "services",
			Seq:        seq,
			BootID:     runtime.bootID,
			SessionID:  runtime.sessionID,
			ObservedAt: runtime.nowMillis(),
			Services:   services,
		}
	})
}

func (runtime *Runtime) sendProcesses() {
	runtime.mu.Lock()
	report := runtime.state.processReport
	hasReport := runtime.state.hasProcessReport
	runtime.mu.Unlock()
	if !hasReport || len(report.Processes) == 0 {
		return
	}
	runtime.sendWithSeq(func(seq int64) any {
		return protocol.ProcessesMessage{
			Type:              "processes",
			Seq:               seq,
			BootID:            runtime.bootID,
			SessionID:         runtime.sessionID,
			ObservedAt:        report.ObservedAt,
			TotalProcessCount: report.TotalProcessCount,
			Processes:         report.Processes,
		}
	})
}

func (runtime *Runtime) emitSnapshot() {
	uptime, err := collectors.ReadUptime(runtime.set.Root)
	if err != nil {
		runtime.log.Warn("unable to read uptime; skipping telemetry snapshot", map[string]any{"error": err.Error()})
		return
	}
	runtime.mu.Lock()
	if runtime.state.cpu == nil || runtime.state.memory == nil {
		runtime.mu.Unlock()
		return
	}
	cpu := *runtime.state.cpu
	if len(runtime.state.temperatures) > 0 {
		maximum := runtime.state.temperatures[0].Celsius
		for _, sample := range runtime.state.temperatures[1:] {
			if sample.Celsius > maximum {
				maximum = sample.Celsius
			}
		}
		cpu.TemperatureMaxC = &maximum
	}
	filesystems := append([]protocol.FilesystemSample{}, runtime.state.filesystems...)
	disks := append([]protocol.DiskSample{}, runtime.state.disks...)
	network := append([]protocol.NetworkInterfaceSample{}, runtime.state.network...)
	temperatures := append([]protocol.TemperatureSample{}, runtime.state.temperatures...)
	gpus := append([]protocol.GpuSample{}, runtime.state.gpus...)
	var processCount *int
	if runtime.state.system != nil {
		processCount = copyInt(runtime.state.system.ProcessCount)
	}
	item := protocol.TelemetryItem{
		Seq:        runtime.nextSeqLocked(),
		ObservedAt: runtime.nowMillis(),
		Snapshot: protocol.TelemetrySnapshot{
			CPU:           cpu,
			Memory:        *runtime.state.memory,
			UptimeSeconds: uptime,
			ProcessCount:  processCount,
			Filesystems:   filesystems,
			Disks:         disks,
			Network:       network,
			Temperatures:  temperatures,
			GPUs:          gpus,
		},
	}
	runtime.queue.push(item)
	dropped := runtime.queue.takeDropped()
	runtime.mu.Unlock()
	if dropped > 0 {
		runtime.log.Warn("telemetry buffer overflow", map[string]any{"droppedSamples": dropped})
	}
	runtime.flushQueue()
}

func (runtime *Runtime) flushQueue() {
	runtime.flushMu.Lock()
	defer runtime.flushMu.Unlock()
	if runtime.stopping.Load() {
		return
	}
	runtime.mu.Lock()
	session := runtime.session
	if session == nil || !session.announced.Load() || runtime.outstandingSeq != 0 || runtime.queue.len() == 0 {
		runtime.mu.Unlock()
		return
	}
	maxBytes := protocol.AgentMessageMaxBytes * 4 / 5
	batch := runtime.queue.batch(protocol.MaxTelemetryBatchItems, maxBytes)
	runtime.mu.Unlock()
	if len(batch) == 0 {
		return
	}
	build := func(items []protocol.TelemetryItem) ([]byte, error) {
		return json.Marshal(protocol.TelemetryBatchMessage{
			Type:      "telemetry_batch",
			BootID:    runtime.bootID,
			SessionID: runtime.sessionID,
			Items:     items,
		})
	}
	data, err := build(batch)
	if err != nil {
		runtime.log.Warn("telemetry batch encoding failed", map[string]any{"error": err.Error()})
		return
	}
	for len(data) > protocol.AgentMessageMaxBytes && len(batch) > 1 {
		batch = batch[:len(batch)-1]
		data, err = build(batch)
		if err != nil {
			return
		}
	}
	if len(data) > protocol.AgentMessageMaxBytes || len(batch) == 0 {
		oversized := batch[0].Seq
		runtime.mu.Lock()
		runtime.queue.dropSeq(oversized)
		runtime.mu.Unlock()
		runtime.log.Warn("dropped oversized telemetry sample", map[string]any{"seq": oversized})
		return
	}
	last := batch[len(batch)-1].Seq
	runtime.mu.Lock()
	if runtime.session != session || !session.announced.Load() || runtime.outstandingSeq != 0 {
		runtime.mu.Unlock()
		return
	}
	runtime.outstandingSeq = last
	runtime.ackTimer = time.AfterFunc(ackTimeout, func() {
		runtime.mu.Lock()
		matched := runtime.outstandingSeq == last && runtime.session == session
		runtime.mu.Unlock()
		if !matched {
			return
		}
		runtime.log.Warn("telemetry acknowledgement timed out; reconnecting", map[string]any{"seq": last})
		session.shutdown(4002, "ack timeout")
	})
	runtime.mu.Unlock()
	if !session.enqueue(data) {
		runtime.mu.Lock()
		if runtime.outstandingSeq == last {
			runtime.outstandingSeq = 0
			if runtime.ackTimer != nil {
				runtime.ackTimer.Stop()
				runtime.ackTimer = nil
			}
		}
		runtime.mu.Unlock()
		session.shutdown(1011, "send queue full")
		return
	}
	dropped := runtime.queue.takeDropped()
	if dropped > 0 {
		runtime.log.Warn("telemetry buffer overflow", map[string]any{"droppedSamples": dropped})
	}
}

func (runtime *Runtime) handleAck(seq int64) {
	flushed := false
	runtime.mu.Lock()
	if runtime.outstandingSeq != 0 && seq == runtime.outstandingSeq {
		runtime.queue.ack(seq)
		runtime.outstandingSeq = 0
		if runtime.ackTimer != nil {
			runtime.ackTimer.Stop()
			runtime.ackTimer = nil
		}
		flushed = true
	}
	runtime.mu.Unlock()
	if flushed {
		runtime.flushQueue()
	}
}

func (runtime *Runtime) clearSessionState(session *agentSession) {
	runtime.mu.Lock()
	if runtime.session == session {
		runtime.session = nil
	}
	if runtime.ackTimer != nil {
		runtime.ackTimer.Stop()
		runtime.ackTimer = nil
	}
	runtime.outstandingSeq = 0
	runtime.mu.Unlock()
}

func copyString(value *string) *string {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

func copyInt64(value *int64) *int64 {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

func copyInt(value *int) *int {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}
