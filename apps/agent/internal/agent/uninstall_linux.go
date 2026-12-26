//go:build linux

package agent

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

const (
	defaultUninstallHelperPath = "/usr/local/lib/rackonte-agent/uninstall-agent"
	defaultUninstallService    = "/etc/systemd/system/rackonte-agent-uninstall.service"
	defaultUninstallPathUnit   = "/etc/systemd/system/rackonte-agent-uninstall.path"
)

func defaultUninstallPaths(cfg *config.Config) uninstallPaths {
	dataDir := ""
	if cfg != nil {
		dataDir = strings.TrimSpace(cfg.DataDir)
	}
	if dataDir == "" {
		dataDir = platform.DefaultDataDir()
	}
	return uninstallPaths{
		Helper:      defaultUninstallHelperPath,
		ServiceUnit: defaultUninstallService,
		PathUnit:    defaultUninstallPathUnit,
		Marker:      filepath.Join(dataDir, "uninstall-request"),
	}
}

func (paths uninstallPaths) helperInstalled() bool {
	for _, file := range []string{paths.Helper, paths.ServiceUnit, paths.PathUnit} {
		info, err := os.Stat(file)
		if err != nil || !info.Mode().IsRegular() {
			return false
		}
	}
	info, err := os.Stat(paths.Helper)
	if err != nil {
		return false
	}
	return info.Mode().Perm()&0o111 != 0
}

func validateUninstallMarkerPath(paths uninstallPaths) error {
	if strings.TrimSpace(paths.Marker) == "" {
		return nil
	}
	return nil
}
