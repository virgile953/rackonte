//go:build windows

package collectors

import (
	"strings"
	"testing"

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
