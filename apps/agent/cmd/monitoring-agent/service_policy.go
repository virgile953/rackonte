package main

import (
	"fmt"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/updater"
)

const (
	// allowLocalSystemFallbackFlag is the explicit administrator opt-in required
	// before service install may register the agent under LocalSystem when the
	// least-privilege virtual service account is unavailable on the host.
	allowLocalSystemFallbackFlag = "--allow-localsystem-fallback"
	installerFallbackSwitchName  = "-AllowLocalSystemFallback"
)

// serviceInstallAllowLocalSystemFallback carries the parsed CLI opt-in to the
// Windows-only service command without changing the shared Linux/Windows
// runServiceCommand signature. The CLI is single-threaded and one-shot.
var serviceInstallAllowLocalSystemFallback bool

func isAgentVirtualServiceAccount(account string) bool {
	trimmed := strings.TrimSpace(account)
	if trimmed == "" {
		return false
	}
	return strings.EqualFold(trimmed, platform.ServiceAccountName) ||
		strings.EqualFold(trimmed, `NT SERVICE\`+platform.ServiceName)
}

func isPrivilegedServiceAccount(account string) bool {
	trimmed := strings.TrimSpace(account)
	if trimmed == "" {
		return false
	}
	return strings.EqualFold(trimmed, platform.HelperServiceAccountName) ||
		strings.EqualFold(trimmed, `NT AUTHORITY\SYSTEM`)
}

// serviceAccountWarning returns a non-empty diagnostic when the agent service
// is not running under the expected least-privilege virtual service account.
func serviceAccountWarning(account string) string {
	trimmed := strings.TrimSpace(account)
	if trimmed == "" || isAgentVirtualServiceAccount(trimmed) {
		return ""
	}
	if isPrivilegedServiceAccount(trimmed) {
		return fmt.Sprintf("%s is running as %s instead of the least-privilege virtual service account %s; this requires explicit LocalSystem fallback opt-in (installer %s or service install %s) and increases the impact of an agent compromise",
			platform.ServiceName, trimmed, platform.ServiceAccountName, installerFallbackSwitchName, allowLocalSystemFallbackFlag)
	}
	return fmt.Sprintf("%s uses service account %q; expected the least-privilege virtual service account %s",
		platform.ServiceName, trimmed, platform.ServiceAccountName)
}

// canFallbackToLocalSystem reports whether service registration may silently
// retry with LocalSystem after the virtual service account was rejected. It is
// intentionally true only for an explicit admin opt-in on the agent virtual
// account; helper services are always designed to run as LocalSystem.
func canFallbackToLocalSystem(desiredAccount string, allowFallback bool, unsupportedVirtualAccount bool) bool {
	if !allowFallback || !unsupportedVirtualAccount {
		return false
	}
	return isAgentVirtualServiceAccount(desiredAccount) && !isPrivilegedServiceAccount(desiredAccount)
}

func virtualAccountFallbackError(serviceName string, cause error) error {
	return fmt.Errorf("configure service %s: the least-privilege virtual service account %s could not be registered (%v). "+
		"Installation stopped instead of silently granting LocalSystem privileges. "+
		"Re-run with explicit %s (installer %s) only after accepting that the agent will run as LocalSystem",
		serviceName, platform.ServiceAccountName, cause, allowLocalSystemFallbackFlag, installerFallbackSwitchName)
}

// buildServiceSDDL builds a protected service DACL: SYSTEM and Administrators
// receive full control; Authenticated Users and the agent virtual service
// account receive read/query rights only (no start, stop or config change).
func buildServiceSDDL(agentAccountSID string) string {
	sddl := "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;CCLCSWLOCRRC;;;AU)"
	if validSIDString(agentAccountSID) {
		sddl += "(A;;CCLCSWLOCRRC;;;" + agentAccountSID + ")"
	}
	return sddl
}

func internalRemoteUninstallRequest(args []string) (present bool, valid bool) {
	return updater.ParseInternalRemoteUninstallRequest(args)
}

func validSIDString(sid string) bool {
	if !strings.HasPrefix(sid, "S-1-") || len(sid) > 184 {
		return false
	}
	for _, part := range strings.Split(strings.TrimPrefix(sid, "S-1-"), "-") {
		if part == "" {
			return false
		}
		for _, r := range part {
			if r < '0' || r > '9' {
				return false
			}
		}
	}
	return true
}
