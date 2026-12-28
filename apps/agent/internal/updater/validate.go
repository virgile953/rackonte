package updater

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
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
	if err := decodeStrictJSON(raw, &request); err != nil {
		return request, fmt.Errorf("invalid update request: %w", err)
	}
	if err := ValidateUpdateRequest(request); err != nil {
		return request, err
	}
	return request, nil
}

// decodeStrictJSON rejects duplicate object keys, non-canonical top-level field
// names and unknown fields before decoding into a closed struct schema.
func decodeStrictJSON(raw []byte, dst any) error {
	if err := checkDuplicateJSONKeys(raw); err != nil {
		return err
	}
	if err := rejectUnknownTopLevelFields(raw, dst); err != nil {
		return err
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return fmt.Errorf("trailing data")
	}
	return nil
}

func checkDuplicateJSONKeys(raw []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if err := checkJSONValueKeys(decoder); err != nil {
		return err
	}
	if _, err := decoder.Token(); err != io.EOF {
		if err == nil {
			return fmt.Errorf("trailing data")
		}
		return err
	}
	return nil
}

func checkJSONValueKeys(decoder *json.Decoder) error {
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	delim, ok := token.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := make(map[string]struct{})
		for decoder.More() {
			keyToken, err := decoder.Token()
			if err != nil {
				return err
			}
			key, ok := keyToken.(string)
			if !ok {
				return fmt.Errorf("invalid JSON object key")
			}
			if _, duplicate := seen[key]; duplicate {
				return fmt.Errorf("duplicate JSON property %q", key)
			}
			seen[key] = struct{}{}
			if err := checkJSONValueKeys(decoder); err != nil {
				return err
			}
		}
		end, err := decoder.Token()
		if err != nil {
			return err
		}
		if end != json.Delim('}') {
			return fmt.Errorf("malformed JSON object")
		}
	case '[':
		for decoder.More() {
			if err := checkJSONValueKeys(decoder); err != nil {
				return err
			}
		}
		end, err := decoder.Token()
		if err != nil {
			return err
		}
		if end != json.Delim(']') {
			return fmt.Errorf("malformed JSON array")
		}
	default:
		return fmt.Errorf("unexpected JSON delimiter %q", delim)
	}
	return nil
}

func rejectUnknownTopLevelFields(raw []byte, dst any) error {
	var object map[string]json.RawMessage
	if err := json.Unmarshal(raw, &object); err != nil {
		return err
	}
	if object == nil {
		return fmt.Errorf("JSON object is required")
	}
	typ := reflect.TypeOf(dst)
	for typ != nil && typ.Kind() == reflect.Pointer {
		typ = typ.Elem()
	}
	if typ == nil || typ.Kind() != reflect.Struct {
		return nil
	}
	allowed := make(map[string]struct{}, typ.NumField())
	for index := 0; index < typ.NumField(); index++ {
		field := typ.Field(index)
		tag := strings.Split(field.Tag.Get("json"), ",")[0]
		if tag == "-" {
			continue
		}
		if tag == "" {
			tag = field.Name
		}
		allowed[tag] = struct{}{}
	}
	for key := range object {
		if _, ok := allowed[key]; !ok {
			return fmt.Errorf("unknown field %q", key)
		}
	}
	return nil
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
	// Keep a trailing separator on drive-volume roots (C:\) so the first
	// component does not become a drive-relative path such as C:Users.
	if !strings.HasSuffix(current, string(filepath.Separator)) {
		current += string(filepath.Separator)
	}
	for index, part := range parts {
		if part == "" {
			continue
		}
		if index == 0 {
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
	for _, path := range []string{
		paths.UpdateDir,
		filepath.Dir(paths.UpdateState),
		filepath.Dir(paths.InstallBinary),
		HelperStateDir(paths),
	} {
		if err := rejectReparsePath(path); err != nil {
			return fmt.Errorf("helper directory rejected: %w", err)
		}
	}
	for _, path := range []string{
		StagedMetadataPath(paths),
		StagedArtifactPath(paths),
		VerifiedStagedPath(paths),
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
