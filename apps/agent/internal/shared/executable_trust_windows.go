//go:build windows

package shared

import (
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

type executableACLHeader struct {
	AclRevision uint8
	Sbz1        uint8
	AclSize     uint16
	AceCount    uint16
	Sbz2        uint16
}

type executableACEHeader struct {
	AceType  uint8
	AceFlags uint8
	AceSize  uint16
}

type executableSIDHeader struct {
	Revision            uint8
	SubAuthorityCount   uint8
	IdentifierAuthority [6]byte
}

const (
	executableTrustTrustedInstallerSID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
	executableMaxACEs                  = 4096
)

type executablePrincipalSet []*windows.SID

func (set executablePrincipalSet) contains(sid *windows.SID) bool {
	if sid == nil || !sid.IsValid() {
		return false
	}
	for _, trusted := range set {
		if trusted != nil && sid.Equals(trusted) {
			return true
		}
	}
	return false
}

func trustedExecutablePrincipals() (executablePrincipalSet, error) {
	principals := make(executablePrincipalSet, 0, 3)
	for _, sidType := range []windows.WELL_KNOWN_SID_TYPE{
		windows.WinLocalSystemSid,
		windows.WinBuiltinAdministratorsSid,
	} {
		sid, err := windows.CreateWellKnownSid(sidType)
		if err != nil {
			return nil, fmt.Errorf("create trusted principal SID: %w", err)
		}
		if sid == nil || !sid.IsValid() {
			return nil, fmt.Errorf("created trusted principal SID is invalid")
		}
		principals = append(principals, sid)
	}
	trustedInstaller, err := windows.StringToSid(executableTrustTrustedInstallerSID)
	if err != nil {
		return nil, fmt.Errorf("create TrustedInstaller SID: %w", err)
	}
	if trustedInstaller == nil || !trustedInstaller.IsValid() {
		return nil, fmt.Errorf("TrustedInstaller SID is invalid")
	}
	principals = append(principals, trustedInstaller)
	return principals, nil
}

// VerifyDiscoveredExecutable verifies an executable discovered through PATH
// or a well-known install directory. It requires the executable and every
// ancestor directory up to the volume root to be regular (no reparse points),
// owned by SYSTEM, Administrators or TrustedInstaller, and to grant tamper
// rights (write/delete/WRITE_DAC/WRITE_OWNER/change-permissions) only to those
// three principals. All other principals may have read/execute access only.
func VerifyDiscoveredExecutable(path string) error {
	if strings.TrimSpace(path) == "" || strings.ContainsRune(path, 0) {
		return fmt.Errorf("executable path is empty or invalid")
	}
	if IsRemoteExecutablePath(path) {
		return fmt.Errorf("remote, UNC or device namespace path %q is not allowed", path)
	}
	clean := filepath.Clean(path)
	if !filepath.IsAbs(clean) {
		return fmt.Errorf("executable path %q must be absolute", path)
	}
	principals, err := trustedExecutablePrincipals()
	if err != nil {
		return err
	}
	for _, ancestor := range executableAncestorDirectories(clean) {
		if err := verifyWindowsObject(ancestor, true, isWindowsDriveRoot(ancestor), principals); err != nil {
			return fmt.Errorf("untrusted ancestor directory %s: %w", ancestor, err)
		}
	}
	if err := verifyWindowsObject(clean, false, false, principals); err != nil {
		return fmt.Errorf("untrusted executable %s: %w", clean, err)
	}
	return nil
}

func isWindowsDriveRoot(path string) bool {
	clean := filepath.Clean(path)
	return len(clean) == 3 && clean[1] == ':' && (clean[2] == '\\' || clean[2] == '/')
}

func executableAncestorDirectories(path string) []string {
	dir := filepath.Dir(filepath.Clean(path))
	ancestors := make([]string, 0, 8)
	for {
		ancestors = append(ancestors, dir)
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return ancestors
}

func verifyWindowsObject(
	path string,
	directory bool,
	allowRootCreate bool,
	principals executablePrincipalSet,
) error {
	handle, err := openWindowsObjectNoReparse(path)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(handle)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return fmt.Errorf("inspect path: %w", err)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("path is a reparse point")
	}
	isDirectory := info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
	if isDirectory != directory {
		if directory {
			return fmt.Errorf("path is not a directory")
		}
		return fmt.Errorf("path is not a regular file")
	}
	descriptor, err := windows.GetSecurityInfo(
		handle,
		windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		return fmt.Errorf("read security descriptor: %w", err)
	}
	if err := verifyExecutableDescriptor(descriptor, directory, allowRootCreate, principals); err != nil {
		return err
	}
	runtime.KeepAlive(descriptor)
	return nil
}

func openWindowsObjectNoReparse(path string) (windows.Handle, error) {
	pointer, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, fmt.Errorf("invalid path: %w", err)
	}
	handle, err := windows.CreateFile(
		pointer,
		windows.READ_CONTROL|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return 0, fmt.Errorf("open path without following reparse points: %w", err)
	}
	return handle, nil
}

func verifyExecutableDescriptor(
	descriptor *windows.SECURITY_DESCRIPTOR,
	directory bool,
	allowRootCreate bool,
	principals executablePrincipalSet,
) error {
	if descriptor == nil || !descriptor.IsValid() {
		return fmt.Errorf("missing or invalid security descriptor")
	}
	defer runtime.KeepAlive(descriptor)
	owner, _, err := descriptor.Owner()
	if err != nil {
		return fmt.Errorf("read owner: %w", err)
	}
	if owner == nil || !owner.IsValid() {
		return fmt.Errorf("missing or invalid owner")
	}
	if !principals.contains(owner) {
		return fmt.Errorf("owner %s is not SYSTEM, Administrators or TrustedInstaller", owner.String())
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		return fmt.Errorf("read DACL: %w", err)
	}
	if dacl == nil {
		return fmt.Errorf("null DACL")
	}
	return verifyExecutableDACL(dacl, directory, allowRootCreate, principals)
}

func verifyExecutableDACL(
	dacl *windows.ACL,
	directory bool,
	allowRootCreate bool,
	principals executablePrincipalSet,
) error {
	if dacl == nil {
		return fmt.Errorf("null DACL")
	}
	base := unsafe.Pointer(dacl)
	headerSize := uintptr(unsafe.Sizeof(executableACLHeader{}))
	header := (*executableACLHeader)(base)
	aclSize := uintptr(header.AclSize)
	if aclSize < headerSize {
		return fmt.Errorf("malformed ACL size")
	}
	if header.AceCount > executableMaxACEs {
		return fmt.Errorf("ACL contains too many entries")
	}
	aceHeaderSize := uintptr(unsafe.Sizeof(executableACEHeader{}))
	offset := headerSize
	for index := 0; index < int(header.AceCount); index++ {
		if offset+aceHeaderSize > aclSize {
			return fmt.Errorf("truncated ACL entry header")
		}
		ace := (*executableACEHeader)(unsafe.Add(base, offset))
		aceSize := uintptr(ace.AceSize)
		if aceSize < aceHeaderSize+4+8 || offset+aceSize > aclSize {
			return fmt.Errorf("malformed ACL entry size")
		}
		switch ace.AceType {
		case windows.ACCESS_ALLOWED_ACE_TYPE, windows.ACCESS_DENIED_ACE_TYPE:
		default:
			return fmt.Errorf("unsupported ACL entry type %d", ace.AceType)
		}
		mask := *(*uint32)(unsafe.Add(base, offset+4))
		sid := (*windows.SID)(unsafe.Add(base, offset+8))
		sidInfo := (*executableSIDHeader)(unsafe.Pointer(sid))
		if sidInfo.Revision != 1 || sidInfo.SubAuthorityCount == 0 || sidInfo.SubAuthorityCount > 15 {
			return fmt.Errorf("invalid ACL entry SID")
		}
		sidSize := uintptr(8) + uintptr(sidInfo.SubAuthorityCount)*4
		if aceSize != 8+sidSize {
			return fmt.Errorf("malformed ACL entry SID length")
		}
		if !sid.IsValid() {
			return fmt.Errorf("invalid ACL entry SID")
		}
		tampering := accessMaskAllowsExecutableTampering(mask)
		if allowRootCreate && tampering && !accessMaskAllowsRootTampering(mask) &&
			(sid.IsWellKnown(windows.WinAuthenticatedUserSid) || sid.IsWellKnown(windows.WinBuiltinUsersSid)) {
			// Default Windows volume roots grant create-only rights to
			// Authenticated Users/Users without allowing existing protected
			// system directories to be replaced or re-permissioned.
			tampering = false
		}
		if ace.AceFlags&windows.INHERIT_ONLY_ACE == 0 &&
			ace.AceType == windows.ACCESS_ALLOWED_ACE_TYPE &&
			tampering &&
			!principals.contains(sid) {
			kind := "file"
			if directory {
				kind = "directory"
			}
			return fmt.Errorf("%s DACL grants tamper rights to untrusted principal %s", kind, sid.String())
		}
		offset += aceSize
	}
	if offset != aclSize {
		return fmt.Errorf("trailing bytes in ACL")
	}
	return nil
}
