//go:build windows

package collectors

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

var (
	powershellStatFile        = os.Stat
	powershellLookPath        = exec.LookPath
	windowsFindTemperatureCLI = defaultFindPowerShellExecutable
	windowsRunTemperatureCLI  = runLibreHardwareMonitorQuery
)

// Fixed read-only CIM query. It checks for the LibreHardwareMonitor WMI
// namespace first, then reads Temperature sensors only. No user input is
// interpolated, no execution policy is changed, no drivers are installed and
// ACPI thermal zones are filtered out in Go as well.
const libreHardwareMonitorQuery = `$ErrorActionPreference = 'Stop'
try {
  try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
  $OutputEncoding = [System.Text.Encoding]::UTF8
  $namespace = Get-CimInstance -Namespace root -ClassName __Namespace -Filter "Name='LibreHardwareMonitor'" -ErrorAction Stop
  if (-not $namespace) {
    @{ provider='librehardwaremonitor'; available=$false; sensors=@() } | ConvertTo-Json -Depth 4 -Compress
    exit 0
  }
  $rows = @(Get-CimInstance -Namespace 'root/LibreHardwareMonitor' -ClassName Sensor -ErrorAction Stop | Where-Object { $_.SensorType -eq 'Temperature' -and $_.Value -ne $null } | Select-Object -First 256 -Property Identifier, Name, SensorType, Value)
  $sensors = @($rows | ForEach-Object { @{ sensor = [string]$_.Identifier; label = [string]$_.Name; sensorType = [string]$_.SensorType; celsius = [double]$_.Value } })
  @{ provider='librehardwaremonitor'; available=$true; sensors=@($sensors) } | ConvertTo-Json -Depth 4 -Compress
} catch {
  $kind = 'failed'
  if ($_.Exception.HResult -eq -2147024891 -or [string]$_.CategoryInfo.Category -eq 'PermissionDenied') { $kind = 'permission-denied' }
  @{ provider='librehardwaremonitor'; available=$false; errorKind=$kind; error=$_.Exception.Message; sensors=@() } | ConvertTo-Json -Depth 4 -Compress
}`

// Temperatures returns best-effort temperature samples from a trustworthy
// provider already present on Windows (LibreHardwareMonitor's WMI provider).
// Without such a provider it returns ErrNoTemperatureProvider wrapped as a
// missing dependency; it never reports empty success or 0 degrees Celsius and
// never installs drivers or third-party software.
func (set *Set) Temperatures() ([]protocol.TemperatureSample, error) {
	return collectWindowsTemperatures(context.Background())
}

// TemperaturesContext lets the runtime propagate collection deadlines and
// cancellation to the best-effort temperature helper.
func (set *Set) TemperaturesContext(ctx context.Context) ([]protocol.TemperatureSample, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	return collectWindowsTemperatures(ctx)
}

func collectWindowsTemperatures(ctx context.Context) ([]protocol.TemperatureSample, error) {
	binary, err := windowsFindTemperatureCLI()
	if err != nil {
		return nil, DependencyMissing(
			fmt.Sprintf("Unable to query LibreHardwareMonitor WMI (Windows PowerShell is unavailable: %v); install/run LibreHardwareMonitor with WMI or omit the temperature collector", err),
			errors.Join(ErrNoTemperatureProvider, err),
		)
	}
	output, err := windowsRunTemperatureCLI(ctx, binary)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return nil, err
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, TemporarilyUnavailable(
				"LibreHardwareMonitor temperature query timed out",
				errors.Join(ErrTemperatureUnavailable, err),
			)
		}
		return nil, TemporarilyUnavailable(
			fmt.Sprintf("LibreHardwareMonitor temperature query failed: %v", err),
			errors.Join(ErrTemperatureUnavailable, err),
		)
	}
	samples, available, providerError, providerErrorKind, err := parseTemperatureProviderResponse(output)
	if err != nil {
		return nil, TemporarilyUnavailable(
			fmt.Sprintf("LibreHardwareMonitor temperature response was invalid: %v", err),
			errors.Join(ErrTemperatureUnavailable, err),
		)
	}
	if !available {
		if providerError != "" {
			if providerErrorKind == "permission-denied" || isWindowsTemperatureAccessDenied(providerError) {
				return nil, PermissionDenied(
					"LibreHardwareMonitor WMI temperature query was denied access; grant the agent service account read access to root/LibreHardwareMonitor: "+providerError,
					errors.Join(ErrTemperatureAccessDenied, errors.New(providerError)),
				)
			}
			return nil, TemporarilyUnavailable(
				"LibreHardwareMonitor temperature query failed: "+providerError,
				errors.Join(ErrTemperatureUnavailable, errors.New(providerError)),
			)
		}
		return nil, DependencyMissing(
			"No trustworthy temperature provider is available (LibreHardwareMonitor is not installed or running); install/run LibreHardwareMonitor or omit the temperature collector",
			ErrNoTemperatureProvider,
		)
	}
	if len(samples) == 0 {
		return nil, DependencyMissing(
			"LibreHardwareMonitor is running but reported no usable temperature sensors",
			ErrNoTemperatureProvider,
		)
	}
	return samples, nil
}

func isWindowsTemperatureAccessDenied(message string) bool {
	lower := strings.ToLower(message)
	for _, marker := range []string{"access is denied", "access denied", "0x80070005", "e_accessdenied", "permission denied", "permissiondenied", "unauthorized"} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func defaultFindPowerShellExecutable() (string, error) {
	var roots []string
	seenRoots := make(map[string]struct{})
	for _, name := range []string{"SystemRoot", "SYSTEMROOT", "windir"} {
		value := strings.TrimSpace(os.Getenv(name))
		if value == "" {
			continue
		}
		value = strings.TrimRight(value, `\/`)
		key := strings.ToLower(value)
		if _, ok := seenRoots[key]; ok {
			continue
		}
		seenRoots[key] = struct{}{}
		roots = append(roots, value)
	}
	if _, ok := seenRoots[`c:\windows`]; !ok {
		roots = append(roots, `C:\Windows`)
	}
	for _, root := range roots {
		candidate := root + `\System32\WindowsPowerShell\v1.0\powershell.exe`
		if info, err := powershellStatFile(candidate); err == nil && info.Mode().IsRegular() &&
			verifyDiscoveredExecutable(candidate) == nil {
			return candidate, nil
		}
	}
	if found, err := powershellLookPath("powershell.exe"); err == nil && found != "" {
		if info, statErr := powershellStatFile(found); statErr == nil && info.Mode().IsRegular() &&
			verifyDiscoveredExecutable(found) == nil {
			if abs, absErr := filepath.Abs(found); absErr == nil {
				return abs, nil
			}
			return found, nil
		}
	}
	return "", errors.New("powershell.exe not found")
}

func runLibreHardwareMonitorQuery(ctx context.Context, binary string) ([]byte, error) {
	return runHiddenCommandContext(ctx, 8*time.Second, binary, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", libreHardwareMonitorQuery)
}
