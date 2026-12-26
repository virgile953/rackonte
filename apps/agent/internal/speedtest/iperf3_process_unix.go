//go:build !windows

package speedtest

import (
	"os/exec"
	"syscall"
)

// processTree owns the OS-level handle used to terminate the whole child
// process group. On Unix the child is started in its own process group and
// killed with kill(-pid, SIGKILL), preserving the historical Linux behavior.
type processTree struct {
	pid int
}

func prepareIperf3Command(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func startProcessTree(command *exec.Cmd) (*processTree, error) {
	if err := command.Start(); err != nil {
		return nil, err
	}
	return &processTree{pid: command.Process.Pid}, nil
}

func (tree *processTree) kill() {
	if tree == nil || tree.pid <= 0 {
		return
	}
	_ = syscall.Kill(-tree.pid, syscall.SIGKILL)
}

func (tree *processTree) close() {}
