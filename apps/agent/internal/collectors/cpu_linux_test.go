//go:build linux

package collectors

import (
	"math"
	"testing"
)

func TestCollectCPUFirstAndSecondSamples(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, root, "proc/stat", `cpu  100 0 50 850 0 0 0 0 0 0
cpu0 50 0 25 425 0 0 0 0 0 0
cpu1 50 0 25 425 0 0 0 0 0 0
intr 1
`)
	writeTestFile(t, root, "proc/loadavg", "0.50 0.75 1.00 1/100 1234\n")
	writeTestFile(t, root, "proc/cpuinfo", `processor	: 0
physical id	: 0
core id		: 0
cpu MHz		: 2400.000

processor	: 1
physical id	: 0
core id		: 1
cpu MHz		: 2600.000
`)
	set := &Set{Root: root}
	first, err := set.CPU()
	if err != nil {
		t.Fatal(err)
	}
	if first.UsagePct != 0 {
		t.Fatalf("first usage = %v, want 0", first.UsagePct)
	}
	if len(first.PerCorePct) != 2 || first.PerCorePct[0] != nil || first.PerCorePct[1] != nil {
		t.Fatalf("first per-core values should be null: %#v", first.PerCorePct)
	}
	if first.Load1 == nil || *first.Load1 != 0.5 || first.Load5 == nil || *first.Load5 != 0.75 {
		t.Fatalf("load averages missing: %+v", first)
	}
	if first.PhysicalCores == nil || *first.PhysicalCores != 2 || first.LogicalCores != 2 {
		t.Fatalf("core counts wrong: %+v", first)
	}
	if first.FrequencyMhz == nil || math.Abs(*first.FrequencyMhz-2500) > 0.01 {
		t.Fatalf("frequency wrong: %+v", first.FrequencyMhz)
	}
	writeTestFile(t, root, "proc/stat", `cpu  200 0 100 1700 0 0 0 0 0 0
cpu0 100 0 50 850 0 0 0 0 0 0
cpu1 100 0 50 850 0 0 0 0 0 0
`)
	second, err := set.CPU()
	if err != nil {
		t.Fatal(err)
	}
	if math.Abs(second.UsagePct-15) > 0.001 {
		t.Fatalf("usage = %v, want 15", second.UsagePct)
	}
	if math.Abs(second.UserPct-10) > 0.001 || math.Abs(second.SystemPct-5) > 0.001 || math.Abs(second.IdlePct-85) > 0.001 {
		t.Fatalf("cpu percentages wrong: %+v", second)
	}
	if len(second.PerCorePct) != 2 || second.PerCorePct[0] == nil || *second.PerCorePct[0] != 15 {
		t.Fatalf("per-core CPU wrong: %#v", second.PerCorePct)
	}
}

func TestParseProcStatLine(t *testing.T) {
	name, times, ok := parseProcStatLine("cpu7 1 2 3 4 5 6 7 8 9 10")
	if !ok || name != "cpu7" {
		t.Fatalf("parse failed: %s %+v %v", name, times, ok)
	}
	if times.User != 1 || times.System != 3 || times.Iowait != 5 || times.Steal != 8 {
		t.Fatalf("times wrong: %+v", times)
	}
	if _, _, ok := parseProcStatLine("cpu"); ok {
		t.Fatal("short line should fail")
	}
	if _, _, ok := parseProcStatLine("cpu nope"); ok {
		t.Fatal("non-numeric line should fail")
	}
}
