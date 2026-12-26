package collectors

import (
	"fmt"
	"math"
	"sync"
	"testing"
)

func TestProcessFinalizeFirstSampleNullAndSecondSampleDelta(t *testing.T) {
	var mu sync.Mutex
	var counters map[string]processCounters
	first := finalizeProcessCollection(&mu, &counters, 1_000, 2, []rawProcessSample{
		{PID: 10, Name: "worker.exe", Command: "worker.exe", State: "running", Threads: 4, Ticks: 100, StartKey: "777", StartedAt: 500, MemoryBytes: 500},
		{PID: 20, Name: "idle.exe", Command: "idle.exe", State: "running", Threads: 1, Ticks: 0, StartKey: "888", StartedAt: 600, MemoryBytes: 100},
	}, 0, 2, 1000)
	if len(first.Processes) != 2 {
		t.Fatalf("first processes = %+v", first.Processes)
	}
	for _, process := range first.Processes {
		if process.CPUPct != nil || process.CPULazyPct != nil {
			t.Fatalf("first sample must not fabricate zero CPU: %+v", process)
		}
	}
	if first.Processes[0].MemoryPct != 50 {
		t.Fatalf("memory pct = %v, want 50", first.Processes[0].MemoryPct)
	}
	second := finalizeProcessCollection(&mu, &counters, 2_000, 2, []rawProcessSample{
		{PID: 10, Name: "worker.exe", Command: "worker.exe", State: "running", Threads: 4, Ticks: 300, StartKey: "777", StartedAt: 500, MemoryBytes: 500},
		{PID: 20, Name: "idle.exe", Command: "idle.exe", State: "running", Threads: 1, Ticks: 0, StartKey: "888", StartedAt: 600, MemoryBytes: 100},
	}, 1000, 2, 1000)
	worker := second.Processes[0]
	if worker.CPUPct == nil || math.Abs(*worker.CPUPct-40) > 0.001 {
		t.Fatalf("second cpu = %v, want 40", worker.CPUPct)
	}
	if worker.CPULazyPct == nil || math.Abs(*worker.CPULazyPct-40) > 0.001 {
		t.Fatalf("second lazy cpu = %v, want 40", worker.CPULazyPct)
	}
}

func TestProcessFinalizePIDReuseIsNewProcessAndCleansStaleCounters(t *testing.T) {
	var mu sync.Mutex
	var counters map[string]processCounters
	finalizeProcessCollection(&mu, &counters, 1_000, 1, []rawProcessSample{
		{PID: 42, Name: "app.exe", Command: "app.exe", State: "running", Threads: 1, Ticks: 100, StartKey: "1", StartedAt: 100, MemoryBytes: 10},
	}, 0, 1, 0)
	finalizeProcessCollection(&mu, &counters, 2_000, 1, []rawProcessSample{
		{PID: 42, Name: "app.exe", Command: "app.exe", State: "running", Threads: 1, Ticks: 300, StartKey: "1", StartedAt: 100, MemoryBytes: 10},
	}, 1000, 1, 0)
	reused := finalizeProcessCollection(&mu, &counters, 3_000, 1, []rawProcessSample{
		{PID: 42, Name: "other.exe", Command: "other.exe", State: "running", Threads: 1, Ticks: 1_000, StartKey: "2", StartedAt: 300, MemoryBytes: 10},
	}, 1000, 1, 0)
	if reused.Processes[0].CPUPct != nil || reused.Processes[0].CPULazyPct != nil {
		t.Fatalf("reused PID inherited CPU history: %+v", reused.Processes[0])
	}
	if len(counters) != 1 {
		t.Fatalf("stale counters not cleaned: %+v", counters)
	}
	if _, ok := counters["42:2"]; !ok {
		t.Fatalf("new incarnation key missing: %+v", counters)
	}
	empty := finalizeProcessCollection(&mu, &counters, 4_000, 0, nil, 1000, 1, 0)
	if len(empty.Processes) != 0 || len(counters) != 0 {
		t.Fatalf("stale counters not removed: %+v %+v", empty, counters)
	}
}

func TestProcessFinalizeRankingCapsAt160AndKeepsTopCPUAndMemory(t *testing.T) {
	var mu sync.Mutex
	var counters map[string]processCounters
	baseline := make([]rawProcessSample, 0, 300)
	for i := 1; i <= 300; i++ {
		baseline = append(baseline, rawProcessSample{
			PID:       i,
			Name:      fmt.Sprintf("p%d", i),
			Command:   fmt.Sprintf("p%d.exe", i),
			State:     "running",
			StartKey:  "1",
			StartedAt: 1,
		})
	}
	finalizeProcessCollection(&mu, &counters, 1000, 300, baseline, 1, 1, 0)
	// PIDs 1..80 have the highest CPU delta; PIDs 221..300 have the highest
	// memory. The union of top-80 CPU and top-80 memory is 160 processes.
	second := make([]rawProcessSample, 0, 300)
	for i := 1; i <= 300; i++ {
		ticks := int64(0)
		if i <= 80 {
			ticks = int64(1_000_000 - i*100)
		}
		second = append(second, rawProcessSample{
			PID:         i,
			Name:        fmt.Sprintf("p%d", i),
			Command:     fmt.Sprintf("p%d.exe", i),
			State:       "running",
			Ticks:       ticks,
			StartKey:    "1",
			StartedAt:   1,
			MemoryBytes: int64(i) * 10,
		})
	}
	collection := finalizeProcessCollection(&mu, &counters, 2000, 300, second, 1_000_000, 1, 0)
	if len(collection.Processes) != maxProcessSamples {
		t.Fatalf("len = %d, want %d", len(collection.Processes), maxProcessSamples)
	}
	selected := make(map[int]bool, len(collection.Processes))
	for _, process := range collection.Processes {
		selected[process.PID] = true
	}
	for _, pid := range []int{1, 80, 221, 300} {
		if !selected[pid] {
			t.Fatalf("expected PID %d in top CPU/memory union: %+v", pid, selected)
		}
	}
	if selected[150] {
		t.Fatal("middle process should not be in top CPU/memory selection")
	}
	// A third round with only 300 memory-heavy processes and no CPU change
	// remains bounded at 160 samples (already covered) and deterministic.
	again := finalizeProcessCollection(&mu, &counters, 3000, 300, second, 0, 1, 0)
	if len(again.Processes) > maxProcessSamples {
		t.Fatalf("len = %d", len(again.Processes))
	}
}

func TestWindowsExecutableBasenameAndNTTime(t *testing.T) {
	cases := map[string]string{
		`C:\Windows\System32\svchost.exe`:                        "svchost.exe",
		`\Device\HarddiskVolume3\Program Files\a b` + `\app.exe`: "app.exe",
		`C:/Windows/System32/cmd.exe`:                            "cmd.exe",
		`Registry`:                                               "Registry",
		``:                                                       "",
		`C:\Windows\`:                                            "",
	}
	for input, expected := range cases {
		if actual := windowsExecutableBasename(input); actual != expected {
			t.Fatalf("basename(%q) = %q, want %q", input, actual, expected)
		}
	}
	// 1970-01-01T00:00:00Z = 11644473600 seconds in 100ns units.
	if got := windowsNTTimeToUnixMillis(11644473600 * 10_000_000); got != 0 {
		t.Fatalf("epoch = %d", got)
	}
	if got := windowsNTTimeToUnixMillis(11644473600*10_000_000 + 1234*10_000); got != 1234 {
		t.Fatalf("1234ms = %d", got)
	}
	if got := windowsNTTimeToUnixMillis(0); got != 0 {
		t.Fatalf("zero = %d", got)
	}
}
