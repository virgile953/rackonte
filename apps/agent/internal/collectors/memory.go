package collectors

import (
	"encoding/binary"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// Windows memory collection logic lives in this portable file so its
// calculations and pagefile parsing can be unit tested on every host. Native
// Windows API calls live in memory_windows.go.

type windowsMemoryStatus struct {
	TotalPhys     uint64
	AvailPhys     uint64
	TotalPageFile uint64
	AvailPageFile uint64
	TotalVirtual  uint64
	AvailVirtual  uint64
	MemoryLoad    uint32
}

type windowsPerformanceInfo struct {
	CommitTotal       uint64
	CommitLimit       uint64
	CommitPeak        uint64
	PhysicalTotal     uint64
	PhysicalAvailable uint64
	SystemCache       uint64
	PageSize          uint64
}

type windowsPagefileTotals struct {
	TotalBytes uint64
	UsedBytes  uint64
}

type windowsMemoryProvider interface {
	MemoryStatus() (windowsMemoryStatus, error)
	PerformanceInfo() (windowsPerformanceInfo, error)
	Pagefile() (windowsPagefileTotals, error)
}

// windowsMemoryDetails carries optional commit-charge accounting alongside the
// protocol sample. Sample.SwapTotalBytes and Sample.SwapUsedBytes contain the
// Windows paging file totals (actual SystemPageFileInformation usage), never
// commit charge or commit limit.
type windowsMemoryDetails struct {
	Sample           protocol.MemorySample
	CommitUsedBytes  *int64
	CommitLimitBytes *int64
	CommitPeakBytes  *int64
}

const maxInt64Value = int64(^uint64(0) >> 1)

func clampUint64ToInt64(value uint64) int64 {
	if value > uint64(maxInt64Value) {
		return maxInt64Value
	}
	return int64(value)
}

func saturatingMultiply(left, right uint64) uint64 {
	if left == 0 || right == 0 {
		return 0
	}
	if left > ^uint64(0)/right {
		return ^uint64(0)
	}
	return left * right
}

func collectWindowsMemoryDetails(provider windowsMemoryProvider) (windowsMemoryDetails, error) {
	if provider == nil {
		return windowsMemoryDetails{}, collectorError("Windows memory provider is unavailable")
	}
	status, err := provider.MemoryStatus()
	if err != nil {
		return windowsMemoryDetails{}, err
	}
	if status.TotalPhys == 0 {
		return windowsMemoryDetails{}, collectorError("Windows physical memory total is unavailable")
	}
	total := clampUint64ToInt64(status.TotalPhys)
	available := clampUint64ToInt64(status.AvailPhys)
	if available > total {
		available = total
	}
	if available < 0 {
		available = 0
	}
	used := total - available
	sample := protocol.MemorySample{
		TotalBytes:     total,
		UsedBytes:      used,
		AvailableBytes: available,
	}
	var details windowsMemoryDetails
	if performance, performanceErr := provider.PerformanceInfo(); performanceErr == nil && performance.PageSize > 0 {
		pageSize := performance.PageSize
		if performance.SystemCache > 0 {
			cached := clampUint64ToInt64(saturatingMultiply(performance.SystemCache, pageSize))
			sample.CachedBytes = shared.Ptr(cached)
		}
		commitUsed := clampUint64ToInt64(saturatingMultiply(performance.CommitTotal, pageSize))
		commitLimit := clampUint64ToInt64(saturatingMultiply(performance.CommitLimit, pageSize))
		commitPeak := clampUint64ToInt64(saturatingMultiply(performance.CommitPeak, pageSize))
		details.CommitUsedBytes = &commitUsed
		details.CommitLimitBytes = &commitLimit
		details.CommitPeakBytes = &commitPeak
	}
	if pagefile, pagefileErr := provider.Pagefile(); pagefileErr == nil {
		swapTotal := clampUint64ToInt64(pagefile.TotalBytes)
		swapUsed := clampUint64ToInt64(pagefile.UsedBytes)
		if swapUsed > swapTotal {
			swapUsed = swapTotal
		}
		if swapTotal < 0 {
			swapTotal = 0
		}
		if swapUsed < 0 {
			swapUsed = 0
		}
		sample.SwapTotalBytes = swapTotal
		sample.SwapUsedBytes = swapUsed
	}
	sample.CommitUsedBytes = details.CommitUsedBytes
	sample.CommitLimitBytes = details.CommitLimitBytes
	sample.CommitPeakBytes = details.CommitPeakBytes
	details.Sample = sample
	return details, nil
}

// parseWindowsPagefileInformation parses a SYSTEM_PAGEFILE_INFORMATION buffer
// returned by NtQuerySystemInformation(SystemPageFileInformation). Sizes are
// reported in pages and must be multiplied by the system page size by the
// caller. pointerSize is 8 on amd64/arm64 and 4 on 386.
func parseWindowsPagefileInformation(raw []byte, pointerSize int) (totalPages, usedPages uint64, count int) {
	if pointerSize != 4 && pointerSize != 8 {
		return 0, 0, 0
	}
	const headerSize = 16 // NextEntryOffset, TotalSize, TotalInUse, PeakUsage
	bufferOffset := headerSize + pointerSize
	entrySize := bufferOffset + pointerSize
	offset := 0
	for count < 64 && offset+entrySize <= len(raw) {
		next := int(binary.LittleEndian.Uint32(raw[offset:]))
		total := uint64(binary.LittleEndian.Uint32(raw[offset+4:]))
		inUse := uint64(binary.LittleEndian.Uint32(raw[offset+8:]))
		totalPages += total
		usedPages += inUse
		count++
		if next == 0 {
			break
		}
		if next < entrySize || offset+next+entrySize > len(raw) {
			break
		}
		offset += next
	}
	return totalPages, usedPages, count
}
