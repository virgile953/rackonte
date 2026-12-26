//go:build !windows

package shared

// VerifyDiscoveredExecutable is a no-op outside Windows, where executable
// trust is governed by Unix file ownership and mode checks.
func VerifyDiscoveredExecutable(string) error { return nil }
