package collectors

import (
	"encoding/binary"
	"math"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// diskPerformance is the parsed subset of Windows DISK_PERFORMANCE returned by
// IOCTL_DISK_PERFORMANCE.
type diskPerformance struct {
	readBytes    int64
	writeBytes   int64
	readOps      int64
	writeOps     int64
	readTimeNs   int64
	writeTimeNs  int64
	ioTimeNs     int64
	timeReliable bool
	queueLength  *float64
}

func diskSaturatingAdd(left, right int64) int64 {
	if left < 0 || right < 0 {
		return 0
	}
	if left > math.MaxInt64-right {
		return math.MaxInt64
	}
	return left + right
}

func diskSaturatingMul(left, right int64) int64 {
	if left <= 0 || right <= 0 {
		return 0
	}
	if left > math.MaxInt64/right {
		return math.MaxInt64
	}
	return left * right
}

// parseDiskPerformanceCounters decodes DISK_PERFORMANCE (88 bytes on x64):
//
//	0  BytesRead (int64)      8  BytesWritten (int64)
//	16 ReadTime (100ns)       24 WriteTime (100ns)
//	32 IdleTime (100ns)       40 ReadCount (uint32)
//	44 WriteCount (uint32)    48 QueueDepth (uint32)
//	52 SplitCount (uint32)    56 QueryTime (int64)
//	64 StorageDeviceNumber    68 StorageManagerName[8] (UTF-16)
func parseDiskPerformanceCounters(raw []byte) (diskPerformance, bool) {
	if len(raw) < 48 {
		return diskPerformance{}, false
	}
	little := binary.LittleEndian
	readBytes := int64(little.Uint64(raw[0:8]))
	writeBytes := int64(little.Uint64(raw[8:16]))
	readTime := int64(little.Uint64(raw[16:24]))
	writeTime := int64(little.Uint64(raw[24:32]))
	readOps := int64(little.Uint32(raw[40:44]))
	writeOps := int64(little.Uint32(raw[44:48]))
	if readBytes < 0 || writeBytes < 0 || readTime < 0 || writeTime < 0 {
		return diskPerformance{}, false
	}
	// QueueDepth (offset 48) is optional in truncated buffers.
	var queueLength *float64
	if len(raw) >= 52 {
		value := float64(little.Uint32(raw[48:52]))
		queueLength = &value
	}
	// Some virtual/storage drivers return zero timing even after I/O. Treat
	// timings as unreliable in that case instead of fabricating 0% and 0ms.
	timeReliable := readTime > 0 || writeTime > 0 || (readOps == 0 && writeOps == 0)
	readTimeNs := diskSaturatingMul(readTime, 100)
	writeTimeNs := diskSaturatingMul(writeTime, 100)
	totalTime := diskSaturatingAdd(readTime, writeTime)
	ioTimeNs := diskSaturatingMul(totalTime, 100)
	return diskPerformance{
		readBytes:    readBytes,
		writeBytes:   writeBytes,
		readOps:      readOps,
		writeOps:     writeOps,
		readTimeNs:   readTimeNs,
		writeTimeNs:  writeTimeNs,
		ioTimeNs:     ioTimeNs,
		timeReliable: timeReliable,
		queueLength:  queueLength,
	}, true
}

func sanitizeDeviceText(value string) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, value)
	return strings.Join(strings.Fields(cleaned), " ")
}

// parseDiskStorageDescriptor extracts VendorId + ProductId from a
// STORAGE_DEVICE_DESCRIPTOR buffer returned by IOCTL_STORAGE_QUERY_PROPERTY.
func parseDiskStorageDescriptor(raw []byte) string {
	if len(raw) < 36 {
		return ""
	}
	little := binary.LittleEndian
	field := func(offset uint32) string {
		if offset == 0 || int(offset) >= len(raw) {
			return ""
		}
		end := int(offset)
		for end < len(raw) && raw[end] != 0 {
			end++
		}
		return sanitizeDeviceText(string(raw[offset:end]))
	}
	vendor := field(little.Uint32(raw[12:16]))
	product := field(little.Uint32(raw[16:20]))
	model := ""
	switch {
	case product == "":
		model = vendor
	case vendor == "":
		model = product
	case strings.Contains(strings.ToLower(product), strings.ToLower(vendor)):
		model = product
	default:
		model = vendor + " " + product
	}
	model = strings.TrimSpace(model)
	if model == "" {
		return ""
	}
	return shared.TruncateBytes(model, 256)
}
