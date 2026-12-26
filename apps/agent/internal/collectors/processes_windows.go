//go:build windows

package collectors

import (
	"context"
	"errors"
	"fmt"
	"math"
	"runtime"
	"strconv"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	windowsInitialProcessBuffer = 256 * 1024
	windowsMaxProcessBuffer     = 64 * 1024 * 1024
)

var (
	windowsQueryProcesses           = queryWindowsSystemProcessInformation
	windowsQueryProcessImage        = queryWindowsProcessImageBasename
	windowsReadSystemCPUTime        = readWindowsSystemCPUTime
	windowsReadTotalPhysicalMemory  = readWindowsTotalPhysicalMemory
	windowsLogicalProcessorCountFn  = runtime.NumCPU
	errWindowsProcessReused         = errors.New("process PID was reused")
	errWindowsImageNameUnavailable  = errors.New("process image name unavailable")
	procGetSystemTimesWindows       = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetSystemTimes")
	procGlobalMemoryStatusExWindows = windows.NewLazySystemDLL("kernel32.dll").NewProc("GlobalMemoryStatusEx")
)

type processCollector struct {
	mu                  sync.Mutex
	counters            map[string]processCounters
	previousSystemTotal *uint64
	previousObservedAt  int64
}

type windowsProcessEntry struct {
	PID             int
	ParentPID       int
	Name            string
	Threads         int
	CreateTime      int64
	UserTime        int64
	KernelTime      int64
	WorkingSetBytes int64
}

// Processes enumerates Windows processes through NtQuerySystemInformation
// (SystemProcessInformation). It reads image paths only with
// QueryFullProcessImageNameW on a PROCESS_QUERY_LIMITED_INFORMATION handle and
// reduces them to a basename. Command-line arguments, environment variables
// and PEB contents are never read, and no debug privilege is enabled.
func (set *Set) Processes(ctx context.Context) (ProcessCollection, error) {
	observedAt := set.nowMillis()
	entries, err := windowsQueryProcesses()
	if err != nil {
		return ProcessCollection{}, fmt.Errorf("enumerate Windows processes: %w", err)
	}
	if ctx.Err() != nil {
		return ProcessCollection{}, ctx.Err()
	}
	logical := windowsLogicalProcessorCountFn()
	if logical < 1 {
		logical = 1
	}
	collector := &set.processes
	systemTotal, systemErr := windowsReadSystemCPUTime()
	collector.mu.Lock()
	totalDelta := 0.0
	if systemErr == nil && collector.previousSystemTotal != nil && systemTotal >= *collector.previousSystemTotal {
		totalDelta = float64(systemTotal - *collector.previousSystemTotal)
	}
	if collector.previousObservedAt > 0 {
		wallMillis := observedAt - collector.previousObservedAt
		if wallMillis > 0 {
			// Each logical CPU can accumulate one 100ns tick per 100ns of wall
			// time: 1ms = 10000 * 100ns units.
			wallCapacity := float64(wallMillis) * 10000 * float64(logical)
			if totalDelta <= 0 {
				totalDelta = wallCapacity
			}
		}
	}
	if systemErr == nil {
		value := systemTotal
		collector.previousSystemTotal = &value
	} else {
		collector.previousSystemTotal = nil
	}
	collector.previousObservedAt = observedAt
	collector.mu.Unlock()

	raw := make([]rawProcessSample, 0, len(entries))
	for _, entry := range entries {
		if ctx.Err() != nil {
			return ProcessCollection{}, ctx.Err()
		}
		if entry.PID <= 0 {
			continue
		}
		imageBase, imageErr := windowsQueryProcessImage(entry.PID, entry.CreateTime)
		name := entry.Name
		command := entry.Name
		if imageErr == nil && imageBase != "" {
			command = imageBase
			if name == "" {
				name = imageBase
			}
		} else if imageErr != nil && !errors.Is(imageErr, errWindowsProcessReused) {
			// Protected, exiting and access-denied processes keep the
			// snapshot basename when available; they are never dropped from
			// the inventory and never trigger privileged access attempts.
		}
		if name == "" {
			name = "unknown"
		}
		if command == "" {
			command = name
		}
		ticks := entry.UserTime
		if entry.KernelTime > 0 && ticks <= math.MaxInt64-entry.KernelTime {
			ticks += entry.KernelTime
		}
		if ticks < 0 {
			ticks = 0
		}
		workingSet := entry.WorkingSetBytes
		if workingSet < 0 {
			workingSet = 0
		}
		threads := entry.Threads
		if threads < 0 {
			threads = 0
		}
		raw = append(raw, rawProcessSample{
			PID:         entry.PID,
			Name:        name,
			Command:     command,
			State:       "running",
			Threads:     threads,
			Ticks:       ticks,
			StartKey:    strconv.FormatInt(entry.CreateTime, 10),
			StartedAt:   windowsNTTimeToUnixMillis(entry.CreateTime),
			MemoryBytes: workingSet,
		})
	}
	totalMemory, memoryErr := windowsReadTotalPhysicalMemory()
	if memoryErr != nil {
		totalMemory = 0
	}
	return finalizeProcessCollection(
		&collector.mu,
		&collector.counters,
		observedAt,
		len(entries),
		raw,
		totalDelta,
		logical,
		totalMemory,
	), nil
}

func queryWindowsSystemProcessInformation() ([]windowsProcessEntry, error) {
	size := uint32(windowsInitialProcessBuffer)
	for attempt := 0; attempt < 8; attempt++ {
		if size == 0 || size > windowsMaxProcessBuffer {
			return nil, fmt.Errorf("process snapshot buffer size %d exceeds limit", size)
		}
		buffer := make([]byte, size)
		var needed uint32
		err := windows.NtQuerySystemInformation(
			windows.SystemProcessInformation,
			unsafe.Pointer(&buffer[0]),
			size,
			&needed,
		)
		if err == nil {
			return parseWindowsSystemProcessBuffer(buffer), nil
		}
		if !isWindowsInfoLengthMismatch(err) {
			return nil, err
		}
		next := size * 2
		if needed > size && needed <= windowsMaxProcessBuffer {
			next = needed + 4096
		}
		if next <= size {
			return nil, fmt.Errorf("process snapshot buffer size did not grow")
		}
		size = next
	}
	return nil, fmt.Errorf("process snapshot exceeded %d bytes", windowsMaxProcessBuffer)
}

func isWindowsInfoLengthMismatch(err error) bool {
	if status, ok := err.(windows.NTStatus); ok {
		switch status {
		case windows.STATUS_INFO_LENGTH_MISMATCH, windows.STATUS_BUFFER_TOO_SMALL, windows.STATUS_BUFFER_OVERFLOW:
			return true
		}
	}
	return errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER)
}

func parseWindowsSystemProcessBuffer(buffer []byte) []windowsProcessEntry {
	entries := make([]windowsProcessEntry, 0, 256)
	headerSize := int(unsafe.Sizeof(windows.SYSTEM_PROCESS_INFORMATION{}))
	if len(buffer) < headerSize {
		return entries
	}
	offset := 0
	for index := 0; index < 262144; index++ {
		if offset < 0 || len(buffer)-offset < headerSize {
			break
		}
		info := (*windows.SYSTEM_PROCESS_INFORMATION)(unsafe.Pointer(&buffer[offset]))
		pid := int(info.UniqueProcessID)
		var imageName string
		if info.ImageName.Length > 0 && info.ImageName.Buffer != nil {
			length := int(info.ImageName.Length / 2)
			if length > 0 && length <= 32768 {
				units := unsafe.Slice(info.ImageName.Buffer, length)
				imageName = windows.UTF16ToString(units)
			}
		}
		if pid > 0 {
			workingSet := int64(0)
			if uint64(info.WorkingSetSize) <= math.MaxInt64 {
				workingSet = int64(info.WorkingSetSize)
			}
			entries = append(entries, windowsProcessEntry{
				PID:             pid,
				ParentPID:       int(info.InheritedFromUniqueProcessID),
				Name:            windowsExecutableBasename(imageName),
				Threads:         int(info.NumberOfThreads),
				CreateTime:      info.CreateTime,
				UserTime:        info.UserTime,
				KernelTime:      info.KernelTime,
				WorkingSetBytes: workingSet,
			})
		}
		if info.NextEntryOffset == 0 {
			break
		}
		step := int(info.NextEntryOffset)
		if step < headerSize || step > len(buffer)-offset {
			break
		}
		offset += step
	}
	return entries
}

// queryWindowsProcessImageBasename opens the process with
// PROCESS_QUERY_LIMITED_INFORMATION only, verifies that the PID still refers
// to the snapshot incarnation by comparing creation time, and returns only the
// executable basename. The process handle is always closed before returning.
func queryWindowsProcessImageBasename(pid int, expectedCreateTime int64) (string, error) {
	if pid <= 0 {
		return "", errWindowsImageNameUnavailable
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(handle)
	if expectedCreateTime > 0 {
		var creation, exit, kernel, user windows.Filetime
		if err := windows.GetProcessTimes(handle, &creation, &exit, &kernel, &user); err != nil {
			return "", err
		}
		actual := processFiletimeTicks(creation)
		if actual != expectedCreateTime {
			return "", errWindowsProcessReused
		}
	}
	buffer := make([]uint16, 1024)
	for attempt := 0; attempt < 5; attempt++ {
		size := uint32(len(buffer))
		err := windows.QueryFullProcessImageName(handle, 0, &buffer[0], &size)
		if err == nil {
			if size > uint32(len(buffer)) {
				size = uint32(len(buffer))
			}
			base := windowsExecutableBasename(windows.UTF16ToString(buffer[:size]))
			if base == "" {
				return "", errWindowsImageNameUnavailable
			}
			return base, nil
		}
		if errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) && len(buffer) < 32768 {
			buffer = make([]uint16, len(buffer)*2)
			continue
		}
		return "", err
	}
	return "", errWindowsImageNameUnavailable
}

func processFiletimeTicks(value windows.Filetime) int64 {
	ticks := uint64(value.HighDateTime)<<32 | uint64(value.LowDateTime)
	if ticks > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(ticks)
}

func readWindowsSystemCPUTime() (uint64, error) {
	if err := procGetSystemTimesWindows.Find(); err != nil {
		return 0, err
	}
	var idle, kernel, user windows.Filetime
	result, _, callErr := procGetSystemTimesWindows.Call(
		uintptr(unsafe.Pointer(&idle)),
		uintptr(unsafe.Pointer(&kernel)),
		uintptr(unsafe.Pointer(&user)),
	)
	if result == 0 {
		if callErr != nil && callErr != windows.ERROR_SUCCESS {
			return 0, callErr
		}
		return 0, errors.New("GetSystemTimes failed")
	}
	// GetSystemTimes returns kernel time inclusive of idle time.
	kernelTicks := uint64(kernel.HighDateTime)<<32 | uint64(kernel.LowDateTime)
	userTicks := uint64(user.HighDateTime)<<32 | uint64(user.LowDateTime)
	return kernelTicks + userTicks, nil
}

type processWindowsMemoryStatusEx struct {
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

func readWindowsTotalPhysicalMemory() (int64, error) {
	if err := procGlobalMemoryStatusExWindows.Find(); err != nil {
		return 0, err
	}
	var status processWindowsMemoryStatusEx
	status.Length = uint32(unsafe.Sizeof(status))
	result, _, callErr := procGlobalMemoryStatusExWindows.Call(uintptr(unsafe.Pointer(&status)))
	if result == 0 {
		if callErr != nil && callErr != windows.ERROR_SUCCESS {
			return 0, callErr
		}
		return 0, errors.New("GlobalMemoryStatusEx failed")
	}
	if status.TotalPhys > math.MaxInt64 {
		return math.MaxInt64, nil
	}
	return int64(status.TotalPhys), nil
}
