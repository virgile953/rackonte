//go:build windows

package collectors

import (
	"encoding/binary"
	"errors"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"golang.org/x/sys/windows"
)

const (
	// IOCTL_DISK_PERFORMANCE = CTL_CODE(IOCTL_DISK_BASE, 0x0008, METHOD_BUFFERED, FILE_READ_ACCESS)
	ioctlDiskPerformance = 0x00074020
	// IOCTL_STORAGE_QUERY_PROPERTY = CTL_CODE(IOCTL_STORAGE_BASE, 0x0500, METHOD_BUFFERED, FILE_ANY_ACCESS)
	ioctlStorageQueryProperty = 0x0002D1400
	storageDeviceProperty     = 0
	propertyStandardQuery     = 0

	maxWindowsPhysicalDrives  = 128
	diskPerformanceBufferSize = 88
	storageQueryBufferSize    = 1024
)

var windowsDiskModels = struct {
	mu     sync.Mutex
	models map[string]*string
}{models: make(map[string]*string)}

// Disks queries native Windows disk performance counters. It prefers
// IOCTL_DISK_PERFORMANCE when accessible and falls back to user-mode PDH
// PhysicalDisk counters when the ioctl is denied or unsupported (for example
// under the low-privilege virtual service account). It never invents
// SMART/health data; model names come from a cached storage descriptor ioctl
// and are nil when unavailable.
func (set *Set) Disks() ([]protocol.DiskSample, error) {
	collector := &set.disk
	collector.mu.Lock()
	defer collector.mu.Unlock()
	readings, ioctlErr := readWindowsDiskReadings()
	if ioctlErr == nil && len(readings) > 0 {
		// IOCTL path is authoritative when it works; release any PDH query
		// and keep the original IOCTL counter baseline across samples.
		closeWindowsDiskPDH(set)
		if collector.previous == nil {
			collector.previous = make(map[string]diskCounters)
		}
		return deriveDiskSamples(set.nowMillis(), readings, collector.previous), nil
	}
	samples, pdhErr := set.collectWindowsPDHDiskSamplesLocked()
	if pdhErr != nil {
		return nil, combineWindowsDiskErrors(ioctlErr, pdhErr)
	}
	// PDH owns its own cumulative baseline; clear any old IOCTL baseline so a
	// later return to IOCTL starts fresh instead of producing a stale delta.
	collector.previous = nil
	return samples, nil
}

func readWindowsDiskReadings() ([]diskReading, error) {
	readings := make([]diskReading, 0, 8)
	seen := make(map[string]struct{}, 8)
	attempted := 0
	var lastErr error
	accessDenied := false
	var accessErr error
	for index := 0; index < maxWindowsPhysicalDrives; index++ {
		device := "PhysicalDrive" + strconv.Itoa(index)
		pathPtr := windows.StringToUTF16Ptr(`\\.\` + device)
		handle, err := windows.CreateFile(pathPtr, windows.GENERIC_READ,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
		if err != nil && err == windows.ERROR_ACCESS_DENIED {
			accessDenied = true
			accessErr = err
			// Some systems deny read access to non-elevated callers; try a
			// query-only handle before giving up on this device.
			handle, err = windows.CreateFile(pathPtr, 0,
				windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
		}
		if err != nil {
			continue
		}
		attempted++
		performance, performanceErr := queryDiskPerformance(handle)
		if performanceErr != nil {
			lastErr = performanceErr
			if errors.Is(performanceErr, windows.ERROR_ACCESS_DENIED) {
				accessDenied = true
				accessErr = performanceErr
			}
			_ = windows.CloseHandle(handle)
			continue
		}
		model := cachedDiskModel(device, handle)
		_ = windows.CloseHandle(handle)
		seen[device] = struct{}{}
		readings = append(readings, diskReading{
			device:       device,
			readBytes:    performance.readBytes,
			writeBytes:   performance.writeBytes,
			readOps:      performance.readOps,
			writeOps:     performance.writeOps,
			readTimeNs:   performance.readTimeNs,
			writeTimeNs:  performance.writeTimeNs,
			ioTimeNs:     performance.ioTimeNs,
			timeReliable: performance.timeReliable,
			queueLength:  performance.queueLength,
			model:        model,
		})
	}
	if len(readings) > 0 {
		pruneWindowsDiskModels(seen)
	}
	if len(readings) == 0 {
		if accessDenied {
			return nil, PermissionDenied(
				"Physical disk performance counters require read access to physical drives",
				accessErr,
			)
		}
		if attempted > 0 && lastErr != nil {
			if errors.Is(lastErr, windows.ERROR_INVALID_FUNCTION) || errors.Is(lastErr, windows.ERROR_NOT_SUPPORTED) {
				return nil, TemporarilyUnavailable(
					"Physical disk performance counters are not supported by this storage driver",
					lastErr,
				)
			}
			return nil, TemporarilyUnavailable("Unable to query physical disk performance counters", lastErr)
		}
	}
	sort.SliceStable(readings, func(left, right int) bool {
		return physicalDriveNumber(readings[left].device) < physicalDriveNumber(readings[right].device)
	})
	if len(readings) > 256 {
		readings = readings[:256]
	}
	return readings, nil
}

func physicalDriveNumber(device string) int {
	value := strings.TrimPrefix(device, "PhysicalDrive")
	number, err := strconv.Atoi(value)
	if err != nil {
		return 0
	}
	return number
}

func pruneWindowsDiskModels(seen map[string]struct{}) {
	windowsDiskModels.mu.Lock()
	for device := range windowsDiskModels.models {
		if _, ok := seen[device]; !ok {
			delete(windowsDiskModels.models, device)
		}
	}
	windowsDiskModels.mu.Unlock()
}

func cachedDiskModel(device string, handle windows.Handle) *string {
	windowsDiskModels.mu.Lock()
	model, ok := windowsDiskModels.models[device]
	windowsDiskModels.mu.Unlock()
	if ok {
		return model
	}
	var value *string
	if text := queryDiskModel(handle); text != "" {
		value = &text
	}
	windowsDiskModels.mu.Lock()
	windowsDiskModels.models[device] = value
	windowsDiskModels.mu.Unlock()
	return value
}

func queryDiskPerformance(handle windows.Handle) (diskPerformance, error) {
	buffer := make([]byte, diskPerformanceBufferSize)
	var returned uint32
	if err := windows.DeviceIoControl(handle, ioctlDiskPerformance, nil, 0,
		&buffer[0], uint32(len(buffer)), &returned, nil); err != nil {
		return diskPerformance{}, err
	}
	if int(returned) > len(buffer) {
		returned = uint32(len(buffer))
	}
	parsed, ok := parseDiskPerformanceCounters(buffer[:returned])
	if !ok {
		return diskPerformance{}, errors.New("invalid disk performance buffer")
	}
	return parsed, nil
}

func queryDiskModel(handle windows.Handle) string {
	input := make([]byte, 12)
	binary.LittleEndian.PutUint32(input[0:4], storageDeviceProperty)
	binary.LittleEndian.PutUint32(input[4:8], propertyStandardQuery)
	output := make([]byte, storageQueryBufferSize)
	var returned uint32
	if err := windows.DeviceIoControl(handle, ioctlStorageQueryProperty,
		&input[0], uint32(len(input)), &output[0], uint32(len(output)), &returned, nil); err != nil {
		return ""
	}
	if int(returned) > len(output) {
		returned = uint32(len(output))
	}
	return parseDiskStorageDescriptor(output[:returned])
}
