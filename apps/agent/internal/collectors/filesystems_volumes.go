package collectors

import (
	"context"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// Windows drive type values (WinBase.h). Kept portable so filtering can be
// unit-tested without Windows syscalls.
const (
	driveUnknown   = 0
	driveNoRootDir = 1
	driveRemovable = 2
	driveFixed     = 3
	driveRemote    = 4
	driveCDROM     = 5
	driveRAMDisk   = 6
)

const defaultVolumeProbeTimeout = 2 * time.Second
const volumeProbeCooldown = 10 * time.Minute

// volumeProbeTracker prevents re-spawning a goroutine for a volume whose probe
// is still blocked. Blocking Windows volume calls cannot be cancelled, so
// retrying a hung volume every collection interval would leak goroutines and
// threads. Timed-out volumes are skipped for a cooldown period, and an
// in-flight entry keeps the volume quarantined permanently until the original
// ProbeVolume call actually returns.
type volumeProbeTracker struct {
	mu       sync.Mutex
	skip     map[string]time.Time
	inFlight map[string]chan struct{}
	now      func() time.Time
	cooldown time.Duration
}

func newVolumeProbeTracker() *volumeProbeTracker {
	return &volumeProbeTracker{
		skip:     make(map[string]time.Time),
		inFlight: make(map[string]chan struct{}),
		now:      time.Now,
		cooldown: volumeProbeCooldown,
	}
}

var defaultVolumeProbeTracker = newVolumeProbeTracker()

func (tracker *volumeProbeTracker) isSkippedLocked(key string) bool {
	if _, running := tracker.inFlight[key]; running {
		return true
	}
	until, ok := tracker.skip[key]
	if !ok {
		return false
	}
	if !tracker.now().Before(until) {
		delete(tracker.skip, key)
		return false
	}
	return true
}

func (tracker *volumeProbeTracker) isSkipped(key string) bool {
	tracker.mu.Lock()
	defer tracker.mu.Unlock()
	return tracker.isSkippedLocked(key)
}

// beginProbe atomically reserves an in-flight slot for key unless the volume
// is quarantined or a prior probe for the same key is still blocked. The
// returned channel is closed when the probe goroutine finishes.
func (tracker *volumeProbeTracker) beginProbe(key string) (chan struct{}, bool) {
	tracker.mu.Lock()
	defer tracker.mu.Unlock()
	if tracker.inFlight == nil {
		tracker.inFlight = make(map[string]chan struct{})
	}
	if tracker.isSkippedLocked(key) {
		return nil, false
	}
	completion := make(chan struct{})
	tracker.inFlight[key] = completion
	return completion, true
}

func (tracker *volumeProbeTracker) finishProbe(key string, completion chan struct{}) {
	tracker.mu.Lock()
	if running, ok := tracker.inFlight[key]; ok && running == completion {
		delete(tracker.inFlight, key)
	}
	tracker.mu.Unlock()
}

func (tracker *volumeProbeTracker) markHung(key string) {
	tracker.mu.Lock()
	if tracker.skip == nil {
		tracker.skip = make(map[string]time.Time)
	}
	tracker.skip[key] = tracker.now().Add(tracker.cooldown)
	tracker.mu.Unlock()
}

func (tracker *volumeProbeTracker) clear(key string) {
	tracker.mu.Lock()
	delete(tracker.skip, key)
	tracker.mu.Unlock()
}

// volumeDescriptor is one volume discovered on Windows, either from a drive
// letter or from a mounted folder/volume GUID.
type volumeDescriptor struct {
	VolumeID  string
	Mounts    []string
	DriveType uint32
}

// volumeInfo is the probed capacity and filesystem metadata for a volume.
type volumeInfo struct {
	VolumeID       string
	Mount          string
	FSType         string
	Label          string
	TotalBytes     int64
	UsedBytes      int64
	AvailableBytes int64
	ReadOnly       bool
}

// volumeProvider abstracts native Windows volume enumeration and probing so
// the filtering, timeout and sample assembly can be tested with fixtures.
type volumeProvider interface {
	ListVolumes() ([]volumeDescriptor, error)
	ProbeVolume(volume volumeDescriptor) (volumeInfo, error)
}

func isDriveRoot(path string) bool {
	if len(path) != 3 {
		return false
	}
	letter := path[0]
	if !((letter >= 'a' && letter <= 'z') || (letter >= 'A' && letter <= 'Z')) {
		return false
	}
	return path[1] == ':' && (path[2] == '\\' || path[2] == '/')
}

func normalizeVolumeMount(path string) string {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, `\\?\volume{`) {
		if !strings.HasSuffix(trimmed, `\`) {
			trimmed += `\`
		}
		return trimmed
	}
	if len(trimmed) == 2 && trimmed[1] == ':' {
		letter := trimmed[0]
		if (letter >= 'a' && letter <= 'z') || (letter >= 'A' && letter <= 'Z') {
			return trimmed + `\`
		}
	}
	for len(trimmed) > 3 && (strings.HasSuffix(trimmed, `\`) || strings.HasSuffix(trimmed, `/`)) {
		trimmed = trimmed[:len(trimmed)-1]
	}
	return trimmed
}

// volumeProbeRoot returns the Win32 volume-root path used for probing. The
// volume APIs require a trailing backslash on root paths (including mounted
// folders), while display mounts keep folder paths without one.
func volumeProbeRoot(mount string) string {
	normalized := normalizeVolumeMount(mount)
	if normalized == "" {
		return ""
	}
	if strings.HasSuffix(normalized, `\`) || strings.HasSuffix(normalized, `/`) {
		return normalized
	}
	return normalized + `\`
}

// chooseVolumeMount prefers a drive letter root for a volume, then a mounted
// folder path, and finally the volume GUID path for volumes without either.
func chooseVolumeMount(volume volumeDescriptor) string {
	folder := ""
	for _, candidate := range volume.Mounts {
		normalized := normalizeVolumeMount(candidate)
		if normalized == "" {
			continue
		}
		if isDriveRoot(normalized) {
			return normalized
		}
		if folder == "" {
			folder = normalized
		}
	}
	if folder != "" {
		return folder
	}
	return normalizeVolumeMount(volume.VolumeID)
}

func isUNCMount(path string) bool {
	lower := strings.ToLower(strings.TrimSpace(path))
	return strings.HasPrefix(lower, `\\`) && !strings.HasPrefix(lower, `\\?\volume{`)
}

func shouldSkipVolume(volume volumeDescriptor) bool {
	mount := chooseVolumeMount(volume)
	if mount == "" {
		return true
	}
	switch volume.DriveType {
	case driveFixed, driveRemovable, driveCDROM:
		// Fixed and removable volumes are capacity candidates. Optical drives
		// are probed with a bounded timeout so empty drives fail fast/skip.
	case driveRemote:
		// Network drives can block indefinitely when disconnected and Linux
		// explicitly excludes network filesystems before statfs.
		return true
	case driveRAMDisk, driveNoRootDir, driveUnknown:
		return true
	default:
		return true
	}
	if isUNCMount(mount) {
		return true
	}
	return false
}

func probeVolumeWithTimeout(
	ctx context.Context,
	provider volumeProvider,
	volume volumeDescriptor,
	timeout time.Duration,
	completion chan struct{},
	onComplete func(),
) (volumeInfo, error) {
	if timeout <= 0 {
		timeout = defaultVolumeProbeTimeout
	}
	type response struct {
		info volumeInfo
		err  error
	}
	responseChannel := make(chan response, 1)
	go func() {
		info, probeErr := provider.ProbeVolume(volume)
		if onComplete != nil {
			onComplete()
		}
		if completion != nil {
			close(completion)
		}
		responseChannel <- response{info: info, err: probeErr}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return volumeInfo{}, ctx.Err()
	case <-timer.C:
		return volumeInfo{}, context.DeadlineExceeded
	case value := <-responseChannel:
		return value.info, value.err
	}
}

// collectFilesystemsFromVolumes filters volumes before probing, bounds each
// probe with a timeout, and skips inaccessible/locked/empty volumes instead of
// fabricating capacity. It does not assume a 1:1 disk-to-volume mapping.
func collectFilesystemsFromVolumes(ctx context.Context, provider volumeProvider, perVolumeTimeout time.Duration) ([]protocol.FilesystemSample, error) {
	return collectFilesystemsFromVolumesWithTracker(ctx, provider, perVolumeTimeout, defaultVolumeProbeTracker)
}

func collectFilesystemsFromVolumesWithTracker(ctx context.Context, provider volumeProvider, perVolumeTimeout time.Duration, tracker *volumeProbeTracker) ([]protocol.FilesystemSample, error) {
	if provider == nil {
		return nil, errors.New("nil volume provider")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	volumes, err := provider.ListVolumes()
	if err != nil {
		return nil, err
	}
	samples := make([]protocol.FilesystemSample, 0, len(volumes))
	seenDevices := make(map[string]struct{}, len(volumes))
	seenMounts := make(map[string]struct{}, len(volumes))
	for _, volume := range volumes {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if shouldSkipVolume(volume) {
			continue
		}
		mount := chooseVolumeMount(volume)
		probeKey := strings.ToLower(strings.TrimSpace(volume.VolumeID))
		if probeKey == "" {
			probeKey = strings.ToLower(mount)
		}
		completion, started := tracker.beginProbe(probeKey)
		if !started {
			continue
		}
		info, probeErr := probeVolumeWithTimeout(ctx, provider, volume, perVolumeTimeout, completion, func() {
			tracker.finishProbe(probeKey, completion)
		})
		if probeErr != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				// The collector context ended while the probe was still
				// running. Keep its in-flight slot until ProbeVolume returns
				// so later collections cannot spawn a duplicate, but do not
				// quarantine the volume for an outer cancellation/deadline.
				return nil, ctxErr
			}
			if errors.Is(probeErr, context.DeadlineExceeded) {
				tracker.markHung(probeKey)
			} else {
				tracker.clear(probeKey)
			}
			// Locked BitLocker volumes, empty optical media, disconnected
			// devices and permission errors are skipped gracefully.
			continue
		}
		tracker.clear(probeKey)
		if info.TotalBytes <= 0 {
			continue
		}
		fsType := strings.TrimSpace(info.FSType)
		if fsType == "" || IsNetworkFileSystem(fsType) {
			continue
		}
		if info.Mount != "" {
			mount = normalizeVolumeMount(info.Mount)
		}
		if mount == "" {
			continue
		}
		device := strings.TrimSpace(info.VolumeID)
		if device == "" {
			device = strings.TrimSpace(volume.VolumeID)
		}
		if device == "" {
			device = mount
		}
		deviceKey := strings.ToLower(device)
		mountKey := strings.ToLower(mount)
		if _, duplicate := seenDevices[deviceKey]; duplicate {
			continue
		}
		if _, duplicate := seenMounts[mountKey]; duplicate {
			continue
		}
		seenDevices[deviceKey] = struct{}{}
		seenMounts[mountKey] = struct{}{}
		total := info.TotalBytes
		used := info.UsedBytes
		if used < 0 {
			used = 0
		}
		if used > total {
			used = total
		}
		available := info.AvailableBytes
		if available < 0 {
			available = 0
		}
		if available > total {
			available = total
		}
		var label *string
		if trimmedLabel := strings.TrimSpace(info.Label); trimmedLabel != "" {
			label = shared.Ptr(shared.TruncateBytes(trimmedLabel, 256))
		}
		samples = append(samples, protocol.FilesystemSample{
			Mount:          shared.TruncateBytes(mount, 512),
			FSType:         shared.TruncateBytes(fsType, 64),
			Device:         shared.TruncateBytes(device, 512),
			Label:          label,
			TotalBytes:     total,
			UsedBytes:      used,
			AvailableBytes: available,
			ReadOnly:       info.ReadOnly,
		})
		if len(samples) >= 512 {
			break
		}
	}
	sort.SliceStable(samples, func(left, right int) bool {
		leftMount := strings.ToLower(samples[left].Mount)
		rightMount := strings.ToLower(samples[right].Mount)
		if leftMount != rightMount {
			return leftMount < rightMount
		}
		return samples[left].Mount < samples[right].Mount
	})
	return samples, nil
}

// parseVolumePathNames decodes the REG_MULTI_SZ-style UTF-16 buffer returned
// by GetVolumePathNamesForVolumeNameW.
func parseVolumePathNames(buffer []uint16) []string {
	paths := make([]string, 0, 4)
	start := 0
	for index := 0; index <= len(buffer); index++ {
		atEnd := index == len(buffer)
		if !atEnd && buffer[index] != 0 {
			continue
		}
		if index > start {
			decoded := string(utf16.Decode(buffer[start:index]))
			if trimmed := strings.TrimSpace(decoded); trimmed != "" {
				paths = append(paths, trimmed)
			}
		}
		if atEnd {
			break
		}
		start = index + 1
		if start < len(buffer) && buffer[start] == 0 {
			break
		}
	}
	return paths
}
