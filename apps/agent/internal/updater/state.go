package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

// SafetyMetadataPath records the binary replaced by an explicit rollback.
func SafetyMetadataPath(paths Paths) string {
	return filepath.Join(paths.UpdateDir, "update-safety.json")
}

// SaveUpdateState validates and atomically persists durable helper state.
func SaveUpdateState(paths Paths, state UpdateState) error {
	if state.SchemaVersion == 0 {
		state.SchemaVersion = UpdateStateSchemaVersion
	}
	state.Detail = truncateDetail(state.Detail)
	if state.UpdatedAt == 0 {
		state.UpdatedAt = time.Now().UnixMilli()
	}
	if len(state.Recent) > MaxRecentRequests {
		state.Recent = state.Recent[len(state.Recent)-MaxRecentRequests:]
	}
	if err := ValidateState(state); err != nil {
		return err
	}
	payload, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	if len(payload) > MaxUpdateStateBytes {
		return fmt.Errorf("update state exceeds %d bytes", MaxUpdateStateBytes)
	}
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return err
	}
	if err := ensureProtectedDir(filepath.Dir(paths.UpdateState)); err != nil {
		return err
	}
	return WriteUpdateState(paths, payload)
}

// LoadUpdateState reads durable helper state. The bool result reports whether
// a state file existed; corrupt JSON returns an error.
func LoadUpdateState(paths Paths) (UpdateState, bool, error) {
	var state UpdateState
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return state, false, err
	}
	raw, err := ReadUpdateState(paths)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return state, false, nil
		}
		return state, true, err
	}
	if len(raw) == 0 {
		return state, true, fmt.Errorf("update state is empty")
	}
	if err := decodeStrictJSON(raw, &state); err != nil {
		return UpdateState{}, true, fmt.Errorf("invalid update state: %w", err)
	}
	if err := ValidateState(state); err != nil {
		return UpdateState{}, true, err
	}
	if state.SchemaVersion == 0 {
		state.SchemaVersion = UpdateStateSchemaVersion
	}
	return state, true, nil
}

// ReadUpdateReport returns the durable state report for announcements. It
// returns nil when no durable state or request identity is available.
func ReadUpdateReport(paths Paths) *UpdateReport {
	state, existed, err := LoadUpdateState(paths)
	if err != nil || !existed || strings.TrimSpace(state.RequestID) == "" {
		return nil
	}
	return &UpdateReport{
		RequestID: state.RequestID,
		State:     state.State,
		Version:   state.Version,
		Detail:    truncateDetail(state.Detail),
	}
}

// WriteConfirmation records that the new agent version completed a server
// handshake while the durable state is awaiting_confirmation.
func ConfirmAfterServerHandshake(paths Paths, version string) error {
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return err
	}
	if !semverPattern.MatchString(version) {
		return fmt.Errorf("invalid agent version")
	}
	var release func()
	var err error
	// The helper may still hold the update lock while verifying the restarted
	// service after writing awaiting_confirmation. Retry long enough for the
	// confirmation handshake to land instead of silently dropping it.
	for attempt := 0; attempt < 200; attempt++ {
		release, err = AcquireUpdateLock(paths)
		if err == nil {
			break
		}
		if !errors.Is(err, ErrUpdateBusy) {
			return err
		}
		time.Sleep(25 * time.Millisecond)
	}
	if err != nil {
		if errors.Is(err, ErrUpdateBusy) {
			return fmt.Errorf("update lock busy while recording confirmation: %w", ErrUpdateBusy)
		}
		return err
	}
	defer release()
	state, existed, err := LoadUpdateState(paths)
	if err != nil || !existed {
		return nil
	}
	if state.State != StateAwaitingConfirmation || state.Version != version {
		return nil
	}
	if err := ensureProtectedDir(paths.UpdateDir); err != nil {
		return err
	}
	confirmation := Confirmation{
		RequestID:   state.RequestID,
		Version:     state.Version,
		ConfirmedAt: time.Now().UnixMilli(),
	}
	payload, err := json.Marshal(confirmation)
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	return platformSecureWriteFileAtomic(ConfirmationPath(paths), payload, 0o600)
}

// ConfirmationRecordedFor reports whether the fixed confirmation file is
// valid and matches the durable awaiting_confirmation state. It lets the
// unprivileged agent distinguish "server handshake confirmed, helper
// finalization pending" from a genuinely active install without writing
// helper-terminal state itself.
func ConfirmationRecordedFor(paths Paths, state UpdateState) bool {
	if state.State != StateAwaitingConfirmation {
		return false
	}
	if strings.TrimSpace(state.RequestID) == "" || strings.TrimSpace(state.Version) == "" {
		return false
	}
	confirmation, err := readConfirmation(paths)
	if err != nil {
		return false
	}
	return confirmation.RequestID == state.RequestID && confirmation.Version == state.Version
}

func readConfirmation(paths Paths) (Confirmation, error) {
	var confirmation Confirmation
	raw, err := platformReadProtectedFile(ConfirmationPath(paths), 64*1024)
	if err != nil {
		return confirmation, err
	}
	if err := decodeStrictJSON(raw, &confirmation); err != nil {
		return confirmation, err
	}
	if !requestIDRegexp.MatchString(confirmation.RequestID) || !semverPattern.MatchString(confirmation.Version) || confirmation.ConfirmedAt <= 0 {
		return confirmation, fmt.Errorf("invalid confirmation")
	}
	return confirmation, nil
}

func backupMetadataValid(meta BackupMetadata) error {
	if meta.SchemaVersion != 0 && meta.SchemaVersion != UpdateStateSchemaVersion {
		return fmt.Errorf("unsupported backup metadata schema")
	}
	if !semverPattern.MatchString(meta.Version) {
		return fmt.Errorf("invalid backup version")
	}
	if !checksumPattern.MatchString(meta.Checksum) {
		return fmt.Errorf("invalid backup checksum")
	}
	if meta.SizeBytes <= 0 || meta.SizeBytes > MaxArtifactBytes {
		return fmt.Errorf("invalid backup size")
	}
	return nil
}

func saveBackupMetadata(paths Paths, meta BackupMetadata) error {
	if meta.SchemaVersion == 0 {
		meta.SchemaVersion = UpdateStateSchemaVersion
	}
	if err := backupMetadataValid(meta); err != nil {
		return err
	}
	payload, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	if err := ensureProtectedDir(HelperStateDir(paths)); err != nil {
		return err
	}
	return platformSecureWriteFileAtomic(BackupMetadataPath(paths), append(payload, '\n'), 0o600)
}

func loadBackupMetadata(paths Paths, path string) (BackupMetadata, error) {
	var meta BackupMetadata
	if err := rejectReparsePath(path); err != nil {
		return meta, err
	}
	raw, err := platformReadProtectedFile(path, 64*1024)
	if err != nil {
		return meta, err
	}
	if err := decodeStrictJSON(raw, &meta); err != nil {
		return meta, err
	}
	if err := backupMetadataValid(meta); err != nil {
		return meta, err
	}
	return meta, nil
}

func loadSafetyMetadata(paths Paths) (BackupMetadata, error) {
	return loadBackupMetadata(paths, SafetyMetadataPath(paths))
}

func saveSafetyMetadata(paths Paths, meta BackupMetadata) error {
	if meta.SchemaVersion == 0 {
		meta.SchemaVersion = UpdateStateSchemaVersion
	}
	if err := backupMetadataValid(meta); err != nil {
		return err
	}
	payload, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	if err := ensureProtectedDir(HelperStateDir(paths)); err != nil {
		return err
	}
	return platformSecureWriteFileAtomic(SafetyMetadataPath(paths), append(payload, '\n'), 0o600)
}

func hashFile(path string) (string, int64, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer file.Close()
	hasher := sha256.New()
	size, err := io.Copy(hasher, io.LimitReader(file, MaxArtifactBytes+1))
	if err != nil {
		return "", 0, err
	}
	if size > MaxArtifactBytes {
		return "", size, fmt.Errorf("artifact exceeds maximum size")
	}
	return hex.EncodeToString(hasher.Sum(nil)), size, nil
}

func verifyFileIntegrity(path, expectedChecksum string, expectedSize int64) error {
	if err := rejectReparsePath(path); err != nil {
		return err
	}
	if err := platformVerifyProtectedFile(path); err != nil {
		return fmt.Errorf("artifact ACL verification failed: %w", err)
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("artifact is not a regular file")
	}
	if info.Size() != expectedSize {
		return fmt.Errorf("artifact size mismatch")
	}
	checksum, size, err := hashFile(path)
	if err != nil {
		return err
	}
	if size != expectedSize || checksum != expectedChecksum {
		return fmt.Errorf("artifact checksum mismatch")
	}
	return nil
}

func readProtectedStagedFile(path string, maxBytes int64) ([]byte, error) {
	if err := rejectReparsePath(path); err != nil {
		return nil, err
	}
	return platformReadProtectedFile(path, maxBytes)
}

func copyBinarySecurely(ops UpdateOps, source, destination string) (string, int64, error) {
	info, err := os.Lstat(source)
	if err != nil {
		return "", 0, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return "", 0, fmt.Errorf("source binary is not a regular file")
	}
	if err := rejectReparsePath(destination); err != nil {
		return "", 0, err
	}
	copyFn := ops.CopyFile
	if copyFn == nil {
		copyFn = defaultCopyFile
	}
	if err := copyFn(source, destination); err != nil {
		return "", 0, err
	}
	checksum, size, err := hashFile(destination)
	if err != nil {
		return "", 0, err
	}
	if info.Size() != size {
		return "", 0, fmt.Errorf("copied binary size mismatch")
	}
	return checksum, size, nil
}

func defaultCopyFile(source, destination string) error {
	data, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	if err := ensureProtectedDir(filepath.Dir(destination)); err != nil {
		return err
	}
	return platformSecureWriteFileAtomic(destination, data, 0o755)
}

func defaultReplaceBinary(target, replacement string) error {
	if err := rejectReparsePath(target); err != nil {
		return err
	}
	if err := rejectReparsePath(replacement); err != nil {
		return err
	}
	data, err := os.ReadFile(replacement)
	if err != nil {
		return err
	}
	if len(data) == 0 || len(data) > MaxArtifactBytes {
		return fmt.Errorf("replacement binary is empty or too large")
	}
	if err := ensureProtectedDir(filepath.Dir(target)); err != nil {
		return err
	}
	return platformSecureWriteFileAtomic(target, data, 0o755)
}

func removeFixedFile(path string) error {
	if err := rejectReparsePath(path); err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func loadLocalConfig(path string) (config.Config, error) {
	if _, err := os.Stat(path); err != nil {
		return config.Config{}, err
	}
	return config.Load(path)
}

// UpdateOps are injectable privileged/file operations for the update state
// machine. DefaultUpdateOps uses real Windows services and protected files.
type UpdateOps struct {
	Now              func() time.Time
	FreeDiskBytes    func(path string) (uint64, error)
	LoadConfig       func(path string) (config.Config, error)
	StopService      func(name string, timeout time.Duration) error
	StartService     func(name string, timeout time.Duration) error
	ServiceRunning   func(name string) (bool, error)
	InstalledVersion func(binaryPath string) (string, error)
	ReplaceBinary    func(target, replacement string) error
	CopyFile         func(source, destination string) error
	RemoveFile       func(path string) error
	VerifyLocal      func(ctx context.Context, installedBinary, version string) error
}

// DefaultUpdateOps returns the platform update operations.
func DefaultUpdateOps() UpdateOps {
	return defaultUpdateOps()
}

func normalizeUpdateOps(ops UpdateOps) UpdateOps {
	defaults := defaultUpdateOps()
	if ops.Now == nil {
		ops.Now = defaults.Now
	}
	if ops.FreeDiskBytes == nil {
		ops.FreeDiskBytes = defaults.FreeDiskBytes
	}
	if ops.LoadConfig == nil {
		ops.LoadConfig = defaults.LoadConfig
	}
	if ops.StopService == nil {
		ops.StopService = defaults.StopService
	}
	if ops.StartService == nil {
		ops.StartService = defaults.StartService
	}
	if ops.ServiceRunning == nil {
		ops.ServiceRunning = defaults.ServiceRunning
	}
	if ops.InstalledVersion == nil {
		ops.InstalledVersion = defaults.InstalledVersion
	}
	if ops.ReplaceBinary == nil {
		ops.ReplaceBinary = defaultReplaceBinary
	}
	if ops.CopyFile == nil {
		ops.CopyFile = defaultCopyFile
	}
	if ops.RemoveFile == nil {
		ops.RemoveFile = removeFixedFile
	}
	if ops.VerifyLocal == nil {
		ops.VerifyLocal = func(ctx context.Context, installedBinary, version string) error {
			if ops.ServiceRunning != nil {
				running, err := ops.ServiceRunning(platform.ServiceName)
				if err != nil {
					return err
				}
				if !running {
					return fmt.Errorf("agent service is not running")
				}
			}
			detected, err := ops.InstalledVersion(installedBinary)
			if err != nil {
				return err
			}
			if detected != version {
				return fmt.Errorf("installed agent version %s does not match expected %s", detected, version)
			}
			return nil
		}
	}
	return ops
}
