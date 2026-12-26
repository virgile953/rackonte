//go:build windows

package collectors

import (
	"errors"
	"math"
	"strings"
	"testing"
	"time"
	"unsafe"
	"weak"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func TestNativeDiskEnumerationDoesNotPanic(t *testing.T) {
	readings, err := readWindowsDiskReadings()
	if err != nil {
		// Non-elevated test runners may not be able to open physical drives;
		// the collector reports a classified, non-silent error instead of
		// fabricating samples.
		reason, ok := UnavailableReason(err)
		if !ok {
			t.Fatalf("disk enumeration error is not classified: %v", err)
		}
		if reason != protocol.CollectorReasonPermissionDenied && reason != protocol.CollectorReasonTemporarilyUnavailable {
			t.Fatalf("unexpected disk enumeration reason %q: %v", reason, err)
		}
		t.Logf("native disk enumeration unavailable: %v", err)
		return
	}
	seen := make(map[string]struct{}, len(readings))
	for _, reading := range readings {
		if !strings.HasPrefix(reading.device, "PhysicalDrive") {
			t.Fatalf("unexpected device identity: %q", reading.device)
		}
		if _, duplicate := seen[reading.device]; duplicate {
			t.Fatalf("duplicate device %q", reading.device)
		}
		seen[reading.device] = struct{}{}
	}
}

func TestNativeWindowsPDHDiskCollection(t *testing.T) {
	set := NewSet()
	defer closeWindowsDiskPDH(set)
	set.disk.mu.Lock()
	samples, err := set.collectWindowsPDHDiskSamplesLocked()
	if err == nil && len(samples) == 0 {
		// The query is primed for a short baseline; if counters still need a
		// second interval, try once more before accepting an empty result.
		time.Sleep(250 * time.Millisecond)
		samples, err = set.collectWindowsPDHDiskSamplesLocked()
	}
	set.disk.mu.Unlock()
	if err != nil {
		reason, ok := UnavailableReason(err)
		if !ok {
			t.Fatalf("PDH disk collection error is not classified: %v", err)
		}
		if reason != protocol.CollectorReasonPermissionDenied && reason != protocol.CollectorReasonTemporarilyUnavailable {
			t.Fatalf("unexpected PDH disk collection reason %q: %v", reason, err)
		}
		t.Logf("native PDH disk collection unavailable: %v", err)
		return
	}
	seen := make(map[string]struct{}, len(samples))
	for _, sample := range samples {
		if !strings.HasPrefix(sample.Device, "PhysicalDrive") {
			t.Fatalf("unexpected PDH device identity: %q", sample.Device)
		}
		if _, duplicate := seen[sample.Device]; duplicate {
			t.Fatalf("duplicate PDH device %q", sample.Device)
		}
		seen[sample.Device] = struct{}{}
		if sample.ReadBytes < 0 || sample.WriteBytes < 0 || sample.ReadOps < 0 || sample.WriteOps < 0 {
			t.Fatalf("negative cumulative counters: %+v", sample)
		}
		for _, value := range []*float64{sample.ReadBps, sample.WriteBps, sample.UtilizationPct, sample.LatencyMs} {
			if value != nil && (math.IsNaN(*value) || math.IsInf(*value, 0) || *value < 0) {
				t.Fatalf("invalid rate value in sample: %+v", sample)
			}
		}
		if sample.UtilizationPct != nil && *sample.UtilizationPct > 100 {
			t.Fatalf("utilization above 100: %+v", sample)
		}
	}
	closeWindowsDiskPDH(set)
	if _, loaded := windowsPDHStates.Load(weak.Make(set)); loaded {
		t.Fatal("PDH state still registered after close")
	}
	closeWindowsDiskPDH(set)
	if _, loaded := windowsPDHStates.Load(weak.Make(set)); loaded {
		t.Fatal("closed PDH state reappeared")
	}
}

func TestDecodeWindowsPDHFormattedItemsLayout(t *testing.T) {
	if unsafe.Sizeof(uintptr(0)) != 8 {
		t.Skip("PDH item layout test targets 64-bit Windows")
	}
	buffer := make([]uint64, 8) // 64 bytes, 8-byte aligned
	base := unsafe.Pointer(&buffer[0])
	nameOffset := uintptr(windowsPDHFmtItemSize)
	namePointer := uintptr(base) + nameOffset
	*(*uintptr)(base) = namePointer
	*(*uint32)(unsafe.Add(base, 8)) = pdhCStatusValidData
	*(*float64)(unsafe.Add(base, 16)) = 12.5
	name := []uint16{'0', ' ', 'C', ':', 0}
	for index, character := range name {
		*(*uint16)(unsafe.Add(base, nameOffset+uintptr(index)*2)) = character
	}
	items := decodeWindowsPDHFormattedItems(buffer, 1)
	if len(items) != 1 {
		t.Fatalf("decoded items = %+v", items)
	}
	if items[0].instance != "0 C:" || items[0].status != pdhCStatusValidData || items[0].value != 12.5 {
		t.Fatalf("decoded item = %+v", items[0])
	}

	// Out-of-buffer and misaligned name pointers are rejected without reading.
	if got := decodeWindowsPDHName(base, uintptr(base), uintptr(base)+64, namePointer+1000); got != "" {
		t.Fatalf("out of range name decoded as %q", got)
	}
	if got := decodeWindowsPDHName(base, uintptr(base), uintptr(base)+64, namePointer+1); got != "" {
		t.Fatalf("misaligned name decoded as %q", got)
	}
	if got := decodeWindowsPDHName(base, uintptr(base), uintptr(base)+64, 0); got != "" {
		t.Fatalf("null name decoded as %q", got)
	}
}

func TestCombineWindowsDiskErrors(t *testing.T) {
	permission := PermissionDenied("ioctl denied", errors.New("access denied"))
	pdhTemp := TemporarilyUnavailable("pdh unavailable", errors.New("pdh status"))
	combined := combineWindowsDiskErrors(permission, pdhTemp)
	if reason, ok := UnavailableReason(combined); !ok || reason != protocol.CollectorReasonTemporarilyUnavailable {
		t.Fatalf("combined reason = %q ok=%v err=%v", reason, ok, combined)
	}
	if !strings.Contains(combined.Error(), "IOCTL fallback: ioctl denied") {
		t.Fatalf("combined detail missing ioctl detail: %q", combined.Error())
	}
	if got := combineWindowsDiskErrors(nil, pdhTemp); got != pdhTemp {
		t.Fatalf("nil ioctl error should pass through PDH error: %v", got)
	}
	if got := combineWindowsDiskErrors(permission, nil); got != permission {
		t.Fatalf("nil PDH error should pass through ioctl error: %v", got)
	}
	plain := errors.New("plain failure")
	if got := combineWindowsDiskErrors(permission, plain); got == nil {
		t.Fatal("unclassified PDH error dropped")
	} else if reason, ok := UnavailableReason(got); !ok || reason != protocol.CollectorReasonPermissionDenied {
		t.Fatalf("ioctl classification lost: %q ok=%v (%v)", reason, ok, got)
	}
	if got := combineWindowsDiskErrors(nil, plain); got != plain {
		t.Fatalf("both plain errors: got %v", got)
	}
}

func TestCloseWindowsDiskPDHUnknownSetIsSafe(t *testing.T) {
	closeWindowsDiskPDH(&Set{})
}
