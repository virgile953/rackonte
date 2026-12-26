//go:build windows

package updater

import (
	"errors"
	"fmt"

	"golang.org/x/sys/windows/registry"
)

func clearPendingRebootDeletions(directories []string, files []string) error {
	queryKey, err := registry.OpenKey(registry.LOCAL_MACHINE, pendingFileRenameOperationsKey, registry.QUERY_VALUE)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("open pending reboot rename key: %w", err)
	}
	operations, _, readErr := queryKey.GetStringsValue(pendingFileRenameOperationsValue)
	_ = queryKey.Close()
	if errors.Is(readErr, registry.ErrNotExist) {
		return nil
	}
	if readErr != nil {
		return fmt.Errorf("read PendingFileRenameOperations: %w", readErr)
	}
	filtered, changed := filterPendingFileRenameOperations(operations, func(raw string) bool {
		return matchesPendingDeletePath(raw, directories, files)
	})
	if !changed {
		return nil
	}
	writeKey, err := registry.OpenKey(registry.LOCAL_MACHINE, pendingFileRenameOperationsKey, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("open pending reboot rename key for update: %w", err)
	}
	defer writeKey.Close()
	if len(filtered) == 0 {
		if err := writeKey.DeleteValue(pendingFileRenameOperationsValue); err != nil && !errors.Is(err, registry.ErrNotExist) {
			return fmt.Errorf("remove empty PendingFileRenameOperations: %w", err)
		}
		return nil
	}
	if err := writeKey.SetStringsValue(pendingFileRenameOperationsValue, filtered); err != nil {
		return fmt.Errorf("update PendingFileRenameOperations: %w", err)
	}
	return nil
}
