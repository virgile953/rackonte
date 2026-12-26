package speedtest

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// verifyDiscoveredExecutable is injectable for unit tests that use synthetic
// paths; production uses the shared ACL/reparse-point trust check.
var verifyDiscoveredExecutable = shared.VerifyDiscoveredExecutable

// findRegularExecutable searches trusted absolute directories in order for a
// regular file matching one of names. Relative and empty directories are
// skipped so discovery never falls back to the current working directory.
// Windows candidates writable by untrusted principals are skipped as well.
func findRegularExecutable(dirs []string, names []string) string {
	for _, rawDir := range dirs {
		dir := strings.TrimSpace(rawDir)
		dir = strings.Trim(dir, `"`)
		dir = strings.TrimSpace(dir)
		if dir == "" || !filepath.IsAbs(dir) || shared.IsRemoteExecutablePath(dir) {
			continue
		}
		for _, name := range names {
			if name == "" || strings.ContainsAny(name, `/\`) {
				continue
			}
			candidate := filepath.Join(dir, name)
			if shared.IsRemoteExecutablePath(candidate) {
				continue
			}
			info, err := os.Stat(candidate)
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			if err := verifyDiscoveredExecutable(candidate); err != nil {
				continue
			}
			return candidate
		}
	}
	return ""
}

// executableSearchDirs splits a PATH value into absolute, deduplicated
// directories, discarding empty, relative and quoted-relative entries.
func executableSearchDirs(pathEnv string, separator string) []string {
	dirs := make([]string, 0, 8)
	seen := make(map[string]struct{})
	for _, raw := range strings.Split(pathEnv, separator) {
		dir := strings.TrimSpace(raw)
		dir = strings.Trim(dir, `"`)
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		cleaned := filepath.Clean(dir)
		if !filepath.IsAbs(cleaned) || shared.IsRemoteExecutablePath(cleaned) {
			continue
		}
		key := strings.ToLower(cleaned)
		if _, duplicate := seen[key]; duplicate {
			continue
		}
		seen[key] = struct{}{}
		dirs = append(dirs, cleaned)
	}
	return dirs
}

// windowsExecutableNames expands a bare configured executable name with the
// normal Windows .exe extension. Explicit names that already have an
// extension are left untouched.
func windowsExecutableNames(name string) []string {
	name = strings.TrimSpace(name)
	name = strings.Trim(name, `"`)
	name = strings.TrimSpace(name)
	if name == "" {
		return []string{"iperf3.exe"}
	}
	if filepath.Ext(name) == "" {
		return []string{name + ".exe", name}
	}
	return []string{name}
}

// windowsMissingIperf3Failure returns the actionable missing-dependency error
// used on Windows. It intentionally never suggests Unix package managers.
func windowsMissingIperf3Failure(detail string) *Iperf3Failure {
	message := "iperf3 is not installed on this machine; install iperf3 for Windows as an administrator (for example in C:\\Program Files\\iperf3\\iperf3.exe) and retry external server speedtests"
	if detail = strings.TrimSpace(detail); detail != "" {
		message += " (" + detail + ")"
	}
	return newFailure(CodeIperf3NotInstalled, message)
}
