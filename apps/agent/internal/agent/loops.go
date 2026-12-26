package agent

import (
	"context"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/collectors"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

func (runtime *Runtime) startLoops() {
	if runtime.stopping.Load() {
		return
	}
	runtime.loopsMu.Lock()
	defer runtime.loopsMu.Unlock()
	if runtime.stopping.Load() {
		return
	}
	if runtime.loopsCancel != nil {
		runtime.loopsCancel()
		// Wait for the previous generation to leave before starting a new
		// one, so a stateful collector is never run concurrently with its
		// replacement.
		runtime.loopsWG.Wait()
		runtime.loopsCancel = nil
	}
	ctx, cancel := context.WithCancel(runtime.rootCtx)
	runtime.loopsCancel = cancel
	generation := runtime.loopsGeneration.Add(1)

	cfg := runtime.cfg.Load()
	launch := func(name string, interval time.Duration, immediate bool, task func(context.Context) error) {
		if runtime.loopProbe != nil {
			if replacement := runtime.loopProbe(name); replacement != nil {
				task = replacement
			}
		}
		runtime.loopsWG.Add(1)
		go func() {
			defer runtime.loopsWG.Done()
			runtime.runPeriodic(ctx, generation, name, interval, immediate, task)
		}()
	}

	launch("heartbeat", shared.HeartbeatInterval(cfg.Intervals), true, func(context.Context) error {
		runtime.sendHeartbeat()
		return nil
	})
	launch("snapshot", shared.SnapshotInterval(cfg.Intervals), true, func(context.Context) error {
		runtime.emitSnapshot()
		return nil
	})
	interval := func(key string) time.Duration {
		return time.Duration(shared.CollectionInterval(cfg.Intervals, key)) * time.Millisecond
	}
	if runtime.collectorEnabled(protocol.CollectorCPU) {
		launch("cpu", interval("cpu"), true, runtime.collectCPU)
	}
	if runtime.collectorEnabled(protocol.CollectorMemory) {
		launch("memory", interval("memory"), true, runtime.collectMemory)
	}
	if runtime.collectorEnabled(protocol.CollectorNetwork) {
		launch("network", interval("network"), true, runtime.collectNetwork)
	}
	if runtime.collectorEnabled(protocol.CollectorDiskIO) {
		launch("diskio", interval("diskio"), true, runtime.collectDisks)
	}
	if runtime.collectorEnabled(protocol.CollectorFilesystem) {
		launch("filesystem", interval("filesystem"), true, runtime.collectFilesystems)
	}
	if runtime.collectorEnabled(protocol.CollectorTemperature) {
		launch("temperature", interval("temperature"), true, runtime.collectTemperatures)
	}
	if runtime.collectorEnabled(protocol.CollectorProcesses) {
		launch("processes", interval("processes"), true, runtime.collectProcesses)
	}
	if runtime.collectorEnabled(protocol.CollectorGPU) {
		launch("gpu", interval("gpu"), true, runtime.collectGPU)
	}
	if runtime.collectorEnabled(protocol.CollectorDocker) && cfg.DockerEnabled {
		launch("docker", interval("docker"), true, runtime.collectContainers)
	}
	if runtime.collectorEnabled(protocol.CollectorSystemd) {
		launch("systemd", interval("systemd"), true, runtime.collectServices)
	}
	if runtime.collectorEnabled(protocol.CollectorUpdates) && cfg.UpdatesEnabled {
		launch("updates", interval("updates"), true, runtime.collectUpdates)
	}
	if runtime.collectorEnabled(protocol.CollectorHardware) {
		launch("hardware", interval("hardware"), false, runtime.refreshInventory)
	}
	if runtime.collectorEnabled(protocol.CollectorTailscale) {
		launch("tailscale", interval("tailscale"), false, runtime.refreshTailscale)
	}
	launch("latency", 5*time.Second, false, func(ctx context.Context) error {
		runtime.runDueLatencyProbes(ctx, false)
		return nil
	})
}

func (runtime *Runtime) runPeriodic(ctx context.Context, generation int64, name string, interval time.Duration, immediate bool, task func(context.Context) error) {
	if interval <= 0 {
		interval = time.Second
	}
	run := func() {
		if ctx.Err() != nil || runtime.stopping.Load() || runtime.loopsGeneration.Load() != generation {
			return
		}
		if runtime.collectorBackoffActive(name) {
			return
		}
		if err := task(ctx); err != nil && ctx.Err() == nil && !runtime.stopping.Load() {
			runtime.log.Debug("scheduled task failed", map[string]any{"task": name, "error": err.Error()})
		}
	}
	if immediate {
		run()
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if runtime.loopsGeneration.Load() != generation {
				return
			}
			run()
		}
	}
}

func (runtime *Runtime) sendHeartbeat() {
	uptime, err := collectors.ReadUptime(runtime.set.Root)
	var uptimePointer *int64
	if err == nil {
		uptimePointer = &uptime
	}
	runtime.sendWithSeq(func(seq int64) any {
		return protocol.HeartbeatMessage{
			Type:          "heartbeat",
			Seq:           seq,
			BootID:        runtime.bootID,
			SessionID:     runtime.sessionID,
			SentAt:        runtime.nowMillis(),
			UptimeSeconds: uptimePointer,
		}
	})
}
