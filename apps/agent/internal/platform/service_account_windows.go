//go:build windows

package platform

import (
	"strings"

	"golang.org/x/sys/windows"
)

// IsAgentVirtualServiceAccountName reports whether account identifies the
// RackonteAgent virtual service account. It accepts the canonical invariant
// spelling and resolves localized SCM account names through the local SID
// mapper so diagnostics and service checks work on non-English Windows.
func IsAgentVirtualServiceAccountName(account string) bool {
	trimmed := strings.TrimSpace(account)
	if trimmed == "" {
		return false
	}
	if strings.EqualFold(trimmed, ServiceAccountName) ||
		strings.EqualFold(trimmed, `NT SERVICE\`+ServiceName) {
		return true
	}
	resolved, _, _, err := windows.LookupSID("", trimmed)
	if err != nil || resolved == nil {
		return false
	}
	expected, err := AgentServiceAccountSID()
	return err == nil && resolved.Equals(expected)
}

// IsLocalSystemServiceAccountName reports whether account identifies the
// LocalSystem account. It checks invariant SCM spellings and also resolves the
// account name returned by the OS to the well-known SYSTEM SID, avoiding any
// assumption that "LocalSystem" or "SYSTEM" is untranslated in UI/localized
// account databases.
func IsLocalSystemServiceAccountName(account string) bool {
	trimmed := strings.TrimSpace(account)
	if trimmed == "" {
		return false
	}
	if strings.EqualFold(trimmed, HelperServiceAccountName) ||
		strings.EqualFold(trimmed, `NT AUTHORITY\SYSTEM`) {
		return true
	}
	resolved, _, _, err := windows.LookupSID("", trimmed)
	if err != nil || resolved == nil {
		return false
	}
	expected, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	return err == nil && resolved.Equals(expected)
}
