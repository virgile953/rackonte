package updater

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// copyVerifiedBinary copies source into a helper-protected destination and
// verifies the destination bytes against the signed checksum and size.
func copyVerifiedBinary(ops UpdateOps, source, destination, expectedChecksum string, expectedSize int64) error {
	if err := verifyFileIntegrity(source, expectedChecksum, expectedSize); err != nil {
		return err
	}
	if err := ensureProtectedDir(filepath.Dir(destination)); err != nil {
		return err
	}
	copyFn := ops.CopyFile
	if copyFn == nil {
		copyFn = defaultCopyFile
	}
	if err := copyFn(source, destination); err != nil {
		return err
	}
	if err := verifyFileIntegrity(destination, expectedChecksum, expectedSize); err != nil {
		_ = removeFixedFile(destination)
		return err
	}
	return nil
}

// snapshotVerifiedStagedArtifact copies the agent-written staged artifact into
// the helper-owned directory where the unprivileged agent account cannot
// modify it, then re-verifies the copy.
func snapshotVerifiedStagedArtifact(ops UpdateOps, paths Paths, expectedChecksum string, expectedSize int64) (string, error) {
	if err := ensureProtectedDir(HelperStateDir(paths)); err != nil {
		return "", err
	}
	destination := VerifiedStagedPath(paths)
	if err := copyVerifiedBinary(ops, StagedArtifactPath(paths), destination, expectedChecksum, expectedSize); err != nil {
		return "", err
	}
	return destination, nil
}

// CleanupHelperState removes helper-owned backup, safety and verified staging
// files from the fixed helper state directory, clears any stale atomic-write
// temporary files left by interruptions, and removes the directory when empty.
// Only the dedicated helper state directory is touched and reparse points are
// rejected.
func CleanupHelperState(paths Paths, removeFile func(string) error) error {
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return err
	}
	if removeFile == nil {
		removeFile = removeFixedFile
	}
	var errs []error
	for _, path := range []string{
		VerifiedStagedPath(paths),
		SafetyArtifactPath(paths),
		SafetyMetadataPath(paths),
		BackupArtifactPath(paths),
		BackupMetadataPath(paths),
	} {
		if err := removeFile(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	dir := HelperStateDir(paths)
	if err := rejectReparsePath(dir); err == nil {
		entries, readErr := os.ReadDir(dir)
		if readErr == nil {
			for _, entry := range entries {
				entryPath := filepath.Join(dir, entry.Name())
				if entry.IsDir() {
					errs = append(errs, fmt.Errorf("unexpected subdirectory in helper state: %s", entry.Name()))
					continue
				}
				if err := removeFile(entryPath); err != nil && !errors.Is(err, os.ErrNotExist) {
					errs = append(errs, err)
				}
			}
			entries, readErr = os.ReadDir(dir)
		}
		if errors.Is(readErr, os.ErrNotExist) {
			readErr = nil
		}
		if readErr != nil {
			errs = append(errs, readErr)
		} else if len(entries) == 0 {
			if removeErr := os.Remove(dir); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
				errs = append(errs, removeErr)
			}
		}
	} else {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}
