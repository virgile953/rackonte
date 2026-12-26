package updater

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

var (
	// ErrDuplicateUpdate is returned when a requestId was already handled.
	ErrDuplicateUpdate = errors.New("duplicate update request rejected")
	// ErrDowngradeRejected is returned for unauthorized downgrade/replay attempts.
	ErrDowngradeRejected = errors.New("unauthorized downgrade or replay rejected")
	// ErrInvalidUpdate is returned for malformed or unverifiable update requests.
	ErrInvalidUpdate = errors.New("invalid update request rejected")
	// ErrUpdateInterrupted marks an update that failed after local install steps.
	ErrUpdateInterrupted = errors.New("update interrupted")
)

// HandleUpdateRequest is the default helper UpdateHandler. It reconciles
// pending durable state and processes the fixed update request once.
func HandleUpdateRequest(ctx context.Context, paths Paths, logger *logging.Logger) error {
	return HandleUpdateRequestWithOps(ctx, paths, logger, DefaultUpdateOps())
}

// HandleUpdateRequestWithOps is the testable helper update entry point.
func HandleUpdateRequestWithOps(ctx context.Context, paths Paths, logger *logging.Logger, ops UpdateOps) error {
	ops = normalizeUpdateOps(ops)
	if logger == nil {
		logger = logging.New("error")
	}
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return err
	}
	if err := ensureProtectedDir(paths.UpdateDir); err != nil {
		return err
	}
	releaseLock, err := AcquireUpdateLock(paths)
	if err != nil {
		if errors.Is(err, ErrUpdateBusy) {
			return nil
		}
		return err
	}
	defer releaseLock()

	state, existed, stateErr := LoadUpdateState(paths)
	if stateErr != nil {
		logger.Warn("update state corrupt; recovering", map[string]any{"error": stateErr.Error()})
		if recoverErr := recoverCorruptState(paths, ops); recoverErr != nil {
			return recoverErr
		}
		state, existed, stateErr = LoadUpdateState(paths)
		if stateErr != nil {
			return fmt.Errorf("recover update state: %w", stateErr)
		}
	}

	requestRaw, requestErr := ReadUpdateRequest(paths)
	requestPresent := requestErr == nil
	if requestErr != nil && !errors.Is(requestErr, os.ErrNotExist) {
		logger.Warn("update request unreadable; removing", map[string]any{"error": requestErr.Error()})
		_ = ops.RemoveFile(paths.UpdateRequest)
		requestPresent = false
	}
	if existed {
		if err := reconcileLocked(ctx, paths, logger, ops, &state, requestPresent); err != nil {
			logger.Warn("update reconcile failed", map[string]any{"error": err.Error()})
		}
	}
	if !requestPresent {
		if !existed || !IsActiveState(state.State) {
			cleanupStaleStaging(paths, ops, state.State == StateAwaitingConfirmation)
		}
		return nil
	}

	request, err := ParseUpdateRequest(requestRaw)
	if err != nil {
		logger.Warn("update request rejected", map[string]any{"error": err.Error()})
		_ = ops.RemoveFile(paths.UpdateRequest)
		return fmt.Errorf("%w: %v", ErrInvalidUpdate, err)
	}
	request, _ = NormalizeUpdateRequest(request)

	// The unprivileged agent writes a durable pending/downloading/verifying
	// state for the request it is staging before writing the fixed request
	// file. That is the normal handoff to the helper, not a replay.
	sameRequestStaged := existed && state.RequestID == request.RequestID &&
		(state.State == StatePending || state.State == StateDownloading || state.State == StateVerifying)
	if existed && state.RequestID == request.RequestID && !sameRequestStaged {
		_ = ops.RemoveFile(paths.UpdateRequest)
		if IsActiveState(state.State) {
			return nil
		}
		return ErrDuplicateUpdate
	}
	if !sameRequestStaged && existed && historyContains(state, request.RequestID) {
		_ = ops.RemoveFile(paths.UpdateRequest)
		logger.Warn("duplicate update request rejected", map[string]any{"requestId": request.RequestID})
		return ErrDuplicateUpdate
	}
	if existed && IsActiveState(state.State) && state.RequestID != request.RequestID {
		_ = ops.RemoveFile(paths.UpdateRequest)
		logger.Warn("concurrent update request rejected", map[string]any{"requestId": request.RequestID})
		return ErrUpdateBusy
	}

	return processUpdateRequestLocked(ctx, paths, logger, ops, &state, existed, request)
}

// ReconcileUpdate advances durable update state (confirmation, crash recovery,
// stale staging cleanup) without a new request file being present.
func ReconcileUpdate(ctx context.Context, paths Paths, logger *logging.Logger) error {
	return ReconcileUpdateWithOps(ctx, paths, logger, DefaultUpdateOps())
}

// ReconcileUpdateWithOps is the testable reconcile entry point.
func ReconcileUpdateWithOps(ctx context.Context, paths Paths, logger *logging.Logger, ops UpdateOps) error {
	ops = normalizeUpdateOps(ops)
	if logger == nil {
		logger = logging.New("error")
	}
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return err
	}
	releaseLock, err := AcquireUpdateLock(paths)
	if err != nil {
		// Surface busy to the helper loop so it does not advance its reconcile
		// fingerprint and skip a confirmation that lands right after this
		// attempt. The next short poll retries immediately.
		return err
	}
	defer releaseLock()
	state, existed, stateErr := LoadUpdateState(paths)
	if stateErr != nil {
		logger.Warn("update state corrupt; recovering", map[string]any{"error": stateErr.Error()})
		return recoverCorruptState(paths, ops)
	}
	if !existed {
		cleanupStaleStaging(paths, ops, false)
		return nil
	}
	_, requestErr := os.Lstat(paths.UpdateRequest)
	requestPresent := requestErr == nil
	if err := reconcileLocked(ctx, paths, logger, ops, &state, requestPresent); err != nil {
		return err
	}
	if !requestPresent && !IsActiveState(state.State) {
		cleanupStaleStaging(paths, ops, false)
	}
	return nil
}

func processUpdateRequestLocked(
	ctx context.Context,
	paths Paths,
	logger *logging.Logger,
	ops UpdateOps,
	previousState *UpdateState,
	hadState bool,
	request UpdateRequest,
) error {
	now := ops.Now().UnixMilli()
	state := newStateFrom(*previousState, request, "", now)

	rejectBeforeInstall := func(cause error, detail string) error {
		state.State = StateFailed
		state.Detail = detail
		state.UpdatedAt = ops.Now().UnixMilli()
		appendHistory(&state, StateHistory{
			RequestID: request.RequestID,
			Operation: request.NormalizedOperation(),
			State:     StateFailed,
			Version:   request.Version,
			Detail:    truncateDetail(detail),
			At:        state.UpdatedAt,
		})
		_ = SaveUpdateState(paths, state)
		_ = ops.RemoveFile(paths.UpdateRequest)
		cleanupStagingFiles(paths, ops, false)
		if cause != nil {
			return fmt.Errorf("%w: %s", cause, detail)
		}
		return fmt.Errorf("%s", detail)
	}
	failBeforeInstall := func(detail string) error {
		return rejectBeforeInstall(nil, detail)
	}

	cfg, err := ops.LoadConfig(paths.ConfigPath)
	if err != nil {
		return failBeforeInstall("unable to verify local agent configuration: " + err.Error())
	}
	if cfg.LocalRestrictions != nil && cfg.LocalRestrictions.DisableRemoteManagement {
		return failBeforeInstall("remote management is disabled by local configuration")
	}
	if cfg.MachineID == "" || cfg.Credential == "" {
		return failBeforeInstall("agent identity is not enrolled; refusing update")
	}

	installedVersion, err := ops.InstalledVersion(paths.InstallBinary)
	if err != nil {
		return failBeforeInstall("unable to determine installed agent version: " + err.Error())
	}
	state.PreviousVersion = installedVersion

	switch request.NormalizedOperation() {
	case OperationUpdate:
		relation, err := CompareSemver(request.Version, installedVersion)
		if err != nil {
			return failBeforeInstall("unable to compare agent versions")
		}
		if relation <= 0 {
			return rejectBeforeInstall(ErrDowngradeRejected, fmt.Sprintf("target %s is not newer than installed %s", request.Version, installedVersion))
		}
	case OperationRollback:
		if request.RollbackVersion != installedVersion {
			return rejectBeforeInstall(ErrDowngradeRejected, "rollbackVersion does not match installed version")
		}
		relation, err := CompareSemver(request.Version, installedVersion)
		if err != nil || relation >= 0 {
			return rejectBeforeInstall(ErrDowngradeRejected, "rollback target must be older than the installed version")
		}
		backupMeta, metaErr := loadBackupMetadata(paths, BackupMetadataPath(paths))
		if metaErr != nil {
			return failBeforeInstall("previous known-good backup metadata unavailable")
		}
		if backupMeta.Version != request.Version || backupMeta.Checksum != request.Checksum {
			return failBeforeInstall("rollback target does not match the retained known-good backup")
		}
		if err := verifyFileIntegrity(BackupArtifactPath(paths), backupMeta.Checksum, backupMeta.SizeBytes); err != nil {
			return failBeforeInstall("retained known-good backup failed integrity verification")
		}
	default:
		return failBeforeInstall("unsupported update operation")
	}

	state.State = StateVerifying
	state.Detail = "verifying signed release metadata and artifact"
	state.UpdatedAt = ops.Now().UnixMilli()
	if err := SaveUpdateState(paths, state); err != nil {
		_ = ops.RemoveFile(paths.UpdateRequest)
		return err
	}

	metadataRaw, err := readProtectedStagedFile(StagedMetadataPath(paths), MaxMetadataBytes)
	if err != nil {
		return failBeforeInstall("staged signed release metadata is missing or unreadable")
	}
	release, _, err := SelectVerifiedRelease(metadataRaw, nil, request)
	if err != nil {
		return failBeforeInstall("release verification failed: " + err.Error())
	}
	if err := verifyFileIntegrity(StagedArtifactPath(paths), release.Checksum, release.SizeBytes); err != nil {
		return failBeforeInstall("staged artifact failed integrity verification: " + err.Error())
	}
	if freeCheck, err := ops.FreeDiskBytes(paths.UpdateDir); err == nil {
		needed := uint64(release.SizeBytes) + DefaultDiskSafetyMargin
		if freeCheck < needed {
			return failBeforeInstall("insufficient disk space for update backup and rollback")
		}
	}
	verifiedReplacement, err := snapshotVerifiedStagedArtifact(ops, paths, release.Checksum, release.SizeBytes)
	if err != nil {
		return failBeforeInstall("unable to secure verified staged artifact: " + err.Error())
	}
	if err := ensureProtectedDir(HelperStateDir(paths)); err != nil {
		return failBeforeInstall("unable to prepare helper state directory: " + err.Error())
	}

	if request.NormalizedOperation() == OperationUpdate {
		checksum, size, err := copyBinarySecurely(ops, paths.InstallBinary, BackupArtifactPath(paths))
		if err != nil {
			return failBeforeInstall("unable to preserve previous known-good binary: " + err.Error())
		}
		if err := saveBackupMetadata(paths, BackupMetadata{
			SchemaVersion: UpdateStateSchemaVersion,
			Version:       installedVersion,
			Checksum:      checksum,
			SizeBytes:     size,
			SavedAt:       ops.Now().UnixMilli(),
			RequestID:     request.RequestID,
		}); err != nil {
			return failBeforeInstall("unable to persist backup metadata: " + err.Error())
		}
	} else {
		checksum, size, err := copyBinarySecurely(ops, paths.InstallBinary, SafetyArtifactPath(paths))
		if err != nil {
			return failBeforeInstall("unable to preserve current binary before rollback: " + err.Error())
		}
		if err := saveSafetyMetadata(paths, BackupMetadata{
			SchemaVersion: UpdateStateSchemaVersion,
			Version:       installedVersion,
			Checksum:      checksum,
			SizeBytes:     size,
			SavedAt:       ops.Now().UnixMilli(),
			RequestID:     request.RequestID,
		}); err != nil {
			return failBeforeInstall("unable to persist rollback safety metadata: " + err.Error())
		}
	}

	state.State = StateInstalling
	state.Detail = "installing verified artifact"
	state.UpdatedAt = ops.Now().UnixMilli()
	if err := SaveUpdateState(paths, state); err != nil {
		return err
	}
	_ = ops.RemoveFile(paths.UpdateRequest)
	_ = ops.RemoveFile(ConfirmationPath(paths))

	if err := ops.StopService(paths.AgentService, DefaultStopTimeout); err != nil {
		return failAfterStop(paths, ops, &state, "unable to stop agent service: "+err.Error())
	}
	if err := ops.ReplaceBinary(paths.InstallBinary, verifiedReplacement); err != nil {
		// The old binary is still in place; best effort to bring the service back.
		_ = ops.StartService(paths.AgentService, DefaultStopTimeout)
		return failAfterStop(paths, ops, &state, "unable to replace agent binary: "+err.Error())
	}
	if err := verifyFileIntegrity(paths.InstallBinary, release.Checksum, release.SizeBytes); err != nil {
		return handleInstallFailure(ctx, paths, logger, ops, &state, request, "replaced binary failed integrity verification: "+err.Error())
	}

	state.State = StateRestarting
	state.Detail = "restarting agent service"
	state.UpdatedAt = ops.Now().UnixMilli()
	if err := SaveUpdateState(paths, state); err != nil {
		return err
	}
	return startAndVerifyInstalled(ctx, paths, logger, ops, &state, request)
}

func startAndVerifyInstalled(ctx context.Context, paths Paths, logger *logging.Logger, ops UpdateOps, state *UpdateState, request UpdateRequest) error {
	// Remove any stale confirmation from a previous request before persisting
	// awaiting_confirmation, then write that durable state BEFORE starting the
	// new agent service. The restarted agent's first announcement can therefore
	// report awaiting_confirmation instead of racing the helper's state write
	// and reporting restarting forever.
	_ = ops.RemoveFile(ConfirmationPath(paths))
	state.State = StateAwaitingConfirmation
	state.Detail = "waiting for server confirmation"
	state.UpdatedAt = ops.Now().UnixMilli()
	if err := SaveUpdateState(paths, *state); err != nil {
		return err
	}
	if err := ops.StartService(paths.AgentService, DefaultStopTimeout); err != nil {
		return handleInstallFailure(ctx, paths, logger, ops, state, request, "agent service failed to start: "+err.Error())
	}
	if err := ops.VerifyLocal(ctx, paths.InstallBinary, request.Version); err != nil {
		return handleInstallFailure(ctx, paths, logger, ops, state, request, "new agent version failed local verification: "+err.Error())
	}
	// The restarted agent may already have written its server-handshake
	// confirmation while local verification was running; preserve it and only
	// refresh the awaiting_confirmation timestamp.
	state.UpdatedAt = ops.Now().UnixMilli()
	return SaveUpdateState(paths, *state)
}

func handleInstallFailure(ctx context.Context, paths Paths, logger *logging.Logger, ops UpdateOps, state *UpdateState, request UpdateRequest, reason string) error {
	if state.Operation == OperationUpdate {
		return rollbackUpdate(ctx, paths, logger, ops, state, reason)
	}
	return failRollbackOperation(ctx, paths, logger, ops, state, reason)
}

func failAfterStop(paths Paths, ops UpdateOps, state *UpdateState, detail string) error {
	state.State = StateFailed
	state.Detail = detail
	state.UpdatedAt = ops.Now().UnixMilli()
	appendHistory(state, StateHistory{
		RequestID: state.RequestID,
		Operation: state.Operation,
		State:     StateFailed,
		Version:   state.Version,
		Detail:    truncateDetail(detail),
		At:        state.UpdatedAt,
	})
	_ = SaveUpdateState(paths, *state)
	cleanupStagingFiles(paths, ops, false)
	return fmt.Errorf("%s", detail)
}

func rollbackUpdate(ctx context.Context, paths Paths, logger *logging.Logger, ops UpdateOps, state *UpdateState, reason string) error {
	backupMeta, backupErr := loadBackupMetadata(paths, BackupMetadataPath(paths))
	if backupErr != nil {
		return finishFailed(paths, ops, state, "rollback aborted: retained backup metadata unavailable: "+backupErr.Error())
	}
	if backupMeta.Version != state.PreviousVersion {
		return finishFailed(paths, ops, state, "rollback aborted: retained backup version does not match installed previous version")
	}
	if err := verifyFileIntegrity(BackupArtifactPath(paths), backupMeta.Checksum, backupMeta.SizeBytes); err != nil {
		return finishFailed(paths, ops, state, "rollback aborted: retained backup failed integrity verification: "+err.Error())
	}
	state.State = StateRollingBack
	state.RollbackAttempted = true
	state.Detail = truncateDetail("rolling back: " + reason)
	state.UpdatedAt = ops.Now().UnixMilli()
	_ = SaveUpdateState(paths, *state)
	logger.Warn("rolling back failed agent update", map[string]any{"requestId": state.RequestID, "reason": reason})

	_ = ops.StopService(paths.AgentService, DefaultStopTimeout)
	if err := ops.ReplaceBinary(paths.InstallBinary, BackupArtifactPath(paths)); err != nil {
		return finishFailed(paths, ops, state, "rollback restore failed: "+err.Error())
	}
	if err := verifyFileIntegrity(paths.InstallBinary, backupMeta.Checksum, backupMeta.SizeBytes); err != nil {
		return finishFailed(paths, ops, state, "rolled back binary failed integrity verification: "+err.Error())
	}
	if err := ops.StartService(paths.AgentService, DefaultStopTimeout); err != nil {
		return finishFailed(paths, ops, state, "previous agent service failed to start during rollback: "+err.Error())
	}
	if err := ops.VerifyLocal(ctx, paths.InstallBinary, state.PreviousVersion); err != nil {
		return finishFailed(paths, ops, state, "previous agent version failed verification after rollback: "+err.Error())
	}
	_ = ctx
	detail := truncateDetail("update failed (" + reason + "); previous version " + state.PreviousVersion + " restored")
	state.State = StateRolledBack
	state.Detail = detail
	state.UpdatedAt = ops.Now().UnixMilli()
	appendHistory(state, StateHistory{
		RequestID: state.RequestID,
		Operation: state.Operation,
		State:     StateRolledBack,
		Version:   state.PreviousVersion,
		Detail:    detail,
		At:        state.UpdatedAt,
	})
	if err := SaveUpdateState(paths, *state); err != nil {
		return err
	}
	cleanupStagingFiles(paths, ops, false)
	return fmt.Errorf("update rolled back: %s", reason)
}

func failRollbackOperation(ctx context.Context, paths Paths, logger *logging.Logger, ops UpdateOps, state *UpdateState, reason string) error {
	logger.Warn("explicit agent rollback failed", map[string]any{"requestId": state.RequestID, "reason": reason})
	state.State = StateRollingBack
	state.RollbackAttempted = true
	state.Detail = truncateDetail("rolling back failed rollback: " + reason)
	state.UpdatedAt = ops.Now().UnixMilli()
	if err := SaveUpdateState(paths, *state); err != nil {
		return finishFailed(paths, ops, state, "rollback failed and recovery state could not be persisted: "+err.Error())
	}
	_ = ops.StopService(paths.AgentService, DefaultStopTimeout)
	restored := false
	if safety, err := loadSafetyMetadata(paths); err == nil {
		if err := verifyFileIntegrity(SafetyArtifactPath(paths), safety.Checksum, safety.SizeBytes); err == nil {
			if err := ops.ReplaceBinary(paths.InstallBinary, SafetyArtifactPath(paths)); err == nil {
				if err := verifyFileIntegrity(paths.InstallBinary, safety.Checksum, safety.SizeBytes); err == nil {
					restored = true
				}
			}
		}
	}
	if restored {
		_ = ops.StartService(paths.AgentService, DefaultStopTimeout)
		if safety, err := loadSafetyMetadata(paths); err == nil {
			_ = ops.VerifyLocal(ctx, paths.InstallBinary, safety.Version)
		}
	}
	detail := "rollback failed: " + reason
	if restored {
		detail += "; previous binary restored"
	} else {
		detail += "; manual intervention required"
	}
	return finishFailed(paths, ops, state, detail)
}

func finishFailed(paths Paths, ops UpdateOps, state *UpdateState, detail string) error {
	state.State = StateFailed
	state.Detail = truncateDetail(detail)
	state.UpdatedAt = ops.Now().UnixMilli()
	appendHistory(state, StateHistory{
		RequestID: state.RequestID,
		Operation: state.Operation,
		State:     StateFailed,
		Version:   state.Version,
		Detail:    truncateDetail(detail),
		At:        state.UpdatedAt,
	})
	if err := SaveUpdateState(paths, *state); err != nil {
		return err
	}
	cleanupStagingFiles(paths, ops, false)
	return fmt.Errorf("%s", detail)
}

func reconcileLocked(ctx context.Context, paths Paths, logger *logging.Logger, ops UpdateOps, state *UpdateState, requestPresent bool) error {
	switch state.State {
	case StateInstalling, StateRestarting:
		return recoverInterruptedInstall(ctx, paths, logger, ops, state)
	case StateRollingBack:
		return recoverInterruptedRollback(ctx, paths, logger, ops, state)
	case StateAwaitingConfirmation:
		if state.UpdatedAt > 0 {
			timeoutMs := int64(DefaultConfirmationTimeout / time.Millisecond)
			if now := ops.Now().UnixMilli(); now-state.UpdatedAt >= timeoutMs {
				detail := fmt.Sprintf("server confirmation timed out after %s; version %s remains installed and the retained backup is available for explicit rollback", DefaultConfirmationTimeout, state.Version)
				state.State = StateFailed
				state.Detail = truncateDetail(detail)
				state.UpdatedAt = ops.Now().UnixMilli()
				appendHistory(state, StateHistory{
					RequestID: state.RequestID,
					Operation: state.Operation,
					State:     StateFailed,
					Version:   state.Version,
					Detail:    truncateDetail(detail),
					At:        state.UpdatedAt,
				})
				if err := SaveUpdateState(paths, *state); err != nil {
					return err
				}
				cleanupStagingFiles(paths, ops, false)
				return nil
			}
		}
		confirmation, err := readConfirmation(paths)
		if err != nil {
			return nil
		}
		if confirmation.RequestID != state.RequestID || confirmation.Version != state.Version {
			logger.Warn("ignoring mismatched update confirmation", map[string]any{"requestId": state.RequestID})
			_ = ops.RemoveFile(ConfirmationPath(paths))
			return nil
		}
		return finalizeConfirmed(paths, ops, state, confirmation.ConfirmedAt)
	case StatePending, StateDownloading, StateVerifying:
		if requestPresent {
			return nil
		}
		return finishFailed(paths, ops, state, "update interrupted before install")
	default:
		return nil
	}
}

func recoverInterruptedInstall(ctx context.Context, paths Paths, logger *logging.Logger, ops UpdateOps, state *UpdateState) error {
	request := UpdateRequest{
		RequestID:       state.RequestID,
		Version:         state.Version,
		Platform:        UpdatePlatform,
		Arch:            UpdateArch,
		Checksum:        state.Checksum,
		Operation:       state.Operation,
		RollbackVersion: state.PreviousVersion,
	}
	if request.Operation == "" {
		request.Operation = OperationUpdate
	}
	installedHash, _, hashErr := hashFile(paths.InstallBinary)
	targetInstalled := hashErr == nil && state.Checksum != "" && installedHash == state.Checksum
	if targetInstalled {
		// Replacement completed before interruption; finish the restart phase.
		state.State = StateRestarting
		state.Detail = "resuming interrupted update restart"
		state.UpdatedAt = ops.Now().UnixMilli()
		if err := SaveUpdateState(paths, *state); err != nil {
			return err
		}
		return startAndVerifyInstalled(ctx, paths, logger, ops, state, request)
	}
	if state.Operation == OperationUpdate {
		return restoreBackupAfterInterruption(ctx, paths, ops, state)
	}
	return restoreSafetyAfterInterruption(ctx, paths, ops, state)
}

func recoverInterruptedRollback(ctx context.Context, paths Paths, logger *logging.Logger, ops UpdateOps, state *UpdateState) error {
	if state.Operation == OperationUpdate {
		return restoreBackupAfterInterruption(ctx, paths, ops, state)
	}
	return restoreSafetyAfterInterruption(ctx, paths, ops, state)
}

func restoreBackupAfterInterruption(ctx context.Context, paths Paths, ops UpdateOps, state *UpdateState) error {
	backupMeta, backupErr := loadBackupMetadata(paths, BackupMetadataPath(paths))
	if backupErr != nil {
		return finishFailed(paths, ops, state, "interrupted update rollback restore failed: backup metadata unavailable: "+backupErr.Error())
	}
	if backupMeta.Version != state.PreviousVersion {
		return finishFailed(paths, ops, state, "interrupted update rollback restore failed: backup version mismatch")
	}
	if err := verifyFileIntegrity(BackupArtifactPath(paths), backupMeta.Checksum, backupMeta.SizeBytes); err != nil {
		return finishFailed(paths, ops, state, "interrupted update rollback restore failed: backup integrity check failed: "+err.Error())
	}
	if err := ops.StopService(paths.AgentService, DefaultStopTimeout); err != nil {
		return finishFailed(paths, ops, state, "interrupted update rollback restore failed while stopping agent service: "+err.Error())
	}
	if err := ops.ReplaceBinary(paths.InstallBinary, BackupArtifactPath(paths)); err != nil {
		return finishFailed(paths, ops, state, "interrupted update rollback restore failed: "+err.Error())
	}
	if err := verifyFileIntegrity(paths.InstallBinary, backupMeta.Checksum, backupMeta.SizeBytes); err != nil {
		return finishFailed(paths, ops, state, "interrupted update rollback restore failed: restored binary integrity check failed: "+err.Error())
	}
	if err := ops.StartService(paths.AgentService, DefaultStopTimeout); err != nil {
		return finishFailed(paths, ops, state, "previous version "+state.PreviousVersion+" restored but agent service failed to start during interrupted update recovery: "+err.Error())
	}
	if err := ops.VerifyLocal(ctx, paths.InstallBinary, state.PreviousVersion); err != nil {
		return finishFailed(paths, ops, state, "previous version "+state.PreviousVersion+" restored but failed local verification during interrupted update recovery: "+err.Error())
	}
	detail := truncateDetail("update interrupted; previous version " + state.PreviousVersion + " restored")
	state.State = StateRolledBack
	state.RollbackAttempted = true
	state.Detail = detail
	state.UpdatedAt = ops.Now().UnixMilli()
	appendHistory(state, StateHistory{
		RequestID: state.RequestID,
		Operation: state.Operation,
		State:     StateRolledBack,
		Version:   state.PreviousVersion,
		Detail:    detail,
		At:        state.UpdatedAt,
	})
	if err := SaveUpdateState(paths, *state); err != nil {
		return err
	}
	cleanupStagingFiles(paths, ops, false)
	return nil
}

func restoreSafetyAfterInterruption(ctx context.Context, paths Paths, ops UpdateOps, state *UpdateState) error {
	restored := false
	expectedVersion := state.PreviousVersion
	restoreDetail := ""
	if safety, err := loadSafetyMetadata(paths); err == nil {
		expectedVersion = safety.Version
		if err := verifyFileIntegrity(SafetyArtifactPath(paths), safety.Checksum, safety.SizeBytes); err != nil {
			restoreDetail = "safety backup integrity verification failed: " + err.Error()
		} else if err := ops.StopService(paths.AgentService, DefaultStopTimeout); err != nil {
			restoreDetail = "unable to stop agent service: " + err.Error()
		} else if err := ops.ReplaceBinary(paths.InstallBinary, SafetyArtifactPath(paths)); err != nil {
			restoreDetail = "unable to restore safety binary: " + err.Error()
		} else if err := verifyFileIntegrity(paths.InstallBinary, safety.Checksum, safety.SizeBytes); err != nil {
			restoreDetail = "restored safety binary integrity check failed: " + err.Error()
		} else {
			restored = true
		}
	} else if hash, _, hashErr := hashFile(paths.InstallBinary); hashErr == nil && state.PreviousVersion != "" {
		// The previous binary may already be in place if the interruption
		// happened after replacement and the safety metadata was removed.
		restored = hash != state.Checksum
		if !restored {
			restoreDetail = "previous binary could not be identified"
		}
	} else {
		restoreDetail = "safety backup metadata unavailable and installed binary could not be verified"
	}
	if restored {
		if err := ops.StartService(paths.AgentService, DefaultStopTimeout); err != nil {
			return finishFailed(paths, ops, state, "rollback interrupted; previous binary "+expectedVersion+" restored but agent service failed to start: "+err.Error())
		}
		if err := ops.VerifyLocal(ctx, paths.InstallBinary, expectedVersion); err != nil {
			return finishFailed(paths, ops, state, "rollback interrupted; previous binary "+expectedVersion+" restored but failed local verification: "+err.Error())
		}
		restoreDetail = "previous binary restored"
	} else if restoreDetail == "" {
		restoreDetail = "manual intervention required"
	}
	detail := "rollback interrupted; " + restoreDetail
	return finishFailed(paths, ops, state, detail)
}

func finalizeConfirmed(paths Paths, ops UpdateOps, state *UpdateState, confirmedAt int64) error {
	if state.Operation == OperationRollback {
		state.State = StateRolledBack
		state.Detail = "rollback confirmed"
	} else {
		state.State = StateCompleted
		state.Detail = "update confirmed"
	}
	if confirmedAt > 0 {
		state.ConfirmedAt = confirmedAt
	}
	state.UpdatedAt = ops.Now().UnixMilli()
	appendHistory(state, StateHistory{
		RequestID: state.RequestID,
		Operation: state.Operation,
		State:     state.State,
		Version:   state.Version,
		Detail:    state.Detail,
		At:        state.UpdatedAt,
	})
	if err := SaveUpdateState(paths, *state); err != nil {
		return err
	}
	cleanupStagingFiles(paths, ops, true)
	return nil
}

func recoverCorruptState(paths Paths, ops UpdateOps) error {
	now := ops.Now().UnixMilli()
	state := UpdateState{
		SchemaVersion: UpdateStateSchemaVersion,
		State:         StateFailed,
		Detail:        "corrupt update state recovered",
		UpdatedAt:     now,
	}
	if err := SaveUpdateState(paths, state); err != nil {
		return err
	}
	cleanupStagingFiles(paths, ops, false)
	return nil
}

func cleanupStagingFiles(paths Paths, ops UpdateOps, _ bool) {
	for _, path := range []string{
		StagedArtifactPath(paths),
		StagedMetadataPath(paths),
		VerifiedStagedPath(paths),
		SafetyArtifactPath(paths),
		SafetyMetadataPath(paths),
		ConfirmationPath(paths),
	} {
		_ = ops.RemoveFile(path)
	}
}

func cleanupStaleStaging(paths Paths, ops UpdateOps, keepConfirmation bool) {
	for _, path := range []string{
		StagedArtifactPath(paths),
		StagedMetadataPath(paths),
		VerifiedStagedPath(paths),
		SafetyArtifactPath(paths),
		SafetyMetadataPath(paths),
	} {
		_ = ops.RemoveFile(path)
	}
	if !keepConfirmation {
		_ = ops.RemoveFile(ConfirmationPath(paths))
	}
}

func newStateFrom(previous UpdateState, request UpdateRequest, previousVersion string, now int64) UpdateState {
	state := UpdateState{
		SchemaVersion:   UpdateStateSchemaVersion,
		RequestID:       request.RequestID,
		Operation:       request.NormalizedOperation(),
		State:           StatePending,
		Version:         request.Version,
		Checksum:        request.Checksum,
		PreviousVersion: previousVersion,
		UpdatedAt:       now,
		RequestedAt:     now,
	}
	if len(previous.Recent) > 0 {
		state.Recent = append([]StateHistory{}, previous.Recent...)
	}
	return state
}

func historyContains(state UpdateState, requestID string) bool {
	if requestID == "" {
		return false
	}
	if state.RequestID == requestID {
		return true
	}
	for _, entry := range state.Recent {
		if entry.RequestID == requestID {
			return true
		}
	}
	return false
}

func appendHistory(state *UpdateState, entry StateHistory) {
	if len(state.Recent) > 0 {
		last := state.Recent[len(state.Recent)-1]
		if last.RequestID == entry.RequestID && last.State == entry.State {
			state.Recent[len(state.Recent)-1] = entry
			return
		}
	}
	state.Recent = append(state.Recent, entry)
	if len(state.Recent) > MaxRecentRequests {
		state.Recent = state.Recent[len(state.Recent)-MaxRecentRequests:]
	}
}

// StagingPaths returns the fixed staged metadata/artifact paths for callers
// (the agent staging workflow) without exposing arbitrary path construction.
func StagingPaths(paths Paths) (metadataPath, artifactPath string, err error) {
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return "", "", err
	}
	if err := ensureProtectedDir(paths.UpdateDir); err != nil {
		return "", "", err
	}
	return StagedMetadataPath(paths), StagedArtifactPath(paths), nil
}

// StageVerifiedFiles atomically writes the signed metadata and artifact into
// the protected fixed staging locations. The caller must already have verified
// the artifact hash/size and signed metadata identity.
func StageVerifiedFiles(paths Paths, metadata, artifact []byte) error {
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return err
	}
	if len(metadata) == 0 || len(metadata) > MaxMetadataBytes {
		return fmt.Errorf("invalid staged metadata size")
	}
	if len(artifact) == 0 || len(artifact) > MaxArtifactBytes {
		return fmt.Errorf("invalid staged artifact size")
	}
	if err := ensureProtectedDir(paths.UpdateDir); err != nil {
		return err
	}
	if err := platformSecureWriteFileAtomic(StagedMetadataPath(paths), metadata, 0o600); err != nil {
		return fmt.Errorf("stage release metadata: %w", err)
	}
	if err := platformSecureWriteFileAtomic(StagedArtifactPath(paths), artifact, 0o755); err != nil {
		return fmt.Errorf("stage agent artifact: %w", err)
	}
	return nil
}

// StageArtifactFromVerifiedSource validates and stages an artifact file already
// downloaded to a temporary path inside the protected update directory.
func StageArtifactFromVerifiedSource(paths Paths, sourcePath, expectedChecksum string, expectedSize int64) error {
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return err
	}
	if !platform.IsWithin(paths.UpdateDir, sourcePath) {
		return fmt.Errorf("temporary artifact path must stay inside the protected update directory")
	}
	if err := verifyFileIntegrity(sourcePath, expectedChecksum, expectedSize); err != nil {
		return err
	}
	data, err := os.ReadFile(sourcePath)
	if err != nil {
		return err
	}
	if err := ensureProtectedDir(paths.UpdateDir); err != nil {
		return err
	}
	if err := platformSecureWriteFileAtomic(StagedArtifactPath(paths), data, 0o755); err != nil {
		return err
	}
	_ = os.Remove(sourcePath)
	return nil
}

// RemoveStagedFiles cleans staging files after a pre-request failure.
func RemoveStagedFiles(paths Paths) {
	for _, path := range []string{StagedArtifactPath(paths), StagedMetadataPath(paths), VerifiedStagedPath(paths), ConfirmationPath(paths)} {
		_ = removeFixedFile(path)
	}
}

// CurrentInstalledVersion returns the version reported by a fixed installed
// or backup binary, rejecting arbitrary paths.
func CurrentInstalledVersion(binaryPath string) (string, error) {
	if err := rejectReparsePath(binaryPath); err != nil {
		return "", err
	}
	return defaultInstalledVersion(binaryPath)
}
