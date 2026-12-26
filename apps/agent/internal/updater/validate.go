package updater

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var (
	semverPattern   = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$`)
	checksumPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
	requestIDRegexp = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$`)
)

// ParseUpdateRequest strictly decodes and validates a fixed update request.
func ParseUpdateRequest(raw []byte) (UpdateRequest, error) {
	var request UpdateRequest
	if len(raw) == 0 {
		return request, fmt.Errorf("update request is empty")
	}
	if len(raw) > MaxUpdateRequest {
		return request, fmt.Errorf("update request exceeds %d bytes", MaxUpdateRequest)
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		return request, fmt.Errorf("invalid update request: %w", err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return request, fmt.Errorf("invalid update request: trailing data")
	}
	if err := ValidateUpdateRequest(request); err != nil {
		return request, err
	}
	return request, nil
}

// ParseUpdatePayload validates a server command payload map with the same
// strict closed schema as the fixed update request file.
func ParseUpdatePayload(payload map[string]any) (UpdateRequest, error) {
	if payload == nil {
		return UpdateRequest{}, fmt.Errorf("update payload is required")
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return UpdateRequest{}, fmt.Errorf("invalid update payload")
	}
	return ParseUpdateRequest(raw)
}

// ValidateUpdateRequest enforces the closed payload contract. Arbitrary URLs,
// paths, shell commands, installer arguments or unknown operations are invalid.
func ValidateUpdateRequest(request UpdateRequest) error {
	if !requestIDRegexp.MatchString(request.RequestID) {
		return fmt.Errorf("update requestId is invalid")
	}
	if !semverPattern.MatchString(request.Version) {
		return fmt.Errorf("update version is invalid")
	}
	if err := ValidateUpdatePlatform(request.Platform, request.Arch); err != nil {
		return err
	}
	if !checksumPattern.MatchString(request.Checksum) {
		return fmt.Errorf("update checksum must be a lowercase SHA-256 hex digest")
	}
	operation := request.NormalizedOperation()
	switch operation {
	case OperationUpdate:
		if request.RollbackVersion != "" {
			return fmt.Errorf("update operation must not include rollbackVersion")
		}
	case OperationRollback:
		if !semverPattern.MatchString(request.RollbackVersion) {
			return fmt.Errorf("rollback update requires a valid rollbackVersion")
		}
		if request.RollbackVersion == request.Version {
			return fmt.Errorf("rollbackVersion must differ from the target version")
		}
	default:
		return fmt.Errorf("unsupported update operation %q", request.Operation)
	}
	return nil
}

// NormalizeUpdateRequest fills the default operation and validates the result.
func NormalizeUpdateRequest(request UpdateRequest) (UpdateRequest, error) {
	if request.Operation == "" {
		request.Operation = OperationUpdate
	}
	return request, ValidateUpdateRequest(request)
}

// CompareSemver compares two simple semantic version strings as used by the
// release schema. Prerelease versions sort before their stable base.
func CompareSemver(left, right string) (int, error) {
	if !semverPattern.MatchString(left) || !semverPattern.MatchString(right) {
		return 0, fmt.Errorf("invalid semantic version")
	}
	parse := func(value string) ([]int, string) {
		base, pre, _ := strings.Cut(value, "-")
		parts := strings.Split(base, ".")
		numbers := make([]int, 0, len(parts))
		for _, part := range parts {
			number, _ := strconv.Atoi(part)
			numbers = append(numbers, number)
		}
		return numbers, pre
	}
	leftNums, leftPre := parse(left)
	rightNums, rightPre := parse(right)
	for index := 0; index < 3; index++ {
		if leftNums[index] < rightNums[index] {
			return -1, nil
		}
		if leftNums[index] > rightNums[index] {
			return 1, nil
		}
	}
	if leftPre == rightPre {
		return 0, nil
	}
	if leftPre == "" {
		return 1, nil
	}
	if rightPre == "" {
		return -1, nil
	}
	return strings.Compare(leftPre, rightPre), nil
}

// ValidateState checks the durable state object shape.
func ValidateState(state UpdateState) error {
	if state.SchemaVersion != 0 && state.SchemaVersion != UpdateStateSchemaVersion {
		return fmt.Errorf("unsupported update state schema")
	}
	if !IsValidState(state.State) {
		return fmt.Errorf("invalid update state %q", state.State)
	}
	if state.RequestID != "" && !requestIDRegexp.MatchString(state.RequestID) {
		return fmt.Errorf("invalid update state requestId")
	}
	if state.Version != "" && !semverPattern.MatchString(state.Version) {
		return fmt.Errorf("invalid update state version")
	}
	if state.PreviousVersion != "" && !semverPattern.MatchString(state.PreviousVersion) {
		return fmt.Errorf("invalid update state previous version")
	}
	if state.Checksum != "" && !checksumPattern.MatchString(state.Checksum) {
		return fmt.Errorf("invalid update state checksum")
	}
	if state.Operation != "" && state.Operation != OperationUpdate && state.Operation != OperationRollback {
		return fmt.Errorf("invalid update state operation")
	}
	if len(state.Detail) > MaxStateDetail*4 {
		return fmt.Errorf("update state detail is too long")
	}
	return nil
}

// rejectReparsePath rejects symlinks and junctions along an existing path so
// fixed helper files can never be redirected to attacker-controlled locations.
func rejectReparsePath(path string) error {
	if strings.TrimSpace(path) == "" || strings.ContainsRune(path, 0) {
		return fmt.Errorf("invalid path")
	}
	clean := filepath.Clean(path)
	if !filepath.IsAbs(clean) {
		return fmt.Errorf("path %q must be absolute", clean)
	}
	if err := platformRejectReparse(clean); err != nil {
		return err
	}
	volume := filepath.VolumeName(clean)
	rest := strings.TrimPrefix(clean, volume)
	parts := strings.Split(strings.Trim(rest, string(filepath.Separator)), string(filepath.Separator))
	current := volume
	if current == "" {
		current = string(filepath.Separator)
	}
	for _, part := range parts {
		if part == "" {
			continue
		}
		if current == "" || current == string(filepath.Separator) {
			current = current + part
		} else {
			current = filepath.Join(current, part)
		}
		info, err := os.Lstat(current)
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("path component is a reparse point")
		}
		if !info.IsDir() && current != clean {
			return fmt.Errorf("path component is not a directory")
		}
	}
	return nil
}

// ValidateProtectedHelperPaths verifies fixed directories are protected and no
// existing component is a symlink/junction.
func ValidateProtectedHelperPaths(paths Paths) error {
	if err := ValidateUpdatePaths(paths); err != nil {
		return err
	}
	for _, path := range []string{paths.UpdateDir, filepath.Dir(paths.UpdateState)} {
		if err := rejectReparsePath(path); err != nil {
			return fmt.Errorf("helper directory rejected: %w", err)
		}
	}
	for _, path := range []string{
		StagedMetadataPath(paths),
		StagedArtifactPath(paths),
		BackupArtifactPath(paths),
		BackupMetadataPath(paths),
		SafetyArtifactPath(paths),
		SafetyMetadataPath(paths),
		ConfirmationPath(paths),
		paths.UpdateRequest,
		paths.UpdateState,
	} {
		if err := rejectReparsePath(path); err != nil {
			return fmt.Errorf("fixed helper file rejected: %w", err)
		}
	}
	return nil
}
