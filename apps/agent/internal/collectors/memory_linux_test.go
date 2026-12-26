//go:build linux

package collectors

import "testing"

func TestCollectMemory(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, root, "proc/meminfo", `MemTotal:        8000000 kB
MemFree:          500000 kB
MemAvailable:    3000000 kB
Buffers:          100000 kB
Cached:          2000000 kB
SwapTotal:       1000000 kB
SwapFree:         250000 kB
`)
	set := &Set{Root: root}
	sample, err := set.Memory()
	if err != nil {
		t.Fatal(err)
	}
	if sample.TotalBytes != 8000000*1024 || sample.AvailableBytes != 3000000*1024 {
		t.Fatalf("total/available wrong: %+v", sample)
	}
	if sample.UsedBytes != 5000000*1024 {
		t.Fatalf("used bytes = %d", sample.UsedBytes)
	}
	if sample.CachedBytes == nil || *sample.CachedBytes != 2000000*1024 {
		t.Fatalf("cached bytes wrong: %+v", sample.CachedBytes)
	}
	if sample.SwapUsedBytes != 750000*1024 {
		t.Fatalf("swap used = %d", sample.SwapUsedBytes)
	}
}

func TestMemoryUnavailableIsAnError(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, root, "proc/meminfo", "MemFree: 100 kB\n")
	set := &Set{Root: root}
	if _, err := set.Memory(); err == nil {
		t.Fatal("expected missing MemTotal to be unavailable")
	}
}
