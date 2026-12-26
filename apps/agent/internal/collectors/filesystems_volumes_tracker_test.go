package collectors

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

type scriptedVolumeProvider struct {
	descriptors []volumeDescriptor
	probe       func(call int) (volumeInfo, error)
	mu          sync.Mutex
	calls       int
}

func (provider *scriptedVolumeProvider) ListVolumes() ([]volumeDescriptor, error) {
	return provider.descriptors, nil
}

func (provider *scriptedVolumeProvider) ProbeVolume(volumeDescriptor) (volumeInfo, error) {
	provider.mu.Lock()
	provider.calls++
	call := provider.calls
	provider.mu.Unlock()
	return provider.probe(call)
}

func (provider *scriptedVolumeProvider) callCount() int {
	provider.mu.Lock()
	defer provider.mu.Unlock()
	return provider.calls
}

func trackerInFlightCount(tracker *volumeProbeTracker) int {
	tracker.mu.Lock()
	defer tracker.mu.Unlock()
	return len(tracker.inFlight)
}

func trackerQuarantined(tracker *volumeProbeTracker, key string) bool {
	tracker.mu.Lock()
	defer tracker.mu.Unlock()
	_, ok := tracker.skip[key]
	return ok
}

func waitForTrackerCondition(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("tracker condition not met before timeout")
}

func TestVolumeProbeTrackerDoesNotRespawnBlockedProbeAfterCooldown(t *testing.T) {
	tracker := newVolumeProbeTracker()
	now := time.Unix(0, 0)
	tracker.now = func() time.Time { return now }

	const volumeID = `\\?\Volume{blocked-cooldown}\`
	key := strings.ToLower(volumeID)
	firstStarted := make(chan struct{})
	secondStarted := make(chan struct{})
	releaseCh := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseCh) }) }
	t.Cleanup(release)

	provider := &scriptedVolumeProvider{
		descriptors: []volumeDescriptor{{
			VolumeID:  volumeID,
			Mounts:    []string{`C:\`},
			DriveType: driveFixed,
		}},
		probe: func(call int) (volumeInfo, error) {
			switch call {
			case 1:
				close(firstStarted)
				<-releaseCh
				return volumeInfo{}, errors.New("released")
			case 2:
				close(secondStarted)
				return volumeInfo{
					VolumeID:   volumeID,
					Mount:      `C:\`,
					FSType:     "NTFS",
					TotalBytes: 1024,
				}, nil
			default:
				return volumeInfo{}, errors.New("unexpected extra probe")
			}
		},
	}

	samples, err := collectFilesystemsFromVolumesWithTracker(context.Background(), provider, 30*time.Millisecond, tracker)
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 0 {
		t.Fatalf("timed-out volume should be skipped: %+v", samples)
	}
	select {
	case <-firstStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("first probe did not start")
	}

	for attempt := 0; attempt < 3; attempt++ {
		now = now.Add(volumeProbeCooldown + time.Minute)
		samples, err := collectFilesystemsFromVolumesWithTracker(context.Background(), provider, 30*time.Millisecond, tracker)
		if err != nil {
			t.Fatal(err)
		}
		if len(samples) != 0 {
			t.Fatalf("attempt %d probed blocked volume: %+v", attempt, samples)
		}
		if got := provider.callCount(); got != 1 {
			t.Fatalf("attempt %d spawned %d probes while first is blocked, want 1", attempt, got)
		}
		if got := trackerInFlightCount(tracker); got != 1 {
			t.Fatalf("attempt %d in-flight probes = %d, want 1", attempt, got)
		}
		if !trackerQuarantined(tracker, key) {
			t.Fatalf("attempt %d lost quarantine entry while probe is blocked", attempt)
		}
	}
	select {
	case <-secondStarted:
		t.Fatal("second probe started while first is blocked")
	default:
	}

	release()
	waitForTrackerCondition(t, func() bool { return trackerInFlightCount(tracker) == 0 })

	samples, err = collectFilesystemsFromVolumesWithTracker(context.Background(), provider, 30*time.Millisecond, tracker)
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 1 {
		t.Fatalf("samples after completion = %+v, want 1", samples)
	}
	if got := provider.callCount(); got != 2 {
		t.Fatalf("probes after completion = %d, want 2", got)
	}
	if trackerQuarantined(tracker, key) {
		t.Fatal("quarantine entry not cleared after completed retry")
	}
}

func TestCollectFilesystemsFromVolumesOuterContextEndDoesNotQuarantine(t *testing.T) {
	cases := []struct {
		name        string
		makeContext func() (context.Context, func())
		expectedErr error
		cancel      bool
	}{
		{
			name: "canceled",
			makeContext: func() (context.Context, func()) {
				ctx, cancel := context.WithCancel(context.Background())
				return ctx, cancel
			},
			expectedErr: context.Canceled,
			cancel:      true,
		},
		{
			name: "deadline",
			makeContext: func() (context.Context, func()) {
				ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
				return ctx, cancel
			},
			expectedErr: context.DeadlineExceeded,
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			tracker := newVolumeProbeTracker()
			const volumeID = `\\?\Volume{outer-context-blocked}\`
			key := strings.ToLower(volumeID)
			firstStarted := make(chan struct{})
			releaseCh := make(chan struct{})
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(releaseCh) }) }
			t.Cleanup(release)

			provider := &scriptedVolumeProvider{
				descriptors: []volumeDescriptor{{
					VolumeID:  volumeID,
					Mounts:    []string{`D:\`},
					DriveType: driveFixed,
				}},
				probe: func(call int) (volumeInfo, error) {
					switch call {
					case 1:
						close(firstStarted)
						<-releaseCh
						return volumeInfo{}, errors.New("released")
					case 2:
						return volumeInfo{
							VolumeID:   volumeID,
							Mount:      `D:\`,
							FSType:     "NTFS",
							TotalBytes: 2048,
						}, nil
					default:
						return volumeInfo{}, errors.New("unexpected extra probe")
					}
				},
			}

			ctx, cancel := testCase.makeContext()
			defer cancel()
			result := make(chan error, 1)
			go func() {
				_, err := collectFilesystemsFromVolumesWithTracker(ctx, provider, 5*time.Second, tracker)
				result <- err
			}()
			select {
			case <-firstStarted:
			case <-time.After(2 * time.Second):
				t.Fatal("probe did not start")
			}
			if testCase.cancel {
				cancel()
			}
			select {
			case err := <-result:
				if !errors.Is(err, testCase.expectedErr) {
					t.Fatalf("err = %v, want %v", err, testCase.expectedErr)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("collector did not return after outer context end")
			}
			if trackerQuarantined(tracker, key) {
				t.Fatal("outer context end quarantined the volume")
			}
			if got := trackerInFlightCount(tracker); got != 1 {
				t.Fatalf("in-flight probes after outer context end = %d, want 1", got)
			}

			samples, err := collectFilesystemsFromVolumesWithTracker(context.Background(), provider, 30*time.Millisecond, tracker)
			if err != nil {
				t.Fatal(err)
			}
			if len(samples) != 0 {
				t.Fatalf("blocked in-flight volume probed again: %+v", samples)
			}
			if got := provider.callCount(); got != 1 {
				t.Fatalf("spawned %d probes while first is still blocked, want 1", got)
			}

			release()
			waitForTrackerCondition(t, func() bool { return trackerInFlightCount(tracker) == 0 })

			samples, err = collectFilesystemsFromVolumesWithTracker(context.Background(), provider, 30*time.Millisecond, tracker)
			if err != nil {
				t.Fatal(err)
			}
			if len(samples) != 1 {
				t.Fatalf("samples after completion = %+v, want 1", samples)
			}
			if got := provider.callCount(); got != 2 {
				t.Fatalf("probes after completion = %d, want 2", got)
			}
		})
	}
}
