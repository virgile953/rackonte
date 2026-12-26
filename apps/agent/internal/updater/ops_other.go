//go:build !windows

package updater

import "os"

func removeDirBestEffort(path string) error {
	if err := os.RemoveAll(path); err != nil {
		return err
	}
	return nil
}
