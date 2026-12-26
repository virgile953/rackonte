//go:build linux

package collectors

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func processStatLine(pid int, name string, utime, stime, threads, start, rss int) string {
	return "" +
		itoaTest(pid) + " (" + name + ") S 1 1 1 0 -1 4194560 100 0 0 0 " +
		itoaTest(utime) + " " + itoaTest(stime) + " 0 0 20 0 " +
		itoaTest(threads) + " 0 " + itoaTest(start) + " 12345 " + itoaTest(rss) +
		" 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0 0\n"
}

func itoaTest(value int) string {
	if value == 0 {
		return "0"
	}
	digits := ""
	for value > 0 {
		digits = string(rune('0'+value%10)) + digits
		value /= 10
	}
	return digits
}

func TestParseProcessStatHandlesParentheses(t *testing.T) {
	raw := processStatLine(42, "name with ) parens", 10, 5, 3, 100, 50)
	process, ok := ParseProcessStat(raw)
	if !ok {
		t.Fatal("parse failed")
	}
	if process.Name != "name with ) parens" || process.PID != 42 {
		t.Fatalf("parsed process = %+v", process)
	}
	if process.Ticks != 15 || process.Threads != 3 || process.StartTicks != 100 || process.RSSPages != 50 {
		t.Fatalf("fields wrong: %+v", process)
	}
}

func TestProcessCPUAndLazyEMA(t *testing.T) {
	previous := int64(10)
	current := int64(30)
	cpu := ProcessCPUPct(&previous, current, 1000, 2)
	if cpu == nil || math.Abs(*cpu-4) > 0.001 {
		t.Fatalf("cpu pct = %v", cpu)
	}
	if ProcessCPUPct(nil, current, 1000, 2) != nil {
		t.Fatal("first process sample should have null cpu")
	}
	currentValue := 10.0
	lazy := nextLazy(nil, &currentValue, 0)
	if lazy == nil || *lazy != 10 {
		t.Fatalf("first lazy = %v", lazy)
	}
	previousValue := 10.0
	currentValue = 20.0
	lazy = nextLazy(&previousValue, &currentValue, 30000)
	if lazy == nil || math.Abs(*lazy-15) > 0.001 {
		t.Fatalf("half-life lazy = %v", lazy)
	}
}

func TestCollectProcessesPrivacyAndDeltas(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, root, "proc/stat", `cpu  1000 0 0 9000 0 0 0 0 0 0
cpu0 500 0 0 4500 0 0 0 0 0 0
cpu1 500 0 0 4500 0 0 0 0 0 0
btime 1700000000
`)
	writeTestFile(t, root, "proc/meminfo", "MemTotal: 8000000 kB\n")
	writeTestFile(t, root, "proc/1/stat", processStatLine(1, "worker process", 10, 5, 2, 100, 50))
	writeTestFile(t, root, "proc/2/stat", processStatLine(2, "idle", 0, 0, 1, 200, 10))
	writeTestFile(t, root, "proc/1/cmdline", "worker\x00--secret-token\x00")
	writeTestFile(t, root, "proc/1/environ", "SECRET=do-not-send\x00")
	if err := os.MkdirAll(filepath.Join(root, "proc", "1"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/usr/bin/worker", filepath.Join(root, "proc", "1", "exe")); err != nil {
		t.Fatal(err)
	}
	now := time.UnixMilli(1_000_000)
	set := &Set{Root: root, Now: func() time.Time { return now }}
	first, err := set.Processes(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if first.TotalProcessCount != 2 || len(first.Processes) != 2 {
		t.Fatalf("first report = %+v", first)
	}
	worker := first.Processes[0]
	if worker.Name != "worker process" || worker.Command != "worker" {
		t.Fatalf("worker identity wrong: %+v", worker)
	}
	if worker.CPUPct != nil || worker.CPULazyPct != nil {
		t.Fatalf("first CPU values should be null: %+v", worker)
	}
	if worker.MemoryBytes != 50*int64(os.Getpagesize()) {
		t.Fatalf("memory bytes = %d", worker.MemoryBytes)
	}
	if worker.StartedAt != 1700000000000+100*10 {
		t.Fatalf("startedAt = %d", worker.StartedAt)
	}
	encoded, err := json.Marshal(first.Processes)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "secret") || strings.Contains(string(encoded), "do-not-send") {
		t.Fatalf("privacy leak in process report: %s", encoded)
	}
	writeTestFile(t, root, "proc/stat", `cpu  1500 0 0 9500 0 0 0 0 0 0
cpu0 750 0 0 4750 0 0 0 0 0 0
cpu1 750 0 0 4750 0 0 0 0 0 0
btime 1700000000
`)
	writeTestFile(t, root, "proc/1/stat", processStatLine(1, "worker process", 30, 10, 2, 100, 50))
	now = time.UnixMilli(1_002_000)
	second, err := set.Processes(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	worker = second.Processes[0]
	if worker.CPUPct == nil || math.Abs(*worker.CPUPct-5) > 0.001 {
		t.Fatalf("second CPU = %v, want 5", worker.CPUPct)
	}
	if worker.CPULazyPct == nil || math.Abs(*worker.CPULazyPct-5) > 0.001 {
		t.Fatalf("second lazy CPU = %v", worker.CPULazyPct)
	}
}
