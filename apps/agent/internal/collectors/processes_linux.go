//go:build linux

package collectors

import (
	"context"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
)

type processCollector struct {
	mu       sync.Mutex
	counters map[string]processCounters
	cpuTotal *cpuTimes
	pageSize int
}

// ParsedProcessStat is the privacy-safe subset of /proc/<pid>/stat that is read.
type ParsedProcessStat struct {
	PID        int
	Name       string
	State      string
	Ticks      int64
	Threads    int
	StartTicks int64
	RSSPages   int64
}

// ParseProcessStat parses /proc/<pid>/stat without guessing where a command
// name ends. The command may contain spaces and parentheses.
func ParseProcessStat(raw string) (ParsedProcessStat, bool) {
	open := strings.IndexByte(raw, '(')
	close := strings.LastIndexByte(raw, ')')
	if open < 0 || close <= open {
		return ParsedProcessStat{}, false
	}
	pid, err := strconv.Atoi(strings.TrimSpace(raw[:open]))
	if err != nil || pid <= 0 {
		return ParsedProcessStat{}, false
	}
	name := raw[open+1 : close]
	fields := strings.Fields(raw[close+1:])
	if len(fields) < 22 {
		return ParsedProcessStat{}, false
	}
	parse := func(index int) (int64, bool) {
		value, err := strconv.ParseInt(fields[index], 10, 64)
		return value, err == nil
	}
	userTicks, ok1 := parse(11)
	systemTicks, ok2 := parse(12)
	threads, ok3 := parse(17)
	startTicks, ok4 := parse(19)
	rssPages, ok5 := parse(21)
	if !(ok1 && ok2 && ok3 && ok4 && ok5) {
		return ParsedProcessStat{}, false
	}
	if threads < 0 {
		threads = 0
	}
	if startTicks < 0 {
		startTicks = 0
	}
	if rssPages < 0 {
		rssPages = 0
	}
	return ParsedProcessStat{
		PID:        pid,
		Name:       name,
		State:      fields[0],
		Ticks:      userTicks + systemTicks,
		Threads:    int(threads),
		StartTicks: startTicks,
		RSSPages:   rssPages,
	}, true
}

func parseProcStatTotals(raw string) (total *cpuTimes, btime *int64, logical int) {
	for _, line := range strings.Split(raw, "\n") {
		if strings.HasPrefix(line, "cpu ") {
			_, times, ok := parseProcStatLine(line)
			if ok {
				total = &times
			}
		} else if strings.HasPrefix(line, "cpu") {
			if _, _, ok := parseProcStatLine(line); ok {
				logical++
			}
		} else if strings.HasPrefix(line, "btime ") {
			if value, err := strconv.ParseInt(strings.TrimSpace(strings.TrimPrefix(line, "btime ")), 10, 64); err == nil {
				btime = &value
			}
		}
	}
	return total, btime, logical
}

// Processes reads /proc/<pid>/stat and /proc/<pid>/exe. It never reads
// /proc/<pid>/cmdline, /proc/<pid>/environ, or any other argument/environment
// source. Command is always an executable basename.
func (set *Set) Processes(ctx context.Context) (ProcessCollection, error) {
	observedAt := set.nowMillis()
	statRaw, err := readFile(set.path("/proc/stat"))
	if err != nil {
		return ProcessCollection{}, err
	}
	total, btime, logical := parseProcStatTotals(statRaw)
	collector := &set.processes
	collector.mu.Lock()
	totalDelta := 0.0
	if collector.cpuTotal != nil && total != nil {
		totalDelta = totalCPU(*total) - totalCPU(*collector.cpuTotal)
	}
	collector.cpuTotal = total
	if collector.pageSize == 0 {
		collector.pageSize = os.Getpagesize()
	}
	pageSize := collector.pageSize
	collector.mu.Unlock()
	if logical < 1 {
		logical = 1
	}
	entries, err := os.ReadDir(set.path("/proc"))
	if err != nil {
		return ProcessCollection{}, err
	}
	pids := make([]int, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err == nil && pid > 0 {
			pids = append(pids, pid)
		}
	}
	sort.Ints(pids)
	totalProcessCount := len(pids)
	type parsedProcess struct {
		process ParsedProcessStat
		command string
	}
	parsed := make([]*parsedProcess, len(pids))
	semaphore := make(chan struct{}, 64)
	var wait sync.WaitGroup
	for index, pid := range pids {
		if ctx.Err() != nil {
			return ProcessCollection{}, ctx.Err()
		}
		wait.Add(1)
		go func(index, pid int) {
			defer wait.Done()
			semaphore <- struct{}{}
			defer func() { <-semaphore }()
			raw, err := readFile(set.path("/proc/" + strconv.Itoa(pid) + "/stat"))
			if err != nil {
				return
			}
			process, ok := ParseProcessStat(raw)
			if !ok {
				return
			}
			command := process.Name
			if executable, err := os.Readlink(set.path("/proc/" + strconv.Itoa(pid) + "/exe")); err == nil {
				executable = strings.TrimSuffix(executable, " (deleted)")
				if base := filepath.Base(executable); base != "" && base != "." && base != "/" {
					command = base
				}
			}
			parsed[index] = &parsedProcess{process: process, command: command}
		}(index, pid)
	}
	wait.Wait()
	totalMemory := setTotalMemory(set.path("/proc/meminfo"))
	raw := make([]rawProcessSample, 0, len(parsed))
	for _, entry := range parsed {
		if entry == nil {
			continue
		}
		process := entry.process
		startedAt := int64(0)
		if btime != nil {
			startedAt = *btime*1000 + process.StartTicks*(1000/userHZ)
		}
		raw = append(raw, rawProcessSample{
			PID:         process.PID,
			Name:        process.Name,
			Command:     entry.command,
			State:       process.State,
			Threads:     process.Threads,
			Ticks:       process.Ticks,
			StartKey:    strconv.FormatInt(process.StartTicks, 10),
			StartedAt:   startedAt,
			MemoryBytes: process.RSSPages * int64(pageSize),
		})
	}
	return finalizeProcessCollection(
		&collector.mu,
		&collector.counters,
		observedAt,
		totalProcessCount,
		raw,
		totalDelta,
		logical,
		totalMemory,
	), nil
}

func setTotalMemory(meminfoPath string) int64 {
	raw, err := readFile(meminfoPath)
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(raw, "\n") {
		if !strings.HasPrefix(line, "MemTotal:") {
			continue
		}
		fields := strings.Fields(strings.TrimPrefix(line, "MemTotal:"))
		if len(fields) == 0 {
			return 0
		}
		value, err := strconv.ParseInt(fields[0], 10, 64)
		if err != nil {
			return 0
		}
		return value * 1024
	}
	return 0
}
