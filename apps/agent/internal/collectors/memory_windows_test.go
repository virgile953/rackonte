//go:build windows

package collectors

import "testing"

func TestWindowsMemoryCollectorSmoke(t *testing.T) {
	set := &Set{}
	sample, err := set.Memory()
	if err != nil {
		t.Fatal(err)
	}
	if sample.TotalBytes <= 0 {
		t.Fatalf("total bytes = %d", sample.TotalBytes)
	}
	if sample.AvailableBytes < 0 || sample.AvailableBytes > sample.TotalBytes {
		t.Fatalf("available bytes = %d (total %d)", sample.AvailableBytes, sample.TotalBytes)
	}
	if sample.UsedBytes != sample.TotalBytes-sample.AvailableBytes {
		t.Fatalf("used bytes = %d, want %d", sample.UsedBytes, sample.TotalBytes-sample.AvailableBytes)
	}
	if sample.BuffersBytes != nil {
		t.Fatalf("buffers must be nil on Windows: %v", *sample.BuffersBytes)
	}
	if sample.CachedBytes != nil && *sample.CachedBytes < 0 {
		t.Fatalf("cached bytes = %d", *sample.CachedBytes)
	}
	if sample.SwapTotalBytes < 0 || sample.SwapUsedBytes < 0 || sample.SwapUsedBytes > sample.SwapTotalBytes {
		t.Fatalf("pagefile/swap fields invalid: %+v", sample)
	}
	status, err := readWindowsGlobalMemoryStatus()
	if err != nil || status.TotalPhys == 0 {
		t.Fatalf("GlobalMemoryStatusEx failed: %+v %v", status, err)
	}
	details, err := collectWindowsMemoryDetails(windowsNativeMemoryProvider{})
	if err != nil {
		t.Fatal(err)
	}
	if details.CommitLimitBytes == nil || *details.CommitLimitBytes <= 0 {
		t.Fatalf("commit limit unavailable: %+v", details.CommitLimitBytes)
	}
}
