//go:build linux

package collectors

import (
	"math"
	"strconv"
	"strings"
	"sync"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

type cpuCollector struct {
	mu    sync.Mutex
	total *cpuTimes
	cores map[string]cpuTimes
}

// CPU collects aggregate and per-core CPU deltas, load averages, frequency and
// core counts. The first invocation reports zero aggregate usage and null
// per-core percentages, matching the Bun collector.
func (set *Set) CPU() (protocol.CpuSample, error) {
	raw, err := readFile(set.path("/proc/stat"))
	if err != nil {
		return protocol.CpuSample{}, err
	}
	var current *cpuTimes
	cores := make(map[string]cpuTimes)
	coreOrder := make([]string, 0, 64)
	for _, line := range strings.Split(raw, "\n") {
		if !strings.HasPrefix(line, "cpu") {
			continue
		}
		name, times, ok := parseProcStatLine(line)
		if !ok {
			continue
		}
		if name == "cpu" {
			copy := times
			current = &copy
			continue
		}
		cores[name] = times
		coreOrder = append(coreOrder, name)
	}
	if current == nil {
		return protocol.CpuSample{}, errNoCPUStat
	}
	var load1, load5, load15 *float64
	if loadRaw, loadErr := readTrimmed(set.path("/proc/loadavg")); loadErr == nil {
		parts := strings.Fields(loadRaw)
		values := make([]*float64, 3)
		for index := 0; index < len(parts) && index < 3; index++ {
			if value, parseErr := strconv.ParseFloat(parts[index], 64); parseErr == nil && !math.IsNaN(value) && !math.IsInf(value, 0) {
				copy := value
				values[index] = &copy
			}
		}
		load1, load5, load15 = values[0], values[1], values[2]
	}
	var frequencySum float64
	var frequencyCount int
	var logicalCores int
	coreKeys := make(map[string]struct{})
	physicalID := ""
	if cpuinfo, infoErr := readFile(set.path("/proc/cpuinfo")); infoErr == nil {
		for _, line := range strings.Split(cpuinfo, "\n") {
			key, value, found := strings.Cut(line, ":")
			if !found {
				continue
			}
			key = strings.TrimSpace(key)
			value = strings.TrimSpace(value)
			switch key {
			case "cpu MHz":
				if parsed, parseErr := strconv.ParseFloat(value, 64); parseErr == nil && !math.IsNaN(parsed) && !math.IsInf(parsed, 0) {
					frequencySum += parsed
					frequencyCount++
				}
			case "processor":
				logicalCores++
			case "physical id":
				physicalID = value
			case "core id":
				coreKeys[physicalID+":"+value] = struct{}{}
			}
		}
	}
	if logicalCores == 0 {
		logicalCores = len(coreOrder)
	}
	var physical *int
	if len(coreKeys) > 0 {
		physical = shared.Ptr(len(coreKeys))
	} else if logicalCores > 0 {
		physical = shared.Ptr(logicalCores)
	}

	collector := &set.cpu
	collector.mu.Lock()
	defer collector.mu.Unlock()
	var usage float64
	if collector.total != nil {
		if value := cpuUsage(*collector.total, *current); value != nil {
			usage = *value
		}
	}
	perCore := make([]*float64, 0, len(coreOrder))
	for _, name := range coreOrder {
		currentCore := cores[name]
		if previous, ok := collector.cores[name]; ok {
			perCore = append(perCore, cpuUsage(previous, currentCore))
		} else {
			perCore = append(perCore, nil)
		}
		if len(perCore) >= 1024 {
			break
		}
	}
	previousTotal := collector.total
	previousTimes := *current
	if previousTotal != nil {
		previousTimes = *previousTotal
	}
	delta := totalCPU(*current) - totalCPU(previousTimes)
	percentOfDelta := func(currentValue, previousValue float64) float64 {
		if delta <= 0 {
			return 0
		}
		value := ((currentValue - previousValue) / delta) * 100
		if value < 0 {
			return 0
		}
		if value > 100 {
			return 100
		}
		return value
	}
	sample := protocol.CpuSample{
		UsagePct:      usage,
		UserPct:       percentOfDelta(current.User+current.Nice, previousTimes.User+previousTimes.Nice),
		SystemPct:     percentOfDelta(current.System+current.IRQ+current.SoftIRQ, previousTimes.System+previousTimes.IRQ+previousTimes.SoftIRQ),
		IdlePct:       percentOfDelta(current.Idle, previousTimes.Idle),
		IowaitPct:     percentOfDelta(current.Iowait, previousTimes.Iowait),
		StealPct:      percentOfDelta(current.Steal, previousTimes.Steal),
		PerCorePct:    perCore,
		Load1:         load1,
		Load5:         load5,
		Load15:        load15,
		PhysicalCores: physical,
		LogicalCores:  logicalCores,
	}
	if frequencyCount > 0 {
		sample.FrequencyMhz = shared.Ptr(frequencySum / float64(frequencyCount))
	}
	copyCurrent := *current
	collector.total = &copyCurrent
	collector.cores = cores
	return sample, nil
}

const errNoCPUStat = collectorError("no aggregate CPU line in /proc/stat")
