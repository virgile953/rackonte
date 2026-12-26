//go:build !linux && !windows

package updater

import "fmt"

// FreeDiskBytes is unavailable on this platform.
func FreeDiskBytes(string) (uint64, error) {
	return 0, fmt.Errorf("disk space check is unsupported on this platform")
}
