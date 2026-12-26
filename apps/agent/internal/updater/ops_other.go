//go:build !windows

package updater

func removeDirBestEffort(path string) error {
	return safeRemoveAll(path)
}
