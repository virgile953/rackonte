package updater

import (
	"fmt"
	"path/filepath"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

// Supported agent update operations, platforms and durable states.
const (
	OperationUpdate   = "update"
	OperationRollback = "rollback"

	UpdatePlatform = "windows"
	UpdateArch     = "amd64"

	StatePending              = "pending"
	StateDownloading          = "downloading"
	StateVerifying            = "verifying"
	StateInstalling           = "installing"
	StateRestarting           = "restarting"
	StateAwaitingConfirmation = "awaiting_confirmation"
	StateCompleted            = "completed"
	StateFailed               = "failed"
	StateRollingBack          = "rolling_back"
	StateRolledBack           = "rolled_back"
)

const (
	UpdateStateSchemaVersion = 1
	MaxArtifactBytes         = 512 * 1024 * 1024
	MaxMetadataBytes         = 1024 * 1024
	MaxUpdateStateBytes      = 256 * 1024
	MaxRecentRequests        = 20
	MaxStateDetail           = 256
)

// Fixed file names inside the protected update/staging directory. Helper code
// never accepts a path from a request or metadata document.
const (
	stagedMetadataFileName    = "release-metadata.json"
	stagedArtifactFileName    = "monitoring-agent-staged.exe"
	verifiedStagedFileName    = "monitoring-agent-verified-staged.exe"
	backupArtifactFileName    = "monitoring-agent-previous.exe"
	backupMetadataFileName    = "update-backup.json"
	safetyArtifactFileName    = "monitoring-agent-rollback-safety.exe"
	confirmationFileName      = "update-confirmation.json"
	updateLockFileName        = "update.lock"
	helperStateDirName        = ".helper-state"
	corruptStateSuffix        = ".corrupt"
	maxStateHistoryDetail     = 200
	DefaultDiskSafetyMargin   = 32 * 1024 * 1024
	DefaultMinFreeBytesFactor = 1
)

// UpdateRequest is the tightly scoped request written by the unprivileged
// agent and revalidated independently by the privileged helper. Extra fields
// such as URLs, executable paths, commands or installer arguments are rejected.
type UpdateRequest struct {
	RequestID       string `json:"requestId"`
	Version         string `json:"version"`
	Platform        string `json:"platform"`
	Arch            string `json:"arch"`
	Checksum        string `json:"checksum"`
	Operation       string `json:"operation,omitempty"`
	RollbackVersion string `json:"rollbackVersion,omitempty"`
}

// NormalizedOperation returns the effective operation (default update).
func (request UpdateRequest) NormalizedOperation() string {
	if request.Operation == "" {
		return OperationUpdate
	}
	return request.Operation
}

// UpdateState is the durable helper state persisted at the fixed protected
// update-state path. It survives service restarts and reboots.
type UpdateState struct {
	SchemaVersion     int            `json:"schemaVersion"`
	RequestID         string         `json:"requestId"`
	Operation         string         `json:"operation,omitempty"`
	State             string         `json:"state"`
	Version           string         `json:"version"`
	Checksum          string         `json:"checksum,omitempty"`
	PreviousVersion   string         `json:"previousVersion,omitempty"`
	Detail            string         `json:"detail,omitempty"`
	UpdatedAt         int64          `json:"updatedAt"`
	RequestedAt       int64          `json:"requestedAt,omitempty"`
	ConfirmedAt       int64          `json:"confirmedAt,omitempty"`
	RollbackAttempted bool           `json:"rollbackAttempted,omitempty"`
	Recent            []StateHistory `json:"recent,omitempty"`
}

// StateHistory records recently handled request identities for replay and
// duplicate rejection.
type StateHistory struct {
	RequestID string `json:"requestId"`
	Operation string `json:"operation,omitempty"`
	State     string `json:"state"`
	Version   string `json:"version,omitempty"`
	Detail    string `json:"detail,omitempty"`
	At        int64  `json:"at"`
}

// UpdateReport is the compact, non-secret durable state reported to the server
// after reconnect/restart for reconciliation.
type UpdateReport struct {
	RequestID string `json:"requestId"`
	State     string `json:"state"`
	Version   string `json:"version"`
	Detail    string `json:"detail,omitempty"`
}

// BackupMetadata durably records the previous known-good binary identity so a
// rollback can be verified independently after reboot or interruption.
type BackupMetadata struct {
	SchemaVersion int    `json:"schemaVersion"`
	Version       string `json:"version"`
	Checksum      string `json:"checksum"`
	SizeBytes     int64  `json:"sizeBytes"`
	SavedAt       int64  `json:"savedAt"`
	RequestID     string `json:"requestId,omitempty"`
}

// Confirmation represents the agent's report that the new version completed a
// server handshake. The helper observes it to finalize awaiting_confirmation.
type Confirmation struct {
	RequestID   string `json:"requestId"`
	Version     string `json:"version"`
	ConfirmedAt int64  `json:"confirmedAt"`
}

// StagedMetadataPath is the fixed signed release metadata location.
func StagedMetadataPath(paths Paths) string {
	return filepath.Join(paths.UpdateDir, stagedMetadataFileName)
}

// StagedArtifactPath is the fixed staged agent artifact location.
func StagedArtifactPath(paths Paths) string {
	return filepath.Join(paths.UpdateDir, stagedArtifactFileName)
}

// VerifiedStagedPath is the helper-private snapshot of a verified staged
// artifact. It lives beside the install binary, where the unprivileged agent
// service account has read/execute access only and cannot swap bytes between
// verification and replacement.
func VerifiedStagedPath(paths Paths) string {
	return filepath.Join(HelperStateDir(paths), verifiedStagedFileName)
}

// HelperStateDir is the helper-owned protected directory beside the install
// binary. Agent and safety backups are written only by the privileged helper
// so a compromised agent service account cannot tamper with rollback input.
func HelperStateDir(paths Paths) string {
	return filepath.Join(filepath.Dir(paths.InstallBinary), helperStateDirName)
}

// BackupArtifactPath is the fixed previous known-good binary location.
func BackupArtifactPath(paths Paths) string {
	return filepath.Join(HelperStateDir(paths), backupArtifactFileName)
}

// BackupMetadataPath is the fixed backup identity metadata location.
func BackupMetadataPath(paths Paths) string {
	return filepath.Join(HelperStateDir(paths), backupMetadataFileName)
}

// SafetyArtifactPath preserves the current binary while an explicit rollback
// is being attempted so a failed rollback never destroys it silently.
func SafetyArtifactPath(paths Paths) string {
	return filepath.Join(HelperStateDir(paths), safetyArtifactFileName)
}

// ConfirmationPath is the fixed confirmation file location.
func ConfirmationPath(paths Paths) string {
	return filepath.Join(paths.UpdateDir, confirmationFileName)
}

// UpdateLockPath is the fixed helper/agent exclusive lock location.
func UpdateLockPath(paths Paths) string {
	stateDir := filepath.Dir(paths.UpdateState)
	if strings.TrimSpace(stateDir) == "" || stateDir == "." {
		stateDir = paths.UpdateDir
	}
	return filepath.Join(stateDir, updateLockFileName)
}

// ValidateUpdatePaths validates the fixed paths and rejects malformed values.
func ValidateUpdatePaths(paths Paths) error {
	if err := paths.Validate(); err != nil {
		return err
	}
	for _, value := range []string{
		StagedMetadataPath(paths),
		StagedArtifactPath(paths),
		VerifiedStagedPath(paths),
		HelperStateDir(paths),
		BackupArtifactPath(paths),
		BackupMetadataPath(paths),
		SafetyArtifactPath(paths),
		ConfirmationPath(paths),
		UpdateLockPath(paths),
	} {
		if strings.TrimSpace(value) == "" || strings.ContainsRune(value, 0) {
			return fmt.Errorf("invalid helper update path")
		}
		if !filepath.IsAbs(value) {
			return fmt.Errorf("helper update path must be absolute")
		}
	}
	return nil
}

// IsTerminalState reports whether a durable state needs no further transitions.
func IsTerminalState(state string) bool {
	switch state {
	case StateCompleted, StateFailed, StateRolledBack:
		return true
	default:
		return false
	}
}

// IsActiveState reports whether an update is currently in progress.
func IsActiveState(state string) bool {
	switch state {
	case StatePending, StateDownloading, StateVerifying, StateInstalling,
		StateRestarting, StateAwaitingConfirmation, StateRollingBack:
		return true
	default:
		return false
	}
}

// IsValidState reports whether state is one of the defined state machine states.
func IsValidState(state string) bool {
	return IsTerminalState(state) || IsActiveState(state)
}

// ValidateUpdatePlatform checks the fixed Windows/amd64 target used by the
// helper. Other platforms use the Linux SSH transport instead.
func ValidateUpdatePlatform(platformName, arch string) error {
	if platformName != UpdatePlatform {
		return fmt.Errorf("unsupported update platform %q", platformName)
	}
	if arch != UpdateArch {
		return fmt.Errorf("unsupported update architecture %q", arch)
	}
	return nil
}

// HostPlatformMatches reports whether the current host is Windows/amd64.
func HostPlatformMatches() bool {
	return platform.Name() == UpdatePlatform && platform.NormalizedArch() == "x86_64"
}

func truncateDetail(value string) string {
	value = strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(value, "\r", " "), "\n", " "))
	return truncateBytes(value, MaxStateDetail)
}

func truncateBytes(value string, max int) string {
	if max <= 0 || len(value) <= max {
		return value
	}
	return value[:max]
}
