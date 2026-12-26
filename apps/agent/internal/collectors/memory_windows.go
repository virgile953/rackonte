//go:build windows

package collectors

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

// Memory reads physical memory from GlobalMemoryStatusEx, cache and commit
// accounting from GetPerformanceInfo and actual paging-file usage from
// NtQuerySystemInformation(SystemPageFileInformation). Commit charge and commit
// limit are never mapped to the Linux swap fields; SwapTotalBytes/SwapUsedBytes
// represent the Windows paging file(s) and stay zero when unavailable.
func (set *Set) Memory() (protocol.MemorySample, error) {
	details, err := collectWindowsMemoryDetails(windowsNativeMemoryProvider{})
	if err != nil {
		return protocol.MemorySample{}, err
	}
	return details.Sample, nil
}

var (
	memoryKernel32                 = windows.NewLazySystemDLL("kernel32.dll")
	memoryPsapi                    = windows.NewLazySystemDLL("psapi.dll")
	memoryProcGlobalMemoryStatusEx = memoryKernel32.NewProc("GlobalMemoryStatusEx")
	memoryProcGetNativeSystemInfo  = memoryKernel32.NewProc("GetNativeSystemInfo")
	memoryProcGetPerformanceInfo   = memoryPsapi.NewProc("GetPerformanceInfo")
)

type windowsMemoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

type windowsPerformanceInformation struct {
	CB                uint32
	CommitTotal       uintptr
	CommitLimit       uintptr
	CommitPeak        uintptr
	PhysicalTotal     uintptr
	PhysicalAvailable uintptr
	SystemCache       uintptr
	KernelTotal       uintptr
	KernelPaged       uintptr
	KernelNonpaged    uintptr
	PageSize          uintptr
	HandleCount       uint32
	ProcessCount      uint32
	ThreadCount       uint32
}

type windowsSystemInfo struct {
	ProcessorArchitecture     uint16
	Reserved                  uint16
	PageSize                  uint32
	MinimumApplicationAddress uintptr
	MaximumApplicationAddress uintptr
	ActiveProcessorMask       uintptr
	NumberOfProcessors        uint32
	ProcessorType             uint32
	AllocationGranularity     uint32
	ProcessorLevel            uint16
	ProcessorRevision         uint16
}

type windowsNativeMemoryProvider struct{}

func (windowsNativeMemoryProvider) MemoryStatus() (windowsMemoryStatus, error) {
	status, err := readWindowsGlobalMemoryStatus()
	if err != nil {
		return windowsMemoryStatus{}, err
	}
	return windowsMemoryStatus{
		TotalPhys:     status.TotalPhys,
		AvailPhys:     status.AvailPhys,
		TotalPageFile: status.TotalPageFile,
		AvailPageFile: status.AvailPageFile,
		TotalVirtual:  status.TotalVirtual,
		AvailVirtual:  status.AvailVirtual,
		MemoryLoad:    status.MemoryLoad,
	}, nil
}

func readWindowsGlobalMemoryStatus() (windowsMemoryStatusEx, error) {
	status := windowsMemoryStatusEx{Length: uint32(unsafe.Sizeof(windowsMemoryStatusEx{}))}
	result, _, callErr := memoryProcGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&status)))
	if result == 0 {
		if callErr != nil && callErr != windows.ERROR_SUCCESS {
			return windowsMemoryStatusEx{}, fmt.Errorf("GlobalMemoryStatusEx failed: %w", callErr)
		}
		return windowsMemoryStatusEx{}, collectorError("GlobalMemoryStatusEx failed")
	}
	return status, nil
}

func (windowsNativeMemoryProvider) PerformanceInfo() (windowsPerformanceInfo, error) {
	info := windowsPerformanceInformation{CB: uint32(unsafe.Sizeof(windowsPerformanceInformation{}))}
	result, _, callErr := memoryProcGetPerformanceInfo.Call(uintptr(unsafe.Pointer(&info)), uintptr(info.CB))
	if result == 0 {
		if callErr != nil && callErr != windows.ERROR_SUCCESS {
			return windowsPerformanceInfo{}, fmt.Errorf("GetPerformanceInfo failed: %w", callErr)
		}
		return windowsPerformanceInfo{}, collectorError("GetPerformanceInfo failed")
	}
	return windowsPerformanceInfo{
		CommitTotal:       uint64(info.CommitTotal),
		CommitLimit:       uint64(info.CommitLimit),
		CommitPeak:        uint64(info.CommitPeak),
		PhysicalTotal:     uint64(info.PhysicalTotal),
		PhysicalAvailable: uint64(info.PhysicalAvailable),
		SystemCache:       uint64(info.SystemCache),
		PageSize:          uint64(info.PageSize),
	}, nil
}

func windowsMemoryPageSize() (uint32, error) {
	var info windowsSystemInfo
	memoryProcGetNativeSystemInfo.Call(uintptr(unsafe.Pointer(&info)))
	if info.PageSize == 0 {
		return 0, collectorError("GetNativeSystemInfo returned an invalid page size")
	}
	return info.PageSize, nil
}

func (windowsNativeMemoryProvider) Pagefile() (windowsPagefileTotals, error) {
	size := 4096
	for attempt := 0; attempt < 5; attempt++ {
		buffer := make([]byte, size)
		var returnedLength uint32
		status := windows.NtQuerySystemInformation(
			int32(windows.SystemPageFileInformation),
			unsafe.Pointer(&buffer[0]),
			uint32(len(buffer)),
			&returnedLength,
		)
		if status == error(windows.STATUS_INFO_LENGTH_MISMATCH) {
			needed := int(returnedLength)
			if needed <= size {
				needed = size * 2
			}
			if needed > 1<<20 {
				return windowsPagefileTotals{}, collectorError("Windows pagefile information is unexpectedly large")
			}
			size = needed
			continue
		}
		if status != nil {
			return windowsPagefileTotals{}, fmt.Errorf("NtQuerySystemInformation(SystemPageFileInformation) failed: %w", status)
		}
		usedLength := int(returnedLength)
		if usedLength <= 0 || usedLength > len(buffer) {
			usedLength = len(buffer)
		}
		totalPages, usedPages, count := parseWindowsPagefileInformation(buffer[:usedLength], int(unsafe.Sizeof(uintptr(0))))
		if count == 0 {
			return windowsPagefileTotals{}, collectorError("no Windows pagefile information is available")
		}
		pageSize, err := windowsMemoryPageSize()
		if err != nil {
			return windowsPagefileTotals{}, err
		}
		return windowsPagefileTotals{
			TotalBytes: saturatingMultiply(totalPages, uint64(pageSize)),
			UsedBytes:  saturatingMultiply(usedPages, uint64(pageSize)),
		}, nil
	}
	return windowsPagefileTotals{}, collectorError("NtQuerySystemInformation(SystemPageFileInformation) failed")
}
