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
// has already timed out. Blocking Windows volume calls cannot be cancelled, so
// retrying a hung volume every collection interval would leak goroutines and
// threads. Timed-out volumes are skipped for a cooldown period.
type volumeProbeTracker struct {
	mu       sync.Mutex
	skip     map[string]time.Time
	now      func() time.Time
	cooldown time.Duration
}

func newVolumeProbeTracker() *volumeProbeTracker {
	return &volumeProbeTracker{skip: make(map[string]time.Time), now: time.Now, cooldown: volumeProbeCooldown}
}

var defaultVolumeProbeTracker = newVolumeProbeTracker()

func (tracker *volumeProbeTracker) isSkipped(key string) bool {
	tracker.mu.Lock()
	defer tracker.mu.Unlock()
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

func (tracker *volumeProbeTracker) markHung(key string) {
	tracker.mu.Lock()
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

func probeVolumeWithTimeout(ctx context.Context, provider volumeProvider, volume volumeDescriptor, timeout time.Duration) (volumeInfo, error) {
	if timeout <= 0 {
		timeout = defaultVolumeProbeTimeout
	}
	type response struct {
		info volumeInfo
		err  error
	}
	responseChannel := make(chan response, 1)
	go func() {
		info, err := provider.ProbeVolume(volume)
		responseChannel <- response{info: info, err: err}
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
	if provider == nil {
		return nil, errors.New("nil volume provider")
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
		if defaultVolumeProbeTracker.isSkipped(probeKey) {
			continue
		}
		info, probeErr := probeVolumeWithTimeout(ctx, provider, volume, perVolumeTimeout)
		if probeErr != nil {
			if errors.Is(probeErr, context.DeadlineExceeded) && ctx.Err() == nil {
				defaultVolumeProbeTracker.markHung(probeKey)
			} else {
				defaultVolumeProbeTracker.clear(probeKey)
			}
			// Locked BitLocker volumes, empty optical media, disconnected
			// devices and permission errors are skipped gracefully.
			continue
		}
		defaultVolumeProbeTracker.clear(probeKey)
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
