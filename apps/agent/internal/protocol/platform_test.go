package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCatalogPlatforms(t *testing.T) {
	catalog := SnapshotCatalog()
	for _, entry := range catalog.Collectors {
		hasWindows := false
		hasLinux := false
		for _, platform := range entry.Platforms {
			switch platform {
			case PlatformWindows:
				hasWindows = true
			case PlatformLinux:
				hasLinux = true
			}
		}
		if !hasLinux {
			t.Fatalf("collector %q missing linux platform", entry.ID)
		}
		if entry.ID == CollectorUpdates && hasWindows {
			t.Fatalf("updates collector must stay linux-only")
		}
		if entry.ID != CollectorUpdates && !hasWindows {
			t.Fatalf("collector %q missing windows platform", entry.ID)
		}
	}
}

func TestCollectorStateSupportFieldsAreAdditive(t *testing.T) {
	base := CollectorState{Key: CollectorCPU, Available: true}
	raw, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "supported") || strings.Contains(string(raw), "reason") {
		t.Fatalf("nil optional fields leaked into JSON: %s", raw)
	}
	supported := false
	reason := CollectorReasonUnsupportedPlatform
	unsupported := CollectorState{Key: CollectorUpdates, Available: false, Supported: &supported, Reason: &reason}
	raw, err = json.Marshal(unsupported)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["supported"] != false || decoded["reason"] != CollectorReasonUnsupportedPlatform {
		t.Fatalf("unexpected additive fields: %s", raw)
	}
}

func TestPlatformFieldsAreAdditive(t *testing.T) {
	raw, err := json.Marshal(EnrollmentRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), `"platform"`) {
		t.Fatalf("empty enrollment platform should be omitted: %s", raw)
	}
	request := EnrollmentRequest{Platform: PlatformWindows}
	raw, err = json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"platform":"windows"`) {
		t.Fatalf("windows platform missing from enrollment JSON: %s", raw)
	}
}
