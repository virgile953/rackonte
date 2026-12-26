//go:build windows

package collectors

import "testing"

func TestNativeNetworkEnumeration(t *testing.T) {
	readings, err := windowsNetworkReadings()
	if err != nil {
		t.Fatal(err)
	}
	if len(readings) == 0 {
		t.Fatal("expected at least the Windows loopback interface")
	}
	seen := make(map[string]struct{}, len(readings))
	foundLoopback := false
	for _, reading := range readings {
		if reading.ID == "" {
			t.Fatalf("interface without stable id: %+v", reading)
		}
		if _, duplicate := seen[reading.ID]; duplicate {
			t.Fatalf("duplicate stable interface id %q", reading.ID)
		}
		seen[reading.ID] = struct{}{}
		if ClassifyAdapterInterface(reading.Name, reading.Description, reading.IfType) == "loopback" {
			foundLoopback = true
		}
	}
	if !foundLoopback {
		t.Fatalf("loopback interface missing from %+v", readings)
	}
	if _, err := windowsAdapterAddresses(); err != nil {
		t.Fatalf("GetAdaptersAddresses failed: %v", err)
	}
}
