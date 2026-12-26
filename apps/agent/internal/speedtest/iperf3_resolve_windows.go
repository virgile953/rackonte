//go:build windows

package speedtest

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// Overridable in tests so discovery is deterministic on machines with iperf3.
var (
	windowsIperf3PathEnv     = func() string { return os.Getenv("PATH") }
	windowsIperf3TrustedDirs = defaultWindowsIperf3TrustedDirs
)

func defaultWindowsIperf3TrustedDirs() []string {
	dirs := make([]string, 0, 8)
	addRoot := func(base string) {
		base = strings.TrimSpace(base)
		if base == "" || !filepath.IsAbs(base) {
			return
		}
		dirs = append(dirs, filepath.Join(base, "iperf3"), filepath.Join(base, "iperf3", "bin"))
	}
	addRoot(os.Getenv("ProgramW6432"))
	addRoot(os.Getenv("ProgramFiles"))
	addRoot(os.Getenv("ProgramFiles(x86)"))
	dirs = append(dirs,
		`C:\Program Files\iperf3`,
		`C:\Program Files\iperf3\bin`,
		`C:\Program Files (x86)\iperf3`,
		`C:\Program Files (x86)\iperf3\bin`,
	)
	return dedupeWindowsDirs(dirs)
}

func dedupeWindowsDirs(dirs []string) []string {
	seen := make(map[string]struct{}, len(dirs))
	result := make([]string, 0, len(dirs))
	for _, raw := range dirs {
		dir := strings.TrimSpace(strings.Trim(strings.TrimSpace(raw), `"`))
		if dir == "" || !filepath.IsAbs(dir) {
			continue
		}
		cleaned := filepath.Clean(dir)
		key := strings.ToLower(cleaned)
		if _, duplicate := seen[key]; duplicate {
			continue
		}
		seen[key] = struct{}{}
		result = append(result, cleaned)
	}
	return result
}

func resolveIperf3Binary(binary string) (string, *Iperf3Failure) {
	explicit := strings.TrimSpace(binary)
	if len(explicit) >= 2 && strings.HasPrefix(explicit, `"`) && strings.HasSuffix(explicit, `"`) {
		explicit = strings.TrimSpace(explicit[1 : len(explicit)-1])
	}
	if explicit != "" {
		if shared.IsRemoteExecutablePath(explicit) {
			return "", windowsMissingIperf3Failure("configured path must be a local path, not a UNC or device path")
		}
		if filepath.IsAbs(explicit) || strings.ContainsAny(explicit, `\/:`) {
			candidate := explicit
			if !filepath.IsAbs(candidate) {
				if abs, err := filepath.Abs(candidate); err == nil {
					candidate = abs
				}
			}
			if info, err := os.Stat(candidate); err == nil {
				if info.Mode().IsRegular() {
					return filepath.Clean(candidate), nil
				}
				return "", windowsMissingIperf3Failure("configured path " + explicit + " is not a file")
			}
			return "", windowsMissingIperf3Failure("configured path " + explicit + " was not found")
		}
		names := windowsExecutableNames(explicit)
		if found := findRegularExecutable(executableSearchDirs(windowsIperf3PathEnv(), ";"), names); found != "" {
			return found, nil
		}
		if found := findRegularExecutable(windowsIperf3TrustedDirs(), names); found != "" {
			return found, nil
		}
		return "", windowsMissingIperf3Failure("not found in PATH or trusted install directories: " + explicit)
	}
	if found := findRegularExecutable(executableSearchDirs(windowsIperf3PathEnv(), ";"), []string{"iperf3.exe"}); found != "" {
		return found, nil
	}
	if found := findRegularExecutable(windowsIperf3TrustedDirs(), []string{"iperf3.exe"}); found != "" {
		return found, nil
	}
	return "", windowsMissingIperf3Failure("iperf3.exe not found in PATH or trusted install directories")
}
