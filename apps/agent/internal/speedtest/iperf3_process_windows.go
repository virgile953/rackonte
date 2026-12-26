//go:build windows

package speedtest

import (
	"fmt"
	"os/exec"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// processTree owns a Windows Job Object configured with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so the iperf3 process and any children it
// spawns cannot survive cancellation, timeout, traffic caps or agent exit.
type processTree struct {
	mu     sync.Mutex
	job    windows.Handle
	pid    uint32
	closed bool
}

func prepareIperf3Command(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW | windows.CREATE_NEW_PROCESS_GROUP,
	}
}

func startProcessTree(command *exec.Cmd) (*processTree, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("iperf3 job object creation failed: %w", err)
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
		return nil, fmt.Errorf("iperf3 job object configuration failed: %w", err)
	}
	if command.SysProcAttr == nil {
		prepareIperf3Command(command)
	}
	command.SysProcAttr.CreationFlags |= windows.CREATE_SUSPENDED
	if err := command.Start(); err != nil {
		_ = windows.CloseHandle(job)
		return nil, err
	}
	pid := uint32(command.Process.Pid)
	failClosed := func(cause error) (*processTree, error) {
		// The process is still suspended, so no child could have been spawned
		// before job assignment or resume failed.
		_ = windows.TerminateJobObject(job, 1)
		killWindowsProcessTree(pid)
		_ = command.Process.Kill()
		_ = windows.CloseHandle(job)
		_ = command.Wait()
		return nil, cause
	}
	var assignErr error
	handleErr := command.Process.WithHandle(func(handle uintptr) {
		assignErr = windows.AssignProcessToJobObject(job, windows.Handle(handle))
	})
	if handleErr != nil {
		return failClosed(fmt.Errorf("iperf3 process handle unavailable for job assignment: %w", handleErr))
	}
	if assignErr != nil {
		return failClosed(fmt.Errorf("iperf3 could not be assigned to a job object: %w", assignErr))
	}
	if resumeErr := resumeWindowsPrimaryThread(pid); resumeErr != nil {
		return failClosed(fmt.Errorf("iperf3 could not be resumed after job assignment: %w", resumeErr))
	}
	return &processTree{job: job, pid: pid}, nil
}

// resumeWindowsPrimaryThread resumes the initial thread of a process started
// with CREATE_SUSPENDED after the process has been assigned to its Job Object.
func resumeWindowsPrimaryThread(pid uint32) error {
	if pid == 0 {
		return fmt.Errorf("invalid process id")
	}
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return fmt.Errorf("enumerate threads: %w", err)
	}
	defer windows.CloseHandle(snapshot)
	var entry windows.ThreadEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Thread32First(snapshot, &entry); err != nil {
		return fmt.Errorf("enumerate threads: %w", err)
	}
	for {
		if entry.OwnerProcessID == pid {
			thread, openErr := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, entry.ThreadID)
			if openErr != nil {
				return fmt.Errorf("open primary thread: %w", openErr)
			}
			_, resumeErr := windows.ResumeThread(thread)
			_ = windows.CloseHandle(thread)
			if resumeErr != nil {
				return fmt.Errorf("resume primary thread: %w", resumeErr)
			}
			return nil
		}
		if err := windows.Thread32Next(snapshot, &entry); err != nil {
			break
		}
	}
	return fmt.Errorf("primary thread for process %d was not found", pid)
}

func (tree *processTree) kill() {
	if tree == nil {
		return
	}
	tree.mu.Lock()
	defer tree.mu.Unlock()
	if tree.closed || tree.job == 0 {
		return
	}
	if err := windows.TerminateJobObject(tree.job, 1); err != nil && tree.pid != 0 {
		killWindowsProcessTree(tree.pid)
	}
}

func (tree *processTree) close() {
	if tree == nil {
		return
	}
	tree.mu.Lock()
	defer tree.mu.Unlock()
	if tree.closed {
		return
	}
	tree.closed = true
	if tree.job != 0 {
		// KILL_ON_JOB_CLOSE guarantees any remaining descendant is terminated
		// when the last job handle is closed.
		_ = windows.CloseHandle(tree.job)
		tree.job = 0
	}
}

// killWindowsProcessTree terminates descendants of pid before the root
// process. It is a best-effort fallback used only if job assignment or job
// termination fails.
func killWindowsProcessTree(pid uint32) {
	if pid == 0 {
		return
	}
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		terminateWindowsPID(pid)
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
		terminateWindowsPID(target)
	}
}

func terminateWindowsPID(pid uint32) {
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
