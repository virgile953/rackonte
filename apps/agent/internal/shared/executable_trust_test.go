package shared

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestExecutableTamperMask(t *testing.T) {
	safe := uint32(0x1200a9) // FILE_GENERIC_READ | FILE_GENERIC_EXECUTE
	if accessMaskAllowsExecutableTampering(safe) {
		t.Fatal("read/execute mask must be accepted")
	}
	for _, mask := range []uint32{
		0x00000002, // write data / add file
		0x00000004, // append / add subdirectory
		0x00000010, // write EA
		0x00000040, // delete child
		0x00000100, // write attributes
		0x00010000, // delete
		0x00040000, // write DAC
		0x00080000, // write owner
		0x02000000, // maximum allowed
		0x10000000, // generic all
		0x40000000, // generic write
		0x1f01ff,   // full control
	} {
		if !accessMaskAllowsExecutableTampering(mask) {
			t.Fatalf("mask %#x must be rejected", mask)
		}
	}
}

func TestIsRemoteExecutablePath(t *testing.T) {
	for _, path := range []string{
		`\\server\share\iperf3.exe`,
		`\\.\pipe\iperf3.exe`,
		`\\?\C:\Program Files\iperf3\iperf3.exe`,
		`//server/share/iperf3.exe`,
	} {
		if !IsRemoteExecutablePath(path) {
			t.Fatalf("%q must be rejected as remote/device path", path)
		}
	}
	for _, path := range []string{
		`C:\Program Files\iperf3\iperf3.exe`,
		`/usr/local/bin/iperf3`,
		`relative\iperf3.exe`,
	} {
		if IsRemoteExecutablePath(path) {
			t.Fatalf("%q must not be classified as remote/device path", path)
		}
	}
}

func TestExecutableRootTamperMask(t *testing.T) {
	if accessMaskAllowsRootTampering(executableRootCreateMask) {
		t.Fatal("create-only rights must be tolerated on a drive root")
	}
	for _, mask := range []uint32{
		0x00000040, // delete child
		0x00010000, // delete
		0x00040000, // write DAC
		0x00080000, // write owner
		0x40000000, // generic write
		0x10000000, // generic all
	} {
		if !accessMaskAllowsRootTampering(mask) {
			t.Fatalf("root tamper mask %#x must be rejected", mask)
		}
	}
}

func TestVerifyDiscoveredExecutableRegularFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows ACL owner/DACL behavior is covered by executable_trust_windows_test.go")
	}
	path := filepath.Join(t.TempDir(), "tool.exe")
	if err := os.WriteFile(path, []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := VerifyDiscoveredExecutable(path); err != nil {
		t.Fatalf("VerifyDiscoveredExecutable: %v", err)
	}
}
