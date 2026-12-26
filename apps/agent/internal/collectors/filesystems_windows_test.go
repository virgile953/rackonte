//go:build windows

package collectors

import (
	"strings"
	"testing"
)

func TestNativeVolumeListing(t *testing.T) {
	provider := nativeVolumeProvider{}
	volumes, err := provider.ListVolumes()
	if err != nil {
		t.Fatal(err)
	}
	if len(volumes) == 0 {
		t.Fatal("expected at least one Windows volume")
	}
	foundFixed := false
	for _, volume := range volumes {
		if strings.TrimSpace(volume.VolumeID) == "" {
			t.Fatalf("volume without identity: %+v", volume)
		}
		if volume.DriveType == driveFixed {
			foundFixed = true
		}
		if len(volume.Mounts) > 0 {
			for _, mount := range volume.Mounts {
				if normalizeVolumeMount(mount) == "" {
					t.Fatalf("invalid mount %q for %+v", mount, volume)
				}
			}
		}
	}
	if !foundFixed {
		t.Fatalf("expected a fixed volume in %+v", volumes)
	}
}
