package collectors

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestVolumeProbeRootAddsTrailingBackslash(t *testing.T) {
	cases := []struct {
		mount string
		want  string
	}{
		{`C:\`, `C:\`},
		{`C:`, `C:\`},
		{`C:\Mounts\Data`, `C:\Mounts\Data\`},
		{`C:\Mounts\Data\`, `C:\Mounts\Data\`},
		{`\\?\Volume{abc}\`, `\\?\Volume{abc}\`},
		{`\\?\Volume{abc}`, `\\?\Volume{abc}\`},
		{``, ``},
	}
	for _, testCase := range cases {
		if got := volumeProbeRoot(testCase.mount); got != testCase.want {
			t.Errorf("volumeProbeRoot(%q) = %q, want %q", testCase.mount, got, testCase.want)
		}
	}
}

type canceledProbeProvider struct {
	probed bool
}

func (provider *canceledProbeProvider) ListVolumes() ([]volumeDescriptor, error) {
	return []volumeDescriptor{{
		VolumeID:  `\\?\Volume{canceled}\`,
		Mounts:    []string{`C:\`},
		DriveType: driveFixed,
	}}, nil
}

func (provider *canceledProbeProvider) ProbeVolume(volumeDescriptor) (volumeInfo, error) {
	provider.probed = true
	return volumeInfo{FSType: "NTFS", TotalBytes: 1024}, nil
}

func TestCollectFilesystemsFromVolumesHonorsCanceledContext(t *testing.T) {
	provider := &canceledProbeProvider{}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := collectFilesystemsFromVolumes(ctx, provider, time.Second); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if provider.probed {
		t.Fatal("volume was probed after context cancellation")
	}
}

type blockingProbeProvider struct {
	started chan struct{}
	release chan struct{}
}

func (provider *blockingProbeProvider) ListVolumes() ([]volumeDescriptor, error) {
	return []volumeDescriptor{{
		VolumeID:  `\\?\Volume{blocked}\`,
		Mounts:    []string{`C:\`},
		DriveType: driveFixed,
	}}, nil
}

func (provider *blockingProbeProvider) ProbeVolume(volumeDescriptor) (volumeInfo, error) {
	close(provider.started)
	<-provider.release
	return volumeInfo{FSType: "NTFS", TotalBytes: 1024}, nil
}

func TestCollectFilesystemsFromVolumesReturnsContextErrorMidProbe(t *testing.T) {
	provider := &blockingProbeProvider{started: make(chan struct{}), release: make(chan struct{})}
	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() {
		_, err := collectFilesystemsFromVolumes(ctx, provider, 5*time.Second)
		result <- err
	}()
	<-provider.started
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("collectFilesystemsFromVolumes did not return after context cancellation")
	}
	close(provider.release)
}
