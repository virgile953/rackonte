package updater

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

var removeInstalledBinary = removeBinaryImmediately

func removeBinaryImmediately(path string) error {
	if err := os.Remove(path); err == nil {
		return nil
	} else if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	for attempt := 0; attempt < 10; attempt++ {
		time.Sleep(200 * time.Millisecond)
		if err := os.Remove(path); err == nil || errors.Is(err, os.ErrNotExist) {
			return nil
		}
	}
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return fmt.Errorf("installed agent binary is still locked")
}

func samePath(left, right string) bool {
	return strings.EqualFold(filepath.Clean(left), filepath.Clean(right))
}

func pathWithinWithoutCase(base, candidate string) bool {
	relative, err := filepath.Rel(base, candidate)
	if err != nil {
		return false
	}
	return relative == "." || (!strings.HasPrefix(relative, ".."+string(filepath.Separator)) && relative != "..")
}

// RemoveEmptyCustomConfigDir removes an empty dedicated custom config parent
// directory after its config file was deleted. Shared system roots and the
// Windows system subtree are never removed; os.Remove fails safely if the
// directory still contains other files.
func RemoveEmptyCustomConfigDir(configPath, dataDir string) {
	if strings.TrimSpace(configPath) == "" {
		return
	}
	dir := filepath.Clean(filepath.Dir(configPath))
	if dir == "." || dir == "" || !filepath.IsAbs(dir) || samePath(dir, dataDir) {
		return
	}
	if filepath.Dir(dir) == dir {
		return
	}
	for _, name := range []string{
		"ProgramData", "PROGRAMDATA", "ALLUSERSPROFILE",
		"ProgramFiles", "PROGRAMFILES", "ProgramW6432", "ProgramFiles(x86)",
		"SystemRoot", "windir", "USERPROFILE", "TEMP", "TMP",
	} {
		value := strings.TrimSpace(os.Getenv(name))
		if value == "" {
			continue
		}
		if samePath(dir, value) {
			return
		}
	}
	systemRoot := strings.TrimSpace(os.Getenv("SystemRoot"))
	if systemRoot == "" {
		systemRoot = `C:\Windows`
	}
	if pathWithinWithoutCase(systemRoot, dir) {
		return
	}
	_ = os.Remove(dir)
}

// cleanupRemoteUninstall completes remote self-uninstall from a protected
// temporary helper process after the running installed helper image has
// exited. The durable marker, configuration, data, helper state and custom
// release keys remain intact until all other fallible cleanup steps succeed;
// marker/config/data purge is the final step and restores marker/config from
// their verified backup if that purge fails so a retry can still validate the
// local policy.
func cleanupRemoteUninstall(paths Paths, marker UninstallMarker, ops Operations) error {
	releaseLock, lockErr := AcquireUpdateLock(paths)
	if lockErr != nil {
		return lockErr
	}
	lockReleased := false
	releaseLockOnce := func() {
		if !lockReleased {
			releaseLock()
			lockReleased = true
		}
	}
	defer releaseLockOnce()

	if err := ClearPendingRebootDeletions(
		[]string{filepath.Dir(paths.InstallBinary), paths.DataDir},
		paths.ConfigPath,
		platform.TrustedReleaseKeysPath(),
	); err != nil {
		return fmt.Errorf("clear pending reboot deletions: %w", err)
	}
	configBackup, configErr := platform.ReadProtectedFile(paths.ConfigPath, 1<<20)
	if configErr != nil {
		return fmt.Errorf("read protected agent configuration for retry backup: %w", configErr)
	}
	markerPayload, _ := json.Marshal(marker)
	markerPayload = append(markerPayload, '\n')
	restoreMarkerAndConfig := func() {
		_ = platform.SecureWriteFileAtomic(paths.ConfigPath, configBackup, 0o600)
		_ = platform.SecureWriteFileAtomic(paths.UninstallMarker, markerPayload, 0o600)
	}

	var errs []error
	record := func(step string, err error) {
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", step, err))
		}
	}
	timeout := ops.ServiceStopTimeout
	if timeout <= 0 {
		timeout = DefaultStopTimeout
	}
	if ops.serviceExists(paths.AgentService) {
		if err := ops.stopService(paths.AgentService, timeout); err != nil {
			record("stop agent service", err)
			return errors.Join(errs...)
		}
	}
	if err := ops.deleteService(paths.AgentService); err != nil {
		record("delete agent service", err)
		return errors.Join(errs...)
	}
	if err := ops.removeEventLog(platform.EventLogSource); err != nil {
		record("remove event log source", err)
		return errors.Join(errs...)
	}

	// Keep the marker, config, data root, helper state and custom release keys
	// intact until the irreversible installed binary removal succeeds.
	releaseLockOnce()
	if err := removeInstalledBinary(paths.InstallBinary); err != nil {
		record("remove binary", err)
		return errors.Join(errs...)
	}

	// Binary removal succeeded. Every remaining step before the final purge is
	// fallible and must leave marker/config/data intact on failure so the retry
	// loop (or next helper start while the binary still exists) can finish.
	if !ops.SkipServiceDeletion {
		if err := ops.deleteService(paths.HelperService); err != nil {
			record("delete helper service", err)
			return errors.Join(errs...)
		}
	}
	installDir := filepath.Dir(paths.InstallBinary)
	if err := ops.removeDir(installDir); err != nil {
		record("remove install directory", err)
		return errors.Join(errs...)
	}
	outsideConfig := paths.ConfigPath != paths.DataDir && !platform.IsWithin(paths.DataDir, paths.ConfigPath)
	if outsideConfig {
		if err := ops.removeFile(paths.ConfigPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			record("remove config", err)
			return errors.Join(errs...)
		}
	}

	// Final purge/removal of marker/config/data. If this fails, restore the
	// policy files so the temporary helper retry loop can try again.
	if err := ops.removeDir(paths.DataDir); err != nil {
		record("purge data directory", err)
		restoreMarkerAndConfig()
		return errors.Join(errs...)
	}
	if err := ops.removeFile(paths.UninstallMarker); err != nil && !errors.Is(err, os.ErrNotExist) {
		record("remove marker", err)
		restoreMarkerAndConfig()
		return errors.Join(errs...)
	}
	if outsideConfig {
		RemoveEmptyCustomConfigDir(paths.ConfigPath, paths.DataDir)
	}
	return nil
}
