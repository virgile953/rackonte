package updater

import (
	"os"
	"strconv"
)

const (
	// RemoteUninstallHelperFlag is the fixed hidden CLI flag used only by the
	// protected temporary copy launched for remote self-uninstall. It accepts
	// no paths, commands or additional arguments.
	RemoteUninstallHelperFlag = "--internal-remote-uninstall-helper"
	// UninstallWaitParentPIDEnv carries the parent process id to a detached
	// temporary self-delete helper so it waits until the running installed image
	// is unlocked before deleting it.
	UninstallWaitParentPIDEnv = "RACKONTE_UNINSTALL_WAIT_PARENT_PID"
)

// SanitizedUninstallHelperEnv builds a minimal child environment for a
// temporary self-delete helper copy. Unrelated and conflicting RACKONTE_*
// environment entries are not inherited; only the fixed parent-pid handoff
// variable is added.
func SanitizedUninstallHelperEnv(parentPID int) []string {
	env := make([]string, 0, 8)
	for _, name := range []string{
		"SystemRoot",
		"windir",
		"SystemDrive",
		"ProgramData",
		"ALLUSERSPROFILE",
		"ProgramFiles",
		"ProgramFiles(x86)",
		"ProgramW6432",
		"TEMP",
		"TMP",
		"PATH",
		"PATHEXT",
	} {
		if value, ok := os.LookupEnv(name); ok && value != "" {
			env = append(env, name+"="+value)
		}
	}
	return append(env, UninstallWaitParentPIDEnv+"="+strconv.Itoa(parentPID))
}

// ParseInternalRemoteUninstallRequest reports whether args request the hidden
// remote uninstall helper mode and whether the request is exactly the fixed
// single flag with no extra paths or commands.
func ParseInternalRemoteUninstallRequest(args []string) (present bool, valid bool) {
	for _, arg := range args {
		if arg == RemoteUninstallHelperFlag {
			return true, len(args) == 1
		}
	}
	return false, false
}
