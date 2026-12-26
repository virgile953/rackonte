package latency

import (
	"os"
	"path/filepath"
	"strings"
)

// executableSearchDirs splits PATH-like environment values into trusted
// absolute directories. Empty, quoted-relative and current-directory entries
// are dropped so executable discovery never searches the working directory.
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
		if !filepath.IsAbs(cleaned) {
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

// findExecutableInTrustedDirs returns the first regular file matching one of
// names inside an absolute trusted directory. Relative directories are skipped.
func findExecutableInTrustedDirs(dirs []string, names []string) string {
	for _, rawDir := range dirs {
		dir := strings.TrimSpace(rawDir)
		dir = strings.Trim(dir, `"`)
		dir = strings.TrimSpace(dir)
		if dir == "" || !filepath.IsAbs(dir) {
			continue
		}
		for _, name := range names {
			if name == "" || strings.ContainsAny(name, `/\`) {
				continue
			}
			candidate := filepath.Join(dir, name)
			info, err := os.Stat(candidate)
			if err == nil && info.Mode().IsRegular() {
				return candidate
			}
		}
	}
	return ""
}
