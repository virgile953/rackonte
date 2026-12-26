package collectors

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// PDH returns a PDH_STATUS (a Win32 LONG; 0 == ERROR_SUCCESS). Values and
// statuses follow pdhmsg.h. Statuses with the high bit set are warnings or
// errors, so they are compared as uint32.
const (
	pdhCStatusValidData        uint32 = 0x00000000
	pdhCStatusNewData          uint32 = 0x00000001
	pdhCStatusNoMachine        uint32 = 0x800007D0
	pdhCStatusNoInstance       uint32 = 0x800007D1
	pdhMoreData                uint32 = 0x800007D2
	pdhCStatusItemNotValidated uint32 = 0x800007D3
	pdhRetry                   uint32 = 0x800007D4
	pdhNoData                  uint32 = 0x800007D5
	pdhCalcNegativeDenominator uint32 = 0x800007D6
	pdhCalcNegativeTimebase    uint32 = 0x800007D7
	pdhCalcNegativeValue       uint32 = 0x800007D8
	pdhCStatusNoObject         uint32 = 0xC0000BB8
	pdhCStatusNoCounter        uint32 = 0xC0000BB9
	pdhCStatusInvalidData      uint32 = 0xC0000BBA
	pdhMemoryAllocationFailure uint32 = 0xC0000BBB
	pdhInvalidHandle           uint32 = 0xC0000BBC
	pdhInvalidArgument         uint32 = 0xC0000BBD
	pdhFunctionNotFound        uint32 = 0xC0000BBE
	pdhCStatusNoCounterName    uint32 = 0xC0000BBF
	pdhCStatusBadCounterName   uint32 = 0xC0000BC0
	pdhInvalidBuffer           uint32 = 0xC0000BC1
	pdhInsufficientBuffer      uint32 = 0xC0000BC2
	pdhCannotConnectMachine    uint32 = 0xC0000BC3
	pdhInvalidPath             uint32 = 0xC0000BC4
	pdhInvalidInstance         uint32 = 0xC0000BC5
	pdhInvalidData             uint32 = 0xC0000BC6
	pdhNotImplemented          uint32 = 0xC0000BD3
	pdhAccessDenied            uint32 = 0xC0000BDB
	pdhCounterAlreadyInQuery   uint32 = 0xC0000BF6
)

// PDH format flags (pdh.h). The counters are read as doubles with no capping
// so % Disk Time can be clamped once, consistently with the Linux/IOCTL path.
const (
	pdhFmtRaw      uint32 = 0x00000010
	pdhFmtANSI     uint32 = 0x00000020
	pdhFmtUnicode  uint32 = 0x00000040
	pdhFmtLong     uint32 = 0x00000100
	pdhFmtDouble   uint32 = 0x00000200
	pdhFmtLarge    uint32 = 0x00000400
	pdhFmtNoScale  uint32 = 0x00001000
	pdhFmt1000     uint32 = 0x00002000
	pdhFmtNoData   uint32 = 0x00004000
	pdhFmtNoCap100 uint32 = 0x00008000
)

type windowsDiskPDHCounter int

const (
	pdhCounterReadBytesSec windowsDiskPDHCounter = iota
	pdhCounterWriteBytesSec
	pdhCounterReadsSec
	pdhCounterWritesSec
	pdhCounterPercentDiskTime
	pdhCounterAvgReadSec
	pdhCounterAvgWriteSec
	pdhCounterQueueLength
	pdhCounterCount
)

// windowsPDHCounterNames are English PhysicalDisk counter names registered via
// PdhAddEnglishCounterW so the path works on non-English Windows installations.
// Only the PhysicalDisk object is queried (never LogicalDisk) to avoid counting
// the same I/O twice.
var windowsPDHCounterNames = [pdhCounterCount]string{
	"Disk Read Bytes/sec",
	"Disk Write Bytes/sec",
	"Disk Reads/sec",
	"Disk Writes/sec",
	"% Disk Time",
	"Avg. Disk sec/Read",
	"Avg. Disk sec/Write",
	"Current Disk Queue Length",
}

const (
	windowsPDHInstanceObject = `\PhysicalDisk(*)\`
	windowsPDHDevicePrefix   = `PhysicalDrive`
	// maxWindowsPDHInstanceNumber bounds a parsed disk number from a PDH instance
	// name to keep memory/state bounded on pathological counter data.
	maxWindowsPDHInstanceNumber = 65535
)

func windowsPDHCounterPath(counter windowsDiskPDHCounter) string {
	if counter < 0 || counter >= pdhCounterCount {
		return ""
	}
	return windowsPDHInstanceObject + windowsPDHCounterNames[counter]
}

// pdhStatusError carries the raw PDH status for errors.Is/Unwrap and messages.
type pdhStatusError uint32

func (e pdhStatusError) Error() string {
	return fmt.Sprintf("PDH status 0x%08X", uint32(e))
}

type pdhStatusClass uint8

const (
	pdhStatusTransient pdhStatusClass = iota
	pdhStatusPermission
	pdhStatusUnsupported
	pdhStatusFatal
)

// classifyPDHStatus groups PDH statuses by how the collector should react.
// PDH_STATUS is a signed LONG, so both PDH_* values and Win32 error codes are
// accepted where the API can return a system error code.
func classifyPDHStatus(status uint32) pdhStatusClass {
	switch status {
	case pdhCStatusValidData, pdhCStatusNewData:
		return pdhStatusTransient // valid statuses are not errors; callers check == 0/status validity first
	case pdhAccessDenied, 5, 0x80070005:
		return pdhStatusPermission
	case pdhCStatusNoObject, pdhCStatusNoCounter, pdhCStatusNoCounterName,
		pdhCStatusBadCounterName, pdhFunctionNotFound, pdhInvalidPath,
		pdhNotImplemented, pdhCStatusNoMachine, pdhCannotConnectMachine,
		pdhInvalidInstance:
		return pdhStatusUnsupported
	case pdhInvalidHandle, pdhInvalidArgument, pdhInvalidBuffer,
		pdhInsufficientBuffer, pdhMemoryAllocationFailure:
		return pdhStatusFatal
	default:
		return pdhStatusTransient
	}
}

// pdhFormattedItem is one decoded PDH_FMT_COUNTERVALUE_ITEM_W entry.
type pdhFormattedItem struct {
	instance string
	status   uint32
	value    float64
}

type pdhCounterSample struct {
	counter windowsDiskPDHCounter
	items   []pdhFormattedItem
}

// windowsDiskPDHMetrics holds the sampled PDH values for one physical disk,
// including split read/write latency and current queue length.
type windowsDiskPDHMetrics struct {
	device           string
	readBytesPerSec  *float64
	writeBytesPerSec *float64
	readOpsPerSec    *float64
	writeOpsPerSec   *float64
	utilizationPct   *float64
	readLatencyMs    *float64
	writeLatencyMs   *float64
	queueLength      *float64
}

func pdhFormattedValue(status uint32, value float64) (float64, bool) {
	if status != pdhCStatusValidData && status != pdhCStatusNewData {
		return 0, false
	}
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, false
	}
	return value, true
}

func pdhCounterValue(counter windowsDiskPDHCounter, status uint32, raw float64) (float64, bool) {
	value, ok := pdhFormattedValue(status, raw)
	if !ok {
		return 0, false
	}
	switch counter {
	case pdhCounterPercentDiskTime:
		if value < 0 {
			value = 0
		}
		if value > 100 {
			value = 100
		}
		return value, true
	case pdhCounterAvgReadSec, pdhCounterAvgWriteSec:
		if value < 0 {
			return 0, false
		}
		milliseconds := value * 1000
		if math.IsNaN(milliseconds) || math.IsInf(milliseconds, 0) {
			return 0, false
		}
		return milliseconds, true
	default:
		if value < 0 {
			return 0, false
		}
		return value, true
	}
}

// windowsDiskDeviceFromPDHInstance maps a PhysicalDisk instance name such as
// "0 C: D:" or "0" to the same device identity used by the IOCTL path
// ("PhysicalDrive0"). Non-numeric and "_Total" instances are rejected so
// aggregate/localized total rows cannot be counted as extra drives and two
// spellings of the same disk cannot produce duplicate samples.
func windowsDiskDeviceFromPDHInstance(instance string) (string, bool) {
	cleaned := sanitizeDeviceText(instance)
	if cleaned == "" {
		return "", false
	}
	if strings.EqualFold(cleaned, "_Total") {
		return "", false
	}
	token := cleaned
	if index := strings.IndexByte(cleaned, ' '); index >= 0 {
		token = cleaned[:index]
	}
	if token == "" {
		return "", false
	}
	for _, character := range token {
		if character < '0' || character > '9' {
			return "", false
		}
	}
	number, err := strconv.ParseUint(token, 10, 32)
	if err != nil || number > maxWindowsPDHInstanceNumber {
		return "", false
	}
	return windowsPDHDevicePrefix + strconv.FormatUint(number, 10), true
}

func windowsPhysicalDriveNumber(device string) (uint64, bool) {
	if !strings.HasPrefix(device, windowsPDHDevicePrefix) {
		return 0, false
	}
	suffix := strings.TrimPrefix(device, windowsPDHDevicePrefix)
	if suffix == "" {
		return 0, false
	}
	for _, character := range suffix {
		if character < '0' || character > '9' {
			return 0, false
		}
	}
	number, err := strconv.ParseUint(suffix, 10, 32)
	if err != nil {
		return 0, false
	}
	return number, true
}

func setWindowsPDHMetricValue(target **float64, value float64) {
	if *target != nil {
		return
	}
	copy := value
	*target = &copy
}

func sortWindowsPDHMetrics(metrics []windowsDiskPDHMetrics) {
	sort.SliceStable(metrics, func(left, right int) bool {
		leftNumber, leftOK := windowsPhysicalDriveNumber(metrics[left].device)
		rightNumber, rightOK := windowsPhysicalDriveNumber(metrics[right].device)
		if leftOK && rightOK {
			if leftNumber != rightNumber {
				return leftNumber < rightNumber
			}
			return metrics[left].device < metrics[right].device
		}
		if leftOK != rightOK {
			return leftOK
		}
		return metrics[left].device < metrics[right].device
	})
}

// mergeWindowsPDHCounterSamples combines per-counter formatted wildcard arrays
// into one entry per physical disk. Instances whose counter status is not
// VALID_DATA/NEW_DATA (for example NO_INSTANCE after removal or INVALID_DATA
// on a first sample) still mark the device as present but do not populate a
// value, so no zero is fabricated. Duplicate mappings of the same physical
// drive collapse into a single entry.
func mergeWindowsPDHCounterSamples(samples []pdhCounterSample) []windowsDiskPDHMetrics {
	byDevice := make(map[string]*windowsDiskPDHMetrics, 16)
	order := make([]string, 0, 16)
	for _, sample := range samples {
		for _, item := range sample.items {
			device, ok := windowsDiskDeviceFromPDHInstance(item.instance)
			if !ok {
				continue
			}
			metric := byDevice[device]
			if metric == nil {
				metric = &windowsDiskPDHMetrics{device: device}
				byDevice[device] = metric
				order = append(order, device)
			}
			value, ok := pdhCounterValue(sample.counter, item.status, item.value)
			if !ok {
				continue
			}
			switch sample.counter {
			case pdhCounterReadBytesSec:
				setWindowsPDHMetricValue(&metric.readBytesPerSec, value)
			case pdhCounterWriteBytesSec:
				setWindowsPDHMetricValue(&metric.writeBytesPerSec, value)
			case pdhCounterReadsSec:
				setWindowsPDHMetricValue(&metric.readOpsPerSec, value)
			case pdhCounterWritesSec:
				setWindowsPDHMetricValue(&metric.writeOpsPerSec, value)
			case pdhCounterPercentDiskTime:
				setWindowsPDHMetricValue(&metric.utilizationPct, value)
			case pdhCounterAvgReadSec:
				setWindowsPDHMetricValue(&metric.readLatencyMs, value)
			case pdhCounterAvgWriteSec:
				setWindowsPDHMetricValue(&metric.writeLatencyMs, value)
			case pdhCounterQueueLength:
				setWindowsPDHMetricValue(&metric.queueLength, value)
			}
		}
	}
	metrics := make([]windowsDiskPDHMetrics, 0, len(order))
	for _, device := range order {
		metrics = append(metrics, *byDevice[device])
	}
	sortWindowsPDHMetrics(metrics)
	return metrics
}

func windowsPDHValidRate(value *float64) *float64 {
	if value == nil {
		return nil
	}
	raw := *value
	if math.IsNaN(raw) || math.IsInf(raw, 0) || raw < 0 {
		return nil
	}
	copy := raw
	return &copy
}

func windowsPDHValidPercent(value *float64) *float64 {
	validated := windowsPDHValidRate(value)
	if validated == nil {
		return nil
	}
	raw := *validated
	if raw < 0 {
		raw = 0
	}
	if raw > 100 {
		raw = 100
	}
	return &raw
}

func windowsPDHFloatCopy(value *float64) *float64 {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

func windowsPDHAddCounter(total, delta float64) float64 {
	if math.IsNaN(delta) || math.IsInf(delta, 0) || delta <= 0 {
		if math.IsNaN(total) || total < 0 {
			return 0
		}
		return total
	}
	if math.IsNaN(total) || math.IsInf(total, 0) || total < 0 {
		total = 0
	}
	sum := total + delta
	if math.IsInf(sum, 0) || sum >= float64(math.MaxInt64) {
		return float64(math.MaxInt64)
	}
	return sum
}

func windowsPDHFloatToInt64(value float64) int64 {
	if math.IsNaN(value) || value <= 0 {
		return 0
	}
	if value >= float64(math.MaxInt64) {
		return math.MaxInt64
	}
	rounded := math.Round(value)
	if rounded >= float64(math.MaxInt64) {
		return math.MaxInt64
	}
	if rounded <= 0 {
		return 0
	}
	return int64(rounded)
}

// combinedWindowsDiskLatencyMs returns the operation-weighted read/write
// latency. Latency stays nil when no read/write operation rate is available or
// no operations occurred, matching the existing deriveDiskSamples semantics.
func combinedWindowsDiskLatencyMs(readOps, writeOps, readLatencyMs, writeLatencyMs *float64) *float64 {
	var weightedSum, totalOps float64
	add := func(ops, latency *float64) {
		if ops == nil || latency == nil {
			return
		}
		operationRate := *ops
		latencyValue := *latency
		if operationRate <= 0 || latencyValue < 0 ||
			math.IsNaN(operationRate) || math.IsInf(operationRate, 0) ||
			math.IsNaN(latencyValue) || math.IsInf(latencyValue, 0) {
			return
		}
		weightedSum += operationRate * latencyValue
		totalOps += operationRate
	}
	add(readOps, readLatencyMs)
	add(writeOps, writeLatencyMs)
	if totalOps <= 0 || math.IsNaN(weightedSum) || math.IsInf(weightedSum, 0) {
		return nil
	}
	value := weightedSum / totalOps
	if math.IsNaN(value) || math.IsInf(value, 0) || value < 0 {
		return nil
	}
	return &value
}

type windowsPDHCumulativeCounters struct {
	readBytes  float64
	writeBytes float64
	readOps    float64
	writeOps   float64
}

// windowsPDHAggregator keeps PDH-derived cumulative byte/operation totals and
// the last internal queue length per disk. PDH exposes rate counters; rates are
// integrated over the collection interval so DiskSample's cumulative fields
// remain monotonic counters and reset cleanly when a device disappears or the
// query is rebuilt.
type windowsPDHAggregator struct {
	lastAt       int64
	devices      map[string]*windowsPDHCumulativeCounters
	queueLengths map[string]float64
}

func (aggregator *windowsPDHAggregator) reset() {
	aggregator.lastAt = 0
	aggregator.devices = nil
	aggregator.queueLengths = nil
}

func (aggregator *windowsPDHAggregator) resetBaseline(now int64) {
	aggregator.lastAt = now
	aggregator.devices = make(map[string]*windowsPDHCumulativeCounters)
	aggregator.queueLengths = make(map[string]float64)
}

// advanceClock moves the integration timestamp forward after a collection in
// which no counter array could be read, preventing the next valid rate from
// being integrated over more than one PDH interval.
func (aggregator *windowsPDHAggregator) advanceClock(now int64) {
	aggregator.lastAt = now
}

func (aggregator *windowsPDHAggregator) derive(now int64, metrics []windowsDiskPDHMetrics, modelFor func(string) *string) []protocol.DiskSample {
	if aggregator.devices == nil {
		aggregator.devices = make(map[string]*windowsPDHCumulativeCounters)
	}
	if aggregator.queueLengths == nil {
		aggregator.queueLengths = make(map[string]float64)
	}
	elapsedMs := now - aggregator.lastAt
	if elapsedMs < 0 {
		elapsedMs = 0
	}
	elapsedSeconds := float64(elapsedMs) / 1000
	seen := make(map[string]struct{}, len(metrics))
	samples := make([]protocol.DiskSample, 0, len(metrics))
	for _, entry := range metrics {
		device := strings.TrimSpace(entry.device)
		if device == "" {
			continue
		}
		if _, duplicate := seen[device]; duplicate {
			continue
		}
		seen[device] = struct{}{}

		cumulative := aggregator.devices[device]
		if cumulative == nil {
			cumulative = &windowsPDHCumulativeCounters{}
			aggregator.devices[device] = cumulative
		}
		readBytesPerSec := windowsPDHValidRate(entry.readBytesPerSec)
		writeBytesPerSec := windowsPDHValidRate(entry.writeBytesPerSec)
		readOpsPerSec := windowsPDHValidRate(entry.readOpsPerSec)
		writeOpsPerSec := windowsPDHValidRate(entry.writeOpsPerSec)
		utilizationPct := windowsPDHValidPercent(entry.utilizationPct)
		readLatencyMs := windowsPDHValidRate(entry.readLatencyMs)
		writeLatencyMs := windowsPDHValidRate(entry.writeLatencyMs)
		queueLength := windowsPDHValidRate(entry.queueLength)

		if queueLength != nil {
			aggregator.queueLengths[device] = *queueLength
		} else {
			delete(aggregator.queueLengths, device)
		}

		if elapsedSeconds > 0 {
			if readBytesPerSec != nil {
				cumulative.readBytes = windowsPDHAddCounter(cumulative.readBytes, *readBytesPerSec*elapsedSeconds)
			}
			if writeBytesPerSec != nil {
				cumulative.writeBytes = windowsPDHAddCounter(cumulative.writeBytes, *writeBytesPerSec*elapsedSeconds)
			}
			if readOpsPerSec != nil {
				cumulative.readOps = windowsPDHAddCounter(cumulative.readOps, *readOpsPerSec*elapsedSeconds)
			}
			if writeOpsPerSec != nil {
				cumulative.writeOps = windowsPDHAddCounter(cumulative.writeOps, *writeOpsPerSec*elapsedSeconds)
			}
		}

		hasTelemetry := readBytesPerSec != nil || writeBytesPerSec != nil ||
			readOpsPerSec != nil || writeOpsPerSec != nil ||
			utilizationPct != nil || readLatencyMs != nil || writeLatencyMs != nil
		if !hasTelemetry {
			// The device is still present but every counter was invalid; keep
			// the cumulative baseline and emit no fabricated sample this cycle.
			continue
		}
		latency := combinedWindowsDiskLatencyMs(readOpsPerSec, writeOpsPerSec, readLatencyMs, writeLatencyMs)
		// Latency for a direction with no operations in this interval is
		// undefined; do not surface a stale or zero PDH value as real latency.
		if readOpsPerSec == nil || *readOpsPerSec <= 0 {
			readLatencyMs = nil
		}
		if writeOpsPerSec == nil || *writeOpsPerSec <= 0 {
			writeLatencyMs = nil
		}
		if len(samples) >= 256 {
			continue
		}
		var model *string
		if modelFor != nil {
			if rawModel := modelFor(device); rawModel != nil {
				trimmed := strings.TrimSpace(*rawModel)
				if trimmed != "" {
					truncated := shared.TruncateBytes(trimmed, 256)
					model = &truncated
				}
			}
		}
		samples = append(samples, protocol.DiskSample{
			Device:         shared.TruncateBytes(device, 128),
			ReadBytes:      windowsPDHFloatToInt64(cumulative.readBytes),
			WriteBytes:     windowsPDHFloatToInt64(cumulative.writeBytes),
			ReadOps:        windowsPDHFloatToInt64(cumulative.readOps),
			WriteOps:       windowsPDHFloatToInt64(cumulative.writeOps),
			ReadBps:        windowsPDHFloatCopy(readBytesPerSec),
			WriteBps:       windowsPDHFloatCopy(writeBytesPerSec),
			ReadIops:       windowsPDHFloatCopy(readOpsPerSec),
			WriteIops:      windowsPDHFloatCopy(writeOpsPerSec),
			UtilizationPct: windowsPDHFloatCopy(utilizationPct),
			LatencyMs:      latency,
			ReadLatencyMs:  windowsPDHFloatCopy(readLatencyMs),
			WriteLatencyMs: windowsPDHFloatCopy(writeLatencyMs),
			QueueLength:    windowsPDHFloatCopy(queueLength),
			Model:          model,
		})
	}
	for device := range aggregator.devices {
		if _, ok := seen[device]; !ok {
			delete(aggregator.devices, device)
		}
	}
	for device := range aggregator.queueLengths {
		if _, ok := seen[device]; !ok {
			delete(aggregator.queueLengths, device)
		}
	}
	aggregator.lastAt = now
	return samples
}
