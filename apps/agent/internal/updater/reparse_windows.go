//go:build windows

package updater

import "github.com/virgile953/rackonte/apps/agent/internal/platform"

func platformRejectReparse(path string) error {
	return platform.RejectReparsePoints(path)
}
