package updater

import (
	"os"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

// Thin wrappers around platform secure filesystem helpers so update code and
// tests share the same ACL/permission semantics.
func platformSecureMkdirAll(path string) error {
	return platform.SecureMkdirAll(path, 0o700)
}

func platformSecureWriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	return platform.SecureWriteFileAtomic(path, data, perm)
}

func platformReadProtectedFile(path string, maxBytes int64) ([]byte, error) {
	return platform.ReadProtectedFile(path, maxBytes)
}

func platformVerifyProtectedDir(path string) error {
	return platform.VerifyProtectedDir(path)
}

func platformVerifyProtectedFile(path string) error {
	return platform.VerifyProtectedFile(path)
}
