//go:build windows

package shared

import (
	"encoding/binary"
	"runtime"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

type testWindowsACE struct {
	sid         *windows.SID
	mask        windows.ACCESS_MASK
	mode        windows.ACCESS_MODE
	inheritance uint32
}

func testWindowsSID(t *testing.T, value string) *windows.SID {
	t.Helper()
	sid, err := windows.StringToSid(value)
	if err != nil {
		t.Fatalf("StringToSid(%q): %v", value, err)
	}
	if sid == nil || !sid.IsValid() {
		t.Fatalf("invalid SID %q", value)
	}
	return sid
}

func testWindowsACL(t *testing.T, entries ...testWindowsACE) *windows.ACL {
	t.Helper()
	access := make([]windows.EXPLICIT_ACCESS, 0, len(entries))
	var pinner runtime.Pinner
	defer pinner.Unpin()
	for _, entry := range entries {
		if entry.sid == nil {
			t.Fatal("test ACE requires a SID")
		}
		mode := entry.mode
		if mode == 0 {
			mode = windows.GRANT_ACCESS
		}
		pinner.Pin(entry.sid)
		access = append(access, windows.EXPLICIT_ACCESS{
			AccessPermissions: entry.mask,
			AccessMode:        mode,
			Inheritance:       entry.inheritance,
			Trustee: windows.TRUSTEE{
				TrusteeForm:  windows.TRUSTEE_IS_SID,
				TrusteeType:  windows.TRUSTEE_IS_UNKNOWN,
				TrusteeValue: windows.TrusteeValueFromSID(entry.sid),
			},
		})
	}
	acl, err := windows.ACLFromEntries(access, nil)
	if err != nil {
		t.Fatalf("ACLFromEntries: %v", err)
	}
	if acl == nil {
		t.Fatal("ACLFromEntries returned nil ACL")
	}
	return acl
}

func testWindowsDescriptor(t *testing.T, owner *windows.SID, acl *windows.ACL) *windows.SECURITY_DESCRIPTOR {
	t.Helper()
	descriptor, err := windows.NewSecurityDescriptor()
	if err != nil {
		t.Fatalf("NewSecurityDescriptor: %v", err)
	}
	if err := descriptor.SetOwner(owner, false); err != nil {
		t.Fatalf("SetOwner: %v", err)
	}
	if acl != nil {
		if err := descriptor.SetDACL(acl, true, false); err != nil {
			t.Fatalf("SetDACL: %v", err)
		}
	}
	return descriptor
}

func TestVerifyExecutableDescriptorRequiresTrustedOwner(t *testing.T) {
	principals, err := trustedExecutablePrincipals()
	if err != nil {
		t.Fatalf("trustedExecutablePrincipals: %v", err)
	}
	system := testWindowsSID(t, "S-1-5-18")
	administrators := testWindowsSID(t, "S-1-5-32-544")
	trustedInstaller := testWindowsSID(t, executableTrustTrustedInstallerSID)
	user := testWindowsSID(t, "S-1-5-21-111-222-333-1001")
	acl := testWindowsACL(t, testWindowsACE{sid: system, mask: windows.GENERIC_ALL})
	for _, owner := range []*windows.SID{system, administrators, trustedInstaller} {
		descriptor := testWindowsDescriptor(t, owner, acl)
		if err := verifyExecutableDescriptor(descriptor, false, false, principals); err != nil {
			t.Fatalf("trusted owner %s rejected: %v", owner.String(), err)
		}
	}
	if err := verifyExecutableDescriptor(testWindowsDescriptor(t, user, acl), false, false, principals); err == nil {
		t.Fatal("untrusted owner was accepted")
	}
	if err := verifyExecutableDescriptor(testWindowsDescriptor(t, administrators, nil), false, false, principals); err == nil {
		t.Fatal("missing DACL was accepted")
	}
}

func TestVerifyExecutableDescriptorDACLPolicy(t *testing.T) {
	principals, err := trustedExecutablePrincipals()
	if err != nil {
		t.Fatalf("trustedExecutablePrincipals: %v", err)
	}
	system := testWindowsSID(t, "S-1-5-18")
	administrators := testWindowsSID(t, "S-1-5-32-544")
	trustedInstaller := testWindowsSID(t, executableTrustTrustedInstallerSID)
	user := testWindowsSID(t, "S-1-5-21-111-222-333-1001")
	service := testWindowsSID(t, "S-1-5-80-111-222-333-444-555")
	group := testWindowsSID(t, "S-1-5-21-111-222-333-2002")
	full := windows.ACCESS_MASK(windows.GENERIC_ALL)
	readExecute := windows.ACCESS_MASK(windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE)

	cases := []struct {
		name    string
		entries []testWindowsACE
		wantErr bool
	}{
		{
			name: "trusted admins have full control and user read execute",
			entries: []testWindowsACE{
				{sid: system, mask: full},
				{sid: administrators, mask: full},
				{sid: trustedInstaller, mask: full},
				{sid: user, mask: readExecute},
				{sid: service, mask: readExecute},
			},
		},
		{
			name: "specific user write rejected",
			entries: []testWindowsACE{
				{sid: user, mask: windows.FILE_GENERIC_WRITE},
			},
			wantErr: true,
		},
		{
			name: "specific user add subdirectory rejected in non-root ancestor",
			entries: []testWindowsACE{
				{sid: user, mask: windows.ACCESS_MASK(0x4)},
			},
			wantErr: true,
		},
		{
			name: "service SID write rejected",
			entries: []testWindowsACE{
				{sid: service, mask: full},
			},
			wantErr: true,
		},
		{
			name: "custom group delete child rejected",
			entries: []testWindowsACE{
				{sid: group, mask: windows.ACCESS_MASK(0x40)},
			},
			wantErr: true,
		},
		{
			name: "write DAC rejected",
			entries: []testWindowsACE{
				{sid: user, mask: windows.WRITE_DAC},
			},
			wantErr: true,
		},
		{
			name: "inherit only untrusted write ignored",
			entries: []testWindowsACE{
				{sid: user, mask: full, inheritance: windows.INHERIT_ONLY},
			},
		},
		{
			name: "deny ACE does not grant access",
			entries: []testWindowsACE{
				{sid: user, mask: full, mode: windows.DENY_ACCESS},
				{sid: system, mask: full},
			},
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			acl := testWindowsACL(t, testCase.entries...)
			descriptor := testWindowsDescriptor(t, administrators, acl)
			err := verifyExecutableDescriptor(descriptor, false, false, principals)
			if testCase.wantErr && err == nil {
				t.Fatal("expected DACL rejection")
			}
			if !testCase.wantErr && err != nil {
				t.Fatalf("unexpected DACL rejection: %v", err)
			}
		})
	}
}

func TestVerifyExecutableDescriptorRootCreateTolerance(t *testing.T) {
	principals, err := trustedExecutablePrincipals()
	if err != nil {
		t.Fatalf("trustedExecutablePrincipals: %v", err)
	}
	administrators := testWindowsSID(t, "S-1-5-32-544")
	authenticated := testWindowsSID(t, "S-1-5-11")
	createOnly := windows.ACCESS_MASK(0x2 | 0x4)
	acl := testWindowsACL(t, testWindowsACE{sid: authenticated, mask: createOnly})
	descriptor := testWindowsDescriptor(t, administrators, acl)
	if err := verifyExecutableDescriptor(descriptor, true, false, principals); err == nil {
		t.Fatal("untrusted create rights must fail on non-root ancestors")
	}
	if err := verifyExecutableDescriptor(descriptor, true, true, principals); err != nil {
		t.Fatalf("drive-root create-only rights rejected: %v", err)
	}
	custom := testWindowsSID(t, "S-1-5-21-111-222-333-1001")
	customCreate := testWindowsDescriptor(t, administrators, testWindowsACL(t, testWindowsACE{sid: custom, mask: createOnly}))
	if err := verifyExecutableDescriptor(customCreate, true, true, principals); err == nil {
		t.Fatal("custom principal create-only rights on drive root were accepted")
	}
	for _, mask := range []windows.ACCESS_MASK{0x40, windows.DELETE, windows.WRITE_DAC, windows.GENERIC_WRITE} {
		tampering := testWindowsDescriptor(t, administrators, testWindowsACL(t, testWindowsACE{sid: authenticated, mask: mask}))
		if err := verifyExecutableDescriptor(tampering, true, true, principals); err == nil {
			t.Fatalf("drive-root tamper mask %#x was accepted", mask)
		}
	}
}

func TestVerifyExecutableDACLRejectsUnsupportedACEType(t *testing.T) {
	principals, err := trustedExecutablePrincipals()
	if err != nil {
		t.Fatalf("trustedExecutablePrincipals: %v", err)
	}
	system := testWindowsSID(t, "S-1-5-18")
	sidBytes := unsafe.Slice((*byte)(unsafe.Pointer(system)), system.Len())
	aceSize := 8 + len(sidBytes)
	raw := make([]byte, 8+aceSize)
	raw[0] = 2 // ACL revision
	binary.LittleEndian.PutUint16(raw[2:4], uint16(len(raw)))
	binary.LittleEndian.PutUint16(raw[4:6], 1)
	ace := raw[8:]
	ace[0] = 5 // ACCESS_ALLOWED_OBJECT_ACE_TYPE
	ace[1] = 0
	binary.LittleEndian.PutUint16(ace[2:4], uint16(aceSize))
	binary.LittleEndian.PutUint32(ace[4:8], uint32(windows.GENERIC_ALL))
	copy(ace[8:], sidBytes)
	acl := (*windows.ACL)(unsafe.Pointer(&raw[0]))
	err = verifyExecutableDACL(acl, false, false, principals)
	runtime.KeepAlive(raw)
	if err == nil {
		t.Fatal("unsupported object ACE type was accepted")
	}
}

func TestExecutableAncestorDirectories(t *testing.T) {
	got := executableAncestorDirectories(`C:\Program Files\Tailscale\tailscale.exe`)
	want := []string{
		`C:\Program Files\Tailscale`,
		`C:\Program Files`,
		`C:\`,
	}
	if len(got) != len(want) {
		t.Fatalf("ancestors = %#v, want %#v", got, want)
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("ancestors = %#v, want %#v", got, want)
		}
	}
	if err := VerifyDiscoveredExecutable(`\\.\pipe\iperf3.exe`); err == nil {
		t.Fatal("device namespace path was accepted")
	}
	for _, remote := range []string{
		`\\server\share\iperf3.exe`,
		`\\server\share`,
		`//server/share/iperf3.exe`,
	} {
		if err := VerifyDiscoveredExecutable(remote); err == nil {
			t.Fatalf("remote/UNC path %q was accepted", remote)
		}
	}
	if err := VerifyDiscoveredExecutable(`C:\nonexistent-review-tool.exe`); err == nil {
		t.Fatal("expected missing path failure")
	}
}
