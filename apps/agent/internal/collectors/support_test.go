package collectors

import (
	"runtime"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func TestPlatformSupportMatchesGoOS(t *testing.T) {
	expectedPlatform := "linux"
	if runtime.GOOS == "windows" {
		expectedPlatform = "windows"
	}
	if got := PlatformName(); got != expectedPlatform {
		t.Fatalf("PlatformName() = %q, want %q", got, expectedPlatform)
	}
	for _, key := range protocol.CollectorKeys {
		supported := IsCollectorSupported(key)
		want := runtime.GOOS != "windows" || key != protocol.CollectorUpdates
		if supported != want {
			t.Fatalf("IsCollectorSupported(%q) = %v, want %v", key, supported, want)
		}
	}
	if len(SupportedCollectorKeys()) != len(SupportedCollectorSet()) {
		t.Fatalf("supported collector key list and set disagree")
	}
}
