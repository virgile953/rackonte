package updater

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// safeRemoveAll removes root recursively without following symlinks, junctions
// or other reparse points. It is used by privileged uninstall/purge paths on
// directories that an untrusted lower-privilege account can write to, so a
// planted junction cannot redirect recursive deletion outside the fixed tree.
func safeRemoveAll(root string) error {
	if strings.TrimSpace(root) == "" || strings.ContainsRune(root, 0) {
		return fmt.Errorf("refusing to remove invalid path")
	}
	if !filepath.IsAbs(root) {
		return fmt.Errorf("refusing to remove relative path %q", root)
	}
	if err := rejectReparsePath(root); err != nil {
		return err
	}
	info, err := os.Lstat(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to remove reparse point %s", root)
	}
	if !info.IsDir() {
		if err := os.Remove(root); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		child := filepath.Join(root, entry.Name())
		childInfo, err := os.Lstat(child)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return err
		}
		if childInfo.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing to remove reparse point %s", child)
		}
		if err := platformRejectReparse(child); err != nil {
			return fmt.Errorf("refusing to remove reparse point %s: %w", child, err)
		}
		if childInfo.IsDir() {
			if err := safeRemoveAll(child); err != nil {
				return err
			}
			continue
		}
		if err := os.Remove(child); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if err := os.Remove(root); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
