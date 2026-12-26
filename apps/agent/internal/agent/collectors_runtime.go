package agent

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/collectors"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

const (
	timeoutCPU         = 10 * time.Second
	timeoutMemory      = 10 * time.Second
	timeoutNetwork     = 10 * time.Second
	timeoutDiskIO      = 10 * time.Second
	timeoutFilesystem  = 15 * time.Second
	timeoutTemperature = 10 * time.Second
	timeoutProcesses   = 20 * time.Second
	timeoutGPU         = 10 * time.Second
	timeoutDocker      = 30 * time.Second
	timeoutSystemd     = 25 * time.Second
	timeoutUpdates     = 60 * time.Second
	timeoutInventory   = 30 * time.Second
	timeoutTailscale   = 15 * time.Second
)

// runBounded runs a collector function in its own goroutine and returns after
// the deadline even if the underlying system call never returns. A blocked
// collector can leak that goroutine, but it can never block heartbeat,
// WebSocket or other collectors.
func runBounded(parent context.Context, timeout time.Duration, task func(context.Context) error) error {
	if err := parent.Err(); err != nil {
		return err
	}
	taskCtx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	result := make(chan error, 1)
	go func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				result <- fmt.Errorf("collector panic: %v", recovered)
			}
		}()
		result <- task(taskCtx)
	}()
	select {
	case <-taskCtx.Done():
		if err := parent.Err(); err != nil {
			return err
		}
		return fmt.Errorf("collector deadline exceeded after %s", timeout)
	case err := <-result:
		return err
	}
}

func (runtime *Runtime) collectCPU(ctx context.Context) error {
	var sample protocol.CpuSample
	err := runBounded(ctx, timeoutCPU, func(context.Context) error {
		value, collectErr := runtime.set.CPU()
		sample = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorCPU, err)
		return err
	}
	runtime.mu.Lock()
	runtime.state.cpu = &sample
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorCPU)
	return nil
}

func (runtime *Runtime) collectMemory(ctx context.Context) error {
	var sample protocol.MemorySample
	err := runBounded(ctx, timeoutMemory, func(context.Context) error {
		value, collectErr := runtime.set.Memory()
		sample = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorMemory, err)
		return err
	}
	runtime.mu.Lock()
	runtime.state.memory = &sample
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorMemory)
	return nil
}

func (runtime *Runtime) collectNetwork(ctx context.Context) error {
	var samples []protocol.NetworkInterfaceSample
	err := runBounded(ctx, timeoutNetwork, func(context.Context) error {
		value, collectErr := runtime.set.Network()
		samples = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorNetwork, err)
		return err
	}
	if samples == nil {
		samples = []protocol.NetworkInterfaceSample{}
	}
	runtime.mu.Lock()
	runtime.state.network = samples
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorNetwork)
	return nil
}

func (runtime *Runtime) collectDisks(ctx context.Context) error {
	var samples []protocol.DiskSample
	err := runBounded(ctx, timeoutDiskIO, func(context.Context) error {
		value, collectErr := runtime.set.Disks()
		samples = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorDiskIO, err)
		return err
	}
	if samples == nil {
		samples = []protocol.DiskSample{}
	}
	runtime.mu.Lock()
	runtime.state.disks = samples
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorDiskIO)
	return nil
}

func (runtime *Runtime) collectFilesystems(ctx context.Context) error {
	var samples []protocol.FilesystemSample
	err := runBounded(ctx, timeoutFilesystem, func(taskCtx context.Context) error {
		value, collectErr := runtime.set.Filesystems(taskCtx)
		samples = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorFilesystem, err)
		return err
	}
	if samples == nil {
		samples = []protocol.FilesystemSample{}
	}
	runtime.mu.Lock()
	runtime.state.filesystems = samples
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorFilesystem)
	return nil
}

func (runtime *Runtime) collectTemperatures(ctx context.Context) error {
	var samples []protocol.TemperatureSample
	err := runBounded(ctx, timeoutTemperature, func(taskCtx context.Context) error {
		value, collectErr := runtime.set.TemperaturesContext(taskCtx)
		samples = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorTemperature, err)
		return err
	}
	if samples == nil {
		samples = []protocol.TemperatureSample{}
	}
	runtime.mu.Lock()
	runtime.state.temperatures = samples
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorTemperature)
	return nil
}

func (runtime *Runtime) collectProcesses(ctx context.Context) error {
	var collection collectors.ProcessCollection
	err := runBounded(ctx, timeoutProcesses, func(taskCtx context.Context) error {
		value, collectErr := runtime.set.Processes(taskCtx)
		collection = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorProcesses, err)
		return err
	}
	runtime.mu.Lock()
	runtime.state.processReport = collection
	runtime.state.hasProcessReport = true
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorProcesses)
	runtime.sendProcesses()
	return nil
}

func (runtime *Runtime) collectGPU(ctx context.Context) error {
	var samples []protocol.GpuSample
	err := runBounded(ctx, timeoutGPU, func(taskCtx context.Context) error {
		value, collectErr := runtime.set.GPUs(taskCtx)
		samples = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorGPU, err)
		return err
	}
	if samples == nil {
		samples = []protocol.GpuSample{}
	}
	runtime.mu.Lock()
	runtime.state.gpus = samples
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorGPU)
	return nil
}

func (runtime *Runtime) collectContainers(ctx context.Context) error {
	cfg := runtime.cfg.Load()
	if !collectors.IsCollectorSupported(protocol.CollectorDocker) {
		return fmt.Errorf("docker collector is not supported on this platform")
	}
	if !cfg.DockerEnabled {
		runtime.markUnavailableWithReason(protocol.CollectorDocker, "Docker collection is disabled", protocol.CollectorReasonDisabled)
		return nil
	}
	if err := runtime.set.DockerSocketStatus(); err != nil {
		reason, ok := collectors.UnavailableReason(err)
		if !ok {
			reason = protocol.CollectorReasonMissingDependency
		}
		runtime.markUnavailableWithReason(protocol.CollectorDocker, err.Error(), reason)
		return nil
	}
	var containers []protocol.Container
	err := runBounded(ctx, timeoutDocker, func(taskCtx context.Context) error {
		value, collectErr := runtime.set.Containers(taskCtx)
		containers = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorDocker, err)
		return err
	}
	if containers == nil {
		containers = []protocol.Container{}
	}
	runtime.mu.Lock()
	runtime.state.containers = containers
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorDocker)
	return nil
}

func (runtime *Runtime) collectServices(ctx context.Context) error {
	cfg := runtime.cfg.Load()
	services, err := func() ([]protocol.Service, error) {
		var value []protocol.Service
		err := runBounded(ctx, timeoutSystemd, func(taskCtx context.Context) error {
			collected, collectErr := runtime.set.Services(taskCtx, cfg.MonitoredServices)
			value = collected
			return collectErr
		})
		return value, err
	}()
	if err != nil {
		runtime.markFailure(protocol.CollectorSystemd, err)
		return err
	}
	if services == nil {
		services = []protocol.Service{}
	}
	runtime.mu.Lock()
	runtime.state.services = services
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorSystemd)
	runtime.sendServices()
	return nil
}

func (runtime *Runtime) collectUpdates(ctx context.Context) error {
	if !collectors.IsCollectorSupported(protocol.CollectorUpdates) {
		return fmt.Errorf("updates collector is not supported on this platform")
	}
	cfg := runtime.cfg.Load()
	if !cfg.UpdatesEnabled {
		runtime.markUnavailableWithReason(protocol.CollectorUpdates, "Update collection is disabled", protocol.CollectorReasonDisabled)
		return nil
	}
	var updates protocol.Updates
	err := runBounded(ctx, timeoutUpdates, func(taskCtx context.Context) error {
		value, collectErr := runtime.set.Updates(taskCtx)
		updates = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorUpdates, err)
		return err
	}
	runtime.mu.Lock()
	runtime.state.updates = &updates
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorUpdates)
	runtime.sendUpdates()
	return nil
}

func (runtime *Runtime) refreshInventory(ctx context.Context) error {
	var hardware protocol.HardwareInventory
	var system protocol.SystemInventory
	var hardwareErr, systemErr error
	err := runBounded(ctx, timeoutInventory, func(taskCtx context.Context) error {
		var wait sync.WaitGroup
		wait.Add(2)
		go func() {
			defer wait.Done()
			hardware, hardwareErr = runtime.set.Hardware(taskCtx)
		}()
		go func() {
			defer wait.Done()
			system, systemErr = runtime.set.System()
		}()
		wait.Wait()
		if hardwareErr != nil {
			return hardwareErr
		}
		return systemErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorHardware, err)
		return err
	}
	runtime.mu.Lock()
	runtime.state.hardware = &hardware
	runtime.state.system = &system
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorHardware)
	runtime.sendInventory()
	return nil
}

func (runtime *Runtime) refreshTailscale(ctx context.Context) error {
	var tailscale *protocol.TailscaleInfo
	err := runBounded(ctx, timeoutTailscale, func(taskCtx context.Context) error {
		value, collectErr := runtime.set.Tailscale(taskCtx)
		tailscale = value
		return collectErr
	})
	if err != nil {
		runtime.markFailure(protocol.CollectorTailscale, err)
		return err
	}
	runtime.mu.Lock()
	runtime.state.tailscale = tailscale
	runtime.mu.Unlock()
	runtime.markSuccess(protocol.CollectorTailscale)
	runtime.sendInventory()
	return nil
}

func (runtime *Runtime) syncDisabledCollectors() {
	cfg := runtime.cfg.Load()
	for _, key := range protocol.CollectorKeys {
		if !collectors.IsCollectorSupported(key) {
			runtime.mu.Lock()
			state := runtime.collectors[key]
			if state != nil {
				state.Available = false
				unsupported := false
				state.Supported = &unsupported
				state.Reason = shared.Ptr(protocol.CollectorReasonUnsupportedPlatform)
				state.Detail = shared.Ptr("Unsupported on Windows")
			}
			runtime.mu.Unlock()
		}
	}
	if collectors.IsCollectorSupported(protocol.CollectorDocker) && !cfg.DockerEnabled {
		runtime.markUnavailableWithReason(protocol.CollectorDocker, "Docker collection is disabled", protocol.CollectorReasonDisabled)
	}
	if collectors.IsCollectorSupported(protocol.CollectorUpdates) && !cfg.UpdatesEnabled {
		runtime.markUnavailableWithReason(protocol.CollectorUpdates, "Update collection is disabled", protocol.CollectorReasonDisabled)
	}
}
