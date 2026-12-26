package updater

import (
	"os"
	"path/filepath"
	"runtime"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

// writePlatformFile writes test fixtures using the same protected-file rules
// as production so Windows ACL verification accepts them.
func writePlatformFile(path string, data []byte, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		return platform.SecureWriteFileAtomic(path, data, perm)
	}
	return os.WriteFile(path, data, perm)
}
