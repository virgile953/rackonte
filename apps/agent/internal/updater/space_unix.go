//go:build linux

package updater

import "syscall"

// FreeDiskBytes returns available bytes on the filesystem containing path.
func FreeDiskBytes(path string) (uint64, error) {
	var stats syscall.Statfs_t
	if err := syscall.Statfs(path, &stats); err != nil {
		return 0, err
	}
	return stats.Bavail * uint64(stats.Bsize), nil
}
