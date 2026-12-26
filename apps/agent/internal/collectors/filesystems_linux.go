//go:build linux

package collectors

import (
	"context"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// excludedFileSystems are pseudo, in-memory, loop-backed or otherwise
// irrelevant filesystems. tmpfs is excluded to mirror the existing collector;
// root filesystems on disk are the interesting capacity signals.
var excludedFileSystems = map[string]struct{}{
	"autofs":      {},
	"binfmt_misc": {},
	"bpf":         {},
	"cgroup":      {},
	"cgroup2":     {},
	"configfs":    {},
	"debugfs":     {},
	"devfs":       {},
	"devpts":      {},
	"devtmpfs":    {},
	"efivarfs":    {},
	"fuse.lxcfs":  {},
	"fusectl":     {},
	"hugetlbfs":   {},
	"mqueue":      {},
	"nsfs":        {},
	"overlay":     {},
	"proc":        {},
	"pstore":      {},
	"ramfs":       {},
	"rpc_pipefs":  {},
	"securityfs":  {},
	"selinuxfs":   {},
	"squashfs":    {},
	"sysfs":       {},
	"tmpfs":       {},
	"tracefs":     {},
	"nfsd":        {},
}

type mountEntry struct {
	Device  string
	Mount   string
	FSType  string
	Options string
}

// parseMountTable parses /proc/self/mounts, unescaping octal path escapes such
// as \040 (space).
func parseMountTable(raw string) []mountEntry {
	entries := make([]mountEntry, 0, 32)
	for _, line := range strings.Split(raw, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		entries = append(entries, mountEntry{
			Device:  unescapeMount(fields[0]),
			Mount:   unescapeMount(fields[1]),
			FSType:  strings.ToLower(fields[2]),
			Options: fields[3],
		})
	}
	return entries
}

func unescapeMount(value string) string {
	if !strings.Contains(value, "\\") {
		return value
	}
	var builder strings.Builder
	builder.Grow(len(value))
	for index := 0; index < len(value); index++ {
		if value[index] == '\\' && index+3 < len(value) {
			if code, err := strconv.ParseUint(value[index+1:index+4], 8, 8); err == nil {
				builder.WriteByte(byte(code))
				index += 3
				continue
			}
		}
		builder.WriteByte(value[index])
	}
	return builder.String()
}

// shouldSkipMount decides from the mount table alone whether statfs is safe.
// It must never perform I/O against the candidate mount.
func shouldSkipMount(entry mountEntry) bool {
	fsType := strings.ToLower(entry.FSType)
	if _, blocked := networkFileSystems[fsType]; blocked {
		return true
	}
	if _, excluded := excludedFileSystems[fsType]; excluded {
		return true
	}
	if fsType == "fuse" {
		return true
	}
	if strings.HasPrefix(fsType, "fuse.") && fsType != "fuse.mergerfs" {
		// All remaining FUSE filesystems are user-space network/remote or
		// special-purpose mounts. mergerfs is a local union filesystem and is
		// safe to stat.
		return true
	}
	if strings.HasPrefix(entry.Mount, "/snap/") || strings.HasPrefix(entry.Mount, "/var/lib/docker/") {
		return true
	}
	if strings.HasPrefix(entry.Device, "/dev/loop") {
		return true
	}
	if entry.Mount == "" || entry.FSType == "" {
		return true
	}
	return false
}

// CollectFilesystemsFromMounts filters a mount table and probes only local
// mounts. Network filesystems are excluded before the stat call, not after a
// failed or timed-out stat.
func CollectFilesystemsFromMounts(ctx context.Context, raw string, stat StatfsFunc, perMountTimeout time.Duration) ([]protocol.FilesystemSample, error) {
	entries := parseMountTable(raw)
	samples := make([]protocol.FilesystemSample, 0, len(entries))
	seen := make(map[string]struct{})
	for _, entry := range entries {
		if shouldSkipMount(entry) {
			continue
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		stats, err := statfsWithTimeout(ctx, entry.Mount, stat, perMountTimeout)
		if err != nil {
			// A local mount can also disappear or fail; skip it rather than
			// retrying or fabricating capacity.
			continue
		}
		total := filesystemSaturatingMultiply(stats.Blocks, stats.Bsize)
		if total <= 0 {
			continue
		}
		free := filesystemSaturatingMultiply(stats.Bfree, stats.Bsize)
		available := filesystemSaturatingMultiply(stats.Bavail, stats.Bsize)
		used := total - free
		if used < 0 {
			used = 0
		}
		key := entry.Device + ":" + entry.FSType + ":" + strconv.FormatInt(total, 10)
		if _, duplicate := seen[key]; duplicate {
			continue
		}
		seen[key] = struct{}{}
		samples = append(samples, protocol.FilesystemSample{
			Mount:          shared.TruncateBytes(entry.Mount, 512),
			FSType:         shared.TruncateBytes(entry.FSType, 64),
			Device:         shared.TruncateBytes(entry.Device, 512),
			TotalBytes:     total,
			UsedBytes:      used,
			AvailableBytes: available,
			ReadOnly:       hasMountOption(entry.Options, "ro"),
		})
		if len(samples) >= 512 {
			break
		}
	}
	return samples, nil
}

// Filesystems collects local filesystems from /proc/self/mounts. The mount
// table is read first and never followed by a statfs on an unsafe type.
func (set *Set) Filesystems(ctx context.Context) ([]protocol.FilesystemSample, error) {
	mountsPath := set.MountsPath
	if mountsPath == "" {
		mountsPath = set.path("/proc/self/mounts")
	}
	raw, err := readFile(mountsPath)
	if err != nil {
		return nil, err
	}
	return CollectFilesystemsFromMounts(ctx, raw, SystemStatfs, 3*time.Second)
}

// SystemStatfs is the real statfs implementation used in production.
func SystemStatfs(path string) (StatfsResult, error) {
	var stats syscall.Statfs_t
	if err := syscall.Statfs(path, &stats); err != nil {
		return StatfsResult{}, err
	}
	return StatfsResult{
		Blocks: uint64(stats.Blocks),
		Bfree:  uint64(stats.Bfree),
		Bavail: uint64(stats.Bavail),
		Bsize:  uint64(stats.Bsize),
	}, nil
}

func hasMountOption(options, wanted string) bool {
	for _, option := range strings.Split(options, ",") {
		if option == wanted {
			return true
		}
	}
	return false
}
