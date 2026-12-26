package collectors

import (
	"encoding/binary"
	"math"
	"math/bits"
	"sync"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

// collectorError is the shared error string type used by collectors on all
// platforms.
type collectorError string

func (err collectorError) Error() string { return string(err) }

// Windows CPU collection logic lives in this portable file so its delta math
// and sampling state machine can be unit tested on every host. Native Windows
// API calls live in cpu_windows.go.

type winCPUTimes struct {
	User   uint64
	Kernel uint64
	Idle   uint64
}

type winCPUSample struct {
	User   uint64
	System uint64
	Idle   uint64
}

type winCPUSnapshot struct {
	Total winCPUSample
	Cores []winCPUSample
}

type windowsCPUStatic struct {
	LogicalCores  int
	PhysicalCores *int
	FrequencyMhz  *float64
}

type windowsCPUProvider interface {
	SystemTimes() (winCPUTimes, error)
	ProcessorTimes() ([]winCPUTimes, error)
	StaticInfo() windowsCPUStatic
	Sleep(time.Duration)
}

const (
	windowsCPUPrimeInterval = 150 * time.Millisecond
	windowsCPURetryInterval = 100 * time.Millisecond
	windowsCPUMinInterval   = 100 * time.Millisecond
	windowsCPUMaxInterval   = 250 * time.Millisecond
	windowsCPUMaxCores      = 1024
)

type windowsCPUCollector struct {
	mu           sync.Mutex
	provider     windowsCPUProvider
	primed       bool
	total        winCPUSample
	cores        []winCPUSample
	staticLoaded bool
	static       windowsCPUStatic
}

func (collector *windowsCPUCollector) collect(provider windowsCPUProvider) (protocol.CpuSample, error) {
	if provider == nil {
		return protocol.CpuSample{}, collectorError("Windows CPU provider is unavailable")
	}
	collector.mu.Lock()
	defer collector.mu.Unlock()
	if !collector.staticLoaded {
		collector.static = provider.StaticInfo()
		collector.staticLoaded = true
	}
	if !collector.primed {
		return collector.measureFreshLocked(provider, windowsCPUPrimeInterval, windowsCPURetryInterval)
	}
	snapshot, err := readWinCPUSnapshot(provider)
	if err != nil {
		return protocol.CpuSample{}, err
	}
	delta, ok := winCPUSampleDelta(collector.total, snapshot.Total)
	if !ok || winCPUSampleTotal(delta) == 0 {
		return collector.measureFreshLocked(provider, windowsCPUPrimeInterval, windowsCPURetryInterval)
	}
	previous := winCPUSnapshot{Total: collector.total, Cores: collector.cores}
	sample := collector.buildSample(previous, snapshot)
	collector.total = snapshot.Total
	collector.cores = snapshot.Cores
	return sample, nil
}

func (collector *windowsCPUCollector) measureFreshLocked(provider windowsCPUProvider, interval, retryInterval time.Duration) (protocol.CpuSample, error) {
	wait := clampWindowsCPUInterval(interval)
	retryWait := clampWindowsCPUInterval(retryInterval)
	for attempt := 0; attempt < 2; attempt++ {
		start, err := readWinCPUSnapshot(provider)
		if err != nil {
			return protocol.CpuSample{}, err
		}
		provider.Sleep(wait)
		end, err := readWinCPUSnapshot(provider)
		if err != nil {
			return protocol.CpuSample{}, err
		}
		delta, ok := winCPUSampleDelta(start.Total, end.Total)
		if ok && winCPUSampleTotal(delta) > 0 {
			sample := collector.buildSample(start, end)
			collector.total = end.Total
			collector.cores = end.Cores
			collector.primed = true
			return sample, nil
		}
		wait = retryWait
	}
	return protocol.CpuSample{}, collectorError("Windows CPU counters did not advance")
}

func (collector *windowsCPUCollector) buildSample(previous, current winCPUSnapshot) protocol.CpuSample {
	sample := protocol.CpuSample{
		PerCorePct: make([]*float64, 0, len(current.Cores)),
		// Load averages, steal time and iowait are not meaningful on Windows.
		Load1:  nil,
		Load5:  nil,
		Load15: nil,
	}
	if delta, ok := winCPUSampleDelta(previous.Total, current.Total); ok {
		if usage, user, system, idle, percentagesOK := winCPUPercentages(delta); percentagesOK {
			sample.UsagePct = usage
			sample.UserPct = user
			sample.SystemPct = system
			sample.IdlePct = idle
		}
	}
	for index, core := range current.Cores {
		if index >= windowsCPUMaxCores {
			break
		}
		var percentage *float64
		if index < len(previous.Cores) {
			if delta, ok := winCPUSampleDelta(previous.Cores[index], core); ok {
				if usage, _, _, _, percentagesOK := winCPUPercentages(delta); percentagesOK {
					value := usage
					percentage = &value
				}
			}
		}
		sample.PerCorePct = append(sample.PerCorePct, percentage)
	}
	logical := collector.static.LogicalCores
	if logical <= 0 {
		logical = len(current.Cores)
	}
	sample.LogicalCores = logical
	if collector.static.PhysicalCores != nil && *collector.static.PhysicalCores > 0 {
		value := *collector.static.PhysicalCores
		sample.PhysicalCores = &value
	}
	if collector.static.FrequencyMhz != nil {
		frequency := *collector.static.FrequencyMhz
		if frequency > 0 && !math.IsNaN(frequency) && !math.IsInf(frequency, 0) {
			sample.FrequencyMhz = &frequency
		}
	}
	return sample
}

func readWinCPUSnapshot(provider windowsCPUProvider) (winCPUSnapshot, error) {
	rawTotal, err := provider.SystemTimes()
	if err != nil {
		return winCPUSnapshot{}, err
	}
	snapshot := winCPUSnapshot{Total: normalizeWinCPUTimes(rawTotal)}
	cores, err := provider.ProcessorTimes()
	if err == nil && len(cores) > 0 {
		if len(cores) > windowsCPUMaxCores {
			cores = cores[:windowsCPUMaxCores]
		}
		snapshot.Cores = make([]winCPUSample, 0, len(cores))
		for _, raw := range cores {
			snapshot.Cores = append(snapshot.Cores, normalizeWinCPUTimes(raw))
		}
	}
	return snapshot, nil
}

func normalizeWinCPUTimes(raw winCPUTimes) winCPUSample {
	// GetSystemTimes and SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION report
	// KernelTime inclusive of IdleTime.
	if raw.Idle >= raw.Kernel {
		return winCPUSample{User: raw.User, Idle: raw.Kernel}
	}
	return winCPUSample{User: raw.User, System: raw.Kernel - raw.Idle, Idle: raw.Idle}
}

func winCPUSampleDelta(previous, current winCPUSample) (winCPUSample, bool) {
	if current.User < previous.User || current.System < previous.System || current.Idle < previous.Idle {
		return winCPUSample{}, false
	}
	return winCPUSample{
		User:   current.User - previous.User,
		System: current.System - previous.System,
		Idle:   current.Idle - previous.Idle,
	}, true
}

func winCPUSampleTotal(sample winCPUSample) float64 {
	return float64(sample.User) + float64(sample.System) + float64(sample.Idle)
}

func winCPUPercentages(delta winCPUSample) (usage, user, system, idle float64, ok bool) {
	userValue := float64(delta.User)
	systemValue := float64(delta.System)
	idleValue := float64(delta.Idle)
	total := userValue + systemValue + idleValue
	if total <= 0 || math.IsNaN(total) || math.IsInf(total, 0) {
		return 0, 0, 0, 0, false
	}
	clamp := func(value float64) float64 {
		if math.IsNaN(value) || value < 0 {
			return 0
		}
		if value > 100 {
			return 100
		}
		return value
	}
	user = clamp(userValue / total * 100)
	system = clamp(systemValue / total * 100)
	idle = clamp(idleValue / total * 100)
	usage = clamp((userValue + systemValue) / total * 100)
	return usage, user, system, idle, true
}

func clampWindowsCPUInterval(value time.Duration) time.Duration {
	if value < windowsCPUMinInterval {
		return windowsCPUMinInterval
	}
	if value > windowsCPUMaxInterval {
		return windowsCPUMaxInterval
	}
	return value
}

// parseWindowsLogicalProcessors parses the buffer returned by
// GetLogicalProcessorInformationEx(RelationProcessorCore, ...). The return
// values are the number of physical cores (one RELATION_PROCESSOR record each)
// and the number of logical processors across all reported processor groups.
func parseWindowsLogicalProcessors(raw []byte, pointerSize int) (physical int, logical int) {
	if pointerSize != 4 && pointerSize != 8 {
		return 0, 0
	}
	const (
		relationProcessorCore = 0
		processorRelationship = 8
		groupCountOffset      = 8 + 22 // after header, Flags, EfficiencyClass, Reserved[20]
		groupMaskOffset       = 32
	)
	groupAffinitySize := pointerSize + 8 // KAFFINITY Mask + Group + Reserved[3]
	for offset := 0; offset+8 <= len(raw); {
		relationship := binary.LittleEndian.Uint32(raw[offset:])
		size := int(binary.LittleEndian.Uint32(raw[offset+4:]))
		if size < processorRelationship || offset+size > len(raw) {
			break
		}
		if relationship == relationProcessorCore {
			physical++
			if size >= groupMaskOffset {
				groups := int(binary.LittleEndian.Uint16(raw[offset+groupCountOffset:]))
				for group := 0; group < groups; group++ {
					start := offset + groupMaskOffset + group*groupAffinitySize
					if start+groupAffinitySize > offset+size {
						break
					}
					if pointerSize == 8 {
						mask := binary.LittleEndian.Uint64(raw[start:])
						logical += bits.OnesCount64(mask)
					} else {
						mask := binary.LittleEndian.Uint32(raw[start:])
						logical += bits.OnesCount32(mask)
					}
				}
			}
		}
		offset += size
	}
	return physical, logical
}
