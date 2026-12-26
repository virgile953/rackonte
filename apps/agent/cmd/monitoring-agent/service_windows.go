//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/updater"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/eventlog"
	"golang.org/x/sys/windows/svc/mgr"
)

const serviceWaitTimeout = 30 * time.Second

// uninstallWaitParentEnv is set on the detached temporary uninstall helper.
// The helper waits for the original installed process to exit before deleting
// the installed executable, because Windows keeps a running image locked.
const uninstallWaitParentEnv = "RACKONTE_UNINSTALL_WAIT_PARENT_PID"

func isElevatedAdmin() bool {
	adminSID, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return false
	}
	member, err := windows.GetCurrentProcessToken().IsMember(adminSID)
	return err == nil && member
}

func requireAdmin(action string) error {
	if !isElevatedAdmin() {
		return fmt.Errorf("service %s requires an elevated administrator PowerShell or command prompt", action)
	}
	return nil
}

func buildServiceCommandLine(executable string, args []string) string {
	parts := []string{windows.EscapeArg(executable)}
	for _, arg := range args {
		parts = append(parts, windows.EscapeArg(arg))
	}
	return strings.Join(parts, " ")
}

func serviceMode() (*mgr.Mgr, error) {
	manager, err := mgr.Connect()
	if err != nil {
		return nil, fmt.Errorf("connect to Windows service manager: %w", err)
	}
	return manager, nil
}

func registerEventLogSource() error {
	err := eventlog.InstallAsEventCreate(platform.EventLogSource, eventlog.Info|eventlog.Warning|eventlog.Error)
	if err == nil {
		return nil
	}
	if log, openErr := eventlog.Open(platform.EventLogSource); openErr == nil {
		_ = log.Close()
		return nil
	}
	return err
}

func applyServiceRecovery(service *mgr.Service) error {
	actions := []mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: 5 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 15 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 60 * time.Second},
	}
	if err := service.SetRecoveryActions(actions, 86400); err != nil {
		return err
	}
	// Restart on failures/non-zero exits, but never on a clean service stop
	// (intentional stop/update/uninstall returns exit code 0).
	if err := service.SetRecoveryActionsOnNonCrashFailures(true); err != nil {
		return err
	}
	return nil
}

type windowsServiceSpec struct {
	Name        string
	DisplayName string
	Description string
	Executable  string
	Args        []string
	Account     string
	SidType     uint32
}

func installOrUpdateWindowsService(manager *mgr.Mgr, spec windowsServiceSpec) (string, error) {
	command := buildServiceCommandLine(spec.Executable, spec.Args)
	desiredAccount := spec.Account
	desiredSidType := spec.SidType
	if desiredAccount == "" {
		desiredAccount = platform.HelperServiceAccountName
	}
	describeAccount := func(account string) string {
		if account == "" || strings.EqualFold(account, "LocalSystem") {
			return platform.HelperServiceAccountName
		}
		return account
	}
	existing, err := manager.OpenService(spec.Name)
	if err == nil {
		defer existing.Close()
		current, configErr := existing.Config()
		if configErr != nil {
			return "", fmt.Errorf("read existing service %s: %w", spec.Name, configErr)
		}
		cfg := mgr.Config{
			ServiceType:      windows.SERVICE_WIN32_OWN_PROCESS,
			StartType:        mgr.StartAutomatic,
			ErrorControl:     windows.SERVICE_ERROR_NORMAL,
			BinaryPathName:   command,
			LoadOrderGroup:   current.LoadOrderGroup,
			Dependencies:     current.Dependencies,
			ServiceStartName: desiredAccount,
			DisplayName:      spec.DisplayName,
			Description:      spec.Description,
			SidType:          desiredSidType,
		}
		if err := existing.UpdateConfig(cfg); err == nil {
			if recoveryErr := applyServiceRecovery(existing); recoveryErr != nil {
				return "", fmt.Errorf("configure recovery for %s: %w", spec.Name, recoveryErr)
			}
			return describeAccount(desiredAccount), nil
		}
		if desiredAccount != platform.HelperServiceAccountName && unsupportedVirtualAccountError(err) {
			// Virtual service account is unsupported on this host; fall back
			// to LocalSystem with an explicit report. Transient errors fail
			// closed instead of silently weakening the service account.
			fallbackCfg := cfg
			fallbackCfg.ServiceStartName = platform.HelperServiceAccountName
			fallbackCfg.SidType = windows.SERVICE_SID_TYPE_NONE
			if fallbackErr := existing.UpdateConfig(fallbackCfg); fallbackErr != nil {
				return "", fmt.Errorf("configure service %s: %w", spec.Name, fallbackErr)
			}
			if recoveryErr := applyServiceRecovery(existing); recoveryErr != nil {
				return "", fmt.Errorf("configure recovery for %s: %w", spec.Name, recoveryErr)
			}
			return platform.HelperServiceAccountName + fmt.Sprintf(" (fallback; virtual account failed: %v)", err), nil
		}
		return "", fmt.Errorf("configure service %s: %w", spec.Name, err)
	}
	if !errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return "", fmt.Errorf("open service %s: %w", spec.Name, err)
	}
	cfg := mgr.Config{
		ServiceType:      windows.SERVICE_WIN32_OWN_PROCESS,
		StartType:        mgr.StartAutomatic,
		ErrorControl:     windows.SERVICE_ERROR_NORMAL,
		DisplayName:      spec.DisplayName,
		Description:      spec.Description,
		ServiceStartName: desiredAccount,
		SidType:          desiredSidType,
	}
	service, createErr := manager.CreateService(spec.Name, spec.Executable, cfg, spec.Args...)
	if createErr != nil && desiredAccount != platform.HelperServiceAccountName && unsupportedVirtualAccountError(createErr) {
		fallbackCfg := cfg
		fallbackCfg.ServiceStartName = platform.HelperServiceAccountName
		fallbackCfg.SidType = windows.SERVICE_SID_TYPE_NONE
		fallbackService, fallbackErr := manager.CreateService(spec.Name, spec.Executable, fallbackCfg, spec.Args...)
		if fallbackErr != nil {
			return "", fmt.Errorf("create service %s: %v (LocalSystem fallback also failed: %w)", spec.Name, createErr, fallbackErr)
		}
		service = fallbackService
		if recoveryErr := applyServiceRecovery(service); recoveryErr != nil {
			_ = service.Delete()
			_ = service.Close()
			return "", fmt.Errorf("configure recovery for %s: %w", spec.Name, recoveryErr)
		}
		_ = service.Close()
		return platform.HelperServiceAccountName + fmt.Sprintf(" (fallback; virtual account failed: %v)", createErr), nil
	}
	if createErr != nil {
		return "", fmt.Errorf("create service %s: %w", spec.Name, createErr)
	}
	defer service.Close()
	if recoveryErr := applyServiceRecovery(service); recoveryErr != nil {
		_ = service.Delete()
		return "", fmt.Errorf("configure recovery for %s: %w", spec.Name, recoveryErr)
	}
	return describeAccount(desiredAccount), nil
}

func ensureProtectedDirectory(path string) error {
	if strings.TrimSpace(path) == "" {
		return fmt.Errorf("directory path is empty")
	}
	return platform.SecureMkdirAll(filepath.Clean(path), 0o700)
}

// unsupportedVirtualAccountError reports whether SCM rejected the virtual
// service account itself (for example on an older or restricted host), as
// opposed to a transient failure that must not silently fall back to
// LocalSystem.
func unsupportedVirtualAccountError(err error) bool {
	for _, code := range []syscall.Errno{1332, 1057, 123, 2202} {
		if errors.Is(err, code) {
			return true
		}
	}
	return false
}

func serviceInstall(configPath string, out io.Writer) int {
	if err := requireAdmin("install"); err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	if !filepath.IsAbs(configPath) {
		fmt.Fprintln(os.Stderr, "Rackonte Agent: configuration path must be absolute")
		return 1
	}
	executable, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: determine executable path: %v\n", err)
		return 1
	}
	if resolved, resolveErr := filepath.EvalSymlinks(executable); resolveErr == nil {
		executable = resolved
	}
	executable = filepath.Clean(executable)
	installBinary := platform.InstallBinaryPath()
	if !strings.EqualFold(executable, installBinary) {
		payload, readErr := os.ReadFile(executable)
		if readErr != nil {
			fmt.Fprintf(os.Stderr, "Rackonte Agent: read current executable: %v\n", readErr)
			return 1
		}
		if writeErr := platform.SecureWriteFileAtomic(installBinary, payload, 0o755); writeErr != nil {
			fmt.Fprintf(os.Stderr, "Rackonte Agent: install executable: %v\n", writeErr)
			return 1
		}
	} else if mkdirErr := ensureProtectedDirectory(filepath.Dir(installBinary)); mkdirErr != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: prepare install directory: %v\n", mkdirErr)
		return 1
	}
	defaultDataDir := filepath.Clean(platform.DefaultDataDir())
	standardDirectories := []string{
		defaultDataDir,
		platform.LogDir(),
		platform.StateDir(),
		platform.UpdateDir(),
	}
	for _, directory := range standardDirectories {
		if err := ensureProtectedDirectory(directory); err != nil {
			fmt.Fprintf(os.Stderr, "Rackonte Agent: prepare protected directory %s: %v\n", directory, err)
			return 1
		}
	}
	configDirectory := filepath.Clean(filepath.Dir(configPath))
	configDirectoryManaged := false
	if platform.IsWithin(defaultDataDir, configDirectory) {
		if err := ensureProtectedDirectory(configDirectory); err != nil {
			fmt.Fprintf(os.Stderr, "Rackonte Agent: prepare protected directory %s: %v\n", configDirectory, err)
			return 1
		}
		configDirectoryManaged = true
	} else {
		info, statErr := os.Stat(configDirectory)
		switch {
		case errors.Is(statErr, os.ErrNotExist):
			if err := ensureProtectedDirectory(configDirectory); err != nil {
				fmt.Fprintf(os.Stderr, "Rackonte Agent: prepare protected directory %s: %v\n", configDirectory, err)
				return 1
			}
			configDirectoryManaged = true
		case statErr != nil:
			fmt.Fprintf(os.Stderr, "Rackonte Agent: inspect configuration directory %s: %v\n", configDirectory, statErr)
			return 1
		default:
			if !info.IsDir() {
				fmt.Fprintf(os.Stderr, "Rackonte Agent: configuration directory %s is not a directory\n", configDirectory)
				return 1
			}
			if err := platform.RejectReparsePoints(configDirectory); err != nil {
				fmt.Fprintf(os.Stderr, "Rackonte Agent: configuration directory %s is unsafe: %v\n", configDirectory, err)
				return 1
			}
			// Existing custom directories (for example a directory managed by
			// an operator) are never re-ACLed implicitly; only the config file
			// itself receives the protected ACL when it exists.
		}
	}
	manager, err := serviceMode()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	defer manager.Disconnect()
	agentAccount, err := installOrUpdateWindowsService(manager, windowsServiceSpec{
		Name:        platform.ServiceName,
		DisplayName: platform.ServiceDisplayName,
		Description: platform.ServiceDescription,
		Executable:  installBinary,
		Args:        []string{"--config", configPath, "run"},
		Account:     platform.ServiceAccountName,
		SidType:     windows.SERVICE_SID_TYPE_UNRESTRICTED,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	// The service now exists so NT SERVICE\RackonteAgent resolves. Define the
	// virtual account SID via the protected data/config/log/state ACLs; install
	// paths receive read/execute only because the LocalSystem helper owns
	// executable replacement.
	aclPaths := []string{platform.InstallDir(), installBinary}
	aclPaths = append(aclPaths, standardDirectories...)
	if configDirectoryManaged {
		aclPaths = append(aclPaths, configDirectory)
	}
	if _, statErr := os.Stat(configPath); statErr == nil {
		aclPaths = append(aclPaths, configPath)
	}
	if err := platform.GrantServiceAccountAccess(aclPaths...); err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: grant service account ACLs: %v\n", err)
		return 1
	}
	helperAccount, err := installOrUpdateWindowsService(manager, windowsServiceSpec{
		Name:        platform.HelperServiceName,
		DisplayName: platform.HelperServiceDisplayName,
		Description: platform.HelperServiceDescription,
		Executable:  installBinary,
		Args:        []string{"--config", configPath, "updater"},
		Account:     platform.HelperServiceAccountName,
		SidType:     windows.SERVICE_SID_TYPE_NONE,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	if err := registerEventLogSource(); err != nil {
		fmt.Fprintf(out, "warning: could not register Windows event log source %s: %v\n", platform.EventLogSource, err)
	}
	fmt.Fprintf(out, "service %s installed (%s)\n", platform.ServiceName, platform.ServiceDisplayName)
	fmt.Fprintf(out, "service account: %s\n", agentAccount)
	fmt.Fprintf(out, "helper service %s installed (account: %s)\n", platform.HelperServiceName, helperAccount)
	fmt.Fprintf(out, "executable: %s\n", installBinary)
	fmt.Fprintf(out, "config: %s\n", configPath)
	if strings.Contains(agentAccount, "fallback") {
		fmt.Fprintf(out, "warning: virtual service account could not be registered; using LocalSystem fallback\n")
	}
	return 0
}

func queryServiceState(service *mgr.Service) (svc.State, error) {
	status, err := service.Query()
	if err != nil {
		return 0, err
	}
	return svc.State(status.State), nil
}

func waitForServiceState(service *mgr.Service, want svc.State, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		state, err := queryServiceState(service)
		if err != nil {
			return err
		}
		if state == want {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("service %s did not reach %s (currently %s)", service.Name, platformServiceState(want), platformServiceState(state))
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func platformServiceState(state svc.State) string {
	switch state {
	case svc.Stopped:
		return "stopped"
	case svc.StartPending:
		return "start-pending"
	case svc.StopPending:
		return "stop-pending"
	case svc.Running:
		return "running"
	case svc.ContinuePending:
		return "continue-pending"
	case svc.PausePending:
		return "pause-pending"
	case svc.Paused:
		return "paused"
	default:
		return fmt.Sprintf("unknown(%d)", state)
	}
}

func startWindowsService(manager *mgr.Mgr, name string) error {
	service, err := manager.OpenService(name)
	if err != nil {
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return fmt.Errorf("service %s is not installed", name)
		}
		return fmt.Errorf("open service %s: %w", name, err)
	}
	defer service.Close()
	state, err := queryServiceState(service)
	if err != nil {
		return err
	}
	if state == svc.Running {
		return nil
	}
	if state == svc.StartPending {
		return waitForServiceState(service, svc.Running, serviceWaitTimeout)
	}
	if err := service.Start(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_ALREADY_RUNNING) {
		return fmt.Errorf("start service %s: %w", name, err)
	}
	return waitForServiceState(service, svc.Running, serviceWaitTimeout)
}

func stopWindowsService(manager *mgr.Mgr, name string) error {
	service, err := manager.OpenService(name)
	if err != nil {
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return nil
		}
		return fmt.Errorf("open service %s: %w", name, err)
	}
	defer service.Close()
	state, err := queryServiceState(service)
	if err != nil {
		return err
	}
	if state == svc.Stopped {
		return nil
	}
	if state == svc.StopPending {
		return waitForServiceState(service, svc.Stopped, serviceWaitTimeout)
	}
	if _, err := service.Control(svc.Stop); err != nil &&
		!errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) &&
		!errors.Is(err, windows.ERROR_SERVICE_CANNOT_ACCEPT_CTRL) {
		return fmt.Errorf("stop service %s: %w", name, err)
	}
	return waitForServiceState(service, svc.Stopped, serviceWaitTimeout)
}

func serviceStart(out io.Writer) int {
	if err := requireAdmin("start"); err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	manager, err := serviceMode()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	defer manager.Disconnect()
	if err := startWindowsService(manager, platform.HelperServiceName); err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: helper: %v\n", err)
		return 1
	}
	if err := startWindowsService(manager, platform.ServiceName); err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	fmt.Fprintf(out, "%s: running\n%s: running\n", platform.HelperServiceName, platform.ServiceName)
	return 0
}

func serviceStop(out io.Writer) int {
	if err := requireAdmin("stop"); err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	manager, err := serviceMode()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	defer manager.Disconnect()
	var errs []error
	if err := stopWindowsService(manager, platform.ServiceName); err != nil {
		errs = append(errs, err)
	}
	if err := stopWindowsService(manager, platform.HelperServiceName); err != nil {
		errs = append(errs, err)
	}
	if len(errs) > 0 {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", errors.Join(errs...))
		return 1
	}
	fmt.Fprintf(out, "%s: stopped\n%s: stopped\n", platform.ServiceName, platform.HelperServiceName)
	return 0
}

func serviceStatus(out io.Writer) int {
	agentStatus, err := platform.QueryService(platform.ServiceName)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	helperStatus, _ := platform.QueryService(platform.HelperServiceName)
	print := func(label string, status platform.ServiceStatus) {
		line := fmt.Sprintf("%s: installed=%t state=%s", label, status.Installed, status.State)
		if status.Account != "" {
			line += " account=" + status.Account
		}
		if status.Detail != "" {
			line += " (" + status.Detail + ")"
		}
		fmt.Fprintln(out, line)
	}
	print("service", agentStatus)
	print("helperService", helperStatus)
	if !agentStatus.Installed {
		return 1
	}
	return 0
}

// relaunchUninstallFromCopy works around Windows refusing to delete the
// executable of the currently running process. When the installed binary is
// asked to uninstall itself, copy it to a temporary location and launch that
// copy detached. The temporary helper waits for this process to exit, then
// stops/deletes services and removes the now-unlocked installed binary.
func relaunchUninstallFromCopy(configPath string, purge bool, out io.Writer) (int, bool) {
	executable, err := os.Executable()
	if err != nil {
		return 0, false
	}
	if !strings.EqualFold(filepath.Clean(executable), filepath.Clean(platform.InstallBinaryPath())) {
		return 0, false
	}
	source, err := os.Open(executable)
	if err != nil {
		return 0, false
	}
	defer source.Close()
	temp, err := os.CreateTemp("", "rackonte-uninstall-*.exe")
	if err != nil {
		return 0, false
	}
	tempPath := temp.Name()
	if _, err := io.Copy(temp, source); err != nil {
		_ = temp.Close()
		_ = os.Remove(tempPath)
		return 0, false
	}
	if err := temp.Close(); err != nil {
		_ = os.Remove(tempPath)
		return 0, false
	}
	args := []string{"service", "uninstall", "--config", configPath}
	if purge {
		args = append(args, "--purge")
	}
	command := exec.Command(tempPath, args...)
	command.Stdin = nil
	command.Stdout = nil
	command.Stderr = nil
	command.Env = append(os.Environ(), uninstallWaitParentEnv+"="+strconv.Itoa(os.Getpid()))
	command.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.DETACHED_PROCESS,
	}
	if err := command.Start(); err != nil {
		_ = os.Remove(tempPath)
		fmt.Fprintf(os.Stderr, "Rackonte Agent: start uninstall helper: %v\n", err)
		return 1, true
	}
	// Do not Wait: this process must exit so the helper can unlock and remove
	// the installed executable. The helper removes/schedules its own temp copy.
	if out != nil {
		fmt.Fprintln(out, "Rackonte Agent uninstall is running in a temporary helper process; services and files will be removed shortly.")
	}
	return 0, true
}

func waitForParentProcessExit() {
	raw := strings.TrimSpace(os.Getenv(uninstallWaitParentEnv))
	if raw == "" {
		return
	}
	pid, err := strconv.ParseUint(raw, 10, 32)
	if err != nil || pid == 0 || uint32(pid) == windows.GetCurrentProcessId() {
		return
	}
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return
	}
	defer windows.CloseHandle(handle)
	_, _ = windows.WaitForSingleObject(handle, 30000)
}

func scheduleTemporaryUninstallHelperCleanup() {
	if strings.TrimSpace(os.Getenv(uninstallWaitParentEnv)) == "" {
		return
	}
	executable, err := os.Executable()
	if err != nil {
		return
	}
	if !strings.HasPrefix(strings.ToLower(filepath.Base(executable)), "rackonte-uninstall-") {
		return
	}
	path, err := windows.UTF16PtrFromString(executable)
	if err != nil {
		return
	}
	_ = windows.MoveFileEx(path, nil, windows.MOVEFILE_DELAY_UNTIL_REBOOT)
}

func serviceUninstall(configPath string, purge bool, out io.Writer) int {
	if err := requireAdmin("uninstall"); err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	waitForParentProcessExit()
	defer scheduleTemporaryUninstallHelperCleanup()
	if code, relaunched := relaunchUninstallFromCopy(configPath, purge, out); relaunched {
		return code
	}
	ops := updater.DefaultOperations()
	var errs []error
	record := func(step string, err error) {
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", step, err))
		}
	}
	// Stop the helper first so it cannot process a pending update/uninstall
	// marker while services are being removed.
	record("stop helper service", ops.StopService(platform.HelperServiceName, serviceWaitTimeout))
	record("stop agent service", ops.StopService(platform.ServiceName, serviceWaitTimeout))
	record("delete agent service", ops.DeleteService(platform.ServiceName))
	record("delete helper service", ops.DeleteService(platform.HelperServiceName))
	record("remove event log source", ops.RemoveEventLog(platform.EventLogSource))
	binary := platform.InstallBinaryPath()
	record("remove agent binary", ops.RemoveFile(binary))
	if _, statErr := os.Stat(binary); statErr == nil {
		fmt.Fprintf(out, "agent binary is currently running or locked; removal was scheduled for the next system restart\n")
	}
	if purge {
		record("remove configuration", ops.RemoveFile(configPath))
		record("remove data directory", ops.RemoveDir(platform.DefaultDataDir()))
		if !strings.EqualFold(filepath.Clean(configPath), filepath.Clean(platform.DefaultConfigPath())) {
			// Custom config outside the default data directory was removed above.
		}
		_ = os.RemoveAll(filepath.Dir(binary))
		fmt.Fprintln(out, "services, binary, configuration and local data removed")
	} else {
		fmt.Fprintf(out, "services and binary removed; local configuration and data retained in %s (use --purge to delete)\n", platform.DefaultDataDir())
	}
	if len(errs) > 0 {
		fmt.Fprintf(os.Stderr, "Rackonte Agent uninstall reported errors: %v\n", errors.Join(errs...))
		return 1
	}
	fmt.Fprintln(out, "uninstall complete")
	return 0
}

func runServiceCommand(action string, extra []string, purge bool, configPath string) int {
	for _, arg := range extra {
		if strings.TrimSpace(arg) != "" {
			fmt.Fprintf(os.Stderr, "Rackonte Agent: unexpected service argument %q\n", arg)
			return 2
		}
	}
	switch action {
	case "install":
		return serviceInstall(configPath, os.Stdout)
	case "start":
		return serviceStart(os.Stdout)
	case "stop":
		return serviceStop(os.Stdout)
	case "restart":
		if code := serviceStop(os.Stdout); code != 0 {
			return code
		}
		return serviceStart(os.Stdout)
	case "status":
		return serviceStatus(os.Stdout)
	case "uninstall":
		return serviceUninstall(configPath, purge, os.Stdout)
	default:
		fmt.Fprintf(os.Stderr, "Rackonte Agent: unknown service action %q (expected install|start|stop|restart|status|uninstall)\n", action)
		return 2
	}
}

type agentServiceHandler struct {
	path   string
	logger *logging.Logger
}

func (handler *agentServiceHandler) Execute(args []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan int, 1)
	started := make(chan struct{})
	var startedOnce sync.Once
	go func() {
		result <- runAgentWithContext(ctx, handler.path, handler.logger, func() string {
			return "service-stop"
		}, func() {
			startedOnce.Do(func() { close(started) })
		})
	}()
	status := svc.Status{State: svc.StartPending}
	running := false
	for {
		select {
		case <-started:
			if !running {
				running = true
				status = svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
				changes <- status
			}
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				changes <- status
			case svc.Stop, svc.Shutdown:
				changes <- svc.Status{State: svc.StopPending}
				cancel()
				select {
				case code := <-result:
					return false, uint32(code)
				case <-time.After(25 * time.Second):
					if handler.logger != nil {
						handler.logger.Warn("agent service stop timed out; exiting", nil)
					}
					return false, 0
				}
			}
		case code := <-result:
			if handler.logger != nil {
				handler.logger.Info("agent service exiting", map[string]any{"exitCode": code})
			}
			return false, uint32(code)
		}
	}
}

func runAgentWindowsService(path string, logger *logging.Logger) int {
	handler := &agentServiceHandler{path: path, logger: logger}
	if err := svc.Run(platform.ServiceName, handler); err != nil {
		if logger != nil {
			logger.Error("agent service dispatcher failed", map[string]any{"error": err.Error()})
		}
		return 1
	}
	return 0
}
