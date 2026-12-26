//go:build !windows

package updater

func clearPendingRebootDeletions(directories []string, files []string) error {
	return nil
}
