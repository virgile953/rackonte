//go:build windows

package latency

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// tailscaleTrustedDirectories is overridable in tests.
var tailscaleTrustedDirectories = defaultTailscaleTrustedDirectories

func defaultTailscaleTrustedDirectories() []string {
	dirs := make([]string, 0, 8)
	add := func(base string) {
		base = filepath.Clean(base)
		if base != "" && base != "." && filepath.IsAbs(base) {
			dirs = append(dirs, filepath.Join(base, "Tailscale"))
		}
	}
	add(os.Getenv("ProgramW6432"))
	add(os.Getenv("ProgramFiles"))
	add(os.Getenv("ProgramFiles(x86)"))
	dirs = append(dirs,
		`C:\Program Files\Tailscale`,
		`C:\Program Files (x86)\Tailscale`,
	)
	return dedupeTrustedDirs(dirs)
}

func dedupeTrustedDirs(dirs []string) []string {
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

func (prober *Prober) discoverTailscale() (string, error) {
	if path, err := prober.lookPath("tailscale"); err == nil && path != "" {
		if abs, absErr := filepath.Abs(path); absErr == nil {
			return abs, nil
		}
		return path, nil
	}
	if found := findExecutableInTrustedDirs(tailscaleTrustedDirectories(), []string{"tailscale.exe"}); found != "" {
		return found, nil
	}
	return "", errors.New("unsupported: tailscale CLI is unavailable (tailscale.exe not found in PATH or C:\\Program Files\\Tailscale; install Tailscale)")
}
