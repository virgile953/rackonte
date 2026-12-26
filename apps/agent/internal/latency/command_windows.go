//go:build windows

package latency

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func defaultLookPath() func(string) (string, error) {
	return findWindowsExecutable
}

func findWindowsExecutable(name string) (string, error) {
	name = strings.TrimSpace(name)
	name = strings.Trim(name, `"`)
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errors.New("empty executable name")
	}
	if strings.ContainsAny(name, `\/:`) {
		if info, err := os.Stat(name); err == nil && info.Mode().IsRegular() {
			if abs, absErr := filepath.Abs(name); absErr == nil {
				return abs, nil
			}
			return name, nil
		}
		return "", exec.ErrNotFound
	}
	names := []string{name}
	if filepath.Ext(name) == "" {
		names = []string{name + ".exe", name}
	}
	dirs := executableSearchDirs(os.Getenv("PATH"), ";")
	if found := findExecutableInTrustedDirs(dirs, names); found != "" {
		return found, nil
	}
	return "", exec.ErrNotFound
}

func prepareWindowsConsoleCommand(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW | windows.CREATE_NEW_PROCESS_GROUP,
	}
}

func runPlatformCommand(ctx context.Context, path string, args ...string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	command := exec.Command(path, args...) // #nosec G204 -- fixed arguments and trusted resolved executable.
	prepareWindowsConsoleCommand(command)
	var output bytes.Buffer
	command.Stdout = &output
	command.Stderr = &output

	job, err := createWindowsJob()
	if err != nil {
		return nil, fmt.Errorf("could not create process job object: %w", err)
	}
	if err := command.Start(); err != nil {
		_ = windows.CloseHandle(job)
		return nil, err
	}
	if attachErr := attachProcessToJob(job, command.Process); attachErr != nil {
		// Fail closed: never leave a child process tree running outside a job.
		_ = windows.TerminateJobObject(job, 1)
		killWindowsProcessTree(uint32(command.Process.Pid))
		_ = command.Process.Kill()
		_ = windows.CloseHandle(job)
		_ = command.Wait()
		return nil, fmt.Errorf("could not attach process to job object: %w", attachErr)
	}

	waitCh := make(chan error, 1)
	go func() {
		waitCh <- command.Wait()
	}()
	select {
	case waitErr := <-waitCh:
		_ = windows.CloseHandle(job)
		return output.Bytes(), waitErr
	case <-ctx.Done():
		_ = windows.TerminateJobObject(job, 1)
		<-waitCh
		_ = windows.CloseHandle(job)
		return output.Bytes(), ctx.Err()
	}
}

func createWindowsJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)),
		uint32(unsafe.Sizeof(limits)),
	); err != nil {
		_ = windows.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

func attachProcessToJob(job windows.Handle, process *os.Process) error {
	var assignErr error
	if err := process.WithHandle(func(handle uintptr) {
		assignErr = windows.AssignProcessToJobObject(job, windows.Handle(handle))
	}); err != nil {
		return err
	}
	return assignErr
}

// killWindowsProcessTree terminates any descendant processes before the root
// process. It is a best-effort fallback used only when job assignment fails.
func killWindowsProcessTree(pid uint32) {
	if pid == 0 {
		return
	}
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		terminatePID(pid)
		return
	}
	defer windows.CloseHandle(snapshot)
	children := make(map[uint32][]uint32)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snapshot, &entry); err == nil {
		for {
			if entry.ParentProcessID != 0 && entry.ProcessID != entry.ParentProcessID {
				children[entry.ParentProcessID] = append(children[entry.ParentProcessID], entry.ProcessID)
			}
			if err := windows.Process32Next(snapshot, &entry); err != nil {
				break
			}
		}
	}
	visited := map[uint32]bool{pid: true}
	order := make([]uint32, 0, 4)
	var walk func(uint32)
	walk = func(current uint32) {
		for _, child := range children[current] {
			if visited[child] {
				continue
			}
			visited[child] = true
			walk(child)
			order = append(order, child)
		}
	}
	walk(pid)
	order = append(order, pid)
	for _, target := range order {
		terminatePID(target)
	}
}

func terminatePID(pid uint32) {
	if pid == 0 || pid == 4 {
		return
	}
	handle, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return
	}
	_ = windows.TerminateProcess(handle, 1)
	_ = windows.CloseHandle(handle)
}
