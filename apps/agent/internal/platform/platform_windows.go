//go:build windows

package platform

import (
	"crypto/sha1"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const (
	windowsBinaryName = "monitoring-agent.exe"
	fileAllAccess     = windows.ACCESS_MASK(0x1F01FF)
)

func programDataDir() string {
	for _, name := range []string{"ProgramData", "PROGRAMDATA", "ALLUSERSPROFILE"} {
		if value := strings.TrimSpace(os.Getenv(name)); value != "" {
			return filepath.Clean(value)
		}
	}
	return `C:\ProgramData`
}

func programFilesDir() string {
	for _, name := range []string{"ProgramW6432", "ProgramFiles", "PROGRAMFILES"} {
		if value := strings.TrimSpace(os.Getenv(name)); value != "" {
			return filepath.Clean(value)
		}
	}
	return `C:\Program Files`
}

func dataRootDir() string {
	return filepath.Join(programDataDir(), "Rackonte", "Agent")
}

func DefaultConfigPath() string { return filepath.Join(dataRootDir(), ConfigFileName) }
func DefaultDataDir() string    { return dataRootDir() }
func LogDir() string            { return filepath.Join(dataRootDir(), "logs") }
func StateDir() string          { return filepath.Join(dataRootDir(), "state") }
func UpdateDir() string         { return filepath.Join(dataRootDir(), "updates") }
func UpdateRequestPath() string {
	return filepath.Join(StateDir(), UpdateRequestFileName)
}
func UpdateStatePath() string { return filepath.Join(StateDir(), UpdateStateFileName) }
func InstallDir() string      { return filepath.Join(programFilesDir(), "Rackonte", "Agent") }
func ExecutableName() string  { return windowsBinaryName }
func UninstallRequestPath() string {
	return filepath.Join(dataRootDir(), UninstallRequestFileName)
}

func executableCandidateNames(name string) []string {
	if filepath.Ext(name) != "" {
		return []string{name}
	}
	return []string{name + ".exe", name}
}

func checkExecutableMode(mode os.FileMode) error { return nil }

// ConfigureCommand prevents child processes from flashing a console window on
// Windows, including when the agent runs in session 0 as a service.
func ConfigureCommand(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NO_WINDOW
}

func trustedAccountSIDs() []*windows.SID {
	var sids []*windows.SID
	add := func(sid *windows.SID, err error) {
		if err != nil || sid == nil || !sid.IsValid() {
			return
		}
		copied, copyErr := sid.Copy()
		if copyErr != nil {
			return
		}
		for _, existing := range sids {
			if existing.Equals(copied) {
				return
			}
		}
		sids = append(sids, copied)
	}
	add(windows.CreateWellKnownSid(windows.WinLocalSystemSid))
	add(windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid))
	if agentSID, _, _, err := windows.LookupSID("", ServiceAccountName); err == nil {
		add(agentSID, nil)
	}
	// Virtual service accounts (NT SERVICE\<name>) are derived deterministically
	// from the uppercased UTF-16LE service name, so ACLs can include the service
	// SID even before the service is registered or resolvable.
	if derived, err := virtualServiceSID(ServiceName); err == nil {
		add(derived, nil)
	}
	return sids
}

// virtualServiceSID computes the Windows service SID S-1-5-80-... for a
// virtual service account using the documented SHA-1 derivation.
func virtualServiceSID(serviceName string) (*windows.SID, error) {
	if strings.TrimSpace(serviceName) == "" {
		return nil, fmt.Errorf("service name is empty")
	}
	upper := strings.ToUpper(serviceName)
	utf16 := make([]uint16, 0, len(upper))
	for _, runeValue := range upper {
		if runeValue <= 0xFFFF {
			utf16 = append(utf16, uint16(runeValue))
		} else {
			runeValue -= 0x10000
			utf16 = append(utf16, uint16(0xD800+(runeValue>>10)), uint16(0xDC00+(runeValue&0x3FF)))
		}
	}
	bytes := make([]byte, len(utf16)*2)
	for index, value := range utf16 {
		binary.LittleEndian.PutUint16(bytes[index*2:], value)
	}
	digest := sha1.Sum(bytes)
	parts := make([]string, 5)
	for index := 0; index < 5; index++ {
		parts[index] = fmt.Sprintf("%d", binary.LittleEndian.Uint32(digest[index*4:index*4+4]))
	}
	return windows.StringToSid("S-1-5-80-" + strings.Join(parts, "-"))
}

func isAgentServiceSID(sid *windows.SID) bool {
	if sid == nil {
		return false
	}
	if derived, err := virtualServiceSID(ServiceName); err == nil && sid.Equals(derived) {
		return true
	}
	if resolved, _, _, err := windows.LookupSID("", ServiceAccountName); err == nil && sid.Equals(resolved) {
		return true
	}
	return false
}

// agentPermissionsForPath keeps the low-privilege service account read/execute
// only on the install directory and executable that the LocalSystem updater
// helper launches. Data, config and state paths remain writable by the agent.
func agentPermissionsForPath(path string) windows.ACCESS_MASK {
	installDir := filepath.Clean(InstallDir())
	clean := filepath.Clean(path)
	if strings.EqualFold(clean, installDir) || IsWithin(installDir, clean) {
		return windows.ACCESS_MASK(windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE)
	}
	return fileAllAccess
}

func buildProtectedACL(path string, inherit bool) (*windows.ACL, error) {
	sids := trustedAccountSIDs()
	if len(sids) == 0 {
		return nil, fmt.Errorf("no trusted principals available for protected ACL")
	}
	agentAccess := agentPermissionsForPath(path)
	inheritance := uint32(windows.NO_INHERITANCE)
	if inherit {
		inheritance = windows.SUB_CONTAINERS_AND_OBJECTS_INHERIT
	}
	entries := make([]windows.EXPLICIT_ACCESS, 0, len(sids))
	var pinner runtime.Pinner
	defer pinner.Unpin()
	for _, sid := range sids {
		pinner.Pin(sid)
		permissions := fileAllAccess
		if isAgentServiceSID(sid) {
			permissions = agentAccess
		}
		entries = append(entries, windows.EXPLICIT_ACCESS{
			AccessPermissions: permissions,
			AccessMode:        windows.SET_ACCESS,
			Inheritance:       inheritance,
			Trustee: windows.TRUSTEE{
				TrusteeForm:  windows.TRUSTEE_IS_SID,
				TrusteeType:  windows.TRUSTEE_IS_UNKNOWN,
				TrusteeValue: windows.TrusteeValueFromSID(sid),
			},
		})
	}
	acl, err := windows.ACLFromEntries(entries, nil)
	if err != nil {
		return nil, err
	}
	return acl, nil
}

func applyProtectedDACL(path string, inherit bool) error {
	acl, err := buildProtectedACL(path, inherit)
	if err != nil {
		return fmt.Errorf("build protected ACL: %w", err)
	}
	if err := windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		acl,
		nil,
	); err != nil {
		return fmt.Errorf("apply protected ACL to %s: %w", path, err)
	}
	return nil
}

// forbiddenSIDs are principals that must never have access to protected agent
// config, credentials, logs or helper markers.
func forbiddenSIDs() []*windows.SID {
	var result []*windows.SID
	for _, kind := range []windows.WELL_KNOWN_SID_TYPE{
		windows.WinWorldSid,
		windows.WinBuiltinUsersSid,
		windows.WinAuthenticatedUserSid,
		windows.WinAnonymousSid,
		windows.WinInteractiveSid,
		windows.WinNetworkSid,
		windows.WinBuiltinGuestsSid,
	} {
		if sid, err := windows.CreateWellKnownSid(kind); err == nil {
			result = append(result, sid)
		}
	}
	return result
}

type aceHeader struct {
	AceType  uint8
	AceFlags uint8
	AceSize  uint16
}

type accessAllowedACE struct {
	Header   aceHeader
	Mask     windows.ACCESS_MASK
	SidStart uint32
}

// aclHeader mirrors the public Windows ACL layout; x/sys/windows keeps the
// fields of ACL unexported, so read them through this explicit layout.
type aclHeader struct {
	AclRevision uint8
	Sbz1        uint8
	AclSize     uint16
	AceCount    uint16
	Sbz2        uint16
}

// sidHeader mirrors the fixed SID header preceding SubAuthority.
type sidHeader struct {
	Revision            uint8
	SubAuthorityCount   uint8
	IdentifierAuthority [6]byte
}

// verifyProtectedACL verifies that path has a protected DACL (inheritance
// disabled) and no allow ACE grants access to World/Users/anonymous/etc.
func verifyProtectedACL(path string) error {
	attrs, err := windows.GetFileAttributes(windows.StringToUTF16Ptr(path))
	if err != nil {
		return err
	}
	if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("%s is a reparse point", path)
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("read security descriptor for %s: %w", path, err)
	}
	if sd == nil {
		return fmt.Errorf("%s has no security descriptor", path)
	}
	control, _, err := sd.Control()
	if err != nil {
		return fmt.Errorf("read security control for %s: %w", path, err)
	}
	if control&windows.SE_DACL_PROTECTED == 0 {
		return fmt.Errorf("%s DACL does not disable inheritance", path)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return fmt.Errorf("read DACL for %s: %w", path, err)
	}
	if dacl == nil {
		return fmt.Errorf("%s has a null DACL", path)
	}
	allowed := trustedAccountSIDs()
	forbidden := forbiddenSIDs()
	base := unsafe.Pointer(dacl)
	acl := (*aclHeader)(base)
	offset := uintptr(unsafe.Sizeof(aclHeader{}))
	aclSize := uintptr(acl.AclSize)
	if aclSize < offset {
		return fmt.Errorf("%s has a malformed ACL size", path)
	}
	for index := 0; index < int(acl.AceCount); index++ {
		if offset+uintptr(unsafe.Sizeof(aceHeader{})) > aclSize {
			return fmt.Errorf("%s has a malformed ACE boundary", path)
		}
		header := (*aceHeader)(unsafe.Add(base, offset))
		aceSize := uintptr(header.AceSize)
		headerSize := uintptr(unsafe.Sizeof(aceHeader{}))
		if aceSize < headerSize || offset+aceSize > aclSize {
			return fmt.Errorf("%s has a malformed ACE size", path)
		}
		switch header.AceType {
		case windows.ACCESS_ALLOWED_ACE_TYPE, windows.ACCESS_DENIED_ACE_TYPE:
			// ACCESS_ALLOWED_ACE / ACCESS_DENIED_ACE: 4-byte header, 4-byte
			// mask, then a SID at offset 8.
			if aceSize < headerSize+4+8 {
				return fmt.Errorf("%s has a truncated access ACE", path)
			}
			mask := *(*uint32)(unsafe.Add(base, offset+headerSize))
			sidOffset := offset + headerSize + 4
			sid := (*windows.SID)(unsafe.Add(base, sidOffset))
			sidInfo := (*sidHeader)(unsafe.Pointer(sid))
			if sidInfo.Revision != 1 || sidInfo.SubAuthorityCount == 0 || sidInfo.SubAuthorityCount > 15 {
				return fmt.Errorf("%s has an invalid ACE SID", path)
			}
			sidSize := uintptr(unsafe.Sizeof(sidHeader{})) + uintptr(sidInfo.SubAuthorityCount)*4
			if sidSize > aceSize-(headerSize+4) {
				return fmt.Errorf("%s has a truncated ACE SID", path)
			}
			if header.AceType == windows.ACCESS_ALLOWED_ACE_TYPE && mask != 0 {
				for _, blocked := range forbidden {
					if sid.Equals(blocked) {
						return fmt.Errorf("%s grants access to a broad principal (%s)", path, sid.String())
					}
				}
				trusted := false
				for _, principal := range allowed {
					if sid.Equals(principal) {
						trusted = true
						break
					}
				}
				if !trusted {
					return fmt.Errorf("%s grants access to an untrusted principal (%s)", path, sid.String())
				}
			}
		default:
			// Protected agent paths are managed exclusively by this package
			// using basic allow/deny ACEs; reject object/callback/unknown ACEs.
			return fmt.Errorf("%s contains an unsupported ACE type %d", path, header.AceType)
		}
		offset += aceSize
	}
	if offset != aclSize {
		return fmt.Errorf("%s has trailing bytes in its ACL", path)
	}
	return nil
}

// SecureMkdirAll creates path if needed and protects it with a restricted DACL
// that disables inheritance. Existing protected directories are left intact so
// installer-granted service access is preserved; system parents are never
// re-ACLed.
func SecureMkdirAll(path string, perm os.FileMode) error {
	if err := validateProtectedTarget(path, false); err != nil {
		return err
	}
	if !filepath.IsAbs(path) {
		return fmt.Errorf("protected path %q must be absolute", path)
	}
	path = filepath.Clean(path)
	if err := RejectReparsePoints(path); err != nil {
		return err
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing to use symlink %s", path)
		}
		if !info.IsDir() {
			return fmt.Errorf("%s exists and is not a directory", path)
		}
		if verifyErr := verifyProtectedACL(path); verifyErr == nil {
			return nil
		}
		return applyProtectedDACL(path, true)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// Find the first missing ancestor so only directories created here (never
	// shared system parents such as C:\ProgramData) receive a protected DACL.
	var createdRoot string
	cursor := path
	for {
		if _, err := os.Lstat(cursor); err == nil {
			break
		}
		createdRoot = cursor
		parent := filepath.Dir(cursor)
		if parent == cursor {
			break
		}
		cursor = parent
	}
	if err := os.MkdirAll(path, perm); err != nil {
		return fmt.Errorf("create directory %s: %w", path, err)
	}
	// Harden every directory we created, from the topmost new directory down.
	if createdRoot != "" {
		prefix := createdRoot
		remainder, relErr := filepath.Rel(createdRoot, path)
		toProtect := []string{prefix}
		if relErr == nil && remainder != "." {
			current := prefix
			for _, part := range strings.Split(remainder, string(filepath.Separator)) {
				current = filepath.Join(current, part)
				toProtect = append(toProtect, current)
			}
		}
		for _, dir := range toProtect {
			if err := applyProtectedDACL(dir, true); err != nil {
				return err
			}
		}
	} else if err := applyProtectedDACL(path, true); err != nil {
		return err
	}
	return verifyProtectedACL(path)
}

// SecureWriteFileAtomic writes data to a temporary file inside the protected
// target directory, applies a protected file DACL before writing, syncs, then
// replaces the target with ReplaceFileW/MoveFileEx and bounded retries.
func SecureWriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	if err := validateProtectedTarget(path, true); err != nil {
		return err
	}
	if !filepath.IsAbs(path) {
		return fmt.Errorf("protected path %q must be absolute", path)
	}
	path = filepath.Clean(path)
	dir := filepath.Dir(path)
	if info, statErr := os.Lstat(dir); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("protected parent %s is not a directory", dir)
		}
	} else if errors.Is(statErr, os.ErrNotExist) {
		if err := SecureMkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("create directory: %w", err)
		}
	} else {
		return statErr
	}
	if err := RejectReparsePoints(path); err != nil {
		return err
	}
	if attrs, err := windows.GetFileAttributes(windows.StringToUTF16Ptr(path)); err == nil {
		if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return fmt.Errorf("refusing to replace reparse point %s", path)
		}
		if attrs&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
			return fmt.Errorf("refusing to replace directory %s", path)
		}
	}
	temporary, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("create temporary file: %w", err)
	}
	temporaryName := temporary.Name()
	cleanup := func() {
		_ = temporary.Close()
		_ = os.Remove(temporaryName)
	}
	if err := applyProtectedDACL(temporaryName, false); err != nil {
		cleanup()
		return err
	}
	if _, err := temporary.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := temporary.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := temporary.Close(); err != nil {
		_ = os.Remove(temporaryName)
		return err
	}
	if err := replaceFileWithRetry(path, temporaryName); err != nil {
		_ = os.Remove(temporaryName)
		return err
	}
	// ReplaceFileW preserves the replaced target's DACL. If the old target
	// had a weaker ACL, the new contents would inherit it, so always re-apply
	// the protected, path-aware DACL after the swap and verify the result.
	if err := applyProtectedDACL(path, false); err != nil {
		return fmt.Errorf("protect replaced file: %w", err)
	}
	if err := VerifyProtectedFile(path); err != nil {
		return fmt.Errorf("verify replaced file: %w", err)
	}
	return nil
}

var procReplaceFileW = windows.NewLazySystemDLL("kernel32.dll").NewProc("ReplaceFileW")

func replaceOnce(target, replacement string) error {
	targetPtr, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	replacementPtr, err := windows.UTF16PtrFromString(replacement)
	if err != nil {
		return err
	}
	_, statErr := os.Stat(target)
	if statErr == nil {
		r1, _, callErr := procReplaceFileW.Call(
			uintptr(unsafe.Pointer(targetPtr)),
			uintptr(unsafe.Pointer(replacementPtr)),
			0,
			0,
			0,
			0,
		)
		if r1 != 0 {
			return nil
		}
		replaceErr := callErr
		moveErr := windows.MoveFileEx(
			replacementPtr,
			targetPtr,
			windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH,
		)
		if moveErr == nil {
			return nil
		}
		return fmt.Errorf("replace %s: ReplaceFile: %v; MoveFileEx: %w", target, replaceErr, moveErr)
	}
	if err := windows.MoveFileEx(
		replacementPtr,
		targetPtr,
		windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH,
	); err != nil {
		return fmt.Errorf("move %s into place: %w", target, err)
	}
	return nil
}

func retryableReplaceError(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION) ||
		errors.Is(err, syscall.Errno(32)) ||
		errors.Is(err, syscall.Errno(33))
}

func replaceFileWithRetry(target, replacement string) error {
	var lastErr error
	for attempt := 0; attempt < 8; attempt++ {
		err := replaceOnce(target, replacement)
		if err == nil {
			return nil
		}
		lastErr = err
		if !retryableReplaceError(err) {
			return err
		}
		// ReplaceFile can fail with access denied when a scanner holds the
		// target open, so probe MoveFileEx too before backing off.
		if moveErr := replaceOnce(target, replacement); moveErr == nil {
			return nil
		}
		time.Sleep(time.Duration(attempt+1) * 25 * time.Millisecond)
	}
	return lastErr
}

// ReadProtectedFile reads a bounded regular file after rejecting reparse
// points and verifying its protected DACL.
func ReadProtectedFile(path string, maxBytes int64) ([]byte, error) {
	if err := validateProtectedTarget(path, true); err != nil {
		return nil, err
	}
	if err := RejectReparsePoints(path); err != nil {
		return nil, err
	}
	if err := VerifyProtectedFile(path); err != nil {
		return nil, err
	}
	if maxBytes <= 0 {
		maxBytes = 1 << 20
	}
	file, err := os.OpenFile(path, os.O_RDONLY, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("%s exceeds maximum size %d", path, maxBytes)
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%s exceeds maximum size %d", path, maxBytes)
	}
	return data, nil
}

// VerifyProtectedFile verifies the protected restricted DACL on a file.
func VerifyProtectedFile(path string) error {
	if err := validateProtectedTarget(path, true); err != nil {
		return err
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s is not a regular file", path)
	}
	return verifyProtectedACL(path)
}

// VerifyProtectedDir verifies a directory exists, is not a reparse point and
// has a protected restricted DACL.
func VerifyProtectedDir(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("%s is not a directory", path)
	}
	if err := RejectReparsePoints(path); err != nil {
		return err
	}
	return verifyProtectedACL(path)
}

// RejectReparsePoints rejects any existing path component that is a reparse
// point (symlink/junction/mount point) so fixed helper paths cannot be
// redirected.
func RejectReparsePoints(path string) error {
	if err := validateProtectedTarget(path, false); err != nil {
		return err
	}
	clean := filepath.Clean(path)
	volume := filepath.VolumeName(clean)
	rest := strings.TrimPrefix(clean, volume)
	parts := strings.Split(strings.Trim(rest, `\`), `\`)
	current := volume
	if current == "" {
		current = `\`
	}
	if !strings.HasSuffix(current, `\`) {
		current += `\`
	}
	for index, part := range parts {
		if part == "" {
			continue
		}
		if index == 0 {
			current += part
		} else {
			current = filepath.Join(current, part)
		}
		attrs, err := windows.GetFileAttributes(windows.StringToUTF16Ptr(current))
		if err != nil {
			if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
				return nil
			}
			return err
		}
		if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return fmt.Errorf("path component %s is a reparse point", current)
		}
	}
	return nil
}

// GrantServiceAccountAccess rebuilds a protected restricted DACL that includes
// the agent virtual service account. It is used after service registration
// makes NT SERVICE\RackonteAgent resolvable.
func GrantServiceAccountAccess(paths ...string) error {
	for _, path := range paths {
		path = filepath.Clean(path)
		if err := RejectReparsePoints(path); err != nil {
			return err
		}
		info, err := os.Stat(path)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return err
		}
		if err := applyProtectedDACL(path, info.IsDir()); err != nil {
			return err
		}
	}
	return nil
}

// OSInfo reads a non-sensitive Windows product/build summary from the registry
// and ntdll.
func CurrentHostInfo() HostInfo {
	info := HostInfo{Platform: "windows", OS: "Windows", Arch: NormalizedArch()}
	version := windows.RtlGetVersion()
	if version != nil {
		info.Version = fmt.Sprintf("%d.%d.%d", version.MajorVersion, version.MinorVersion, version.BuildNumber)
		info.Build = fmt.Sprintf("%d", version.BuildNumber)
		info.Kernel = fmt.Sprintf("Windows NT %d.%d.%d", version.MajorVersion, version.MinorVersion, version.BuildNumber)
	}
	if key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows NT\CurrentVersion`, registry.QUERY_VALUE); err == nil {
		defer key.Close()
		productName, _, _ := key.GetStringValue("ProductName")
		displayVersion, _, _ := key.GetStringValue("DisplayVersion")
		build, _, _ := key.GetStringValue("CurrentBuildNumber")
		ubr, _, _ := key.GetIntegerValue("UBR")
		if productName != "" {
			if strings.Contains(productName, "Windows 10") && build != "" && build >= "22000" {
				productName = strings.Replace(productName, "Windows 10", "Windows 11", 1)
			}
			info.OS = strings.TrimSpace(productName)
		}
		if displayVersion != "" {
			info.Version = displayVersion
		} else if info.Version == "" {
			info.Version = build
		}
		if build != "" {
			if ubr > 0 {
				info.Build = fmt.Sprintf("%s.%d", build, ubr)
			} else {
				info.Build = build
			}
			if version == nil {
				info.Kernel = "Windows NT 10.0." + build
			}
		}
	}
	return info
}

// SupportedCollectors returns the Windows collector set: every protocol key
// except updates (Windows Update is out of scope and reports unsupported).
func SupportedCollectors() []string {
	keys := make([]string, 0, len(protocol.CollectorKeys))
	for _, key := range protocol.CollectorKeys {
		if key == protocol.CollectorUpdates {
			continue
		}
		keys = append(keys, key)
	}
	return keys
}

// QueryService reports the native Windows service status. Full access is used
// when available (elevated CLI/installer); otherwise read-only SCM and registry
// access lets the unprivileged agent and doctor query status and configuration.
func QueryService(name string) (ServiceStatus, error) {
	status := ServiceStatus{Name: name, State: "not-installed"}
	if manager, err := mgr.Connect(); err == nil {
		defer manager.Disconnect()
		service, openErr := manager.OpenService(name)
		if openErr == nil {
			defer service.Close()
			status.Installed = true
			if current, queryErr := service.Query(); queryErr == nil {
				status.State = ServiceStateName(svc.State(current.State))
			} else {
				status.State = "unknown"
			}
			if config, configErr := service.Config(); configErr == nil {
				status.DisplayName = config.DisplayName
				status.Account = config.ServiceStartName
				status.Binary = config.BinaryPathName
				status.StartType = serviceStartTypeName(config.StartType)
			}
			return status, nil
		}
		if !errors.Is(openErr, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			// Fall through to limited access and registry lookup.
			status.Detail = "limited access: " + openErr.Error()
		} else if !serviceExistsInRegistry(name) {
			status.Detail = "service not found"
			return status, nil
		}
	}
	return queryServiceLimited(name, status)
}

func serviceStartTypeName(startType uint32) string {
	switch startType {
	case windows.SERVICE_BOOT_START:
		return "boot"
	case windows.SERVICE_SYSTEM_START:
		return "system"
	case windows.SERVICE_AUTO_START:
		return "automatic"
	case windows.SERVICE_DEMAND_START:
		return "manual"
	case windows.SERVICE_DISABLED:
		return "disabled"
	default:
		return fmt.Sprintf("unknown(%d)", startType)
	}
}

func serviceExistsInRegistry(name string) bool {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services\`+name, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	_ = key.Close()
	return true
}

func queryServiceRegistry(status ServiceStatus) ServiceStatus {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services\`+status.Name, registry.QUERY_VALUE)
	if err != nil {
		return status
	}
	defer key.Close()
	status.Installed = true
	if imagePath, _, err := key.GetStringValue("ImagePath"); err == nil {
		status.Binary = imagePath
	}
	if displayName, _, err := key.GetStringValue("DisplayName"); err == nil {
		status.DisplayName = displayName
	}
	if start, _, err := key.GetIntegerValue("Start"); err == nil {
		status.StartType = serviceStartTypeName(uint32(start))
	}
	if objectName, _, err := key.GetStringValue("ObjectName"); err == nil {
		status.Account = objectName
	}
	return status
}

func queryServiceLimited(name string, status ServiceStatus) (ServiceStatus, error) {
	manager, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		if registryStatus := queryServiceRegistry(status); registryStatus.Installed {
			registryStatus.State = status.State
			if registryStatus.Detail == "" {
				registryStatus.Detail = "registry fallback (service manager unavailable: " + err.Error() + ")"
			}
			return registryStatus, nil
		}
		return status, nil
	}
	defer windows.CloseServiceHandle(manager)
	namePtr, ptrErr := windows.UTF16PtrFromString(name)
	if ptrErr != nil {
		return status, ptrErr
	}
	service, openErr := windows.OpenService(manager, namePtr, windows.SERVICE_QUERY_STATUS|windows.SERVICE_QUERY_CONFIG)
	configAllowed := openErr == nil
	if openErr != nil {
		if errors.Is(openErr, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			status.Detail = "service not found"
			return status, nil
		}
		service, openErr = windows.OpenService(manager, namePtr, windows.SERVICE_QUERY_STATUS)
		if openErr != nil {
			if registryStatus := queryServiceRegistry(status); registryStatus.Installed {
				registryStatus.State = status.State
				if registryStatus.Detail == "" {
					registryStatus.Detail = "limited access"
				}
				return registryStatus, nil
			}
			status.Detail = openErr.Error()
			return status, nil
		}
	}
	defer windows.CloseServiceHandle(service)
	status.Installed = true
	var rawStatus windows.SERVICE_STATUS
	if err := windows.QueryServiceStatus(service, &rawStatus); err == nil {
		status.State = serviceStateNameUint(rawStatus.CurrentState)
	} else {
		status.State = "unknown"
	}
	registryStatus := queryServiceRegistry(status)
	if configAllowed {
		status.Binary = registryStatus.Binary
		status.DisplayName = registryStatus.DisplayName
		status.Account = registryStatus.Account
		status.StartType = registryStatus.StartType
		if status.Binary == "" {
			if queried, ok := queryServiceConfigBinary(service); ok {
				status.Binary = queried
			}
		}
	} else {
		status.Binary = registryStatus.Binary
		status.DisplayName = registryStatus.DisplayName
		status.Account = registryStatus.Account
		status.StartType = registryStatus.StartType
		status.Detail = "limited access (query status only)"
	}
	return status, nil
}

func queryServiceConfigBinary(service windows.Handle) (string, bool) {
	size := uint32(4096)
	for attempt := 0; attempt < 3; attempt++ {
		buffer := make([]byte, size)
		config := (*windows.QUERY_SERVICE_CONFIG)(unsafe.Pointer(&buffer[0]))
		var needed uint32
		err := windows.QueryServiceConfig(service, config, uint32(len(buffer)), &needed)
		if err == nil {
			if config.BinaryPathName == nil {
				return "", false
			}
			return windows.UTF16PtrToString(config.BinaryPathName), true
		}
		if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || needed <= size {
			return "", false
		}
		size = needed
	}
	return "", false
}

func serviceStateNameUint(state uint32) string {
	switch state {
	case windows.SERVICE_STOPPED:
		return "stopped"
	case windows.SERVICE_START_PENDING:
		return "start-pending"
	case windows.SERVICE_STOP_PENDING:
		return "stop-pending"
	case windows.SERVICE_RUNNING:
		return "running"
	case windows.SERVICE_CONTINUE_PENDING:
		return "continue-pending"
	case windows.SERVICE_PAUSE_PENDING:
		return "pause-pending"
	case windows.SERVICE_PAUSED:
		return "paused"
	default:
		return fmt.Sprintf("unknown(%d)", state)
	}
}

// ServiceStateName returns an accurate human state for a Windows service state.
func ServiceStateName(state svc.State) string {
	return serviceStateNameUint(uint32(state))
}
