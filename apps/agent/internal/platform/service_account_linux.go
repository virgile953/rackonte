//go:build linux

package platform

import "strings"

// IsAgentVirtualServiceAccountName reports whether account is the canonical
// Windows RackonteAgent virtual account spelling. Linux uses this helper only
// for cross-platform diagnostics/tests.
func IsAgentVirtualServiceAccountName(account string) bool {
	trimmed := strings.TrimSpace(account)
	if trimmed == "" {
		return false
	}
	return strings.EqualFold(trimmed, ServiceAccountName) ||
		strings.EqualFold(trimmed, `NT SERVICE\`+ServiceName)
}

// IsLocalSystemServiceAccountName reports whether account is a canonical
// Windows LocalSystem spelling. Linux uses this helper only for
// cross-platform diagnostics/tests.
func IsLocalSystemServiceAccountName(account string) bool {
	trimmed := strings.TrimSpace(account)
	if trimmed == "" {
		return false
	}
	return strings.EqualFold(trimmed, HelperServiceAccountName) ||
		strings.EqualFold(trimmed, `NT AUTHORITY\SYSTEM`)
}
