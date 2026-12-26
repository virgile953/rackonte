//go:build windows

package collectors

import (
	"fmt"
	"math"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// cpuCollector is the platform-specific state stored in Set.cpu.
type cpuCollector struct {
	windowsCPUCollector
}

func (set *Set) CPU() (protocol.CpuSample, error) {
	provider := set.cpu.provider
	if provider == nil {
		provider = windowsNativeCPUProvider{}
	}
	return set.cpu.collect(provider)
}

var (
	cpuKernel32                         = windows.NewLazySystemDLL("kernel32.dll")
	cpuNtdll                            = windows.NewLazySystemDLL("ntdll.dll")
	cpuProcGetSystemTimes               = cpuKernel32.NewProc("GetSystemTimes")
	cpuProcGetLogicalProcessorInfoEx    = cpuKernel32.NewProc("GetLogicalProcessorInformationEx")
	cpuProcGetActiveProcessorCount      = cpuKernel32.NewProc("GetActiveProcessorCount")
	cpuProcGetActiveProcessorGroupCount = cpuKernel32.NewProc("GetActiveProcessorGroupCount")
	cpuProcNtQuerySystemInformationEx   = cpuNtdll.NewProc("NtQuerySystemInformationEx")
)

const windowsAllProcessorGroups = 0xFFFF

type winFileTime struct {
	LowDateTime  uint32
	HighDateTime uint32
}

func fileTimeToUint64(value winFileTime) uint64 {
	return uint64(value.HighDateTime)<<32 | uint64(value.LowDateTime)
}

type windowsNativeCPUProvider struct{}

func (provider windowsNativeCPUProvider) SystemTimes() (winCPUTimes, error) {
	if groups := windowsActiveProcessorGroupCount(); groups > 1 {
		// GetSystemTimes only covers the calling thread's processor group on
		// hosts with more than 64 logical processors, and can appear to move
		// backwards when the thread migrates groups. Summing every group's
		// performance counters keeps the aggregate complete and monotonic.
		cores, err := queryWindowsProcessorTimesAllGroups(groups)
		if err != nil {
			return winCPUTimes{}, err
		}
		var total winCPUTimes
		for _, core := range cores {
			total.User += core.User
			total.Kernel += core.Kernel
			total.Idle += core.Idle
		}
		return total, nil
	}
	var idle, kernel, user winFileTime
	result, _, callErr := cpuProcGetSystemTimes.Call(
		uintptr(unsafe.Pointer(&idle)),
		uintptr(unsafe.Pointer(&kernel)),
		uintptr(unsafe.Pointer(&user)),
	)
	if result == 0 {
		if callErr != nil && callErr != windows.ERROR_SUCCESS {
			return winCPUTimes{}, fmt.Errorf("GetSystemTimes failed: %w", callErr)
		}
		return winCPUTimes{}, collectorError("GetSystemTimes failed")
	}
	return winCPUTimes{
		User:   fileTimeToUint64(user),
		Kernel: fileTimeToUint64(kernel),
		Idle:   fileTimeToUint64(idle),
	}, nil
}

type windowsSystemProcessorPerformanceInformation struct {
	IdleTime       int64
	KernelTime     int64
	UserTime       int64
	DpcTime        int64
	InterruptTime  int64
	InterruptCount uint32
}

func (windowsNativeCPUProvider) ProcessorTimes() ([]winCPUTimes, error) {
	if groups := windowsActiveProcessorGroupCount(); groups > 1 {
		return queryWindowsProcessorTimesAllGroups(groups)
	}
	return queryWindowsProcessorTimesSingleGroup()
}

func queryWindowsProcessorTimesAllGroups(groupCount int) ([]winCPUTimes, error) {
	if cpuProcNtQuerySystemInformationEx.Find() != nil {
		return nil, collectorError("NtQuerySystemInformationEx is unavailable")
	}
	stride := unsafe.Sizeof(windowsSystemProcessorPerformanceInformation{})
	result := make([]winCPUTimes, 0, windowsActiveProcessorCount())
	for groupIndex := 0; groupIndex < groupCount; groupIndex++ {
		if len(result) >= windowsCPUMaxCores {
			break
		}
		count := windowsActiveProcessorCountForGroup(uint16(groupIndex))
		if count <= 0 {
			continue
		}
		if count > windowsCPUMaxCores-len(result) {
			count = windowsCPUMaxCores - len(result)
		}
		buffer := make([]windowsSystemProcessorPerformanceInformation, count)
		group := uint16(groupIndex)
		var returnedLength uint32
		status, _, _ := cpuProcNtQuerySystemInformationEx.Call(
			uintptr(uint32(windows.SystemProcessorPerformanceInformation)),
			uintptr(unsafe.Pointer(&group)),
			unsafe.Sizeof(group),
			uintptr(unsafe.Pointer(&buffer[0])),
			uintptr(len(buffer))*stride,
			uintptr(unsafe.Pointer(&returnedLength)),
		)
		if status != 0 {
			return nil, fmt.Errorf("NtQuerySystemInformationEx(group=%d) failed: 0x%x", groupIndex, status)
		}
		entries := int(returnedLength / uint32(stride))
		if returnedLength == 0 {
			entries = count
		} else if entries > len(buffer) {
			return nil, collectorError("NtQuerySystemInformationEx returned an invalid buffer length")
		}
		for index := 0; index < entries; index++ {
			entry := buffer[index]
			result = append(result, winCPUTimes{
				User:   uint64(nonNegativeInt64(entry.UserTime)),
				Kernel: uint64(nonNegativeInt64(entry.KernelTime)),
				Idle:   uint64(nonNegativeInt64(entry.IdleTime)),
			})
		}
	}
	if len(result) == 0 {
		return nil, collectorError("no Windows processor performance information was returned")
	}
	return result, nil
}

func queryWindowsProcessorTimesSingleGroup() ([]winCPUTimes, error) {
	stride := unsafe.Sizeof(windowsSystemProcessorPerformanceInformation{})
	capacity := windowsActiveProcessorCount()
	if capacity < 1 {
		capacity = 1
	}
	if capacity > windowsCPUMaxCores {
		capacity = windowsCPUMaxCores
	}
	for attempt := 0; attempt < 4; attempt++ {
		buffer := make([]windowsSystemProcessorPerformanceInformation, capacity)
		var returnedLength uint32
		status := windows.NtQuerySystemInformation(
			int32(windows.SystemProcessorPerformanceInformation),
			unsafe.Pointer(&buffer[0]),
			uint32(uintptr(len(buffer))*stride),
			&returnedLength,
		)
		if status == nil {
			count := int(returnedLength / uint32(stride))
			if count > len(buffer) {
				count = len(buffer)
			}
			if count <= 0 {
				return nil, collectorError("no Windows processor performance information was returned")
			}
			result := make([]winCPUTimes, 0, count)
			for index := 0; index < count; index++ {
				entry := buffer[index]
				result = append(result, winCPUTimes{
					User:   uint64(nonNegativeInt64(entry.UserTime)),
					Kernel: uint64(nonNegativeInt64(entry.KernelTime)),
					Idle:   uint64(nonNegativeInt64(entry.IdleTime)),
				})
			}
			return result, nil
		}
		if status == error(windows.STATUS_INFO_LENGTH_MISMATCH) && attempt < 3 {
			needed := int(returnedLength/uint32(stride)) + 8
			if needed <= capacity {
				needed = capacity * 2
			}
			if needed > windowsCPUMaxCores {
				needed = windowsCPUMaxCores
			}
			if needed <= capacity {
				break
			}
			capacity = needed
			continue
		}
		return nil, fmt.Errorf("NtQuerySystemInformation(SystemProcessorPerformanceInformation) failed: %w", status)
	}
	return nil, collectorError("NtQuerySystemInformation(SystemProcessorPerformanceInformation) failed")
}

func (windowsNativeCPUProvider) StaticInfo() windowsCPUStatic {
	identity := readWindowsCPUIdentity()
	result := windowsCPUStatic{
		LogicalCores: identity.LogicalCores,
		FrequencyMhz: identity.FrequencyMhz,
	}
	if identity.PhysicalCores != nil && *identity.PhysicalCores > 0 {
		value := *identity.PhysicalCores
		result.PhysicalCores = &value
	}
	return result
}

func (windowsNativeCPUProvider) Sleep(duration time.Duration) {
	if duration > 0 {
		time.Sleep(duration)
	}
}

// windowsQueryActiveProcessorCount is a seam over GetActiveProcessorCount so
// tests can simulate hosts with more than 64 logical processors or with an
// affinity-limited runtime CPU count.
var windowsQueryActiveProcessorCount = func(group uint16) int {
	result, _, _ := cpuProcGetActiveProcessorCount.Call(uintptr(group))
	return int(result)
}

func windowsActiveProcessorCount() int {
	if result := windowsQueryActiveProcessorCount(windowsAllProcessorGroups); result > 0 {
		return result
	}
	return runtime.NumCPU()
}

func windowsActiveProcessorCountForGroup(group uint16) int {
	result := windowsQueryActiveProcessorCount(group)
	if result > 0 {
		return result
	}
	return 0
}

func windowsActiveProcessorGroupCount() int {
	if cpuProcGetActiveProcessorGroupCount.Find() != nil {
		return 1
	}
	result, _, _ := cpuProcGetActiveProcessorGroupCount.Call()
	if result <= 0 {
		return 1
	}
	return int(result)
}

func windowsProcessorTopology() (physical int, logical int) {
	var length uint32
	result, _, _ := cpuProcGetLogicalProcessorInfoEx.Call(0, 0, uintptr(unsafe.Pointer(&length)))
	if result == 0 && length == 0 {
		return 0, windowsActiveProcessorCount()
	}
	if length == 0 || length > 16<<20 {
		return 0, windowsActiveProcessorCount()
	}
	buffer := make([]byte, length)
	result, _, _ = cpuProcGetLogicalProcessorInfoEx.Call(
		0,
		uintptr(unsafe.Pointer(&buffer[0])),
		uintptr(unsafe.Pointer(&length)),
	)
	if result == 0 {
		return 0, windowsActiveProcessorCount()
	}
	physical, logical = parseWindowsLogicalProcessors(buffer[:length], int(unsafe.Sizeof(uintptr(0))))
	if logical <= 0 {
		logical = windowsActiveProcessorCount()
	}
	return physical, logical
}

// windowsCPUIdentity holds static CPU facts read from Windows APIs, the
// registry and environment variables.
type windowsCPUIdentity struct {
	Model         *string
	LogicalCores  int
	PhysicalCores *int
	FrequencyMhz  *float64
}

func readWindowsCPUIdentity() windowsCPUIdentity {
	physical, logical := windowsProcessorTopology()
	identity := windowsCPUIdentity{LogicalCores: logical}
	if physical > 0 {
		value := physical
		identity.PhysicalCores = &value
	}
	var frequencySum float64
	var frequencyCount int
	if key, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DESCRIPTION\System\CentralProcessor`, registry.ENUMERATE_SUB_KEYS|registry.QUERY_VALUE); err == nil {
		names, _ := key.ReadSubKeyNames(0)
		sort.Slice(names, func(left, right int) bool {
			leftValue, leftErr := strconv.Atoi(names[left])
			rightValue, rightErr := strconv.Atoi(names[right])
			if leftErr == nil && rightErr == nil {
				return leftValue < rightValue
			}
			return names[left] < names[right]
		})
		for _, name := range names {
			if _, err := strconv.Atoi(name); err != nil {
				continue
			}
			subkey, subErr := registry.OpenKey(key, name, registry.QUERY_VALUE)
			if subErr != nil {
				continue
			}
			if identity.Model == nil {
				if raw, _, valueErr := subkey.GetStringValue("ProcessorNameString"); valueErr == nil {
					if cleaned := normalizeHardwareString(raw); cleaned != nil {
						model := *cleaned
						identity.Model = &model
					}
				}
			}
			if mhz, _, valueErr := subkey.GetIntegerValue("~MHz"); valueErr == nil && mhz > 0 && mhz < 1_000_000 {
				frequencySum += float64(mhz)
				frequencyCount++
			}
			subkey.Close()
		}
		key.Close()
	}
	if identity.Model == nil {
		if env := strings.TrimSpace(os.Getenv("PROCESSOR_IDENTIFIER")); env != "" {
			if cleaned := normalizeHardwareString(env); cleaned != nil {
				model := *cleaned
				identity.Model = &model
			}
		}
	}
	if frequencyCount > 0 {
		average := frequencySum / float64(frequencyCount)
		if average > 0 && !math.IsNaN(average) && !math.IsInf(average, 0) {
			identity.FrequencyMhz = shared.Ptr(average)
		}
	}
	if identity.LogicalCores <= 0 {
		identity.LogicalCores = windowsActiveProcessorCount()
	}
	return identity
}

// nonNegativeInt64 clamps signed kernel counters to zero so a driver anomaly
// can never wrap into a huge uint64 delta.
func nonNegativeInt64(value int64) int64 {
	if value < 0 {
		return 0
	}
	return value
}
