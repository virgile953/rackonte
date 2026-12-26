//go:build !windows

package updater

// platformRejectReparse relies on the portable Lstat component walk on
// non-Windows hosts (symlinks are rejected there); Windows additionally checks
// junctions/reparse points through the platform layer.
func platformRejectReparse(string) error { return nil }
