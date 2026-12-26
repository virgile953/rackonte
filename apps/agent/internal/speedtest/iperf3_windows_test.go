//go:build windows

package speedtest

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

const fakeIperf3WindowsOutput = "[  5]   0.00-1.00   sec  12.5 MBytes  105 Mbits/sec    0   1.00 MBytes\n"

func TestMain(m *testing.M) {
	if mode := os.Getenv("FAKE_IPERF3_HELPER"); mode != "" {
		os.Exit(runFakeIperf3Helper(mode))
	}
	os.Exit(m.Run())
}

func runFakeIperf3Helper(mode string) int {
	switch mode {
	case "output":
		_, _ = os.Stdout.WriteString(fakeIperf3WindowsOutput)
		return 0
	case "spawn-child":
		child := exec.Command(os.Args[0])
		child.Env = append(os.Environ(), "FAKE_IPERF3_HELPER=child-sleep")
		if err := child.Start(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		if path := os.Getenv("FAKE_IPERF3_CHILD_PID_FILE"); path != "" {
			_ = os.WriteFile(path, []byte(strconv.Itoa(child.Process.Pid)), 0o600)
		}
		time.Sleep(30 * time.Second)
		return 0
	case "child-sleep":
		time.Sleep(30 * time.Second)
		return 0
	default:
		return 2
	}
}

func copyTestExecutable(t *testing.T, destination string) string {
	t.Helper()
	source, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		t.Fatal(err)
	}
	input, err := os.Open(source)
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	output, err := os.OpenFile(destination, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(output, input); err != nil {
		_ = output.Close()
		t.Fatal(err)
	}
	if err := output.Close(); err != nil {
		t.Fatal(err)
	}
	return destination
}

func TestResolveIperf3BinaryWindowsDiscovery(t *testing.T) {
	previousVerify := verifyDiscoveredExecutable
	t.Cleanup(func() { verifyDiscoveredExecutable = previousVerify })
	verifyDiscoveredExecutable = func(string) error { return nil }

	previousPath := windowsIperf3PathEnv
	previousTrusted := windowsIperf3TrustedDirs
	defer func() {
		windowsIperf3PathEnv = previousPath
		windowsIperf3TrustedDirs = previousTrusted
	}()
	emptyPath := func() string { return "" }
	emptyTrusted := func() []string { return nil }

	base := t.TempDir()
	explicitDir := filepath.Join(base, "dir with space", "ipërf")
	explicitExe := filepath.Join(explicitDir, "ipërf3.exe")
	if err := os.MkdirAll(explicitDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(explicitExe, []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	resolved, failure := resolveIperf3Binary(` "` + explicitExe + `" `)
	if failure != nil {
		t.Fatalf("explicit resolution failed: %v", failure)
	}
	if resolved != explicitExe {
		t.Fatalf("resolved = %q, want %q", resolved, explicitExe)
	}

	windowsIperf3PathEnv = emptyPath
	windowsIperf3TrustedDirs = emptyTrusted
	_, failure = resolveIperf3Binary(filepath.Join(base, "missing", "iperf3.exe"))
	if failure == nil || failure.Code != CodeIperf3NotInstalled {
		t.Fatalf("missing explicit failure = %+v", failure)
	}
	if !strings.Contains(strings.ToLower(failure.Detail), "administrator") || strings.Contains(strings.ToLower(failure.Detail), "apt") {
		t.Fatalf("missing explicit detail = %q", failure.Detail)
	}
	if _, failure = resolveIperf3Binary(`\\server\share\iperf3.exe`); failure == nil || failure.Code != CodeIperf3NotInstalled {
		t.Fatalf("UNC explicit path failure = %+v", failure)
	}

	pathDir := filepath.Join(base, "bin with space")
	if err := os.MkdirAll(pathDir, 0o755); err != nil {
		t.Fatal(err)
	}
	pathExe := filepath.Join(pathDir, "iperf3.exe")
	if err := os.WriteFile(pathExe, []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	windowsIperf3PathEnv = func() string { return `.\relative;` + `"` + pathDir + `"` }
	resolved, failure = resolveIperf3Binary("")
	if failure != nil {
		t.Fatalf("PATH resolution failed: %v", failure)
	}
	if resolved != pathExe {
		t.Fatalf("PATH resolved = %q, want %q", resolved, pathExe)
	}

	trustedDir := filepath.Join(base, "Program Files", "iperf3")
	if err := os.MkdirAll(trustedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	trustedExe := filepath.Join(trustedDir, "iperf3.exe")
	if err := os.WriteFile(trustedExe, []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	windowsIperf3PathEnv = emptyPath
	windowsIperf3TrustedDirs = func() []string { return []string{"relative", trustedDir} }
	resolved, failure = resolveIperf3Binary("")
	if failure != nil {
		t.Fatalf("trusted dir resolution failed: %v", failure)
	}
	if resolved != trustedExe {
		t.Fatalf("trusted resolved = %q, want %q", resolved, trustedExe)
	}

	// Auto discovery must never resolve iperf3.exe from the current directory.
	currentDir := filepath.Join(base, "current")
	if err := os.MkdirAll(currentDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(currentDir, "iperf3.exe"), []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Chdir(currentDir)
	windowsIperf3PathEnv = emptyPath
	windowsIperf3TrustedDirs = emptyTrusted
	if _, failure = resolveIperf3Binary(""); failure == nil || failure.Code != CodeIperf3NotInstalled {
		t.Fatalf("current directory must not be searched: %+v", failure)
	}
}

func TestDefaultWindowsIperf3TrustedDirsExcludeUserWritableProgramData(t *testing.T) {
	for _, dir := range defaultWindowsIperf3TrustedDirs() {
		lower := strings.ToLower(dir)
		if strings.Contains(lower, `\programdata\`) || strings.Contains(lower, "chocolatey") {
			t.Fatalf("untrusted ProgramData iperf3 directory advertised: %q", dir)
		}
	}
}

func TestIperf3WindowsConsoleFlags(t *testing.T) {
	command := exec.Command("iperf3.exe")
	prepareIperf3Command(command)
	if command.SysProcAttr == nil {
		t.Fatal("missing SysProcAttr")
	}
	if !command.SysProcAttr.HideWindow {
		t.Fatal("HideWindow not set")
	}
	if command.SysProcAttr.CreationFlags&windows.CREATE_NO_WINDOW == 0 {
		t.Fatalf("CREATE_NO_WINDOW missing: %#x", command.SysProcAttr.CreationFlags)
	}
	if command.SysProcAttr.CreationFlags&windows.CREATE_NEW_PROCESS_GROUP == 0 {
		t.Fatalf("CREATE_NEW_PROCESS_GROUP missing: %#x", command.SysProcAttr.CreationFlags)
	}
}

func TestRunIperf3WindowsFakeExecutableWithSpacesAndUnicode(t *testing.T) {
	binary := copyTestExecutable(t, filepath.Join(t.TempDir(), "dir with space", "ipërf3.exe"))
	t.Setenv("FAKE_IPERF3_HELPER", "output")
	port := tcpTestPort(t)
	result := RunIperf3(context.Background(), Iperf3Options{
		Host:          "127.0.0.1",
		Port:          port,
		Duration:      time.Second,
		LatencyProbes: 3,
		Binary:        binary,
	}, nil)
	if result.Status != StatusComplete {
		t.Fatalf("status = %s (%s)", result.Status, result.Error)
	}
	if result.DownloadMbps == nil || *result.DownloadMbps != 105 {
		t.Fatalf("download = %v", result.DownloadMbps)
	}
	if result.UploadMbps == nil || *result.UploadMbps != 105 {
		t.Fatalf("upload = %v", result.UploadMbps)
	}
}

func windowsProcessAlive(pid uint32) bool {
	if pid == 0 {
		return false
	}
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(handle)
	event, err := windows.WaitForSingleObject(handle, 0)
	if err != nil {
		return false
	}
	const waitTimeout = 0x00000102
	return event == waitTimeout
}

func TestRunIperf3WindowsCancellationKillsJobTree(t *testing.T) {
	binary := copyTestExecutable(t, filepath.Join(t.TempDir(), "ipërf3.exe"))
	pidPath := filepath.Join(t.TempDir(), "child.pid")
	t.Setenv("FAKE_IPERF3_HELPER", "spawn-child")
	t.Setenv("FAKE_IPERF3_CHILD_PID_FILE", pidPath)
	port := tcpTestPort(t)
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	go func() {
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if data, err := os.ReadFile(pidPath); err == nil && strings.TrimSpace(string(data)) != "" {
				cancel(ErrCanceled)
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		cancel(ErrTimeout)
	}()
	started := time.Now()
	result := RunIperf3(ctx, Iperf3Options{
		Host:          "127.0.0.1",
		Port:          port,
		Duration:      5 * time.Second,
		LatencyProbes: 3,
		Binary:        binary,
	}, nil)
	if result.Status != StatusCanceled {
		t.Fatalf("status = %s (%s)", result.Status, result.Error)
	}
	if elapsed := time.Since(started); elapsed > 8*time.Second {
		t.Fatalf("cancellation took too long: %s", elapsed)
	}
	data, err := os.ReadFile(pidPath)
	if err != nil {
		t.Fatalf("child pid was not recorded: %v", err)
	}
	childPID, err := strconv.ParseUint(strings.TrimSpace(string(data)), 10, 32)
	if err != nil || childPID == 0 {
		t.Fatalf("child pid = %q (%v)", data, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for windowsProcessAlive(uint32(childPID)) {
		if time.Now().After(deadline) {
			t.Fatalf("child process %d survived job termination", childPID)
		}
		time.Sleep(25 * time.Millisecond)
	}
}
