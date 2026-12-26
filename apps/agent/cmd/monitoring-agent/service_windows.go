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
	"unsafe"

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
const uninstallWaitParentEnv = updater.UninstallWaitParentPIDEnv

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

type installedServiceAccount struct {
	Account        string
	Fallback       bool
	FallbackReason string
}

var procSetServiceObjectSecurity = windows.NewLazySystemDLL("advapi32.dll").NewProc("SetServiceObjectSecurity")

// hardenServiceDACL applies a protected service DACL so only SYSTEM and
// Administrators can start/stop/reconfigure the service, while authenticated
// users and the agent service SID keep read/query-only access.
func hardenServiceDACL(service *mgr.Service) error {
	agentSID, err := platform.AgentServiceAccountSIDString()
	if err != nil {
		return fmt.Errorf("derive agent service SID: %w", err)
	}
	descriptor, err := windows.SecurityDescriptorFromString(buildServiceSDDL(agentSID))
	if err != nil {
		return fmt.Errorf("build service security descriptor: %w", err)
	}
	if descriptor == nil {
		return fmt.Errorf("service security descriptor is empty")
	}
	result, _, callErr := procSetServiceObjectSecurity.Call(
		uintptr(service.Handle),
		uintptr(windows.DACL_SECURITY_INFORMATION),
		uintptr(unsafe.Pointer(descriptor)),
	)
	if result == 0 {
		return fmt.Errorf("set service DACL for %s: %w", service.Name, callErr)
	}
	return nil
}

func installOrUpdateWindowsService(manager *mgr.Mgr, spec windowsServiceSpec, allowLocalSystemFallback bool) (installedServiceAccount, error) {
	command := buildServiceCommandLine(spec.Executable, spec.Args)
	desiredAccount := spec.Account
	desiredSidType := spec.SidType
	if desiredAccount == "" {
		desiredAccount = platform.HelperServiceAccountName
	}
	describeAccount := func(account string) string {
		if account == "" || isPrivilegedServiceAccount(account) {
			return platform.HelperServiceAccountName
		}
		return account
	}
	success := func(service *mgr.Service, account string) (installedServiceAccount, error) {
		if recoveryErr := applyServiceRecovery(service); recoveryErr != nil {
			return installedServiceAccount{}, fmt.Errorf("configure recovery for %s: %w", spec.Name, recoveryErr)
		}
		if daclErr := hardenServiceDACL(service); daclErr != nil {
			return installedServiceAccount{}, fmt.Errorf("harden service %s permissions: %w", spec.Name, daclErr)
		}
		return installedServiceAccount{Account: describeAccount(account)}, nil
	}
	existing, err := manager.OpenService(spec.Name)
	if err == nil {
		defer existing.Close()
		current, configErr := existing.Config()
		if configErr != nil {
			return installedServiceAccount{}, fmt.Errorf("read existing service %s: %w", spec.Name, configErr)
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
		updateErr := existing.UpdateConfig(cfg)
		if updateErr == nil {
			return success(existing, desiredAccount)
		}
		if canFallbackToLocalSystem(desiredAccount, allowLocalSystemFallback, unsupportedVirtualAccountError(updateErr)) {
			// Explicit administrator opt-in only: retry with LocalSystem and
			// report the weakened account clearly in status/doctor/diagnostics.
			fallbackCfg := cfg
			fallbackCfg.ServiceStartName = platform.HelperServiceAccountName
			fallbackCfg.SidType = windows.SERVICE_SID_TYPE_NONE
			if fallbackErr := existing.UpdateConfig(fallbackCfg); fallbackErr != nil {
				return installedServiceAccount{}, fmt.Errorf("configure service %s with LocalSystem fallback: %w", spec.Name, fallbackErr)
			}
			result, successErr := success(existing, platform.HelperServiceAccountName)
			if successErr != nil {
				return installedServiceAccount{}, successErr
			}
			result.Fallback = true
			result.FallbackReason = updateErr.Error()
			return result, nil
		}
		if desiredAccount != platform.HelperServiceAccountName && unsupportedVirtualAccountError(updateErr) {
			return installedServiceAccount{}, virtualAccountFallbackError(spec.Name, updateErr)
		}
		return installedServiceAccount{}, fmt.Errorf("configure service %s: %w", spec.Name, updateErr)
	}
	if !errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return installedServiceAccount{}, fmt.Errorf("open service %s: %w", spec.Name, err)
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
		if !canFallbackToLocalSystem(desiredAccount, allowLocalSystemFallback, true) {
			return installedServiceAccount{}, virtualAccountFallbackError(spec.Name, createErr)
		}
		fallbackCfg := cfg
		fallbackCfg.ServiceStartName = platform.HelperServiceAccountName
		fallbackCfg.SidType = windows.SERVICE_SID_TYPE_NONE
		fallbackService, fallbackErr := manager.CreateService(spec.Name, spec.Executable, fallbackCfg, spec.Args...)
		if fallbackErr != nil {
			return installedServiceAccount{}, fmt.Errorf("create service %s: %v (LocalSystem fallback also failed: %w)", spec.Name, createErr, fallbackErr)
		}
		service = fallbackService
		result, successErr := success(service, platform.HelperServiceAccountName)
		if successErr != nil {
			_ = service.Delete()
			_ = service.Close()
			return installedServiceAccount{}, successErr
		}
		_ = service.Close()
		result.Fallback = true
		result.FallbackReason = createErr.Error()
		return result, nil
	}
	if createErr != nil {
		return installedServiceAccount{}, fmt.Errorf("create service %s: %w", spec.Name, createErr)
	}
	defer service.Close()
	result, successErr := success(service, desiredAccount)
	if successErr != nil {
		_ = service.Delete()
		return installedServiceAccount{}, successErr
	}
	return result, nil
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

func serviceInstall(configPath string, allowLocalSystemFallback bool, out io.Writer) int {
	if err := requireAdmin("install"); err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	if !filepath.IsAbs(configPath) {
		fmt.Fprintln(os.Stderr, "Rackonte Agent: configuration path must be absolute")
		return 1
	}
	configPath = filepath.Clean(configPath)
	if platform.IsAgentWritablePath(configPath) {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: configuration path %s must not be inside an agent-writable logs/state/updates/cache directory\n", configPath)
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
	if err := updater.ClearPendingRebootDeletions(
		[]string{platform.InstallDir(), platform.DefaultDataDir()},
		configPath,
		platform.DefaultConfigPath(),
		platform.TrustedReleaseKeysPath(),
	); err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: clear stale pending reboot deletions: %v\n", err)
		return 1
	}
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
		platform.CacheDir(),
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
			// Existing custom directories are never re-ACLed implicitly, but
			// the protected config file lives inside them; require the operator
			// supplied directory to already have a protected restricted DACL so
			// another local principal cannot swap the config file.
			if err := platform.VerifyProtectedDir(configDirectory); err != nil {
				fmt.Fprintf(os.Stderr, "Rackonte Agent: configuration directory %s must have a protected restricted ACL (SYSTEM, Administrators and %s): %v\n", configDirectory, platform.ServiceAccountName, err)
				return 1
			}
		}
	}
	if info, statErr := os.Lstat(configPath); statErr == nil {
		if err := platform.RejectReparsePoints(configPath); err != nil {
			fmt.Fprintf(os.Stderr, "Rackonte Agent: configuration path %s is unsafe: %v\n", configPath, err)
			return 1
		}
		if info.IsDir() {
			fmt.Fprintf(os.Stderr, "Rackonte Agent: configuration path %s is a directory\n", configPath)
			return 1
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: inspect configuration path %s: %v\n", configPath, statErr)
		return 1
	}
	manager, err := serviceMode()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	defer manager.Disconnect()
	agentResult, err := installOrUpdateWindowsService(manager, windowsServiceSpec{
		Name:        platform.ServiceName,
		DisplayName: platform.ServiceDisplayName,
		Description: platform.ServiceDescription,
		Executable:  installBinary,
		Args:        []string{"--config", configPath, "run"},
		Account:     platform.ServiceAccountName,
		SidType:     windows.SERVICE_SID_TYPE_UNRESTRICTED,
	}, allowLocalSystemFallback)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	agentAccount := agentResult.Account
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
	if agentResult.Fallback {
		fmt.Fprintf(out, "note: %s runs as LocalSystem; local Performance Monitor Users group membership is not required\n", platform.ServiceAccountName)
	} else if added, memberErr := platform.EnsurePerformanceMonitorUsersMembership(); memberErr != nil {
		fmt.Fprintf(out, "warning: could not add %s to local Performance Monitor Users (S-1-5-32-558); optional physical disk PDH counters may remain unavailable: %v\n", platform.ServiceAccountName, memberErr)
	} else if added {
		fmt.Fprintf(out, "granted %s membership in local Performance Monitor Users (S-1-5-32-558) for optional physical disk PDH counters\n", platform.ServiceAccountName)
		if status, queryErr := platform.QueryService(platform.ServiceName); queryErr == nil && status.Installed && status.State == "running" {
			fmt.Fprintf(out, "warning: restart %s to apply the updated Performance Monitor Users membership to the running service process\n", platform.ServiceName)
		}
	} else {
		fmt.Fprintf(out, "%s is already a member of local Performance Monitor Users (S-1-5-32-558)\n", platform.ServiceAccountName)
	}
	helperResult, err := installOrUpdateWindowsService(manager, windowsServiceSpec{
		Name:        platform.HelperServiceName,
		DisplayName: platform.HelperServiceDisplayName,
		Description: platform.HelperServiceDescription,
		Executable:  installBinary,
		Args:        []string{"--config", configPath, "updater"},
		Account:     platform.HelperServiceAccountName,
		SidType:     windows.SERVICE_SID_TYPE_NONE,
	}, false)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 1
	}
	helperAccount := helperResult.Account
	if err := registerEventLogSource(); err != nil {
		fmt.Fprintf(out, "warning: could not register Windows event log source %s: %v\n", platform.EventLogSource, err)
	}
	fmt.Fprintf(out, "service %s installed (%s)\n", platform.ServiceName, platform.ServiceDisplayName)
	fmt.Fprintf(out, "service account: %s\n", agentAccount)
	fmt.Fprintf(out, "helper service %s installed (account: %s)\n", platform.HelperServiceName, helperAccount)
	fmt.Fprintf(out, "executable: %s\n", installBinary)
	fmt.Fprintf(out, "config: %s\n", configPath)
	if agentResult.Fallback {
		fmt.Fprintf(out, "warning: %s\n", serviceAccountWarning(agentResult.Account))
		fmt.Fprintf(out, "warning: LocalSystem fallback was explicitly allowed; virtual account failure: %s\n", agentResult.FallbackReason)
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
	if warning := serviceAccountWarning(agentStatus.Account); warning != "" {
		fmt.Fprintf(out, "warning: %s\n", warning)
	}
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
	if err := platform.ProtectPrivilegedFile(tempPath); err != nil {
		_ = os.Remove(tempPath)
		fmt.Fprintf(os.Stderr, "Rackonte Agent: protect uninstall helper copy: %v\n", err)
		return 1, true
	}
	args := []string{"service", "uninstall", "--config", configPath}
	if purge {
		args = append(args, "--purge")
	}
	command := exec.Command(tempPath, args...)
	command.Stdin = nil
	command.Stdout = nil
	command.Stderr = nil
	command.Dir = os.TempDir()
	command.Env = updater.SanitizedUninstallHelperEnv(os.Getpid())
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
	executable = filepath.Clean(executable)
	base := strings.ToLower(filepath.Base(executable))
	if !strings.HasPrefix(base, "rackonte-uninstall-") || filepath.Ext(base) != ".exe" {
		return
	}
	if !strings.EqualFold(filepath.Clean(filepath.Dir(executable)), filepath.Clean(os.TempDir())) {
		return
	}
	path, err := windows.UTF16PtrFromString(executable)
	if err != nil {
		return
	}
	// Only the detached temporary copy of the uninstall executable is ever
	// scheduled for reboot deletion; the installed binary path is removed
	// immediately and must never carry a pending delete across a reinstall.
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
	updatePaths := updater.DefaultPaths()
	releaseUpdateLock, lockErr := updater.AcquireUpdateLock(updatePaths)
	if lockErr != nil {
		if errors.Is(lockErr, updater.ErrUpdateBusy) {
			fmt.Fprintln(os.Stderr, "Rackonte Agent: an agent update is currently in progress; retry uninstall after it completes")
			return 1
		}
		fmt.Fprintf(os.Stderr, "Rackonte Agent: prepare update lock for uninstall: %v\n", lockErr)
		return 1
	}
	releaseLock := func() {
		if releaseUpdateLock != nil {
			releaseUpdateLock()
			releaseUpdateLock = nil
		}
	}
	defer releaseLock()
	ops := updater.DefaultOperations()
	var errs []error
	record := func(step string, err error) {
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", step, err))
		}
	}
	record("clear pending reboot deletions", updater.ClearPendingRebootDeletions(
		[]string{platform.InstallDir(), platform.DefaultDataDir()},
		configPath,
		platform.DefaultConfigPath(),
		platform.TrustedReleaseKeysPath(),
	))
	// Stop the helper first so it cannot process a pending update/uninstall
	// marker while services are being removed.
	record("stop helper service", ops.StopService(platform.HelperServiceName, serviceWaitTimeout))
	record("stop agent service", ops.StopService(platform.ServiceName, serviceWaitTimeout))
	record("delete agent service", ops.DeleteService(platform.ServiceName))
	record("delete helper service", ops.DeleteService(platform.HelperServiceName))
	record("remove event log source", ops.RemoveEventLog(platform.EventLogSource))
	binary := platform.InstallBinaryPath()
	record("remove helper state", updater.CleanupHelperState(updatePaths, ops.RemoveFile))
	record("remove custom release keys", ops.RemoveFile(platform.TrustedReleaseKeysPath()))
	record("remove install leftovers", updater.CleanupInstallLeftovers(updatePaths, ops.RemoveFile))
	record("remove agent binary", ops.RemoveFile(binary))
	if _, statErr := os.Stat(binary); statErr == nil {
		record("remove agent binary", fmt.Errorf("installed binary is still present and locked; no reboot deletion was scheduled"))
	}
	if purge {
		record("remove configuration", ops.RemoveFile(configPath))
		updater.RemoveEmptyCustomConfigDir(configPath, platform.DefaultDataDir())
		releaseLock()
		record("remove data directory", ops.RemoveDir(platform.DefaultDataDir()))
		record("remove install directory", ops.RemoveDir(filepath.Dir(binary)))
		fmt.Fprintln(out, "services, binary, configuration and local data removed")
	} else {
		record("remove install directory", ops.RemoveDir(filepath.Dir(binary)))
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
		return serviceInstall(configPath, serviceInstallAllowLocalSystemFallback, os.Stdout)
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
	var startedCh <-chan struct{} = started
	for {
		select {
		case <-startedCh:
			// Disable this select case after the first signal: a closed
			// channel is always ready, which would otherwise busy-spin the
			// service handler for the entire lifetime of the agent.
			startedCh = nil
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
