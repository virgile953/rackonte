//go:build !windows

package collectors

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// ReadUptime returns /proc/uptime in whole seconds.
func ReadUptime(root string) (int64, error) {
	path := "/proc/uptime"
	if root != "" && root != "/" {
		path = filepath.Join(root, path)
	}
	raw, err := readTrimmed(path)
	if err != nil {
		return 0, err
	}
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return 0, os.ErrInvalid
	}
	value, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return 0, err
	}
	return int64(value), nil
}

// BootID reads the persistent kernel boot identifier.
func BootID(root string) string {
	path := "/proc/sys/kernel/random/boot_id"
	if root != "" && root != "/" {
		path = filepath.Join(root, path)
	}
	if value, err := readTrimmed(path); err == nil && value != "" {
		return value
	}
	return "unknown-boot"
}
