//go:build windows

package collectors

import (
	"context"
	"errors"
	"math"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func stubWindowsProcessSeams(t *testing.T) {
	t.Helper()
	originalQuery := windowsQueryProcesses
	originalImage := windowsQueryProcessImage
	originalCPU := windowsReadSystemCPUTime
	originalMemory := windowsReadTotalPhysicalMemory
	originalLogical := windowsLogicalProcessorCountFn
	t.Cleanup(func() {
		windowsQueryProcesses = originalQuery
		windowsQueryProcessImage = originalImage
		windowsReadSystemCPUTime = originalCPU
		windowsReadTotalPhysicalMemory = originalMemory
		windowsLogicalProcessorCountFn = originalLogical
	})
}

func TestWindowsProcessesProtectedExitingAndPIDReuseFallback(t *testing.T) {
	stubWindowsProcessSeams(t)
	windowsQueryProcesses = func() ([]windowsProcessEntry, error) {
		return []windowsProcessEntry{
			{PID: 4, Name: "System", Threads: 120, CreateTime: 1000, UserTime: 10, KernelTime: 20, WorkingSetBytes: 100},
			{PID: 100, Name: "svchost.exe", Threads: 8, CreateTime: 2000, UserTime: 0, KernelTime: 0, WorkingSetBytes: 200},
			{PID: 200, Name: "ghost.exe", Threads: 1, CreateTime: 3000, WorkingSetBytes: 300},
			{PID: 300, Name: "reused.exe", Threads: 2, CreateTime: 4000, WorkingSetBytes: 400},
		}, nil
	}
	windowsQueryProcessImage = func(pid int, expectedCreateTime int64) (string, error) {
		switch pid {
		case 4:
			return "", windows.ERROR_ACCESS_DENIED
		case 100:
			return "svchost.exe", nil
		case 200:
			return "", windows.ERROR_INVALID_PARAMETER
		case 300:
			return "", errWindowsProcessReused
		default:
			return "", errors.New("unexpected pid")
		}
	}
	windowsReadSystemCPUTime = func() (uint64, error) { return 1000, nil }
	windowsReadTotalPhysicalMemory = func() (int64, error) { return 1000, nil }
	windowsLogicalProcessorCountFn = func() int { return 4 }
	now := time.UnixMilli(1_000_000)
	set := &Set{Now: func() time.Time { return now }}
	collection, err := set.Processes(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if collection.TotalProcessCount != 4 || len(collection.Processes) != 4 {
		t.Fatalf("collection = %+v", collection)
	}
	byPID := make(map[int]string)
	for _, process := range collection.Processes {
		byPID[process.PID] = process.Name + "/" + process.Command
		if process.CPUPct != nil || process.CPULazyPct != nil {
			t.Fatalf("first sample CPU must be null: %+v", process)
		}
		if process.State != "running" {
			t.Fatalf("state = %q", process.State)
		}
	}
	if byPID[4] != "System/System" || byPID[100] != "svchost.exe/svchost.exe" || byPID[200] != "ghost.exe/ghost.exe" || byPID[300] != "reused.exe/reused.exe" {
		t.Fatalf("fallback names = %+v", byPID)
	}
	if len(set.processes.counters) != 4 {
		t.Fatalf("counters = %+v", set.processes.counters)
	}
	// A second incarnation with the same PID and a new creation time must not
	// inherit CPU history.
	windowsQueryProcesses = func() ([]windowsProcessEntry, error) {
		return []windowsProcessEntry{
			{PID: 100, Name: "svchost.exe", Threads: 8, CreateTime: 9000, UserTime: 50_000, KernelTime: 50_000, WorkingSetBytes: 200},
		}, nil
	}
	now = time.UnixMilli(1_001_000)
	second, err := set.Processes(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(second.Processes) != 1 || second.Processes[0].CPUPct != nil || second.Processes[0].CPULazyPct != nil {
		t.Fatalf("reused PID inherited history: %+v", second.Processes)
	}
	if len(set.processes.counters) != 1 {
		t.Fatalf("stale counters not cleaned: %+v", set.processes.counters)
	}
}

func TestWindowsProcessesCPUDeltaAndLazyEMA(t *testing.T) {
	stubWindowsProcessSeams(t)
	cpuValues := []uint64{1000, 2000}
	processTicks := []int64{0, 300}
	call := 0
	windowsQueryProcesses = func() ([]windowsProcessEntry, error) {
		return []windowsProcessEntry{
			{PID: 10, Name: "worker.exe", Threads: 4, CreateTime: 11644473600*10_000_000 + 500*10_000, UserTime: processTicks[call], WorkingSetBytes: 500},
		}, nil
	}
	windowsQueryProcessImage = func(pid int, expectedCreateTime int64) (string, error) { return "worker.exe", nil }
	windowsReadSystemCPUTime = func() (uint64, error) {
		value := cpuValues[call]
		call++
		return value, nil
	}
	windowsReadTotalPhysicalMemory = func() (int64, error) { return 1000, nil }
	windowsLogicalProcessorCountFn = func() int { return 2 }
	now := time.UnixMilli(1_000_000)
	set := &Set{Now: func() time.Time { return now }}
	first, err := set.Processes(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if first.Processes[0].CPUPct != nil || first.Processes[0].CPULazyPct != nil {
		t.Fatalf("first sample must be null: %+v", first.Processes[0])
	}
	now = time.UnixMilli(1_001_000)
	second, err := set.Processes(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	worker := second.Processes[0]
	// Process delta = 300 ticks, system delta = 1000 ticks, 2 logical cores.
	if worker.CPUPct == nil || math.Abs(*worker.CPUPct-60) > 0.001 {
		t.Fatalf("cpu = %v, want 60", worker.CPUPct)
	}
	if worker.CPULazyPct == nil || math.Abs(*worker.CPULazyPct-60) > 0.001 {
		t.Fatalf("lazy = %v, want 60", worker.CPULazyPct)
	}
	if worker.MemoryPct != 50 {
		t.Fatalf("memory pct = %v", worker.MemoryPct)
	}
	if worker.StartedAt != 500 {
		t.Fatalf("startedAt = %d, want 500", worker.StartedAt)
	}
}

func TestWindowsProcessesWallClockFallbackWhenSystemTimesFail(t *testing.T) {
	stubWindowsProcessSeams(t)
	ticks := int64(0)
	windowsQueryProcesses = func() ([]windowsProcessEntry, error) {
		return []windowsProcessEntry{
			{PID: 1, Name: "a.exe", Threads: 1, CreateTime: 1000, UserTime: ticks, WorkingSetBytes: 10},
		}, nil
	}
	windowsQueryProcessImage = func(pid int, expectedCreateTime int64) (string, error) { return "a.exe", nil }
	windowsReadSystemCPUTime = func() (uint64, error) { return 0, errors.New("unavailable") }
	windowsReadTotalPhysicalMemory = func() (int64, error) { return 0, nil }
	windowsLogicalProcessorCountFn = func() int { return 4 }
	now := time.UnixMilli(1_000_000)
	set := &Set{Now: func() time.Time { return now }}
	if _, err := set.Processes(context.Background()); err != nil {
		t.Fatal(err)
	}
	// 1000ms wall * 4 cores = 40,000,000 100ns ticks; process used 5,000,000
	// ticks (0.5s CPU) => 5e6 / 4e7 * 4 * 100 = 50%.
	ticks = 5_000_000
	now = time.UnixMilli(1_001_000)
	second, err := set.Processes(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if second.Processes[0].CPUPct == nil || math.Abs(*second.Processes[0].CPUPct-50) > 0.001 {
		t.Fatalf("wall fallback cpu = %v, want 50", second.Processes[0].CPUPct)
	}
}
