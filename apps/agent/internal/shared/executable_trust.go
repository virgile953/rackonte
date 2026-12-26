package shared

import "strings"

// executableTamperMask covers access rights that would let an untrusted local
// principal modify, replace, delete or take ownership of a discovered tool.
const executableTamperMask uint32 = 0x00000002 | // FILE_WRITE_DATA
	0x00000004 | // FILE_APPEND_DATA
	0x00000010 | // FILE_WRITE_EA
	0x00000040 | // FILE_DELETE_CHILD
	0x00000100 | // FILE_WRITE_ATTRIBUTES
	0x00010000 | // DELETE
	0x00040000 | // WRITE_DAC
	0x00080000 | // WRITE_OWNER
	0x02000000 | // MAXIMUM_ALLOWED
	0x10000000 | // GENERIC_ALL
	0x40000000 // GENERIC_WRITE

func accessMaskAllowsExecutableTampering(mask uint32) bool {
	return mask&executableTamperMask != 0
}

const (
	// Default Windows volume roots grant authenticated users the ability to
	// create new top-level folders/files (FILE_ADD_FILE/FILE_ADD_SUBDIRECTORY).
	// That cannot replace an existing protected system directory such as
	// Program Files, so only those create-only bits are tolerated on a drive
	// root while destructive/ownership/ACL-changing rights stay forbidden.
	executableRootCreateMask uint32 = 0x00000002 | 0x00000004
)

func accessMaskAllowsRootTampering(mask uint32) bool {
	return mask&(executableTamperMask&^executableRootCreateMask) != 0
}

// IsRemoteExecutablePath reports whether path uses a Windows UNC share,
// device namespace or forward-slash UNC form that must never be trusted for
// executable discovery.
func IsRemoteExecutablePath(path string) bool {
	trimmed := strings.TrimSpace(path)
	return strings.HasPrefix(trimmed, `\\`) || strings.HasPrefix(trimmed, "//")
}
