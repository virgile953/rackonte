package collectors

import (
	"encoding/binary"
	"testing"
)

type fakeWindowsMemoryProvider struct {
	status         windowsMemoryStatus
	statusErr      error
	performance    windowsPerformanceInfo
	performanceErr error
	pagefile       windowsPagefileTotals
	pagefileErr    error
}

func (provider fakeWindowsMemoryProvider) MemoryStatus() (windowsMemoryStatus, error) {
	return provider.status, provider.statusErr
}

func (provider fakeWindowsMemoryProvider) PerformanceInfo() (windowsPerformanceInfo, error) {
	return provider.performance, provider.performanceErr
}

func (provider fakeWindowsMemoryProvider) Pagefile() (windowsPagefileTotals, error) {
	return provider.pagefile, provider.pagefileErr
}

const gib = int64(1024 * 1024 * 1024)

func TestCollectWindowsMemoryUsesPhysicalCacheCommitAndPagefile(t *testing.T) {
	provider := fakeWindowsMemoryProvider{
		status: windowsMemoryStatus{
			TotalPhys:     16 * uint64(gib),
			AvailPhys:     6 * uint64(gib),
			TotalPageFile: 999 * uint64(gib), // commit-limit alias, must not become swap
			AvailPageFile: 900 * uint64(gib),
		},
		performance: windowsPerformanceInfo{
			CommitTotal: 5_000_000,
			CommitLimit: 20_000_000,
			CommitPeak:  6_000_000,
			SystemCache: 1_000_000,
			PageSize:    1,
		},
		pagefile: windowsPagefileTotals{TotalBytes: 4 * uint64(gib), UsedBytes: 1 * uint64(gib)},
	}
	details, err := collectWindowsMemoryDetails(provider)
	if err != nil {
		t.Fatal(err)
	}
	sample := details.Sample
	if sample.TotalBytes != 16*gib || sample.AvailableBytes != 6*gib || sample.UsedBytes != 10*gib {
		t.Fatalf("physical memory wrong: %+v", sample)
	}
	if sample.CachedBytes == nil || *sample.CachedBytes != 1_000_000 {
		t.Fatalf("cached bytes wrong: %+v", sample.CachedBytes)
	}
	if sample.BuffersBytes != nil {
		t.Fatalf("buffers must be nil on Windows: %+v", sample.BuffersBytes)
	}
	if sample.SwapTotalBytes != 4*gib || sample.SwapUsedBytes != 1*gib {
		t.Fatalf("swap/pagefile wrong: %+v", sample)
	}
	if details.CommitUsedBytes == nil || *details.CommitUsedBytes != 5_000_000 {
		t.Fatalf("commit used wrong: %+v", details.CommitUsedBytes)
	}
	if details.CommitLimitBytes == nil || *details.CommitLimitBytes != 20_000_000 {
		t.Fatalf("commit limit wrong: %+v", details.CommitLimitBytes)
	}
	if details.CommitPeakBytes == nil || *details.CommitPeakBytes != 6_000_000 {
		t.Fatalf("commit peak wrong: %+v", details.CommitPeakBytes)
	}
	if sample.CommitUsedBytes == nil || *sample.CommitUsedBytes != 5_000_000 ||
		sample.CommitLimitBytes == nil || *sample.CommitLimitBytes != 20_000_000 ||
		sample.CommitPeakBytes == nil || *sample.CommitPeakBytes != 6_000_000 {
		t.Fatalf("sample commit fields not populated: %+v", sample)
	}
}

func TestCollectWindowsMemoryCommitIsNeverMappedToSwap(t *testing.T) {
	provider := fakeWindowsMemoryProvider{
		status: windowsMemoryStatus{
			TotalPhys:     8 * uint64(gib),
			AvailPhys:     4 * uint64(gib),
			TotalPageFile: 32 * uint64(gib),
			AvailPageFile: 28 * uint64(gib),
		},
		performance: windowsPerformanceInfo{
			CommitTotal: 12_000_000,
			CommitLimit: 32_000_000,
			PageSize:    1,
		},
		pagefileErr: collectorError("pagefile information unavailable"),
	}
	details, err := collectWindowsMemoryDetails(provider)
	if err != nil {
		t.Fatal(err)
	}
	if details.Sample.SwapTotalBytes != 0 || details.Sample.SwapUsedBytes != 0 {
		t.Fatalf("commit limit/usage leaked into swap fields: %+v", details.Sample)
	}
	if details.CommitUsedBytes == nil || *details.CommitUsedBytes != 12_000_000 {
		t.Fatalf("commit used should still be tracked internally: %+v", details.CommitUsedBytes)
	}
	if details.Sample.CachedBytes != nil {
		t.Fatalf("cached must be nil when performance information is incomplete: %+v", details.Sample.CachedBytes)
	}
}

func TestCollectWindowsMemoryHandlesUnavailableAndOverflow(t *testing.T) {
	if _, err := collectWindowsMemoryDetails(fakeWindowsMemoryProvider{}); err == nil {
		t.Fatal("zero physical memory total must be an error")
	}
	if _, err := collectWindowsMemoryDetails(fakeWindowsMemoryProvider{statusErr: collectorError("failed")}); err == nil {
		t.Fatal("provider error must be returned")
	}

	provider := fakeWindowsMemoryProvider{
		status: windowsMemoryStatus{
			TotalPhys: 8 * uint64(gib),
			AvailPhys: 16 * uint64(gib), // clamp to total
		},
		performance: windowsPerformanceInfo{
			CommitTotal: ^uint64(0),
			CommitLimit: ^uint64(0) / 2,
			SystemCache: ^uint64(0),
			PageSize:    4096,
		},
		pagefile: windowsPagefileTotals{TotalBytes: 1000, UsedBytes: 5000},
	}
	details, err := collectWindowsMemoryDetails(provider)
	if err != nil {
		t.Fatal(err)
	}
	if details.Sample.AvailableBytes != 8*gib || details.Sample.UsedBytes != 0 {
		t.Fatalf("available should clamp to total: %+v", details.Sample)
	}
	if details.Sample.CachedBytes == nil || *details.Sample.CachedBytes != maxInt64Value {
		t.Fatalf("overflowing cached bytes should clamp: %+v", details.Sample.CachedBytes)
	}
	if details.CommitLimitBytes == nil || *details.CommitLimitBytes != maxInt64Value {
		t.Fatalf("overflowing commit limit should clamp: %+v", details.CommitLimitBytes)
	}
	if details.Sample.SwapTotalBytes != 1000 || details.Sample.SwapUsedBytes != 1000 {
		t.Fatalf("pagefile used should clamp to total: %+v", details.Sample)
	}

	huge := fakeWindowsMemoryProvider{
		status: windowsMemoryStatus{TotalPhys: ^uint64(0), AvailPhys: 1},
	}
	hugeDetails, err := collectWindowsMemoryDetails(huge)
	if err != nil {
		t.Fatal(err)
	}
	if hugeDetails.Sample.TotalBytes != maxInt64Value || hugeDetails.Sample.UsedBytes != maxInt64Value-1 {
		t.Fatalf("physical total should clamp to int64 max: %+v", hugeDetails.Sample)
	}
}

func buildPagefileEntry(buffer []byte, offset int, pointerSize int, next, total, inUse uint32, name string) {
	binary.LittleEndian.PutUint32(buffer[offset:], next)
	binary.LittleEndian.PutUint32(buffer[offset+4:], total)
	binary.LittleEndian.PutUint32(buffer[offset+8:], inUse)
	binary.LittleEndian.PutUint32(buffer[offset+12:], inUse)
	headerSize := 16
	bufferOffset := headerSize + pointerSize
	entrySize := bufferOffset + pointerSize
	nameBytes := []byte(name)
	if len(nameBytes) > entrySize-bufferOffset-2 {
		nameBytes = nameBytes[:entrySize-bufferOffset-2]
	}
	for index, char := range nameBytes {
		buffer[offset+bufferOffset+index] = char
	}
}

func TestParseWindowsPagefileInformation(t *testing.T) {
	raw := make([]byte, 64)
	buildPagefileEntry(raw, 0, 8, 32, 100, 40, "")
	buildPagefileEntry(raw, 32, 8, 0, 200, 80, "")
	total, used, count := parseWindowsPagefileInformation(raw, 8)
	if count != 2 || total != 300 || used != 120 {
		t.Fatalf("x64 pagefile parse = total %d used %d count %d", total, used, count)
	}

	x86 := make([]byte, 48)
	buildPagefileEntry(x86, 0, 4, 24, 50, 10, "")
	buildPagefileEntry(x86, 24, 4, 0, 70, 20, "")
	total, used, count = parseWindowsPagefileInformation(x86, 4)
	if count != 2 || total != 120 || used != 30 {
		t.Fatalf("x86 pagefile parse = total %d used %d count %d", total, used, count)
	}

	if total, used, count := parseWindowsPagefileInformation(raw[:16], 8); count != 0 || total != 0 || used != 0 {
		t.Fatalf("truncated pagefile buffer should be ignored: %d %d %d", total, used, count)
	}
	malformed := make([]byte, 64)
	buildPagefileEntry(malformed, 0, 8, 4, 100, 10, "")
	if total, used, count := parseWindowsPagefileInformation(malformed, 8); count != 1 || total != 100 || used != 10 {
		t.Fatalf("malformed next offset must stop parsing: %d %d %d", total, used, count)
	}
	if total, used, count := parseWindowsPagefileInformation(raw, 3); count != 0 || total != 0 || used != 0 {
		t.Fatalf("invalid pointer size should return zero: %d %d %d", total, used, count)
	}
}
