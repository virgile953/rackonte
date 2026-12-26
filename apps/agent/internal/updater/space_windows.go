//go:build windows

package updater

import (
	"path/filepath"

	"golang.org/x/sys/windows"
)

// FreeDiskBytes returns available bytes for the caller on the volume containing path.
func FreeDiskBytes(path string) (uint64, error) {
	volume := filepath.VolumeName(path)
	if volume == "" {
		volume = `C:`
	}
	root := volume + `\`
	rootPtr, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return 0, err
	}
	var available, total, free uint64
	if err := windows.GetDiskFreeSpaceEx(rootPtr, &available, &total, &free); err != nil {
		return 0, err
	}
	return available, nil
}
