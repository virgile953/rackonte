//go:build windows

package collectors

import (
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"
	"weak"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"golang.org/x/sys/windows"
)

// PDH (Performance Data Helper) user-mode counters are used as a fallback when
// IOCTL_DISK_PERFORMANCE cannot be queried (for example NT SERVICE\RackonteAgent
// receives ERROR_ACCESS_DENIED on virtual storage, and some drivers return
// ERROR_INVALID_FUNCTION). Reading PhysicalDisk counters through pdh.dll does
// not require elevation or LocalSystem; it requires that the Windows
// performance counter library is enabled and the service account can read the
// system performance data (the default for normal accounts). No PowerShell,
// typeperf or other process is spawned.
//
// Win32 signatures used (all return PDH_STATUS = 32-bit LONG, 0 == success):
//
//	PDH_STATUS PdhOpenQueryW(LPCWSTR, DWORD_PTR, PDH_HQUERY*)
//	PDH_STATUS PdhAddEnglishCounterW(PDH_HQUERY, LPCWSTR, DWORD_PTR, PDH_HCOUNTER*)
//	PDH_STATUS PdhCollectQueryData(PDH_HQUERY)
//	PDH_STATUS PdhGetFormattedCounterArrayW(PDH_HCOUNTER, DWORD, LPDWORD bytes, LPDWORD count, PDH_FMT_COUNTERVALUE_ITEM_W*)
//	PDH_STATUS PdhRemoveCounter(PDH_HCOUNTER)
//	PDH_STATUS PdhCloseQuery(PDH_HQUERY)
//
// Struct layouts on 64-bit Windows:
//
//	PDH_FMT_COUNTERVALUE: DWORD CStatus (offset 0), 4 bytes padding, union
//	  {LONG/double/LONGLONG...} (offset 8, 8 bytes) => 16 bytes.
//	PDH_FMT_COUNTERVALUE_ITEM_W: LPWSTR szName (offset 0), PDH_FMT_COUNTERVALUE
//	  FmtValue (offset 8, 16 bytes) => 24 bytes, followed in the same buffer by
//	  the NUL-terminated UTF-16 instance names appended to the array.
//
// Raw counters (PDH_RAW_COUNTER) are not needed because the formatted rate
// counters below are locale-independent and are integrated into the cumulative
// counters expected by DiskSample. PDH_RAW_COUNTER is 40 bytes on 64-bit:
// DWORD CStatus, FILETIME TimeStamp, LONGLONG FirstValue, LONGLONG SecondValue,
// DWORD MultiCount.
const (
	windowsPDHFmtItemSize = 24
	maxWindowsPDHItems    = 1024
	maxWindowsPDHArrayLen = 1 << 20 // 1 MiB cap for wildcard counter arrays
	windowsPDHPrimeDelay  = 200 * time.Millisecond
)

var (
	windowsPDHDLL = windows.NewLazySystemDLL("pdh.dll")

	windowsPDHOpenQueryWProc                = windowsPDHDLL.NewProc("PdhOpenQueryW")
	windowsPDHAddEnglishCounterWProc        = windowsPDHDLL.NewProc("PdhAddEnglishCounterW")
	windowsPDHCollectQueryDataProc          = windowsPDHDLL.NewProc("PdhCollectQueryData")
	windowsPDHGetFormattedCounterArrayWProc = windowsPDHDLL.NewProc("PdhGetFormattedCounterArrayW")
	windowsPDHRemoveCounterProc             = windowsPDHDLL.NewProc("PdhRemoveCounter")
	windowsPDHCloseQueryProc                = windowsPDHDLL.NewProc("PdhCloseQuery")
)

var (
	windowsPDHProcsOnce sync.Once
	windowsPDHProcsErr  error
)

func ensureWindowsPDHProcs() error {
	windowsPDHProcsOnce.Do(func() {
		procs := []*windows.LazyProc{
			windowsPDHOpenQueryWProc,
			windowsPDHAddEnglishCounterWProc,
			windowsPDHCollectQueryDataProc,
			windowsPDHGetFormattedCounterArrayWProc,
			windowsPDHRemoveCounterProc,
			windowsPDHCloseQueryProc,
		}
		for _, proc := range procs {
			if err := proc.Find(); err != nil {
				windowsPDHProcsErr = err
				return
			}
		}
	})
	return windowsPDHProcsErr
}

func windowsPDHStatus(result uintptr) uint32 {
	return uint32(result)
}

func windowsPDHOpenQuery(query *windows.Handle) uint32 {
	result, _, _ := windowsPDHOpenQueryWProc.Call(0, 0, uintptr(unsafe.Pointer(query)))
	return windowsPDHStatus(result)
}

func windowsPDHAddEnglishCounter(query windows.Handle, path *uint16, counter *windows.Handle) uint32 {
	result, _, _ := windowsPDHAddEnglishCounterWProc.Call(
		uintptr(query), uintptr(unsafe.Pointer(path)), 0, uintptr(unsafe.Pointer(counter)))
	return windowsPDHStatus(result)
}

func windowsPDHCollectQueryData(query windows.Handle) uint32 {
	result, _, _ := windowsPDHCollectQueryDataProc.Call(uintptr(query))
	return windowsPDHStatus(result)
}

func windowsPDHGetFormattedCounterArray(counter windows.Handle, format uintptr, size *uint32, count *uint32, buffer uintptr) uint32 {
	result, _, _ := windowsPDHGetFormattedCounterArrayWProc.Call(
		uintptr(counter), format,
		uintptr(unsafe.Pointer(size)), uintptr(unsafe.Pointer(count)), buffer)
	return windowsPDHStatus(result)
}

func windowsPDHRemoveCounter(counter windows.Handle) {
	if counter != 0 {
		_, _, _ = windowsPDHRemoveCounterProc.Call(uintptr(counter))
	}
}

func windowsPDHCloseQuery(query windows.Handle) {
	if query != 0 {
		_, _, _ = windowsPDHCloseQueryProc.Call(uintptr(query))
	}
}

func windowsPDHInitError(operation string, status uint32) error {
	class := classifyPDHStatus(status)
	detail := fmt.Sprintf("Windows disk performance counters: %s failed (PDH status 0x%08X)", operation, status)
	if class == pdhStatusPermission {
		return PermissionDenied(detail, pdhStatusError(status))
	}
	return TemporarilyUnavailable(detail, pdhStatusError(status))
}

type windowsPDHState struct {
	mu         sync.Mutex
	query      windows.Handle
	counters   [pdhCounterCount]windows.Handle
	open       bool
	aggregator windowsPDHAggregator
}

func (state *windowsPDHState) closeLocked() {
	for index := range state.counters {
		windowsPDHRemoveCounter(state.counters[index])
		state.counters[index] = 0
	}
	windowsPDHCloseQuery(state.query)
	state.query = 0
	state.open = false
	state.aggregator.reset()
}

// windowsPDHStates stores one reusable query per collector Set. Keys are weak
// so a discarded Set can be cleaned up (closing the query and counters) by the
// runtime cleanup registered in windowsPDHStateFor.
var windowsPDHStates sync.Map // map[weak.Pointer[Set]]*windowsPDHState

type windowsPDHCleanupTarget struct {
	key   weak.Pointer[Set]
	state *windowsPDHState
}

func windowsPDHStateFor(set *Set) *windowsPDHState {
	key := weak.Make(set)
	if existing, ok := windowsPDHStates.Load(key); ok {
		return existing.(*windowsPDHState)
	}
	state := &windowsPDHState{}
	actual, loaded := windowsPDHStates.LoadOrStore(key, state)
	if loaded {
		return actual.(*windowsPDHState)
	}
	runtime.AddCleanup(set, func(target windowsPDHCleanupTarget) {
		windowsPDHStates.Delete(target.key)
		target.state.mu.Lock()
		target.state.closeLocked()
		target.state.mu.Unlock()
	}, windowsPDHCleanupTarget{key: key, state: state})
	return state
}

// closeWindowsDiskPDH closes and forgets the PDH query associated with set.
func closeWindowsDiskPDH(set *Set) {
	key := weak.Make(set)
	value, ok := windowsPDHStates.LoadAndDelete(key)
	if !ok {
		return
	}
	state := value.(*windowsPDHState)
	state.mu.Lock()
	state.closeLocked()
	state.mu.Unlock()
}

func (state *windowsPDHState) ensureOpenLocked(set *Set) error {
	if state.open && state.query != 0 {
		return nil
	}
	if err := ensureWindowsPDHProcs(); err != nil {
		return TemporarilyUnavailable("Windows Performance Data Helper (pdh.dll) is unavailable", err)
	}
	if unsafe.Sizeof(uintptr(0)) != 8 {
		return TemporarilyUnavailable("Windows disk performance counters require a 64-bit agent", nil)
	}
	var query windows.Handle
	if status := windowsPDHOpenQuery(&query); status != 0 {
		return windowsPDHInitError("PdhOpenQueryW", status)
	}
	state.query = query
	state.counters = [pdhCounterCount]windows.Handle{}
	registered := 0
	var firstStatus uint32
	for counter := windowsDiskPDHCounter(0); counter < pdhCounterCount; counter++ {
		path := windowsPDHCounterPath(counter)
		if path == "" {
			continue
		}
		pathPtr, err := windows.UTF16PtrFromString(path)
		if err != nil {
			state.closeLocked()
			return TemporarilyUnavailable("Windows disk performance counter path could not be encoded", err)
		}
		var handle windows.Handle
		status := windowsPDHAddEnglishCounter(query, pathPtr, &handle)
		if status != 0 {
			if firstStatus == 0 {
				firstStatus = status
			}
			class := classifyPDHStatus(status)
			if class == pdhStatusPermission || class == pdhStatusFatal {
				state.closeLocked()
				return windowsPDHInitError("PdhAddEnglishCounterW", status)
			}
			// A missing optional counter should not discard the remaining
			// counters; the query degrades cleanly if at least one registers.
			continue
		}
		if handle == 0 {
			if firstStatus == 0 {
				firstStatus = pdhCStatusNoCounter
			}
			continue
		}
		state.counters[counter] = handle
		registered++
	}
	if registered == 0 {
		state.closeLocked()
		if firstStatus != 0 {
			return windowsPDHInitError("PdhAddEnglishCounterW", firstStatus)
		}
		return TemporarilyUnavailable("Windows PhysicalDisk performance counters are unavailable", nil)
	}
	primeAt := set.nowMillis()
	if status := windowsPDHCollectQueryData(state.query); status != 0 {
		state.closeLocked()
		return windowsPDHInitError("PdhCollectQueryData", status)
	}
	state.aggregator.resetBaseline(primeAt)
	state.open = true
	// Establish a short baseline interval so the first formatted rate values
	// are ready immediately instead of waiting a full collection interval.
	// This happens once per lazily-created query and is bounded.
	time.Sleep(windowsPDHPrimeDelay)
	return nil
}

func (set *Set) collectWindowsPDHDiskSamplesLocked() ([]protocol.DiskSample, error) {
	state := windowsPDHStateFor(set)
	state.mu.Lock()
	defer state.mu.Unlock()
	if err := state.ensureOpenLocked(set); err != nil {
		return nil, err
	}
	now := set.nowMillis()
	if status := windowsPDHCollectQueryData(state.query); status != 0 {
		class := classifyPDHStatus(status)
		state.closeLocked()
		if class == pdhStatusPermission {
			return nil, windowsPDHInitError("PdhCollectQueryData", status)
		}
		if class == pdhStatusTransient {
			// Report the transient failure as an unavailable collector state
			// instead of a successful empty sample set; the next attempt opens
			// a fresh query.
			return nil, TemporarilyUnavailable(
				"Windows PhysicalDisk performance collection is temporarily unavailable",
				windowsPDHInitError("PdhCollectQueryData", status),
			)
		}
		return nil, windowsPDHInitError("PdhCollectQueryData", status)
	}
	metrics, readable, err := state.readMetricsLocked()
	if err != nil {
		state.closeLocked()
		return nil, err
	}
	if !readable {
		state.aggregator.advanceClock(now)
		return nil, TemporarilyUnavailable(
			"Windows PhysicalDisk performance counters returned no readable values",
			nil,
		)
	}
	pruneWindowsDiskModelsFromMetrics(metrics)
	samples := state.aggregator.derive(now, metrics, windowsDiskModelForDevice)
	if len(samples) == 0 {
		return nil, TemporarilyUnavailable(
			"Windows PhysicalDisk performance counters returned no disk samples",
			nil,
		)
	}
	return samples, nil
}

func (state *windowsPDHState) readMetricsLocked() ([]windowsDiskPDHMetrics, bool, error) {
	samples := make([]pdhCounterSample, 0, pdhCounterCount)
	readable := false
	for counter := windowsDiskPDHCounter(0); counter < pdhCounterCount; counter++ {
		handle := state.counters[counter]
		if handle == 0 {
			continue
		}
		items, status := readWindowsPDHFormattedArray(handle)
		if status != 0 {
			class := classifyPDHStatus(status)
			if class == pdhStatusPermission || status == pdhInvalidHandle {
				return nil, false, windowsPDHInitError("PdhGetFormattedCounterArrayW", status)
			}
			// Missing instance/counter, transient invalid data or a resized
			// wildcard array only omits this counter for the current interval.
			continue
		}
		readable = true
		samples = append(samples, pdhCounterSample{counter: counter, items: items})
	}
	if !readable {
		return nil, false, nil
	}
	return mergeWindowsPDHCounterSamples(samples), true, nil
}

func readWindowsPDHFormattedArray(counter windows.Handle) ([]pdhFormattedItem, uint32) {
	format := uintptr(pdhFmtDouble | pdhFmtNoCap100)
	for attempt := 0; attempt < 3; attempt++ {
		var bufferSize uint32
		var itemCount uint32
		status := windowsPDHGetFormattedCounterArray(counter, format, &bufferSize, &itemCount, 0)
		if status == 0 {
			if itemCount == 0 {
				return nil, 0
			}
			return nil, pdhInvalidBuffer
		}
		if status != pdhMoreData {
			return nil, status
		}
		if itemCount == 0 || bufferSize == 0 {
			return nil, 0
		}
		if itemCount > maxWindowsPDHItems || bufferSize > maxWindowsPDHArrayLen ||
			uint64(itemCount)*windowsPDHFmtItemSize > uint64(bufferSize) {
			return nil, pdhInvalidBuffer
		}
		words := (int(bufferSize) + 7) / 8
		buffer := make([]uint64, words)
		size := bufferSize
		itemCount = 0
		status = windowsPDHGetFormattedCounterArray(counter, format, &size, &itemCount,
			uintptr(unsafe.Pointer(&buffer[0])))
		if status == 0 {
			if itemCount > maxWindowsPDHItems ||
				uint64(itemCount)*windowsPDHFmtItemSize > uint64(len(buffer))*8 {
				return nil, pdhInvalidBuffer
			}
			return decodeWindowsPDHFormattedItems(buffer, itemCount), 0
		}
		if status == pdhMoreData || status == pdhInvalidArgument || status == pdhInsufficientBuffer {
			// The instance list changed between sizing and reading; resize from
			// scratch and retry a bounded number of times.
			continue
		}
		return nil, status
	}
	return nil, pdhRetry
}

func decodeWindowsPDHFormattedItems(buffer []uint64, itemCount uint32) []pdhFormattedItem {
	if len(buffer) == 0 || itemCount == 0 {
		return nil
	}
	items := make([]pdhFormattedItem, 0, itemCount)
	base := unsafe.Pointer(&buffer[0])
	bufferStart := uintptr(base)
	bufferBytes := uintptr(len(buffer)) * 8
	bufferEnd := bufferStart + bufferBytes
	for index := uint32(0); index < itemCount; index++ {
		offset := uintptr(index) * windowsPDHFmtItemSize
		if offset+windowsPDHFmtItemSize > bufferBytes {
			break
		}
		entry := unsafe.Add(base, offset)
		namePointer := *(*uintptr)(entry)
		status := *(*uint32)(unsafe.Add(entry, 8))
		value := *(*float64)(unsafe.Add(entry, 16))
		instance := decodeWindowsPDHName(base, bufferStart, bufferEnd, namePointer)
		items = append(items, pdhFormattedItem{instance: instance, status: status, value: value})
	}
	runtime.KeepAlive(buffer)
	return items
}

// decodeWindowsPDHName bounds the UTF-16 scan to the PDH output buffer so a
// malformed appended name can never cause an unbounded read.
func decodeWindowsPDHName(base unsafe.Pointer, bufferStart, bufferEnd, pointer uintptr) string {
	if pointer < bufferStart || pointer >= bufferEnd || (pointer-bufferStart)%2 != 0 {
		return ""
	}
	length := (bufferEnd - pointer) / 2
	if length > 1024 {
		length = 1024
	}
	if length == 0 {
		return ""
	}
	characters := unsafe.Slice((*uint16)(unsafe.Add(base, pointer-bufferStart)), int(length))
	for index, character := range characters {
		if character == 0 {
			return windows.UTF16ToString(characters[:index])
		}
	}
	return ""
}

func openWindowsPhysicalDriveForModel(device string) (windows.Handle, error) {
	pathPtr := windows.StringToUTF16Ptr(`\\.\` + device)
	handle, err := windows.CreateFile(pathPtr, 0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
	if err == nil {
		return handle, nil
	}
	// Some drivers reject a zero-access open; a read handle is a fallback.
	return windows.CreateFile(pathPtr, windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
}

// windowsDiskModelForDevice keeps model names available when performance
// reading falls back to PDH by using the cached storage descriptor ioctl path.
func windowsDiskModelForDevice(device string) *string {
	windowsDiskModels.mu.Lock()
	cached, ok := windowsDiskModels.models[device]
	windowsDiskModels.mu.Unlock()
	if ok {
		return cached
	}
	handle, err := openWindowsPhysicalDriveForModel(device)
	if err != nil {
		return nil
	}
	text := queryDiskModel(handle)
	_ = windows.CloseHandle(handle)
	if text == "" {
		return nil
	}
	value := text
	windowsDiskModels.mu.Lock()
	defer windowsDiskModels.mu.Unlock()
	if existing, exists := windowsDiskModels.models[device]; exists {
		return existing
	}
	windowsDiskModels.models[device] = &value
	return &value
}

func pruneWindowsDiskModelsFromMetrics(metrics []windowsDiskPDHMetrics) {
	seen := make(map[string]struct{}, len(metrics))
	for index := range metrics {
		device := strings.TrimSpace(metrics[index].device)
		if device != "" {
			seen[device] = struct{}{}
		}
	}
	pruneWindowsDiskModels(seen)
}

func combineWindowsDiskErrors(ioctlErr, pdhErr error) error {
	if pdhErr == nil {
		return ioctlErr
	}
	if ioctlErr == nil {
		return pdhErr
	}
	reason, ok := UnavailableReason(pdhErr)
	if !ok {
		if reasonFromIOCTL, ioctlOK := UnavailableReason(ioctlErr); ioctlOK {
			reason = reasonFromIOCTL
			ok = true
		}
	}
	detail := pdhErr.Error()
	if detail == "" {
		detail = ioctlErr.Error()
	}
	if ioctlErr.Error() != "" {
		detail = detail + "; IOCTL fallback: " + ioctlErr.Error()
	}
	if ok {
		return &UnavailableError{Reason: reason, Detail: detail, Err: pdhErr}
	}
	var pdhUnavailable *UnavailableError
	if errors.As(pdhErr, &pdhUnavailable) {
		pdhUnavailable.Detail = detail
		return pdhUnavailable
	}
	return pdhErr
}
