package collectors

import (
	"math"
	"sort"
	"strconv"
	"sync"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

const (
	userHZ               = 100
	maxPerProcessRanking = 80
	maxProcessSamples    = 160
	lazyHalfLifeMS       = 30000
)

type processCounters struct {
	ticks      int64
	observedAt int64
	lazyPct    *float64
}

// ProcessCollection is the bounded, privacy-safe process report.
type ProcessCollection struct {
	ObservedAt        int64
	TotalProcessCount int
	Processes         []protocol.ProcessSample
}

// ProcessCPUPct converts process CPU time deltas to top-style CPU percentage
// where 100% means one logical core. The unit of ticks is opaque as long as
// both process ticks and totalTicksDelta use the same unit (jiffies on Linux,
// 100ns intervals on Windows).
func ProcessCPUPct(previousTicks *int64, currentTicks int64, totalTicksDelta float64, logicalCores int) *float64 {
	if previousTicks == nil || totalTicksDelta <= 0 {
		return nil
	}
	delta := currentTicks - *previousTicks
	if delta < 0 {
		return nil
	}
	value := (float64(delta) / totalTicksDelta) * float64(maxInt(1, logicalCores)) * 100
	rounded := round2(value)
	return &rounded
}

func nextLazy(previous, current *float64, elapsedMS int64) *float64 {
	if current == nil {
		return previous
	}
	if previous == nil {
		return current
	}
	if elapsedMS < 1 {
		elapsedMS = 1
	}
	alpha := 1 - pow2(-float64(elapsedMS)/lazyHalfLifeMS)
	value := round2(*previous + alpha*(*current-*previous))
	return &value
}

// pow2 uses the standard library via a tiny wrapper to keep the EMA expression
// readable. math.Pow(2, x) is exactly what the Bun collector uses.
func pow2(exponent float64) float64 {
	return math.Pow(2, exponent)
}

// rawProcessSample is the platform-neutral input produced by a process
// enumerator. StartKey identifies a process incarnation (start time ticks on
// Linux, creation time on Windows) so PID reuse never inherits CPU history.
// MemoryBytes is already converted from pages or working-set units.
type rawProcessSample struct {
	PID         int
	Name        string
	Command     string
	State       string
	Threads     int
	Ticks       int64
	StartKey    string
	StartedAt   int64
	MemoryBytes int64
}

// finalizeProcessCollection applies the shared CPU delta/lazy EMA tracking,
// memory percentages, bounded top-80 CPU + top-80 RSS selection (max 160) and
// stale-counter cleanup. It never adds command-line or environment fields.
func finalizeProcessCollection(
	mu *sync.Mutex,
	counters *map[string]processCounters,
	observedAt int64,
	totalProcessCount int,
	raw []rawProcessSample,
	totalDelta float64,
	logicalCores int,
	totalMemory int64,
) ProcessCollection {
	logical := maxInt(1, logicalCores)
	mu.Lock()
	if *counters == nil {
		*counters = make(map[string]processCounters)
	}
	processes := make([]protocol.ProcessSample, 0, len(raw))
	seen := make(map[string]struct{}, len(raw))
	for _, process := range raw {
		if process.PID <= 0 {
			continue
		}
		key := strconv.Itoa(process.PID) + ":" + process.StartKey
		seen[key] = struct{}{}
		previous, exists := (*counters)[key]
		var previousTicks *int64
		if exists {
			value := previous.ticks
			previousTicks = &value
		}
		cpuPct := ProcessCPUPct(previousTicks, process.Ticks, totalDelta, logical)
		var previousLazy *float64
		elapsed := int64(0)
		if exists {
			previousLazy = previous.lazyPct
			elapsed = observedAt - previous.observedAt
		}
		lazyPct := nextLazy(previousLazy, cpuPct, elapsed)
		(*counters)[key] = processCounters{ticks: process.Ticks, observedAt: observedAt, lazyPct: lazyPct}
		memoryBytes := process.MemoryBytes
		if memoryBytes < 0 {
			memoryBytes = 0
		}
		memoryPct := 0.0
		if totalMemory > 0 {
			memoryPct = round2(math.Min(100, (float64(memoryBytes)/float64(totalMemory))*100))
		}
		name := process.Name
		if name == "" {
			name = "unknown"
		}
		command := process.Command
		if command == "" {
			command = name
		}
		state := process.State
		if state == "" {
			state = "?"
		}
		threads := process.Threads
		if threads < 0 {
			threads = 0
		}
		processes = append(processes, protocol.ProcessSample{
			PID:         process.PID,
			StartedAt:   process.StartedAt,
			Name:        shared.TruncateBytes(name, 128),
			Command:     shared.TruncateBytes(command, 256),
			State:       shared.TruncateBytes(state, 16),
			Threads:     threads,
			CPUPct:      cpuPct,
			CPULazyPct:  lazyPct,
			MemoryBytes: memoryBytes,
			MemoryPct:   memoryPct,
		})
	}
	for key := range *counters {
		if _, ok := seen[key]; !ok {
			delete(*counters, key)
		}
	}
	mu.Unlock()
	selected := selectTopProcesses(processes)
	return ProcessCollection{ObservedAt: observedAt, TotalProcessCount: totalProcessCount, Processes: selected}
}

// selectTopProcesses keeps the top 80 processes by CPU and the top 80 by RSS,
// deduplicated and capped at 160, sorted by CPU then memory descending.
func selectTopProcesses(processes []protocol.ProcessSample) []protocol.ProcessSample {
	selected := make(map[string]protocol.ProcessSample)
	byCPU := append([]protocol.ProcessSample(nil), processes...)
	sort.SliceStable(byCPU, func(left, right int) bool {
		leftCPU, rightCPU := -1.0, -1.0
		if byCPU[left].CPUPct != nil {
			leftCPU = *byCPU[left].CPUPct
		}
		if byCPU[right].CPUPct != nil {
			rightCPU = *byCPU[right].CPUPct
		}
		if leftCPU != rightCPU {
			return leftCPU > rightCPU
		}
		if byCPU[left].MemoryBytes != byCPU[right].MemoryBytes {
			return byCPU[left].MemoryBytes > byCPU[right].MemoryBytes
		}
		return byCPU[left].PID < byCPU[right].PID
	})
	for index := 0; index < len(byCPU) && index < maxPerProcessRanking; index++ {
		process := byCPU[index]
		selected[strconv.Itoa(process.PID)+":"+strconv.FormatInt(process.StartedAt, 10)] = process
	}
	byMemory := append([]protocol.ProcessSample(nil), processes...)
	sort.SliceStable(byMemory, func(left, right int) bool {
		if byMemory[left].MemoryBytes != byMemory[right].MemoryBytes {
			return byMemory[left].MemoryBytes > byMemory[right].MemoryBytes
		}
		return byMemory[left].PID < byMemory[right].PID
	})
	for index := 0; index < len(byMemory) && index < maxPerProcessRanking; index++ {
		process := byMemory[index]
		selected[strconv.Itoa(process.PID)+":"+strconv.FormatInt(process.StartedAt, 10)] = process
	}
	result := make([]protocol.ProcessSample, 0, len(selected))
	for _, process := range selected {
		result = append(result, process)
	}
	sort.SliceStable(result, func(left, right int) bool {
		leftCPU, rightCPU := -1.0, -1.0
		if result[left].CPUPct != nil {
			leftCPU = *result[left].CPUPct
		}
		if result[right].CPUPct != nil {
			rightCPU = *result[right].CPUPct
		}
		if leftCPU != rightCPU {
			return leftCPU > rightCPU
		}
		if result[left].MemoryBytes != result[right].MemoryBytes {
			return result[left].MemoryBytes > result[right].MemoryBytes
		}
		return result[left].PID < result[right].PID
	})
	if len(result) > maxProcessSamples {
		result = result[:maxProcessSamples]
	}
	return result
}

// windowsExecutableBasename returns only the final path component of a
// Windows path. Both slash styles are handled so it is portable and testable
// off Windows.
func windowsExecutableBasename(raw string) string {
	if raw == "" || raw[len(raw)-1] == '\\' || raw[len(raw)-1] == '/' {
		return ""
	}
	start := len(raw)
	for start > 0 && raw[start-1] != '\\' && raw[start-1] != '/' {
		start--
	}
	return raw[start:]
}

// windowsNTTimeToUnixMillis converts a Windows FILETIME/NT LARGE_INTEGER
// (100ns intervals since 1601-01-01) into Unix milliseconds. Non-positive or
// implausible values yield 0 instead of a fabricated date.
func windowsNTTimeToUnixMillis(ntTime int64) int64 {
	if ntTime <= 0 {
		return 0
	}
	// 11644473600 seconds between 1601-01-01 and 1970-01-01.
	millis := ntTime/10000 - 11644473600000
	if millis < 0 {
		return 0
	}
	return millis
}

func maxInt(left, right int) int {
	if left > right {
		return left
	}
	return right
}
