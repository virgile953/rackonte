//go:build linux

package collectors

import (
	"math"
	"testing"
	"time"
)

func TestCollectDisksRatesAndFieldMapping(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, root, "proc/diskstats", `   8       0 sda 100 0 2000 50 200 0 4000 70 0 500 600 0 0 0 0
   8       1 sda1 10 0 10 1 10 0 10 1 0 1 1 0 0 0 0
   7       0 loop0 1 0 8 0 0 0 0 0 0 0 0 0 0 0 0
 259       0 nvme0n1 10 0 100 1 20 0 200 2 0 30 40 0 0 0 0
`)
	writeTestFile(t, root, "sys/block/sda/device/model", "Test Disk\n")
	now := time.UnixMilli(1_000_000)
	set := &Set{Root: root, Now: func() time.Time { return now }}
	first, err := set.Disks()
	if err != nil {
		t.Fatal(err)
	}
	if len(first) != 2 {
		t.Fatalf("expected sda and nvme0n1 only, got %+v", first)
	}
	if first[0].Device != "nvme0n1" || first[1].Device != "sda" {
		t.Fatalf("devices not sorted: %+v", first)
	}
	sda := first[1]
	if sda.ReadBytes != 2000*512 || sda.WriteBytes != 4000*512 || sda.ReadOps != 100 || sda.WriteOps != 200 {
		t.Fatalf("diskstat fields mapped incorrectly: %+v", sda)
	}
	if sda.ReadBps != nil || sda.WriteBps != nil || sda.UtilizationPct != nil {
		t.Fatal("first sample rates should be null")
	}
	if sda.Model == nil || *sda.Model != "Test Disk" {
		t.Fatalf("model missing: %+v", sda.Model)
	}
	writeTestFile(t, root, "proc/diskstats", `   8       0 sda 200 0 3000 50 300 0 6000 70 0 700 800 0 0 0 0
 259       0 nvme0n1 10 0 100 1 20 0 200 2 0 30 40 0 0 0 0
`)
	now = time.UnixMilli(1_002_000)
	second, err := set.Disks()
	if err != nil {
		t.Fatal(err)
	}
	sda = second[1]
	if sda.ReadBps == nil || math.Abs(*sda.ReadBps-256000) > 0.01 {
		t.Fatalf("read Bps = %v", sda.ReadBps)
	}
	if sda.WriteBps == nil || math.Abs(*sda.WriteBps-512000) > 0.01 {
		t.Fatalf("write Bps = %v", sda.WriteBps)
	}
	if sda.UtilizationPct == nil || math.Abs(*sda.UtilizationPct-10) > 0.01 {
		t.Fatalf("utilization = %v", sda.UtilizationPct)
	}
	if sda.LatencyMs == nil || math.Abs(*sda.LatencyMs-1) > 0.001 {
		t.Fatalf("latency = %v", sda.LatencyMs)
	}
}
