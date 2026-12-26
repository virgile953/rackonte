package updater

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// CleanupInstallLeftovers removes only known agent-managed temporary/backup
// files from the fixed install directory: previous/new binaries, Windows
// ReplaceFileW ~RF*.TMP orphans, atomic-write temporary files and custom
// trusted-release-key staging leftovers. The installed binary itself and any
// unrelated operator files are preserved.
func CleanupInstallLeftovers(paths Paths, removeFile func(string) error) error {
	installDir := filepath.Dir(paths.InstallBinary)
	if err := rejectReparsePath(installDir); err != nil {
		return fmt.Errorf("install directory rejected: %w", err)
	}
	if removeFile == nil {
		removeFile = removeFixedFile
	}
	entries, err := os.ReadDir(installDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	base := filepath.Base(paths.InstallBinary)
	var errs []error
	for _, entry := range entries {
		if entry.IsDir() || !isInstallLeftoverName(base, entry.Name()) {
			continue
		}
		path := filepath.Join(installDir, entry.Name())
		if err := removeFile(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, fmt.Errorf("remove install leftover %s: %w", entry.Name(), err))
		}
	}
	return errors.Join(errs...)
}

func isInstallLeftoverName(binaryBase, name string) bool {
	lowerName := strings.ToLower(name)
	lowerBase := strings.ToLower(binaryBase)
	if lowerName == lowerBase {
		return false
	}
	switch lowerName {
	case lowerBase + ".previous", lowerBase + ".new":
		return true
	}
	// Win32 ReplaceFileW can leave target~RF<random>.TMP backup temporaries.
	if strings.HasPrefix(lowerName, lowerBase+"~rf") && strings.HasSuffix(lowerName, ".tmp") {
		return true
	}
	// platform.SecureWriteFileAtomic temp names: .<base>.tmp-<random>.
	if strings.HasPrefix(lowerName, "."+lowerBase+".tmp-") {
		return true
	}
	// Installer temp key and atomic replace backup names.
	if strings.HasPrefix(lowerName, ".trusted-release-keys.") {
		return strings.HasSuffix(lowerName, ".tmp") ||
			strings.HasSuffix(lowerName, ".previous") ||
			strings.HasSuffix(lowerName, ".restore")
	}
	return false
}
