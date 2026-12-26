#Requires -Version 5.1
<#
.SYNOPSIS
Opt-in Windows integration harness for a Rackonte Windows agent build.

.DESCRIPTION
Validates a Rackonte Windows amd64 agent build against an isolated development
server without touching a real or production installation, unless native
default paths/service names are explicitly authorized for a dedicated test
machine.

The harness never disables Defender, UAC, Windows Firewall, TLS validation or
PowerShell execution policy. It never accepts enrollment tokens as command-line
arguments to the agent (tokens are passed on stdin or through a protected token
file). It never reboots the machine. It only removes resources that it created
and verified absent before the run.

Two execution modes are supported:

1. Isolated mode (default)
   - Uses alternate config/data/install directories under -TestRoot and
     isolated service names (for example RackonteAgentTest<id>).
   - Runs the agent in the foreground with --config <alternative path>.
   - Service registration scenarios are skipped with an explicit limitation
     when the agent build cannot honor alternate service names/paths because
     the product service names and ProgramFiles/ProgramData paths are
     compile-time constants. See the Phase 9 report for the requested app
     changes.

2. Native-default mode (explicit opt-in, dedicated test VM only)
   - Requires -AllowDefaultServiceNames, -AllowDefaultPaths and elevated
     PowerShell, and refuses to run if RackonteAgent/RackonteAgentUpdater
     services or default product directories already exist.
   - Exercises installer/service registration/start, upgrade, corrupt-update
     rejection, failed-upgrade rollback, clean uninstall and reinstall without
     duplicate identity using the real product defaults.

.PARAMETER ServerUrl
Development server origin, for example https://dev.example.test:8443 or
http://127.0.0.1:18080 through an SSH reverse tunnel. Plain HTTP is accepted
for loopback or with -AllowPlainHttpDevServer for private LAN development.
Non-private hosts require -AllowNonPrivateServer. Production systems must not
be used.

.PARAMETER ApiUrl
Optional development server dashboard/API origin when the HTTP API and the
agent ingress listen on different ports (for example http://127.0.0.1:18081
for admin API calls while -ServerUrl is the agent ingress URL). Defaults to
-ServerUrl.

.PARAMETER ArtifactPath
Path to the Windows amd64 monitoring-agent.exe build under test.

.PARAMETER PreviousArtifactPath
Optional path to an earlier (older version) Windows build used by the
upgrade/rollback scenario. If omitted that scenario is skipped.

.PARAMETER InstallerPath
Optional path to deploy/scripts/install-rackonte.ps1 or the served /install.ps1
script. Defaults to <repo>/deploy/scripts/install-rackonte.ps1 when present.

.PARAMETER EnrollmentTokenFile
Protected file containing one enrollment token per line (each token is
single-use). File ACL must not grant read access to broad principals
(Everyone/Users/Authenticated Users/Anonymous/Guests) and should disable
inheritance.

.PARAMETER EnrollmentToken
Enrollment token as a SecureString (alternative to -EnrollmentTokenFile).

.PARAMETER PromptEnrollmentToken
Prompt securely for one enrollment token with Read-Host -AsSecureString.

.PARAMETER UseDevEnrollmentApi
Create single-use auto-approve enrollment tokens through the development
server admin API. Requires -DevAdminEmail and -DevAdminPasswordFile /
-DevAdminPassword / -PromptDevAdminPassword.

.PARAMETER DevAdminEmail
Development server administrator email used for API verification and token
creation.

.PARAMETER DevAdminPasswordFile
Protected file containing the development server administrator password.

.PARAMETER DevAdminPassword
Development server administrator password as a SecureString.

.PARAMETER PromptDevAdminPassword
Prompt securely for the development server administrator password.

.PARAMETER TestRoot
Alternate directory that owns all isolated harness files. Defaults to a unique
directory under %ProgramData%\RackonteAgentTest (elevated) or %TEMP%
(unelevated). Existing non-empty directories are refused.

.PARAMETER InstallDir
Alternate install directory for isolated mode (default <TestRoot>\install).

.PARAMETER DataDir
Alternate data directory for isolated mode (default <TestRoot>\data).

.PARAMETER ConfigPath
Agent configuration path (default <TestRoot>\config\agent.json).

.PARAMETER ServiceName
Service name to use (default RackonteAgentTest<id>). The product default
RackonteAgent requires -AllowDefaultServiceNames.

.PARAMETER HelperServiceName
Helper service name (default RackonteAgentTestUpdater<id>). The product
default RackonteAgentUpdater requires -AllowDefaultServiceNames.

.PARAMETER ResultDir
Directory for sanitized reports/logs (default
.\windows-agent-test-results\<run-id>). Existing non-empty directories are
refused.

.PARAMETER Scenario
Optional subset of scenario names to run. Use -ListScenarios to list them.
Dependent scenarios auto-start their agent context where possible.

.PARAMETER SoakSeconds
Duration of the performance soak scenario in seconds. The scenario is skipped
unless this is greater than 0. A real soak should be at least 1800 seconds;
shorter durations require -AllowShortSoak and are reported as short.

.PARAMETER TelemetryTimeoutSeconds
Timeout for enrollment/connectivity/telemetry assertions (default 90).

.PARAMETER ConfigTimeoutSeconds
Timeout for centralized configuration acknowledgement (default 60).

.PARAMETER AllowDefaultServiceNames
Explicitly authorizes using the product default service names
RackonteAgent/RackonteAgentUpdater. Required for native-default tests.

.PARAMETER AllowDefaultPaths
Explicitly authorizes using the product default paths under
%ProgramFiles%\Rackonte\Agent and %ProgramData%\Rackonte\Agent.

.PARAMETER NativeDefaults
Convenience switch that populates the product default service names and
install/data/config paths when those parameters were not provided. Still
requires -AllowDefaultServiceNames and -AllowDefaultPaths.

.PARAMETER AllowPlainHttpDevServer
Allows plain HTTP to a private non-loopback development server. TLS
verification is never disabled and agent allowInsecureTls is never enabled.

.PARAMETER AllowNonPrivateServer
Allows a non-private (non-loopback/non-RFC1918/non-CGNAT/tailnet) server URL.
Never use with production systems.

.PARAMETER AllowReboot
Reserved authorization switch; no scenario in this harness reboots the machine
automatically. Without explicit authorization any reboot-capable future
scenario must refuse to run.

.PARAMETER KeepTestRoot
Keep the isolated test root after completion for debugging. The result
directory is always kept.

.PARAMETER SkipCleanup
Skip stopping test processes, uninstalling harness-created native resources
and removing harness-created test resources. Use with caution.

.PARAMETER CleanupServerMachine
Also delete machines created by this harness from the development server via
the admin API after local cleanup.

.PARAMETER FailOnSkip
Return exit code 1 if any selected scenario was skipped.

.PARAMETER ListScenarios
Print scenario names and exit.

.EXAMPLE
# Isolated foreground validation using dev API tokens (non-elevated is fine):
powershell -NoProfile -File scripts\test-windows-agent.ps1 `
  -ServerUrl http://127.0.0.1:18080 `
  -ArtifactPath C:\dev\monitoring-agent-windows-amd64.exe `
  -DevAdminEmail admin@example.test -DevAdminPasswordFile C:\dev\admin.pw `
  -UseDevEnrollmentApi

.EXAMPLE
# Full native-default lifecycle on a dedicated test VM (elevated):
powershell -NoProfile -File scripts\test-windows-agent.ps1 `
  -ServerUrl http://127.0.0.1:18080 `
  -ArtifactPath C:\dev\agent.exe -PreviousArtifactPath C:\dev\agent-old.exe `
  -DevAdminEmail admin@example.test -DevAdminPasswordFile C:\dev\admin.pw `
  -UseDevEnrollmentApi -NativeDefaults -AllowDefaultServiceNames -AllowDefaultPaths

.NOTES
Exit codes: 0 = no failures (skips allowed unless -FailOnSkip), 1 = at least
one scenario failed, 2 = invalid arguments/preflight/setup failure.
#>
[CmdletBinding()]
param(
    [string]$ServerUrl = '',
    [string]$ApiUrl = '',
    [string]$ArtifactPath = '',
    [string]$PreviousArtifactPath = '',
    [string]$InstallerPath = '',
    [string]$EnrollmentTokenFile = '',
    [securestring]$EnrollmentToken = $null,
    [switch]$PromptEnrollmentToken,
    [switch]$UseDevEnrollmentApi,
    [string]$DevAdminEmail = '',
    [string]$DevAdminPasswordFile = '',
    [securestring]$DevAdminPassword = $null,
    [switch]$PromptDevAdminPassword,
    [string]$TestRoot = '',
    [string]$InstallDir = '',
    [string]$DataDir = '',
    [string]$ConfigPath = '',
    [string]$ServiceName = '',
    [string]$HelperServiceName = '',
    [string]$ResultDir = '',
    [string[]]$Scenario = @(),
    [int]$SoakSeconds = 0,
    [int]$TelemetryTimeoutSeconds = 90,
    [int]$ConfigTimeoutSeconds = 60,
    [switch]$AllowDefaultServiceNames,
    [switch]$AllowDefaultPaths,
    [switch]$NativeDefaults,
    [switch]$AllowPlainHttpDevServer,
    [switch]$AllowNonPrivateServer,
    [switch]$AllowReboot,
    [switch]$AllowShortSoak,
    [switch]$KeepTestRoot,
    [switch]$SkipCleanup,
    [switch]$CleanupServerMachine,
    [switch]$FailOnSkip,
    [switch]$ListScenarios
)

Set-StrictMode -Off
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# ---------------------------------------------------------------------------
# Script-scoped state
# ---------------------------------------------------------------------------
$script:RunId = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + ([guid]::NewGuid().ToString('N').Substring(0, 6))
$script:Secrets = New-Object System.Collections.ArrayList
$script:Checks = New-Object System.Collections.ArrayList
$script:CleanupNotes = New-Object System.Collections.ArrayList
$script:CreatedTokenIds = New-Object System.Collections.ArrayList
$script:CreatedMachineIds = New-Object System.Collections.ArrayList
$script:TempTokenFiles = New-Object System.Collections.ArrayList
$script:EnrollmentTokenQueue = New-Object System.Collections.ArrayList
$script:TokenQueueIndex = 0
$script:ApiSession = $null
$script:ApiSessionAvailable = $false
$script:DevAdminEmail = ''
$script:DevAdminPassword = ''
$script:ServerBaseUrl = ''
$script:ApiBaseUrl = ''
$script:UseDevEnrollmentApi = $false
$script:ArtifactPath = ''
$script:PreviousArtifactPath = ''
$script:ArtifactVersion = ''
$script:ArtifactSha256 = ''
$script:PreviousArtifactVersion = ''
$script:InstallerFile = ''
$script:ResultDir = ''
$script:TranscriptFile = ''
$script:TestRoot = ''
$script:InstallDir = ''
$script:DataDir = ''
$script:ConfigPath = ''
$script:ServiceName = ''
$script:HelperServiceName = ''
$script:CreatedTestRoot = $false
$script:IsElevated = $false
$script:Foreground = $null
$script:ServiceCtx = $null
$script:NativeInstallAttempted = $false
$script:NativeFreshInstalledByHarness = $false
$script:ProductInstallExistedBefore = $false
$script:ProductDataExistedBefore = $false
$script:ProductInstallParentExistedBefore = $true
$script:ProductDataParentExistedBefore = $true
$script:SelectedScenarios = @()
$script:RunStartedAt = Get-Date
$script:CurrentSoak = $null
$script:FailOnSkip = [bool]$FailOnSkip
$script:InvocationErrors = New-Object System.Collections.ArrayList

$script:AllScenarios = @(
    'ArtifactCli',
    'InvalidArtifactRejection',
    'InstallerRejectsCorruptArtifact',
    'IsolatedStartConnectivity',
    'IsolatedInventoryMetrics',
    'IsolatedCentralConfigChange',
    'IsolatedRestartIdentity',
    'IsolatedOptionalDependencies',
    'ServiceFreshInstallEnrollStart',
    'ServiceConnectivityTelemetry',
    'ServiceInventoryMetrics',
    'ServiceCentralConfigChange',
    'ServiceRestartIdentity',
    'ServiceOptionalDependencies',
    'ServiceInvalidUpdateRejected',
    'ServiceUpgradeRollback',
    'Soak',
    'IsolatedStop',
    'ServiceUninstallReinstall'
)

if ($ListScenarios) {
    Write-Output 'Available scenarios (executed in this default order; Preflight always runs first):'
    foreach ($name in $script:AllScenarios) { Write-Output ('  ' + $name) }
    Write-Output ''
    Write-Output 'Notes:'
    Write-Output '  - Isolated* scenarios use alternate config/data/install directories and never touch product defaults.'
    Write-Output '  - Service* scenarios require -AllowDefaultServiceNames -AllowDefaultPaths, elevated PowerShell,'
    Write-Output '    native product defaults and a dedicated test machine without an existing Rackonte installation.'
    Write-Output '  - Soak is skipped unless -SoakSeconds > 0 (>=1800 unless -AllowShortSoak).'
    exit 0
}

# ---------------------------------------------------------------------------
# Generic helpers: logging, redaction, assertions, process capture
# ---------------------------------------------------------------------------
function Register-Secret {
    param([string]$Value)
    if ([string]::IsNullOrEmpty($Value)) { return }
    if ($Value.Length -lt 4) { return }
    if (-not $script:Secrets.Contains($Value)) { [void]$script:Secrets.Add($Value) }
}

function Protect-Text {
    param([AllowNull()][string]$Text)
    if ($null -eq $Text) { return $Text }
    $result = [string]$Text
    foreach ($secret in $script:Secrets) {
        if ($secret.Length -ge 4) {
            $result = $result.Replace($secret, '[REDACTED]')
        }
    }
    $patterns = @(
        @('enr_[A-Za-z0-9_-]{8,}', '[REDACTED_ENROLLMENT_TOKEN]'),
        @('mch_[A-Za-z0-9_-]{8,}', '[REDACTED_MACHINE_CREDENTIAL]'),
        @('(?i)(authorization\s*[:=]\s*)(bearer\s+)?[A-Za-z0-9._~+/=-]{8,}', '$1[REDACTED]'),
        @('(?i)("(?:token|credential|password|secret|enrollmentToken|cookie)"\s*:\s*")[^"]+(")', '$1[REDACTED]$2'),
        @('(?i)((?:token|credential|password|secret|enrollmentToken)\s*[:=]\s*)([^\s,;"'']+)', '$1[REDACTED]'),
        @('(?i)(cookie\s*:\s*)[^\r\n]+', '$1[REDACTED]'),
        @('(?i)(set-cookie\s*:\s*)[^\r\n]+', '$1[REDACTED]'),
        @('(?i)(x-rackonte-enrollment-token\s*[:=]\s*)[^\s]+', '$1[REDACTED]'),
        @('PVEVNC:[A-Za-z0-9+/=_-]+', '[REDACTED_VNC_TICKET]')
    )
    foreach ($pair in $patterns) {
        $result = [regex]::Replace($result, $pair[0], $pair[1])
    }
    return $result
}

function Write-TranscriptLine {
    param([string]$Line)
    $clean = Protect-Text $Line
    if ($script:TranscriptFile) {
        try {
            [System.IO.File]::AppendAllText($script:TranscriptFile, $clean + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
        } catch { }
    }
}

function Write-HarnessLog {
    param([string]$Level, [string]$Message)
    $line = ('[{0}] {1} {2}' -f (Get-Date -Format 'HH:mm:ss'), $Level.ToUpperInvariant(), (Protect-Text $Message))
    Write-Host $line
    Write-TranscriptLine $line
}

function Add-CheckResult {
    param([string]$Name, [string]$Status, [string]$Detail = '', [double]$DurationMs = 0)
    $entry = [pscustomobject]@{
        Name       = $Name
        Status     = $Status
        Detail     = (Protect-Text $Detail)
        DurationMs = [Math]::Round($DurationMs, 1)
        Timestamp  = (Get-Date).ToString('o')
    }
    [void]$script:Checks.Add($entry)
    $suffix = ''
    if ($entry.Detail -and $entry.Detail.Length -gt 0) { $suffix = ' - ' + $entry.Detail }
    $line = ('[{0}] {1}{2}' -f $Status, $Name, $suffix)
    if ($Status -eq 'PASS') { Write-Host $line -ForegroundColor Green }
    elseif ($Status -eq 'FAIL') { Write-Host $line -ForegroundColor Red }
    elseif ($Status -eq 'SKIP') { Write-Host $line -ForegroundColor Yellow }
    else { Write-Host $line }
    Write-TranscriptLine $line
}

function Add-CleanupNote {
    param([string]$Message)
    $clean = Protect-Text $Message
    [void]$script:CleanupNotes.Add($clean)
    Write-TranscriptLine ('[CLEANUP] ' + $clean)
}

function Throw-Skip {
    param([string]$Reason)
    $ex = New-Object System.Exception($Reason)
    $ex.Data['HarnessSkip'] = $true
    throw $ex
}

function Assert-True {
    param([bool]$Condition, [string]$Message = 'condition is false')
    if (-not $Condition) { throw ('Assertion failed: ' + $Message) }
}

function Assert-False {
    param([bool]$Condition, [string]$Message = 'condition is true')
    if ($Condition) { throw ('Assertion failed: ' + $Message) }
}

function Assert-Equal {
    param($Actual, $Expected, [string]$Message = 'values differ')
    if ($Actual -ne $Expected) {
        throw ("Assertion failed: {0} (expected '{1}', got '{2}')" -f $Message, [string]$Expected, [string]$Actual)
    }
}

function Assert-NotEqual {
    param($Actual, $Unexpected, [string]$Message = 'values equal')
    if ($Actual -eq $Unexpected) {
        throw ("Assertion failed: {0} (value '{1}' should differ)" -f $Message, [string]$Actual)
    }
}

function Assert-NotNullOrEmpty {
    param($Value, [string]$Message = 'value is null or empty')
    if ($null -eq $Value) { throw ('Assertion failed: ' + $Message) }
    if ($Value -is [string] -and [string]::IsNullOrWhiteSpace($Value)) { throw ('Assertion failed: ' + $Message) }
}

function Assert-Match {
    param([string]$Value, [string]$Pattern, [string]$Message = 'pattern did not match')
    if ($Value -notmatch $Pattern) {
        throw ("Assertion failed: {0} (value '{1}' does not match /{2}/)" -f $Message, $Value, $Pattern)
    }
}

function Assert-FileExists {
    param([string]$Path, [string]$Message = '')
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        $text = 'Assertion failed: file not found: ' + $Path
        if ($Message) { $text = $text + ' (' + $Message + ')' }
        throw $text
    }
}

function Assert-PathMissing {
    param([string]$Path, [string]$Message = '')
    if (Test-Path -LiteralPath $Path) {
        $text = 'Assertion failed: path still exists: ' + $Path
        if ($Message) { $text = $text + ' (' + $Message + ')' }
        throw $text
    }
}

function Assert-Contains {
    param([string]$Value, [string]$Needle, [string]$Message = 'text not found')
    if ($Value -notlike ('*' + $Needle + '*')) {
        throw ("Assertion failed: {0} (expected to find '{1}')" -f $Message, $Needle)
    }
}

function Wait-Until {
    param(
        [string]$Description,
        [int]$TimeoutSeconds = 30,
        [int]$IntervalMs = 500,
        [scriptblock]$Condition
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $lastError = ''
    do {
        try {
            $value = & $Condition
            if ($value) { return $value }
        } catch {
            $lastError = $_.Exception.Message
        }
        Start-Sleep -Milliseconds $IntervalMs
    } while ((Get-Date) -lt $deadline)
    $suffix = ''
    if ($lastError) { $suffix = ' (last error: ' + (Protect-Text $lastError) + ')' }
    throw ("Timed out after {0}s waiting for {1}{2}" -f $TimeoutSeconds, $Description, $suffix)
}

function Get-PropertyValue {
    param($Object, [string]$Name, $Default = $null)
    if ($null -eq $Object) { return $Default }
    if ($Object -is [System.Collections.IDictionary]) {
        if ($Object.Contains($Name)) { return $Object[$Name] }
        return $Default
    }
    $prop = $Object.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $Default }
    return $prop.Value
}

function Get-ProgramFilesDir {
    if ($env:ProgramW6432) { return $env:ProgramW6432 }
    if ($env:ProgramFiles) { return $env:ProgramFiles }
    return 'C:\Program Files'
}

function Get-ProgramDataDir {
    if ($env:ProgramData) { return $env:ProgramData }
    if ($env:ALLUSERSPROFILE) { return $env:ALLUSERSPROFILE }
    return 'C:\ProgramData'
}

function Get-NormalizedPath {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
    $full = [System.IO.Path]::GetFullPath($Path)
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\', '/') }
    return $full
}

function Test-SamePath {
    param([string]$Left, [string]$Right)
    if (-not $Left -or -not $Right) { return $false }
    return ((Get-NormalizedPath $Left) -ieq (Get-NormalizedPath $Right))
}

function Test-PathWithin {
    param([string]$Parent, [string]$Child)
    if (-not $Parent -or -not $Child) { return $false }
    $p = (Get-NormalizedPath $Parent)
    $c = (Get-NormalizedPath $Child)
    if ($c -ieq $p) { return $true }
    if (-not $p.EndsWith('\')) { $p = $p + '\' }
    return $c.StartsWith($p, [System.StringComparison]::OrdinalIgnoreCase)
}

function Get-StringSha256Hex {
    param([string]$Value)
    if ($null -eq $Value) { $Value = '' }
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Value)
        $hash = $sha.ComputeHash($bytes)
        return ([System.BitConverter]::ToString($hash).Replace('-', '').ToLowerInvariant())
    } finally { $sha.Dispose() }
}

function Get-FileSha256Hex {
    param([string]$Path)
    Assert-FileExists $Path
    return ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant())
}

function ConvertTo-ArgString {
    param([string[]]$ArgumentList)
    if ($null -eq $ArgumentList) { return '' }
    $parts = @()
    foreach ($arg in $ArgumentList) {
        if ($null -eq $arg) { continue }
        $value = [string]$arg
        if ($value.Length -gt 0 -and $value -notmatch '[\s"]') { $parts += $value; continue }
        $sb = New-Object System.Text.StringBuilder
        [void]$sb.Append([char]34)
        $backslashes = 0
        for ($i = 0; $i -lt $value.Length; $i++) {
            $ch = $value[$i]
            if ($ch -eq [char]92) { $backslashes++ }
            elseif ($ch -eq [char]34) {
                if ($backslashes -gt 0) { [void]$sb.Append([char]92, ($backslashes * 2) + 1) }
                else { [void]$sb.Append([char]92) }
                [void]$sb.Append([char]34)
                $backslashes = 0
            } else {
                if ($backslashes -gt 0) { [void]$sb.Append([char]92, $backslashes); $backslashes = 0 }
                [void]$sb.Append($ch)
            }
        }
        if ($backslashes -gt 0) { [void]$sb.Append([char]92, $backslashes * 2) }
        [void]$sb.Append([char]34)
        $parts += $sb.ToString()
    }
    return ($parts -join ' ')
}

function Invoke-ProcessCapture {
    param(
        [string]$FilePath,
        [string[]]$ArgumentList = @(),
        [object]$StdIn = $null,
        [int]$TimeoutSeconds = 60,
        [string]$WorkingDirectory = ''
    )
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
        throw ("Process file not found: {0}" -f $FilePath)
    }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = ConvertTo-ArgString $ArgumentList
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    if ($null -ne $StdIn) { $psi.RedirectStandardInput = $true }
    if ($WorkingDirectory) { $psi.WorkingDirectory = $WorkingDirectory }
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi
    try {
        try {
            [void]$process.Start()
        } catch {
            return [pscustomobject]@{
                ExitCode = -2
                TimedOut = $false
                StdOut   = ''
                StdErr   = (Protect-Text ('failed to start process: ' + $_.Exception.Message))
            }
        }
        if ($null -ne $StdIn) {
            $payload = [string]$StdIn
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
            $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
            $process.StandardInput.BaseStream.WriteByte(10)
            $process.StandardInput.BaseStream.Flush()
            $process.StandardInput.Close()
        }
        $outTask = $process.StandardOutput.ReadToEndAsync()
        $errTask = $process.StandardError.ReadToEndAsync()
        $exited = $process.WaitForExit($TimeoutSeconds * 1000)
        if (-not $exited) {
            try { $process.Kill() } catch { }
            $out = ''
            $err = ''
            try { $out = $outTask.GetAwaiter().GetResult() } catch { }
            try { $err = $errTask.GetAwaiter().GetResult() } catch { }
            return [pscustomobject]@{
                ExitCode = -1
                TimedOut = $true
                StdOut   = (Protect-Text $out)
                StdErr   = (Protect-Text $err)
            }
        }
        $process.WaitForExit()
        $out = $outTask.GetAwaiter().GetResult()
        $err = $errTask.GetAwaiter().GetResult()
        return [pscustomobject]@{
            ExitCode = $process.ExitCode
            TimedOut = $false
            StdOut   = (Protect-Text $out)
            StdErr   = (Protect-Text $err)
        }
    } finally {
        $process.Dispose()
    }
}

function Ensure-Directory {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        [void](New-Item -ItemType Directory -Force -Path $Path)
    }
}

function Set-ProtectedAcl {
    param([string]$Path, [switch]$Directory)
    $null = & icacls.exe $Path /inheritance:r 2>&1
    if ($LASTEXITCODE -ne 0) { throw ('icacls /inheritance:r failed for ' + $Path) }
    # Agent VerifyProtectedFile now rejects individual user SIDs as untrusted
    # principals; protected config/token files must only grant SYSTEM and
    # BUILTIN\Administrators (plus the agent service SID where applicable).
    $principals = @('*S-1-5-18', '*S-1-5-32-544')
    foreach ($principal in $principals) {
        $spec = $principal + ':F'
        if ($Directory) { $spec = $principal + ':(OI)(CI)F' }
        $null = & icacls.exe $Path /grant:r $spec 2>&1
        if ($LASTEXITCODE -ne 0) { throw ('icacls /grant:r failed for ' + $Path + ' (' + $spec + ')') }
    }
}

function Ensure-ProtectedDirectory {
    param([string]$Path)
    Ensure-Directory $Path
    Set-ProtectedAcl -Path $Path -Directory
}

function Write-ProtectedTextFile {
    param([string]$Path, [string]$Content)
    $parent = Split-Path -Parent $Path
    if ($parent) { Ensure-ProtectedDirectory $parent }
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $encoding)
    Set-ProtectedAcl -Path $Path
}

function Assert-ProtectedAcl {
    param([string]$Path, [switch]$RequireInheritanceDisabled, [string]$Label = 'file')
    if (-not (Test-Path -LiteralPath $Path)) { throw ('ACL check failed: {0} not found at {1}' -f $Label, $Path) }
    $acl = Get-Acl -LiteralPath $Path
    if ($RequireInheritanceDisabled -and -not $acl.AreAccessRulesProtected) {
        throw ('ACL on {0} ({1}) does not disable inheritance; restrict it to SYSTEM/Administrators/current user' -f $Label, $Path)
    }
    $blocked = @('S-1-1-0', 'S-1-5-32-545', 'S-1-5-11', 'S-1-5-4', 'S-1-5-7', 'S-1-5-32-546', 'S-1-5-2')
    foreach ($rule in $acl.Access) {
        if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
        $sid = ''
        try { $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { $sid = '' }
        if ($blocked -contains $sid) {
            throw ('ACL on {0} ({1}) grants access to broad principal {2} ({3})' -f $Label, $Path, $rule.IdentityReference, $sid)
        }
    }
}

function Save-SanitizedText {
    param([string]$Name, [string]$Text)
    $dest = Join-Path $script:ResultDir $Name
    $parent = Split-Path -Parent $dest
    if ($parent -and -not (Test-Path -LiteralPath $parent)) { [void](New-Item -ItemType Directory -Force -Path $parent) }
    [System.IO.File]::WriteAllText($dest, (Protect-Text $Text), (New-Object System.Text.UTF8Encoding($false)))
    return $dest
}

function Save-SanitizedFile {
    param([string]$Source, [string]$Name, [int]$MaxBytes = 4194304)
    if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) { return $null }
    $text = ''
    try {
        $info = Get-Item -LiteralPath $Source
        $stream = [System.IO.File]::Open($Source, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            if ($info.Length -gt $MaxBytes) {
                [void]$stream.Seek(-$MaxBytes, [System.IO.SeekOrigin]::End)
                $text = "[harness] truncated to last $MaxBytes bytes`n"
            }
            $reader = New-Object System.IO.StreamReader($stream)
            $text += $reader.ReadToEnd()
        } finally { $stream.Dispose() }
    } catch {
        $text = ('[harness] unable to read {0}: {1}' -f $Source, $_.Exception.Message)
    }
    return (Save-SanitizedText -Name $Name -Text $text)
}

# ---------------------------------------------------------------------------
# Initialization, server API, config identity, installer/agent invocations
# ---------------------------------------------------------------------------
function Initialize-PathsAndGuards {
    $programFiles = Get-ProgramFilesDir
    $programData = Get-ProgramDataDir
    $productInstall = Join-Path (Join-Path $programFiles 'Rackonte') 'Agent'
    $productData = Join-Path (Join-Path $programData 'Rackonte') 'Agent'
    $productConfig = Join-Path $productData 'agent.json'

    if ($NativeDefaults) {
        if ([string]::IsNullOrWhiteSpace($ServiceName)) { $ServiceName = 'RackonteAgent' }
        if ([string]::IsNullOrWhiteSpace($HelperServiceName)) { $HelperServiceName = 'RackonteAgentUpdater' }
        if ([string]::IsNullOrWhiteSpace($InstallDir)) { $InstallDir = $productInstall }
        if ([string]::IsNullOrWhiteSpace($DataDir)) { $DataDir = $productData }
        if ([string]::IsNullOrWhiteSpace($ConfigPath)) { $ConfigPath = $productConfig }
    }

    $shortId = $script:RunId.Replace('-', '').Substring($script:RunId.Replace('-', '').Length - 6)
    if ([string]::IsNullOrWhiteSpace($TestRoot)) {
        if ($script:IsElevated) {
            $TestRoot = Join-Path (Join-Path $programData 'RackonteAgentTest') $script:RunId
        } else {
            $TestRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('RackonteAgentTest-' + $script:RunId)
        }
    }
    if ([string]::IsNullOrWhiteSpace($InstallDir)) { $InstallDir = Join-Path $TestRoot 'install' }
    if ([string]::IsNullOrWhiteSpace($DataDir)) { $DataDir = Join-Path $TestRoot 'data' }
    if ([string]::IsNullOrWhiteSpace($ConfigPath)) { $ConfigPath = Join-Path (Join-Path $TestRoot 'config') 'agent.json' }
    if ([string]::IsNullOrWhiteSpace($ServiceName)) { $ServiceName = 'RackonteAgentTest' + $shortId }
    if ([string]::IsNullOrWhiteSpace($HelperServiceName)) { $HelperServiceName = 'RackonteAgentTestUpdater' + $shortId }

    $script:TestRoot = Get-NormalizedPath $TestRoot
    $script:InstallDir = Get-NormalizedPath $InstallDir
    $script:DataDir = Get-NormalizedPath $DataDir
    $script:ConfigPath = Get-NormalizedPath $ConfigPath
    $script:ServiceName = $ServiceName.Trim()
    $script:HelperServiceName = $HelperServiceName.Trim()
    $script:ProductInstallDir = Get-NormalizedPath $productInstall
    $script:ProductDataDir = Get-NormalizedPath $productData
    $script:ProductConfigPath = Get-NormalizedPath $productConfig

    if ($script:ServiceName -notmatch '^[A-Za-z0-9_.-]{1,80}$') { throw "Invalid -ServiceName '$($script:ServiceName)'" }
    if ($script:HelperServiceName -notmatch '^[A-Za-z0-9_.-]{1,80}$') { throw "Invalid -HelperServiceName '$($script:HelperServiceName)'" }
    if ($script:ServiceName -ieq $script:HelperServiceName) { throw 'ServiceName and HelperServiceName must differ' }

    $usesDefaultServiceNames = ($script:ServiceName -ieq 'RackonteAgent') -or ($script:HelperServiceName -ieq 'RackonteAgentUpdater')
    if ($usesDefaultServiceNames -and -not $AllowDefaultServiceNames) {
        throw 'Using the product default service names (RackonteAgent/RackonteAgentUpdater) requires explicit -AllowDefaultServiceNames on a dedicated test machine.'
    }
    $usesDefaultInstall = Test-SamePath $script:InstallDir $script:ProductInstallDir
    $usesDefaultData = Test-SamePath $script:DataDir $script:ProductDataDir
    $usesDefaultConfig = Test-SamePath $script:ConfigPath $script:ProductConfigPath
    $withinDefaultInstall = Test-PathWithin $script:ProductInstallDir $script:InstallDir
    $withinDefaultData = (Test-PathWithin $script:ProductDataDir $script:DataDir) -or (Test-PathWithin $script:ProductDataDir $script:ConfigPath)
    $testRootInDefaults = (Test-PathWithin $script:ProductDataDir $script:TestRoot) -or (Test-PathWithin $script:ProductInstallDir $script:TestRoot)
    if (($usesDefaultInstall -or $usesDefaultData -or $usesDefaultConfig -or $withinDefaultInstall -or $withinDefaultData -or $testRootInDefaults) -and -not $AllowDefaultPaths) {
        throw 'Using product default ProgramFiles/ProgramData paths requires explicit -AllowDefaultPaths on a dedicated test machine.'
    }
    if (Test-PathWithin $script:TestRoot $script:ProductDataDir) {
        throw 'TestRoot must not contain the product data directory.'
    }
    if ([string]::IsNullOrWhiteSpace($ResultDir)) {
        $script:ResultDir = Join-Path (Join-Path (Get-Location).Path 'windows-agent-test-results') $script:RunId
    } else {
        $script:ResultDir = Get-NormalizedPath $ResultDir
    }

    $nativePaths = (Test-SamePath $script:InstallDir $script:ProductInstallDir) -and (Test-SamePath $script:DataDir $script:ProductDataDir) -and (Test-SamePath $script:ConfigPath $script:ProductConfigPath)
    $script:NativePathsConfigured = [bool]$nativePaths
    $script:NativeNamesConfigured = [bool](($script:ServiceName -ieq 'RackonteAgent') -and ($script:HelperServiceName -ieq 'RackonteAgentUpdater'))

    # Record pre-existing default resources before any state change.
    $prodRackonteInstallParent = Split-Path -Parent $script:ProductInstallDir
    $prodRackonteDataParent = Split-Path -Parent $script:ProductDataDir
    $script:ProductInstallParentExistedBefore = Test-Path -LiteralPath $prodRackonteInstallParent
    $script:ProductDataParentExistedBefore = Test-Path -LiteralPath $prodRackonteDataParent
    $script:ProductInstallExistedBefore = Test-Path -LiteralPath $script:ProductInstallDir
    $script:ProductDataExistedBefore = Test-Path -LiteralPath $script:ProductDataDir
    $script:ProductConfigExistedBefore = Test-Path -LiteralPath $script:ProductConfigPath
    $existingAgentSvc = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
    $existingHelperSvc = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
    $script:ExistingDefaultServices = @()
    if ($null -ne $existingAgentSvc) { $script:ExistingDefaultServices += 'RackonteAgent' }
    if ($null -ne $existingHelperSvc) { $script:ExistingDefaultServices += 'RackonteAgentUpdater' }
}

function Assert-NativeDefaultsSafe {
    $problems = @()
    if ($script:ExistingDefaultServices.Count -gt 0) { $problems += ('existing services: ' + ($script:ExistingDefaultServices -join ', ')) }
    if ($script:ProductInstallExistedBefore) { $problems += ('existing install dir: ' + $script:ProductInstallDir) }
    if ($script:ProductDataExistedBefore) { $problems += ('existing data dir: ' + $script:ProductDataDir) }
    if ($script:ProductConfigExistedBefore) { $problems += ('existing config: ' + $script:ProductConfigPath) }
    if ($problems.Count -gt 0) {
        throw ('Existing Rackonte installation detected on this machine (' + ($problems -join '; ') + '). Native-default tests refuse to touch it. Use isolated mode or a clean dedicated test VM.')
    }
}

function Get-NativeServiceBlockReason {
    if (-not $script:IsElevated) { return 'requires an elevated PowerShell session (Run as Administrator)' }
    if (-not $AllowDefaultServiceNames) { return 'native default service names are gated; pass -AllowDefaultServiceNames on a dedicated test machine' }
    if (-not $AllowDefaultPaths) { return 'native default ProgramData/ProgramFiles paths are gated; pass -AllowDefaultPaths on a dedicated test machine' }
    if (-not $script:NativeNamesConfigured) { return 'ServiceName/HelperServiceName must be RackonteAgent/RackonteAgentUpdater for native service tests' }
    if (-not $script:NativePathsConfigured) { return 'InstallDir/DataDir/ConfigPath must be the product defaults for native service tests (use -NativeDefaults together with -AllowDefaultServiceNames -AllowDefaultPaths)' }
    if ($script:ExistingDefaultServices.Count -gt 0 -or $script:ProductInstallExistedBefore -or $script:ProductDataExistedBefore -or $script:ProductConfigExistedBefore) {
        return 'an existing Rackonte installation is present; native-default tests refuse to modify it'
    }
    return ''
}

function Initialize-ResultDirectory {
    if (Test-Path -LiteralPath $script:ResultDir) {
        $items = @(Get-ChildItem -LiteralPath $script:ResultDir -Force -ErrorAction SilentlyContinue)
        if ($items.Count -gt 0) { throw ("ResultDir already exists and is not empty: {0}" -f $script:ResultDir) }
    } else {
        [void](New-Item -ItemType Directory -Force -Path $script:ResultDir)
    }
    $script:TranscriptFile = Join-Path $script:ResultDir 'harness.log'
    [System.IO.File]::WriteAllText($script:TranscriptFile, '', (New-Object System.Text.UTF8Encoding($false)))
    # Write sanitized environment header.
    $psVersion = $PSVersionTable.PSVersion.ToString()
    $osCaption = ''
    try { $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop; $osCaption = ($os.Caption + ' ' + $os.Version + ' build ' + $os.BuildNumber) } catch { $osCaption = [Environment]::OSVersion.VersionString }
    $envInfo = [ordered]@{
        runId                  = $script:RunId
        startedAt              = $script:RunStartedAt.ToString('o')
        computerName           = $env:COMPUTERNAME
        userName               = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        elevated               = $script:IsElevated
        is64BitProcess         = [Environment]::Is64BitProcess
        powershellVersion      = $psVersion
        powershellEdition      = $PSVersionTable.PSEdition
        os                     = $osCaption
        serverUrl              = $script:ServerBaseUrl
        artifactPath           = $ArtifactPath
        artifactVersion        = $script:ArtifactVersion
        artifactSha256         = $script:ArtifactSha256
        previousArtifactPath   = $PreviousArtifactPath
        previousArtifactVersion = $script:PreviousArtifactVersion
        installerPath          = $script:InstallerFile
        testRoot               = $script:TestRoot
        installDir             = $script:InstallDir
        dataDir                = $script:DataDir
        configPath             = $script:ConfigPath
        serviceName            = $script:ServiceName
        helperServiceName      = $script:HelperServiceName
        nativeDefaultsAllowed  = [bool]($AllowDefaultServiceNames -and $AllowDefaultPaths)
        allowReboot            = [bool]$AllowReboot
        soakSeconds            = $SoakSeconds
    }
    Save-SanitizedText -Name 'environment.json' -Text ($envInfo | ConvertTo-Json -Depth 8)
}

function Set-ProtocolTls12 {
    try {
        $current = [Net.ServicePointManager]::SecurityProtocol
        if (($current -band [Net.SecurityProtocolType]::Tls12) -eq 0) {
            [Net.ServicePointManager]::SecurityProtocol = $current -bor [Net.SecurityProtocolType]::Tls12
        }
    } catch { }
}

function Read-SecureStringPlain {
    param([securestring]$Secure)
    if ($null -eq $Secure) { return '' }
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

function Assert-ServerUrlSafe {
    param([string]$Candidate)
    if ([string]::IsNullOrWhiteSpace($Candidate)) { throw '-ServerUrl is required' }
    $uri = $null
    if (-not [System.Uri]::TryCreate($Candidate, [System.UriKind]::Absolute, [ref]$uri)) { throw 'ServerUrl is not a valid absolute URL' }
    if ($uri.Scheme -ne 'https' -and $uri.Scheme -ne 'http' -and $uri.Scheme -ne 'ws' -and $uri.Scheme -ne 'wss') {
        throw 'ServerUrl must use http, https, ws or wss'
    }
    if ($uri.UserInfo) { throw 'ServerUrl must not embed credentials' }
    if ($uri.AbsolutePath -ne '/' -and $uri.AbsolutePath -ne '') { throw 'ServerUrl must be a server origin without a path' }
    if ($uri.Query -or $uri.Fragment) { throw 'ServerUrl must not include query or fragment' }
    $hostName = $uri.Host.ToLowerInvariant()
    $isLoopback = $uri.IsLoopback -or $hostName -eq 'localhost' -or $hostName -eq '::1'
    $ip = $null
    $isPrivate = $false
    if ([System.Net.IPAddress]::TryParse($uri.Host, [ref]$ip)) {
        $bytes = $ip.GetAddressBytes()
        if ($ip.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
            if ($bytes[0] -eq 10) { $isPrivate = $true }
            elseif ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) { $isPrivate = $true }
            elseif ($bytes[0] -eq 192 -and $bytes[1] -eq 168) { $isPrivate = $true }
            elseif ($bytes[0] -eq 127) { $isPrivate = $true }
            elseif ($bytes[0] -eq 169 -and $bytes[1] -eq 254) { $isPrivate = $true }
            elseif ($bytes[0] -eq 100 -and $bytes[1] -ge 64 -and $bytes[1] -le 127) { $isPrivate = $true }
        } else {
            if ($ip.IsIPv6LinkLocal -or $ip.IsIPv6SiteLocal -or $ip.IsIPv6Loopback) { $isPrivate = $true }
            elseif (($bytes[0] -band 0xfe) -eq 0xfc) { $isPrivate = $true }
        }
    } else {
        foreach ($suffix in @('.local', '.lan', '.home', '.internal', '.test', '.ts.net')) {
            if ($hostName.EndsWith($suffix)) { $isPrivate = $true; break }
        }
    }
    if (-not $isLoopback -and -not $isPrivate -and -not $AllowNonPrivateServer) {
        throw "ServerUrl host '$hostName' is not loopback/private; refusing to use a potentially production server without explicit -AllowNonPrivateServer"
    }
    $scheme = $uri.Scheme
    if ($scheme -eq 'ws') { $scheme = 'http' } elseif ($scheme -eq 'wss') { $scheme = 'https' }
    if ($scheme -eq 'http' -and -not $isLoopback -and -not $AllowPlainHttpDevServer) {
        throw "Plain http is allowed only for loopback development servers; pass -AllowPlainHttpDevServer for private LAN development (TLS is never bypassed)"
    }
    $builder = New-Object System.UriBuilder($uri)
    $builder.Scheme = $scheme
    $builder.Path = ''
    $builder.Query = ''
    $builder.Fragment = ''
    $base = $builder.Uri.GetLeftPart([System.UriPartial]::Authority).TrimEnd('/')
    return $base
}

function Load-AdminCredentials {
    if ([string]::IsNullOrWhiteSpace($DevAdminEmail)) { return $false }
    $password = ''
    if ($null -ne $DevAdminPassword) {
        $password = Read-SecureStringPlain $DevAdminPassword
    } elseif (-not [string]::IsNullOrWhiteSpace($DevAdminPasswordFile)) {
        Assert-FileExists $DevAdminPasswordFile 'dev admin password file'
        Assert-ProtectedAcl -Path $DevAdminPasswordFile -RequireInheritanceDisabled -Label 'admin password file'
        $password = ([System.IO.File]::ReadAllText($DevAdminPasswordFile)).Trim()
    } elseif ($PromptDevAdminPassword) {
        $secure = Read-Host -AsSecureString 'Enter development server admin password'
        $password = Read-SecureStringPlain $secure
    } else {
        return $false
    }
    if ([string]::IsNullOrWhiteSpace($password)) { throw 'Dev admin password is empty' }
    Register-Secret $password
    $script:DevAdminEmail = $DevAdminEmail
    $script:DevAdminPassword = $password
    if ($script:DevAdminPasswordFile) { Register-Secret (Split-Path -Leaf $DevAdminPasswordFile) }
    return $true
}

function Connect-DevServerApi {
    if ($script:ApiSessionAvailable) { return $true }
    if (-not $script:DevAdminEmail -or -not $script:DevAdminPassword) { return $false }
    $uri = $script:ApiBaseUrl + '/api/auth/sign-in/email'
    $body = (@{ email = $script:DevAdminEmail; password = $script:DevAdminPassword } | ConvertTo-Json -Compress)
    $session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri $uri -Method Post -ContentType 'application/json' -Body $body -WebSession $session -TimeoutSec 20
        if ([int]$resp.StatusCode -ne 200) { throw ('HTTP ' + [string]$resp.StatusCode) }
    } catch {
        throw ('Development server admin sign-in failed: ' + (Protect-Text $_.Exception.Message))
    }
    $script:ApiSession = $session
    $script:ApiSessionAvailable = $true
    Write-HarnessLog 'INFO' ('Connected to development server admin API at ' + $script:ApiBaseUrl + ' as ' + $script:DevAdminEmail)
    return $true
}

function Require-DevApi {
    if (-not $script:ApiSessionAvailable) {
        Throw-Skip 'Development server admin API session is required for this check (provide -DevAdminEmail and -DevAdminPasswordFile/-DevAdminPassword/-PromptDevAdminPassword, or -UseDevEnrollmentApi)'
    }
}

function Invoke-DevApi {
    param(
        [string]$Method,
        [string]$Path,
        [object]$Body = $null,
        [switch]$AllowFailure,
        [int]$TimeoutSeconds = 20
    )
    if (-not $script:ApiSessionAvailable) { throw 'Development server admin session is not available' }
    $uri = $script:ApiBaseUrl + $Path
    $params = @{
        UseBasicParsing = $true
        Uri             = $uri
        Method          = $Method
        WebSession      = $script:ApiSession
        TimeoutSec      = $TimeoutSeconds
        ErrorAction     = 'Stop'
    }
    if ($null -ne $Body) {
        $params.ContentType = 'application/json'
        $params.Body = ($Body | ConvertTo-Json -Depth 20 -Compress)
    }
    try {
        $resp = Invoke-WebRequest @params
        $text = ''
        if ($resp.Content -is [byte[]]) { $text = [System.Text.Encoding]::UTF8.GetString($resp.Content) } else { $text = [string]$resp.Content }
        $json = $null
        if ($text.Trim().Length -gt 0) {
            try { $json = $text | ConvertFrom-Json } catch { $json = $text }
        }
        return [pscustomobject]@{ Success = $true; StatusCode = [int]$resp.StatusCode; Body = $json; Raw = (Protect-Text $text) }
    } catch {
        $status = 0
        $raw = ''
        try { if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode } } catch { }
        try { if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $raw = [string]$_.ErrorDetails.Message } } catch { }
        if (-not $raw) {
            try {
                if ($_.Exception.Response) {
                    $stream = $_.Exception.Response.GetResponseStream()
                    if ($stream) {
                        $reader = New-Object System.IO.StreamReader($stream)
                        $raw = $reader.ReadToEnd()
                    }
                }
            } catch { }
        }
        $safeRaw = Protect-Text $raw
        $safeMsg = Protect-Text $_.Exception.Message
        if ($AllowFailure) {
            return [pscustomobject]@{ Success = $false; StatusCode = $status; Body = $null; Raw = $safeRaw; Error = $safeMsg }
        }
        $snippet = $safeRaw
        if ($snippet.Length -gt 400) { $snippet = $snippet.Substring(0, 400) }
        throw ("Dev API {0} {1} failed (HTTP {2}): {3} {4}" -f $Method, $Path, $status, $safeMsg, $snippet)
    }
}

function Get-DevMachineDetail {
    param([string]$MachineId, [switch]$AllowMissing)
    $res = Invoke-DevApi -Method Get -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($MachineId)) -AllowFailure
    if (-not $res.Success) {
        if ($AllowMissing) { return $null }
        throw ('Unable to fetch machine {0} from dev server (HTTP {1}): {2}' -f $MachineId, $res.StatusCode, $res.Error)
    }
    return $res.Body
}

function Get-DevMachineConfiguration {
    param([string]$MachineId)
    $res = Invoke-DevApi -Method Get -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($MachineId) + '/configuration')
    return $res.Body
}

function Get-DevLatestSnapshot {
    param([string]$MachineId)
    $res = Invoke-DevApi -Method Get -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($MachineId) + '/latest')
    return $res.Body
}

function Get-DevMachines {
    $res = Invoke-DevApi -Method Get -Path '/api/v1/machines'
    return (Get-PropertyValue $res.Body 'machines' @())
}

function Approve-DevMachineIfPending {
    param([string]$MachineId)
    $detail = Get-DevMachineDetail -MachineId $MachineId -AllowMissing
    if ($null -eq $detail) { return }
    $status = [string](Get-PropertyValue $detail 'status' '')
    if ($status -eq 'pending') {
        Write-HarnessLog 'INFO' ('Machine ' + $MachineId + ' is pending; approving via dev server admin API')
        $null = Invoke-DevApi -Method Post -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($MachineId) + '/approve') -Body @{}
    }
}

function Get-NextEnrollmentToken {
    if ($script:UseDevEnrollmentApi) {
        if (-not $script:ApiSessionAvailable) { throw 'Dev enrollment API session is not available' }
        $label = 'windows-harness-' + $script:RunId + '-' + [string]($script:CreatedTokenIds.Count + 1)
        $res = Invoke-DevApi -Method Post -Path '/api/v1/enrollment-tokens' -Body @{ label = $label; ttlSeconds = 1800; autoApprove = $true; kind = 'enroll' }
        $token = [string](Get-PropertyValue $res.Body 'token' '')
        $id = [string](Get-PropertyValue $res.Body 'id' '')
        if ([string]::IsNullOrWhiteSpace($token)) { throw 'Dev enrollment API did not return an enrollment token' }
        Register-Secret $token
        if ($id) { [void]$script:CreatedTokenIds.Add($id) }
        return $token
    }
    if ($script:TokenQueueIndex -ge $script:EnrollmentTokenQueue.Count) {
        Throw-Skip 'No unused enrollment token available (tokens are single-use; provide -UseDevEnrollmentApi or a protected token file with one token per line)'
    }
    $token = [string]$script:EnrollmentTokenQueue[$script:TokenQueueIndex]
    $script:TokenQueueIndex++
    return $token
}

function Initialize-TokenSources {
    if ($UseDevEnrollmentApi) {
        if ([string]::IsNullOrWhiteSpace($DevAdminEmail)) { throw '-UseDevEnrollmentApi requires -DevAdminEmail and admin password source' }
        if (-not (Load-AdminCredentials)) { throw '-UseDevEnrollmentApi requires -DevAdminPasswordFile, -DevAdminPassword or -PromptDevAdminPassword' }
        if (-not (Connect-DevServerApi)) { throw 'Unable to connect dev server admin API' }
        return
    }
    if (-not [string]::IsNullOrWhiteSpace($EnrollmentTokenFile)) {
        Assert-FileExists $EnrollmentTokenFile 'enrollment token file'
        Assert-ProtectedAcl -Path $EnrollmentTokenFile -RequireInheritanceDisabled -Label 'enrollment token file'
        $lines = [System.IO.File]::ReadAllLines($EnrollmentTokenFile)
        foreach ($rawLine in $lines) {
            $line = $rawLine.Trim()
            if (-not $line) { continue }
            if ($line.Length -lt 8 -or $line.Length -gt 200 -or $line -match '\s') {
                throw 'Enrollment token file contains an invalid token line'
            }
            Register-Secret $line
            [void]$script:EnrollmentTokenQueue.Add($line)
        }
        if ($script:EnrollmentTokenQueue.Count -eq 0) { throw 'Enrollment token file is empty' }
        Write-HarnessLog 'INFO' ('Loaded ' + $script:EnrollmentTokenQueue.Count + ' protected enrollment token(s) from file')
        return
    }
    if ($null -ne $EnrollmentToken) {
        $token = Read-SecureStringPlain $EnrollmentToken
        if ($token.Length -lt 8 -or $token.Length -gt 200 -or $token -match '\s') { throw 'EnrollmentToken SecureString does not contain a valid token' }
        Register-Secret $token
        [void]$script:EnrollmentTokenQueue.Add($token)
        return
    }
    if ($PromptEnrollmentToken) {
        $secure = Read-Host -AsSecureString 'Enter Rackonte enrollment token'
        $token = Read-SecureStringPlain $secure
        if ($token.Length -lt 8 -or $token.Length -gt 200 -or $token -match '\s') { throw 'Entered enrollment token is invalid' }
        Register-Secret $token
        [void]$script:EnrollmentTokenQueue.Add($token)
        return
    }
    if (-not [string]::IsNullOrWhiteSpace($DevAdminEmail)) {
        [void](Load-AdminCredentials)
        [void](Connect-DevServerApi)
    }
}

function Get-ConfigObject {
    param([string]$Path)
    Assert-FileExists $Path 'agent config'
    return ([System.IO.File]::ReadAllText($Path) | ConvertFrom-Json)
}

function Get-ConfigIdentity {
    param([string]$Path)
    $cfg = Get-ConfigObject $Path
    $credential = [string](Get-PropertyValue $cfg 'credential' '')
    $token = [string](Get-PropertyValue $cfg 'enrollmentToken' '')
    if ($credential) { Register-Secret $credential }
    if ($token) { Register-Secret $token }
    return [pscustomobject]@{
        MachineId            = [string](Get-PropertyValue $cfg 'machineId' '')
        HasCredential        = -not [string]::IsNullOrWhiteSpace($credential)
        CredentialSha256     = (Get-StringSha256Hex $credential)
        HasEnrollmentToken   = -not [string]::IsNullOrWhiteSpace($token)
        ServerUrl            = [string](Get-PropertyValue $cfg 'serverUrl' '')
        DataDir              = [string](Get-PropertyValue $cfg 'dataDir' '')
        LogLevel             = [string](Get-PropertyValue $cfg 'logLevel' 'info')
        EnabledCollectors    = (Get-PropertyValue $cfg 'enabledCollectors' $null)
        Intervals            = (Get-PropertyValue $cfg 'intervals' $null)
    }
}

function Save-SanitizedConfigSummary {
    param([string]$ConfigPath, [string]$Name)
    if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { return }
    try {
        $cfg = Get-ConfigObject $ConfigPath
        $summary = [ordered]@{
            configPath             = $ConfigPath
            serverUrl              = [string](Get-PropertyValue $cfg 'serverUrl' '')
            dataDir                = [string](Get-PropertyValue $cfg 'dataDir' '')
            machineId              = [string](Get-PropertyValue $cfg 'machineId' '')
            credentialConfigured   = -not [string]::IsNullOrWhiteSpace([string](Get-PropertyValue $cfg 'credential' ''))
            enrollmentTokenPending = -not [string]::IsNullOrWhiteSpace([string](Get-PropertyValue $cfg 'enrollmentToken' ''))
            logLevel               = [string](Get-PropertyValue $cfg 'logLevel' '')
            bufferLimit            = (Get-PropertyValue $cfg 'bufferLimit' $null)
            dockerEnabled          = (Get-PropertyValue $cfg 'dockerEnabled' $null)
            updatesEnabled         = (Get-PropertyValue $cfg 'updatesEnabled' $null)
            allowInsecureTls       = (Get-PropertyValue $cfg 'allowInsecureTls' $false)
            enabledCollectors      = (Get-PropertyValue $cfg 'enabledCollectors' $null)
            intervals              = (Get-PropertyValue $cfg 'intervals' $null)
            localRestrictions      = (Get-PropertyValue $cfg 'localRestrictions' $null)
        }
        [void](Save-SanitizedText -Name $Name -Text ($summary | ConvertTo-Json -Depth 8))
    } catch {
        [void](Save-SanitizedText -Name $Name -Text ('[harness] unable to summarize config: ' + $_.Exception.Message))
    }
}

function Invoke-AgentCommand {
    param(
        [string]$Exe,
        [string]$Config,
        [string[]]$CommandArgs = @(),
        [object]$StdIn = $null,
        [int]$TimeoutSeconds = 60
    )
    $allArgs = @('--config', $Config) + $CommandArgs
    return Invoke-ProcessCapture -FilePath $Exe -ArgumentList $allArgs -StdIn $StdIn -TimeoutSeconds $TimeoutSeconds
}

function Get-DoctorReport {
    param([string]$Exe, [string]$Config)
    $res = Invoke-AgentCommand -Exe $Exe -Config $Config -CommandArgs @('doctor', '--json') -TimeoutSeconds 45
    $text = [string]$res.StdOut
    $start = $text.IndexOf('{')
    $end = $text.LastIndexOf('}')
    $parsed = $null
    if ($start -ge 0 -and $end -gt $start) {
        try { $parsed = ($text.Substring($start, $end - $start + 1) | ConvertFrom-Json) } catch { $parsed = $null }
    }
    return [pscustomobject]@{ ExitCode = $res.ExitCode; TimedOut = $res.TimedOut; Report = $parsed; RawStdOut = $text; RawStdErr = $res.StdErr }
}

function Invoke-InstallerScript {
    param([string[]]$Arguments = @(), [int]$TimeoutSeconds = 300)
    if (-not $script:InstallerFile) { Throw-Skip 'No installer script available (pass -InstallerPath or use a repo checkout with deploy/scripts/install-rackonte.ps1)' }
    Assert-FileExists $script:InstallerFile 'installer script'
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path -LiteralPath $psExe -PathType Leaf)) { $psExe = 'powershell.exe' }
    $pathLiteral = $script:InstallerFile.Replace("'", "''")
    $argParts = @()
    foreach ($arg in $Arguments) {
        $argParts += $arg
    }
    $append = ''
    foreach ($arg in $argParts) {
        $append += ' ' + $arg
    }
    $command = "`$sb = [scriptblock]::Create([System.IO.File]::ReadAllText('$pathLiteral')); & `$sb$append"
    $bytes = [System.Text.Encoding]::Unicode.GetBytes($command)
    $encoded = [Convert]::ToBase64String($bytes)
    return Invoke-ProcessCapture -FilePath $psExe -ArgumentList @('-NoProfile', '-NonInteractive', '-EncodedCommand', $encoded) -TimeoutSeconds $TimeoutSeconds
}

function Format-InstallerArgument {
    param([string]$Value)
    return ("'" + $Value.Replace("'", "''") + "'")
}

function New-TempProtectedTokenFile {
    param([string]$Token)
    $name = 'token-' + [guid]::NewGuid().ToString('N') + '.txt'
    $path = Join-Path (Join-Path $script:TestRoot 'secrets') $name
    Write-ProtectedTextFile -Path $path -Content ($Token + "`n")
    [void]$script:TempTokenFiles.Add($path)
    return $path
}

function Remove-TempTokenFiles {
    foreach ($path in $script:TempTokenFiles) {
        try {
            if (Test-Path -LiteralPath $path -PathType Leaf) {
                $len = (Get-Item -LiteralPath $path).Length
                if ($len -gt 0) { [System.IO.File]::WriteAllText($path, ('0' * [int]$len)) }
                Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
            }
        } catch { }
    }
}

function Remove-HarnessCreatedNativeResources {
    param([string]$Reason = 'cleanup')
    $built = Get-NativeServiceBlockReason
    if ($built -ne '' -and $built -notlike 'an existing Rackonte installation*') { return }
    if ($script:ProductInstallExistedBefore -or $script:ProductDataExistedBefore -or $script:ProductConfigExistedBefore -or $script:ExistingDefaultServices.Count -gt 0) { return }
    $installedExe = Join-Path $script:ProductInstallDir 'monitoring-agent.exe'
    $uninstallTool = $script:ArtifactPath
    if (-not $uninstallTool -or -not (Test-Path -LiteralPath $uninstallTool -PathType Leaf)) { $uninstallTool = $installedExe }
    if (Test-Path -LiteralPath $uninstallTool -PathType Leaf) {
        try {
            $null = Invoke-AgentCommand -Exe $uninstallTool -Config $script:ProductConfigPath -CommandArgs @('service', 'uninstall', '--purge') -TimeoutSeconds 90
        } catch { }
    }
    foreach ($svcName in @('RackonteAgent', 'RackonteAgentUpdater')) {
        $svc = Get-Service -Name $svcName -ErrorAction SilentlyContinue
        if ($null -ne $svc) {
            try { if ($svc.Status -ne 'Stopped') { Stop-Service -Name $svcName -Force -ErrorAction SilentlyContinue } } catch { }
            try { $null = & sc.exe delete $svcName 2>&1 } catch { }
        }
    }
    if (Test-Path -LiteralPath $script:ProductInstallDir) {
        try { Remove-Item -LiteralPath $script:ProductInstallDir -Recurse -Force -ErrorAction Stop } catch { Add-CleanupNote ('could not remove ' + $script:ProductInstallDir + ': ' + $_.Exception.Message) }
    }
    if (Test-Path -LiteralPath $script:ProductDataDir) {
        try { Remove-Item -LiteralPath $script:ProductDataDir -Recurse -Force -ErrorAction Stop } catch { Add-CleanupNote ('could not remove ' + $script:ProductDataDir + ': ' + $_.Exception.Message) }
    }
    if (-not $script:ProductInstallParentExistedBefore) {
        $parent = Split-Path -Parent $script:ProductInstallDir
        if ((Test-Path -LiteralPath $parent) -and (@(Get-ChildItem -LiteralPath $parent -Force -ErrorAction SilentlyContinue).Count -eq 0)) {
            Remove-Item -LiteralPath $parent -Force -ErrorAction SilentlyContinue
        }
    }
    if (-not $script:ProductDataParentExistedBefore) {
        $parent = Split-Path -Parent $script:ProductDataDir
        if ((Test-Path -LiteralPath $parent) -and (@(Get-ChildItem -LiteralPath $parent -Force -ErrorAction SilentlyContinue).Count -eq 0)) {
            Remove-Item -LiteralPath $parent -Force -ErrorAction SilentlyContinue
        }
    }
}

function Collect-ContextLogs {
    param($Context, [string]$Tag)
    if ($null -eq $Context) { return }
    if ($Context.Mode -eq 'foreground') {
        if (Test-Path -LiteralPath $Context.StdoutPath -PathType Leaf) { [void](Save-SanitizedFile -Source $Context.StdoutPath -Name ('logs\' + $Tag + '-stdout.log')) }
        if (Test-Path -LiteralPath $Context.StderrPath -PathType Leaf) { [void](Save-SanitizedFile -Source $Context.StderrPath -Name ('logs\' + $Tag + '-stderr.log')) }
        [void](Save-SanitizedConfigSummary -ConfigPath $Context.ConfigPath -Name ('logs\' + $Tag + '-config-summary.json'))
    } else {
        $logDir = Join-Path $script:ProductDataDir 'logs'
        if (Test-Path -LiteralPath $logDir) {
            $files = @(Get-ChildItem -LiteralPath $logDir -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime)
            $index = 0
            foreach ($file in $files) {
                $index++
                if ($index -gt 20) { break }
                [void](Save-SanitizedFile -Source $file.FullName -Name ('logs\' + $Tag + '-' + $file.Name))
            }
        }
        [void](Save-SanitizedConfigSummary -ConfigPath $Context.ConfigPath -Name ('logs\' + $Tag + '-config-summary.json'))
        try {
            $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = 'RackonteAgent'; StartTime = $script:RunStartedAt } -ErrorAction SilentlyContinue | Select-Object -First 200)
            if ($events.Count -gt 0) {
                $lines = @()
                foreach ($ev in $events) {
                    $lines += ('{0} [{1}] {2}' -f $ev.TimeCreated.ToString('o'), $ev.LevelDisplayName, ($ev.Message -replace "`r?`n", ' | '))
                }
                [void](Save-SanitizedText -Name ('logs\' + $Tag + '-eventlog.txt') -Text ($lines -join [Environment]::NewLine))
            }
        } catch { }
    }
}

function Get-ContextLogText {
    param($Context)
    $text = ''
    if ($null -eq $Context) { return '' }
    if ($Context.Mode -eq 'foreground') {
        foreach ($p in @($Context.StdoutPath, $Context.StderrPath)) {
            if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) {
                try {
                    $fs = [System.IO.File]::Open($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                    try { $reader = New-Object System.IO.StreamReader($fs); $text += $reader.ReadToEnd() + "`n" } finally { $fs.Dispose() }
                } catch { }
            }
        }
    } else {
        $logDir = Join-Path $script:ProductDataDir 'logs'
        if (Test-Path -LiteralPath $logDir) {
            foreach ($file in @(Get-ChildItem -LiteralPath $logDir -File -ErrorAction SilentlyContinue)) {
                try {
                    $fs = [System.IO.File]::Open($file.FullName, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                    try { $reader = New-Object System.IO.StreamReader($fs); $text += $reader.ReadToEnd() + "`n" } finally { $fs.Dispose() }
                } catch { }
            }
        }
    }
    return (Protect-Text $text)
}
# ---------------------------------------------------------------------------
# Agent contexts: isolated foreground and native service lifecycle
# ---------------------------------------------------------------------------
function Test-ProcessRunning {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return $false }
    try {
        $p = Get-Process -Id $ProcessId -ErrorAction Stop
        if ($null -eq $p) { return $false }
        return (-not $p.HasExited)
    } catch {
        return $false
    }
}

function Copy-ArtifactToProtectedPath {
    param([string]$Source, [string]$Destination)
    $parent = Split-Path -Parent $Destination
    Ensure-ProtectedDirectory $parent
    Copy-Item -LiteralPath $Source -Destination $Destination -Force
    Set-ProtectedAcl -Path $Destination
}

function Start-ForegroundProcess {
    param($Context)
    Assert-FileExists $Context.BinaryPath 'foreground agent binary'
    Assert-FileExists $Context.ConfigPath 'foreground agent config'
    $argLine = '--config "' + $Context.ConfigPath + '" run'
    $proc = Start-Process -FilePath $Context.BinaryPath -ArgumentList $argLine -RedirectStandardOutput $Context.StdoutPath -RedirectStandardError $Context.StderrPath -PassThru -WindowStyle Hidden
    $Context.ProcessId = [int]$proc.Id
    $Context.StartedAt = Get-Date
    $Context.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    Start-Sleep -Milliseconds 800
    if (-not (Test-ProcessRunning $Context.ProcessId)) {
        $logText = Get-ContextLogText $Context
        if ($logText.Length -gt 1200) { $logText = $logText.Substring($logText.Length - 1200) }
        throw ('Foreground agent exited immediately (pid ' + [string]$Context.ProcessId + '): ' + $logText)
    }
}

function Stop-ForegroundProcess {
    param($Context)
    if ($null -eq $Context) { return }
    if ($Context.ProcessId -and (Test-ProcessRunning $Context.ProcessId)) {
        try { Stop-Process -Id $Context.ProcessId -Force -ErrorAction Stop } catch { }
        try { Wait-Process -Id $Context.ProcessId -Timeout 10 -ErrorAction SilentlyContinue } catch { }
    }
    $Context.ProcessId = 0
}

function New-ForegroundContext {
    $root = Join-Path $script:TestRoot 'foreground'
    $ctx = [pscustomobject]@{
        Mode           = 'foreground'
        Root           = $root
        InstallDir     = Join-Path $root 'install'
        DataDir        = Join-Path $root 'data'
        ConfigPath     = Join-Path (Join-Path $root 'config') 'agent.json'
        BinaryPath     = Join-Path (Join-Path $root 'install') 'monitoring-agent.exe'
        StdoutPath     = Join-Path $root 'agent-stdout.log'
        StderrPath     = Join-Path $root 'agent-stderr.log'
        ProcessId      = 0
        StartedAt      = $null
        StartedAtMs    = 0
        MachineId      = ''
        CredentialSha  = ''
        Enrolled       = $false
        Stopped        = $false
    }
    Copy-ArtifactToProtectedPath -Source $ArtifactPath -Destination $ctx.BinaryPath
    Ensure-ProtectedDirectory $ctx.DataDir
    Ensure-ProtectedDirectory (Split-Path -Parent $ctx.ConfigPath)
    $config = [ordered]@{
        serverUrl      = $script:ServerBaseUrl
        dataDir        = $ctx.DataDir
        dockerEnabled  = $true
        updatesEnabled = $true
        bufferLimit    = 720
        logLevel       = 'info'
    }
    Write-ProtectedTextFile -Path $ctx.ConfigPath -Content (($config | ConvertTo-Json -Depth 5) + "`n")
    Assert-ProtectedAcl -Path $ctx.ConfigPath -RequireInheritanceDisabled -Label 'agent config'

    $token = Get-NextEnrollmentToken
    $res = Invoke-AgentCommand -Exe $ctx.BinaryPath -Config $ctx.ConfigPath -CommandArgs @('enroll') -StdIn $token -TimeoutSeconds 90
    if ($res.ExitCode -ne 0) {
        $detail = ($res.StdErr + ' ' + $res.StdOut).Trim()
        if ($detail.Length -gt 800) { $detail = $detail.Substring($detail.Length - 800) }
        throw ('Foreground enrollment failed (exit ' + [string]$res.ExitCode + '): ' + $detail)
    }
    Assert-Contains $res.StdOut 'Enrollment complete' 'enrollment output'
    $identity = Get-ConfigIdentity $ctx.ConfigPath
    Assert-NotNullOrEmpty $identity.MachineId 'machineId persisted after enrollment'
    Assert-True $identity.HasCredential 'machine credential persisted after enrollment'
    Assert-False $identity.HasEnrollmentToken 'single-use enrollment token removed after enrollment'
    Assert-ProtectedAcl -Path $ctx.ConfigPath -RequireInheritanceDisabled -Label 'agent config after enrollment'
    $ctx.MachineId = $identity.MachineId
    $ctx.CredentialSha = $identity.CredentialSha256
    $ctx.Enrolled = $true
    if (-not $script:CreatedMachineIds.Contains($ctx.MachineId)) { [void]$script:CreatedMachineIds.Add($ctx.MachineId) }
    Start-ForegroundProcess $ctx
    Write-HarnessLog 'INFO' ('Started isolated foreground agent pid=' + $ctx.ProcessId + ' machineId=' + $ctx.MachineId)
    return $ctx
}

function Get-OrStartForegroundAgent {
    if ($null -eq $script:Foreground) {
        $script:Foreground = New-ForegroundContext
    } elseif (-not (Test-ProcessRunning $script:Foreground.ProcessId)) {
        Start-ForegroundProcess $script:Foreground
    }
    $script:Foreground.Stopped = $false
    return $script:Foreground
}

function New-ServiceContext {
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    Assert-NativeDefaultsSafe
    $ctx = [pscustomobject]@{
        Mode           = 'service'
        Root           = $script:ProductDataDir
        InstallDir     = $script:ProductInstallDir
        DataDir        = $script:ProductDataDir
        ConfigPath     = $script:ProductConfigPath
        BinaryPath     = (Join-Path $script:ProductInstallDir 'monitoring-agent.exe')
        StdoutPath     = ''
        StderrPath     = ''
        ProcessId      = 0
        StartedAt      = $null
        StartedAtMs    = 0
        MachineId      = ''
        CredentialSha  = ''
        Enrolled       = $false
        Stopped        = $false
        Uninstalled    = $false
        Method         = ''
    }
    $script:NativeInstallAttempted = $true
    $token = Get-NextEnrollmentToken
    $installerError = ''
    if ($script:InstallerFile) {
        Write-HarnessLog 'INFO' 'Installing native Windows service via installer script (offline artifact verified by SHA-256)'
        $tokenFile = New-TempProtectedTokenFile -Token $token
        $installerArgs = @(
            '-ServerUrl', (Format-InstallerArgument $script:ServerBaseUrl),
            '-ArtifactPath', (Format-InstallerArgument $ArtifactPath),
            '-ArtifactSha256', (Format-InstallerArgument $script:ArtifactSha256),
            '-EnrollmentTokenFile', (Format-InstallerArgument $tokenFile)
        )
        $res = Invoke-InstallerScript -Arguments $installerArgs -TimeoutSeconds 300
        Remove-TempTokenFiles
        if (Test-Path -LiteralPath (Join-Path (Join-Path $script:ProductDataDir 'logs') 'install.log') -PathType Leaf) {
            [void](Save-SanitizedFile -Source (Join-Path (Join-Path $script:ProductDataDir 'logs') 'install.log') -Name 'logs\installer-fresh.log')
        }
        if ($res.ExitCode -ne 0) {
            $detail = ($res.StdErr + ' ' + $res.StdOut).Trim()
            if ($detail.Length -gt 900) { $detail = $detail.Substring($detail.Length - 900) }
            $installerError = ('Installer failed (exit ' + [string]$res.ExitCode + '): ' + $detail)
        } else {
            $ctx.Method = 'installer'
        }
    } else {
        Write-HarnessLog 'INFO' 'Installer script not available; installing native service via agent enroll + service install CLI'
    }
    if (-not $ctx.Method) {
        if ($installerError) {
            # Installer may have partially cleaned up; try direct agent CLI only if no services remain.
            $svcCheck = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
            if ($null -ne $svcCheck) { throw $installerError }
            throw $installerError
        }
        Ensure-ProtectedDirectory (Split-Path -Parent $ctx.ConfigPath)
        $config = [ordered]@{
            serverUrl      = $script:ServerBaseUrl
            dataDir        = $ctx.DataDir
            dockerEnabled  = $true
            updatesEnabled = $true
            bufferLimit    = 720
            logLevel       = 'info'
        }
        Write-ProtectedTextFile -Path $ctx.ConfigPath -Content (($config | ConvertTo-Json -Depth 5) + "`n")
        $res = Invoke-AgentCommand -Exe $ArtifactPath -Config $ctx.ConfigPath -CommandArgs @('enroll') -StdIn $token -TimeoutSeconds 90
        if ($res.ExitCode -ne 0) {
            throw ('Service enrollment failed (exit ' + [string]$res.ExitCode + '): ' + (($res.StdErr + ' ' + $res.StdOut).Trim()))
        }
        $res = Invoke-AgentCommand -Exe $ArtifactPath -Config $ctx.ConfigPath -CommandArgs @('service', 'install') -TimeoutSeconds 120
        if ($res.ExitCode -ne 0) {
            throw ('Service install failed (exit ' + [string]$res.ExitCode + '): ' + (($res.StdErr + ' ' + $res.StdOut).Trim()))
        }
        $res = Invoke-AgentCommand -Exe $ctx.BinaryPath -Config $ctx.ConfigPath -CommandArgs @('service', 'start') -TimeoutSeconds 120
        if ($res.ExitCode -ne 0) {
            throw ('Service start failed (exit ' + [string]$res.ExitCode + '): ' + (($res.StdErr + ' ' + $res.StdOut).Trim()))
        }
        $ctx.Method = 'agent-cli'
    }
    $script:NativeFreshInstalledByHarness = $true
    Assert-FileExists $ctx.BinaryPath 'installed agent binary'
    $identity = Get-ConfigIdentity $ctx.ConfigPath
    Assert-NotNullOrEmpty $identity.MachineId 'service machineId persisted after installation'
    Assert-True $identity.HasCredential 'service machine credential persisted after installation'
    Assert-False $identity.HasEnrollmentToken 'single-use token removed from service config'
    Assert-ProtectedAcl -Path $ctx.ConfigPath -RequireInheritanceDisabled -Label 'service agent config'
    $ctx.MachineId = $identity.MachineId
    $ctx.CredentialSha = $identity.CredentialSha256
    $ctx.Enrolled = $true
    if (-not $script:CreatedMachineIds.Contains($ctx.MachineId)) { [void]$script:CreatedMachineIds.Add($ctx.MachineId) }
    $ctx.StartedAt = Get-Date
    $ctx.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $ctx.ProcessId = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    Write-HarnessLog 'INFO' ('Native service installed (' + $ctx.Method + ') machineId=' + $ctx.MachineId + ' pid=' + [string]$ctx.ProcessId)
    return $ctx
}

function Get-ServiceProcessId {
    param([string]$ServiceName)
    try {
        $svc = Get-CimInstance Win32_Service -Filter ("Name='" + $ServiceName + "'") -ErrorAction Stop
        if ($null -ne $svc) { return [int]$svc.ProcessId }
    } catch { }
    return 0
}

function Get-OrStartServiceAgent {
    if ($null -eq $script:ServiceCtx) {
        $script:ServiceCtx = New-ServiceContext
    } elseif ($script:ServiceCtx.Uninstalled) {
        Throw-Skip 'Service was already uninstalled by an earlier scenario'
    } else {
        $block = Get-NativeServiceBlockReason
        if ($block -ne '') { Throw-Skip $block }
        $svc = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
        if ($null -eq $svc) {
            # Reinstall using retained config/binary if possible.
            if (Test-Path -LiteralPath $script:ServiceCtx.BinaryPath -PathType Leaf) {
                Throw-Skip 'Agent service is not installed; run ServiceFreshInstallEnrollStart or reinstall scenario'
            }
            $script:ServiceCtx = New-ServiceContext
        } elseif ($svc.Status -ne 'Running') {
            $res = Invoke-AgentCommand -Exe $script:ServiceCtx.BinaryPath -Config $script:ServiceCtx.ConfigPath -CommandArgs @('service', 'start') -TimeoutSeconds 120
            if ($res.ExitCode -ne 0) { throw ('Service start failed: ' + (($res.StdErr + ' ' + $res.StdOut).Trim())) }
            $script:ServiceCtx.ProcessId = Get-ServiceProcessId -ServiceName 'RackonteAgent'
        }
    }
    $script:ServiceCtx.Stopped = $false
    return $script:ServiceCtx
}

function Wait-ServiceRunning {
    param([string]$Name = 'RackonteAgent', [int]$TimeoutSeconds = 45)
    $svc = Get-Service -Name $Name -ErrorAction SilentlyContinue
    if ($null -eq $svc) { throw ('Service not found: ' + $Name) }
    $svc.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Running, [TimeSpan]::FromSeconds($TimeoutSeconds))
    $svc.Refresh()
    if ($svc.Status -ne 'Running') { throw ('Service ' + $Name + ' is not running (status ' + [string]$svc.Status + ')') }
    return $svc
}

function Assert-ServiceRegistration {
    param($Context)
    $svc = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
    if ($null -eq $svc) { throw 'RackonteAgent service is not registered' }
    Assert-Equal ([string]$svc.Status) 'Running' 'RackonteAgent service state'
    $helper = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
    if ($null -eq $helper) { throw 'RackonteAgentUpdater helper service is not registered' }
    Assert-Equal ([string]$helper.Status) 'Running' 'RackonteAgentUpdater service state'
    $cim = Get-CimInstance Win32_Service -Filter "Name='RackonteAgent'" -ErrorAction Stop
    $helperCim = Get-CimInstance Win32_Service -Filter "Name='RackonteAgentUpdater'" -ErrorAction Stop
    Assert-Equal ([string]$cim.StartMode) 'Auto' 'RackonteAgent startup mode'
    Assert-Equal ([string]$helperCim.StartMode) 'Auto' 'RackonteAgentUpdater startup mode'
    Assert-Contains ([string]$cim.PathName) $Context.BinaryPath 'service binary path'
    Assert-Contains ([string]$cim.PathName) '--config' 'service command line contains --config'
    Assert-Contains ([string]$cim.PathName) 'run' 'service command line contains run'
    Assert-Contains ([string]$helperCim.PathName) $Context.BinaryPath 'helper binary path'
    $startName = [string]$cim.StartName
    if ($startName -notmatch '(?i)(NT SERVICE\\RackonteAgent|LocalSystem)$') {
        throw ('Unexpected agent service account: ' + $startName)
    }
    Assert-Equal ([string]$helperCim.StartName) 'LocalSystem' 'helper service account'
    Assert-FileExists $Context.BinaryPath 'installed agent binary'
    $installedHash = Get-FileSha256Hex $Context.BinaryPath
    Assert-Equal $installedHash $script:ArtifactSha256 'installed binary matches artifact SHA-256'
    return [pscustomobject]@{ AgentStartName = $startName; HelperStartName = [string]$helperCim.StartName }
}

function Wait-MachineOnline {
    param($Context, [int]$TimeoutSeconds = 0)
    Require-DevApi
    if ($TimeoutSeconds -le 0) { $TimeoutSeconds = $TelemetryTimeoutSeconds }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $lastStatus = ''
    $approved = $false
    do {
        $detail = Get-DevMachineDetail -MachineId $Context.MachineId -AllowMissing
        if ($null -eq $detail) {
            $lastStatus = 'not-found'
        } else {
            $lastStatus = [string](Get-PropertyValue $detail 'status' '')
            if ($lastStatus -eq 'online') { return $detail }
            if ($lastStatus -eq 'degraded') {
                # Keep waiting briefly for collectors to settle, but surface degraded as failure below.
            }
            if ($lastStatus -eq 'pending' -and -not $approved) {
                $approved = $true
                Approve-DevMachineIfPending -MachineId $Context.MachineId
            }
        }
        Start-Sleep -Milliseconds 750
    } while ((Get-Date) -lt $deadline)
    throw ('Timed out waiting for machine ' + $Context.MachineId + ' to become online (last status: ' + $lastStatus + ')')
}

function Wait-FreshTelemetry {
    param($Context, [int]$TimeoutSeconds = 0)
    Require-DevApi
    if ($TimeoutSeconds -le 0) { $TimeoutSeconds = $TelemetryTimeoutSeconds }
    $sinceMs = $Context.StartedAtMs - 10000
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $lastInfo = 'no telemetry snapshot yet'
    do {
        $latest = Get-DevLatestSnapshot -MachineId $Context.MachineId
        $snapshot = Get-PropertyValue $latest 'snapshot' $null
        if ($null -ne $snapshot) {
            $receivedAt = [int64](Get-PropertyValue $snapshot 'receivedAt' 0)
            $observedAt = [int64](Get-PropertyValue $snapshot 'observedAt' 0)
            if ($receivedAt -ge $sinceMs) {
                return $latest
            }
            $lastInfo = ('snapshot receivedAt=' + [string]$receivedAt + ' older than run start ' + [string]$sinceMs)
        }
        Start-Sleep -Milliseconds 1000
    } while ((Get-Date) -lt $deadline)
    throw ('Timed out waiting for fresh telemetry for ' + $Context.MachineId + ' (' + $lastInfo + ')')
}

function Assert-ConnectivityAndTelemetryCore {
    param($Context)
    $detail = Wait-MachineOnline -Context $Context
    $summary = [ordered]@{
        machineId      = [string](Get-PropertyValue $detail 'id' '')
        hostname       = [string](Get-PropertyValue $detail 'hostname' '')
        platform       = [string](Get-PropertyValue $detail 'platform' '')
        os             = [string](Get-PropertyValue $detail 'os' '')
        osVersion      = [string](Get-PropertyValue $detail 'osVersion' '')
        kernel         = [string](Get-PropertyValue $detail 'kernel' '')
        architecture   = [string](Get-PropertyValue $detail 'architecture' '')
        agentVersion   = [string](Get-PropertyValue $detail 'agentVersion' '')
        protocolVersion = (Get-PropertyValue $detail 'protocolVersion' $null)
        capabilities   = @(Get-PropertyValue $detail 'capabilities' @())
        status         = [string](Get-PropertyValue $detail 'status' '')
        firstSeenAt    = (Get-PropertyValue $detail 'firstSeenAt' $null)
    }
    Assert-Equal $summary.machineId $Context.MachineId 'server machine id matches local config'
    Assert-Equal $summary.status 'online' 'machine status'
    Assert-Equal $summary.platform 'windows' 'machine platform identity'
    Assert-Equal $summary.architecture 'x86_64' 'normalized Windows architecture'
    Assert-Match $summary.os 'Windows' 'friendly Windows OS name'
    Assert-NotNullOrEmpty $summary.osVersion 'Windows OS version'
    Assert-NotNullOrEmpty $summary.kernel 'Windows kernel version'
    Assert-NotNullOrEmpty $summary.hostname 'hostname'
    Assert-True ($summary.capabilities -contains 'platform.windows') ('capabilities include platform.windows (' + ($summary.capabilities -join ',') + ')')
    Assert-True ($summary.capabilities -contains 'commands') 'capabilities include commands'
    Assert-True ($summary.capabilities -contains 'monitoring_config.v1') 'capabilities include monitoring_config.v1'
    Assert-Equal ([string]$summary.agentVersion) $script:ArtifactVersion 'reported agent version matches artifact --version'
    Assert-Equal ([int]$summary.protocolVersion) 1 'protocol version'

    $latest = Wait-FreshTelemetry -Context $Context
    $snapshot = Get-PropertyValue $latest 'snapshot' $null
    $cores = [Environment]::ProcessorCount
    if ($cores -lt 1) { $cores = 1 }
    $cpu = Get-PropertyValue $snapshot 'cpuPct' $null
    Assert-True ($null -ne $cpu) 'cpuPct is reported'
    Assert-True (([double]$cpu -ge 0) -and ([double]$cpu -le (100 * $cores))) ('cpuPct in plausible range: ' + [string]$cpu)
    $memTotal = [int64](Get-PropertyValue $snapshot 'memoryTotalBytes' 0)
    $memUsed = [int64](Get-PropertyValue $snapshot 'memoryUsedBytes' 0)
    Assert-True ($memTotal -gt 0) 'memoryTotalBytes > 0'
    Assert-True ($memUsed -gt 0) 'memoryUsedBytes > 0 (no fabricated zero)'
    Assert-True ($memUsed -le $memTotal) 'memoryUsedBytes <= memoryTotalBytes'
    $storageTotal = [int64](Get-PropertyValue $snapshot 'storageTotalBytes' 0)
    Assert-True ($storageTotal -gt 0) 'storageTotalBytes > 0'
    $processCount = Get-PropertyValue $snapshot 'processCount' $null
    Assert-True (($null -ne $processCount) -and ([int]$processCount -gt 0)) 'processCount > 0'
    $uptime = [int64](Get-PropertyValue $snapshot 'uptimeSeconds' 0)
    Assert-True ($uptime -gt 0) 'uptimeSeconds > 0'
    $temp = Get-PropertyValue $snapshot 'temperatureMaxC' $null
    if ($null -ne $temp) {
        Assert-True (([double]$temp -gt 0) -and ([double]$temp -lt 150)) ('temperatureMaxC is plausible and never fabricated 0C: ' + [string]$temp)
    }
    $perCore = @(Get-PropertyValue $snapshot 'perCore' @())
    Assert-True ($perCore.Count -gt 0) 'perCore array is populated'
    Save-SanitizedText -Name 'telemetry-snapshot.json' -Text ($latest | ConvertTo-Json -Depth 12)
    return [pscustomobject]@{ Detail = $detail; Snapshot = $snapshot }
}

function Get-ReportedCollectors {
    param([string]$MachineId, [int]$TimeoutSeconds = 0)
    Require-DevApi
    if ($TimeoutSeconds -le 0) { $TimeoutSeconds = $TelemetryTimeoutSeconds }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $lastCfg = $null
    do {
        $cfg = Get-DevMachineConfiguration -MachineId $MachineId
        $lastCfg = $cfg
        $reported = Get-PropertyValue $cfg 'reported' $null
        $supported = @(Get-PropertyValue $reported 'supportedCollectors' @())
        $collectors = @(Get-PropertyValue $reported 'collectors' @())
        if ($supported.Count -gt 0 -and $collectors.Count -gt 0) {
            $keys = @()
            foreach ($c in $collectors) { $keys += [string](Get-PropertyValue $c 'key' '') }
            if (($keys -contains 'cpu') -and ($keys -contains 'memory')) {
                return $cfg
            }
        }
        Start-Sleep -Milliseconds 1000
    } while ((Get-Date) -lt $deadline)
    return $lastCfg
}

function Get-CollectorMap {
    param($Configuration)
    $map = @{}
    $reported = Get-PropertyValue $Configuration 'reported' $null
    $collectors = @(Get-PropertyValue $reported 'collectors' @())
    foreach ($c in $collectors) {
        $key = [string](Get-PropertyValue $c 'key' '')
        if ($key) { $map[$key] = $c }
    }
    return $map
}

function Test-CommandOrPathAvailable {
    param([string]$Name, [string[]]$ExtraPaths = @())
    $cmd = Get-Command ($Name + '.exe') -ErrorAction SilentlyContinue
    if ($null -ne $cmd) { return $true }
    foreach ($p in $ExtraPaths) {
        if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) { return $true }
    }
    return $false
}

function Get-OptionalDependencyPresence {
    $programFiles = Get-ProgramFilesDir
    $docker = Test-CommandOrPathAvailable -Name 'docker' -ExtraPaths @((Join-Path (Join-Path $programFiles 'Docker') 'Docker\resources\bin\docker.exe'))
    $dockerService = $null
    try { $dockerService = Get-Service -Name 'com.docker.service' -ErrorAction SilentlyContinue } catch { }
    $dockerPipe = $false
    try {
        $pipes = [System.IO.Directory]::GetFiles('\\.\pipe\')
        foreach ($p in $pipes) { if ($p -match '(?i)docker') { $dockerPipe = $true; break } }
    } catch { }
    $dockerPresent = ($docker -or ($null -ne $dockerService) -or $dockerPipe)

    $tailscaleCmd = Test-CommandOrPathAvailable -Name 'tailscale' -ExtraPaths @((Join-Path (Join-Path $programFiles 'Tailscale') 'tailscale.exe'))
    $tailscaleSvc = $null
    try { $tailscaleSvc = Get-Service -Name 'Tailscale' -ErrorAction SilentlyContinue } catch { }
    if ($null -eq $tailscaleSvc) {
        try { $tailscaleSvc = Get-Service -Name 'tailscaled' -ErrorAction SilentlyContinue } catch { }
    }
    $tailscalePresent = ($tailscaleCmd -or ($null -ne $tailscaleSvc))

    $iperf3 = Test-CommandOrPathAvailable -Name 'iperf3' -ExtraPaths @((Join-Path (Join-Path $programFiles 'iperf3') 'iperf3.exe'))
    return [pscustomobject]@{
        DockerPresent    = [bool]$dockerPresent
        TailscalePresent = [bool]$tailscalePresent
        Iperf3Present    = [bool]$iperf3
    }
}

function Assert-WindowsCollectorSupport {
    param($Context)
    $cfg = Get-ReportedCollectors -MachineId $Context.MachineId
    Assert-True ($null -ne $cfg) 'machine configuration DTO available'
    $platformInfo = Get-PropertyValue $cfg 'platform' $null
    $platformValue = [string](Get-PropertyValue $platformInfo 'platform' '')
    Assert-Equal $platformValue 'windows' 'configuration platform value'
    $reported = Get-PropertyValue $cfg 'reported' $null
    $map = Get-CollectorMap -Configuration $cfg
    $expectedSupported = @('cpu', 'memory', 'network', 'diskio', 'filesystem', 'docker', 'systemd', 'temperature', 'hardware', 'gpu', 'tailscale', 'processes')
    $supportedRaw = Get-PropertyValue $reported 'supportedCollectors' $null
    $supported = @()
    if ($null -ne $supportedRaw) { $supported = @($supportedRaw) }
    if ($supported.Count -eq 0) {
        # Local-mode agents only report supportedCollectors after the first managed
        # config_applied acknowledgement; derive from per-collector supported flags.
        foreach ($k in $map.Keys) {
            if ($null -eq $map[$k]) { continue }
            $flag = Get-PropertyValue $map[$k] 'supported' $true
            if ($flag -ne $false) { $supported += [string]$k }
        }
    }
    $activeRaw = Get-PropertyValue $reported 'activeCollectors' $null
    $active = @()
    $activeReported = ($null -ne $activeRaw -and @($activeRaw).Count -gt 0)
    if ($activeReported) { $active = @($activeRaw) }
    else {
        foreach ($k in $map.Keys) {
            if ($null -eq $map[$k]) { continue }
            $flag = Get-PropertyValue $map[$k] 'supported' $true
            $reason = [string](Get-PropertyValue $map[$k] 'reason' '')
            if ($flag -ne $false -and $reason -ne 'disabled') { $active += [string]$k }
        }
    }
    for ($i = 0; $i -lt $supported.Count; $i++) { $supported[$i] = [string]$supported[$i] }
    for ($i = 0; $i -lt $active.Count; $i++) { $active[$i] = [string]$active[$i] }
    foreach ($key in $expectedSupported) {
        Assert-True ($supported -contains $key) ('supportedCollectors includes ' + $key + ' (reported: ' + ($supported -join ',') + ')')
    }
    Assert-False ($supported -contains 'updates') 'updates collector is excluded from supportedCollectors on Windows'
    Assert-True ($active.Count -gt 0) 'activeCollectors is reported/derivable'
    foreach ($key in $active) {
        Assert-True ($supported -contains $key) ('activeCollectors subset contains only supported keys (unexpected ' + $key + ')')
    }
    foreach ($core in @('cpu', 'memory', 'network', 'filesystem', 'processes')) {
        Assert-True ($active -contains $core) ('activeCollectors includes core collector ' + $core)
    }
    Assert-False ($active -contains 'updates') 'updates collector is not active on Windows'
    # Wait until critical collectors have completed at least one cycle and
    # optional collectors have left the initial "Awaiting first collection" state.
    $deadline = (Get-Date).AddSeconds($TelemetryTimeoutSeconds)
    $critical = @('cpu', 'memory', 'network', 'filesystem', 'processes')
    $optionalKeys = @('docker', 'tailscale', 'gpu', 'temperature', 'updates')
    do {
        $pending = @()
        foreach ($key in $critical) {
            $entry = $map[$key]
            if ($null -eq $entry) { $pending += ($key + ':missing'); continue }
            $available = [bool](Get-PropertyValue $entry 'available' $false)
            $supportedFlag = [bool](Get-PropertyValue $entry 'supported' $true)
            if (-not $available -or -not $supportedFlag) { $pending += ($key + ':unavailable') }
        }
        foreach ($key in $optionalKeys) {
            $entry = $map[$key]
            if ($null -eq $entry) { $pending += ($key + ':missing'); continue }
            $available = [bool](Get-PropertyValue $entry 'available' $false)
            $reason = [string](Get-PropertyValue $entry 'reason' '')
            $detailText = [string](Get-PropertyValue $entry 'detail' '')
            if (-not $available -and ([string]::IsNullOrWhiteSpace($reason) -or $detailText -match 'Awaiting first collection')) {
                $pending += ($key + ':initializing')
            }
        }
        if ($pending.Count -eq 0) { break }
        Start-Sleep -Milliseconds 1000
        $cfg = Get-DevMachineConfiguration -MachineId $Context.MachineId
        $map = Get-CollectorMap -Configuration $cfg
    } while ((Get-Date) -lt $deadline)
    foreach ($key in $critical) {
        $entry = $map[$key]
        if ($null -eq $entry) { throw ('Collector ' + $key + ' is missing from reported collector states') }
        Assert-True ([bool](Get-PropertyValue $entry 'supported' $true)) ('Collector ' + $key + ' is marked supported')
        Assert-True ([bool](Get-PropertyValue $entry 'available' $false)) ('Collector ' + $key + ' is available: ' + [string](Get-PropertyValue $entry 'detail' ''))
    }

    # updates must report unsupported-platform and never claim zero pending updates.
    $updates = $map['updates']
    if ($null -ne $updates) {
        Assert-Equal ([bool](Get-PropertyValue $updates 'supported' $true)) $false 'updates collector supported=false on Windows'
        Assert-Equal ([bool](Get-PropertyValue $updates 'available' $true)) $false 'updates collector available=false on Windows'
        Assert-Equal ([string](Get-PropertyValue $updates 'reason' '')) 'unsupported-platform' 'updates collector reason'
    }
    $detail = Get-DevMachineDetail -MachineId $Context.MachineId
    $pendingUpdates = Get-PropertyValue $detail 'pendingUpdates' $null
    if ($null -ne $pendingUpdates) {
        $total = Get-PropertyValue $pendingUpdates 'total' (Get-PropertyValue $pendingUpdates 'pendingCount' $null)
        throw ('Windows machine reports a pendingUpdates object despite updates collector being unsupported (value: ' + ($pendingUpdates | ConvertTo-Json -Depth 5 -Compress) + ')')
    }

    # Temperature: best effort, never fabricated 0C.
    $temp = $map['temperature']
    if ($null -ne $temp) {
        Assert-True ([bool](Get-PropertyValue $temp 'supported' $true)) 'temperature collector supported=true'
        $tempAvailable = [bool](Get-PropertyValue $temp 'available' $false)
        if ($tempAvailable) {
            Assert-NotNullOrEmpty ([string](Get-PropertyValue $temp 'detail' '')) 'temperature available detail'
        } else {
            $reason = [string](Get-PropertyValue $temp 'reason' '')
            Assert-True (@('temporarily-unavailable', 'missing-dependency', 'permission-denied') -contains $reason) ('temperature unavailable reason is non-failure code (got ' + $reason + ')')
        }
    }

    # Optional dependencies: docker, tailscale, gpu are supported=true and report missing-dependency cleanly.
    $presence = Get-OptionalDependencyPresence
    foreach ($key in @('docker', 'tailscale', 'gpu')) {
        $entry = $map[$key]
        Assert-True ($null -ne $entry) ('Collector state reported for optional dependency ' + $key)
        Assert-True ([bool](Get-PropertyValue $entry 'supported' $true)) ('Optional collector ' + $key + ' supported=true on Windows')
        if (-not [bool](Get-PropertyValue $entry 'available' $false)) {
            $reason = [string](Get-PropertyValue $entry 'reason' '')
            Assert-True (@('missing-dependency', 'temporarily-unavailable', 'permission-denied', 'blocked-by-local-restriction', 'disabled') -contains $reason) ('Optional collector ' + $key + ' unavailable reason is expected (got ' + $reason + ')')
            $detailText = [string](Get-PropertyValue $entry 'detail' '')
            Assert-NotNullOrEmpty $detailText ('Optional collector ' + $key + ' unavailable detail is actionable')
        }
    }
    if (-not $presence.DockerPresent) {
        $dockerEntry = $map['docker']
        if ($null -ne $dockerEntry) {
            Assert-False ([bool](Get-PropertyValue $dockerEntry 'available' $true)) 'docker collector reports unavailable when Docker is absent'
            $reason = [string](Get-PropertyValue $dockerEntry 'reason' '')
            Assert-True (@('missing-dependency', 'temporarily-unavailable') -contains $reason) ('docker missing dependency reason (got ' + $reason + ')')
        }
    }
    if (-not $presence.TailscalePresent) {
        $tsEntry = $map['tailscale']
        if ($null -ne $tsEntry) {
            Assert-False ([bool](Get-PropertyValue $tsEntry 'available' $true)) 'tailscale collector reports unavailable when Tailscale is absent'
            $reason = [string](Get-PropertyValue $tsEntry 'reason' '')
            Assert-True (@('missing-dependency', 'temporarily-unavailable') -contains $reason) ('tailscale missing dependency reason (got ' + $reason + ')')
        }
    }
    return [pscustomobject]@{ Configuration = $cfg; Map = $map; Presence = $presence }
}

function Assert-InventoryAndMetrics {
    param($Context)
    Require-DevApi
    $problems = New-Object System.Collections.ArrayList
    $detail = Wait-MachineOnline -Context $Context
    try {
        $inventory = Get-PropertyValue $detail 'inventory' $null
        Assert-True ($null -ne $inventory) 'inventory is populated'
        $collectedAt = [int64](Get-PropertyValue $inventory 'collectedAt' 0)
        Assert-True ($collectedAt -gt 0) 'inventory.collectedAt > 0'
        $hardware = Get-PropertyValue $inventory 'hardware' $null
        Assert-True ($null -ne $hardware) 'inventory.hardware is populated'
        $hardwareText = ($hardware | ConvertTo-Json -Depth 8 -Compress)
        Assert-True ($hardwareText.Length -gt 20) 'inventory.hardware contains hardware summary'
    } catch { [void]$problems.Add($_.Exception.Message) }

    # Services collector should populate Windows service rows (systemd key reused).
    $deadline = (Get-Date).AddSeconds([Math]::Min($TelemetryTimeoutSeconds, 20))
    $services = @()
    do {
        $detail = Get-DevMachineDetail -MachineId $Context.MachineId
        $services = @(Get-PropertyValue $detail 'services' @())
        if ($services.Count -gt 0) { break }
        Start-Sleep -Milliseconds 1000
    } while ((Get-Date) -lt $deadline)
    if ($services.Count -eq 0) { [void]$problems.Add('Windows services inventory populated via services collector (services array empty)') }
    else {
        $first = $services[0]
        if ([string]::IsNullOrWhiteSpace([string](Get-PropertyValue $first 'name' ''))) { [void]$problems.Add('service inventory entry name is empty') }
    }

    $latest = Get-DevLatestSnapshot -MachineId $Context.MachineId
    $filesystems = @(Get-PropertyValue $latest 'filesystems' @())
    if ($filesystems.Count -eq 0) { [void]$problems.Add('filesystem samples present (empty)') }
    else {
        $fsFirst = $filesystems[0]
        if ([int64](Get-PropertyValue $fsFirst 'totalBytes' 0) -le 0) { [void]$problems.Add('filesystem totalBytes > 0') }
        if ([string]::IsNullOrWhiteSpace([string](Get-PropertyValue $fsFirst 'mount' ''))) { [void]$problems.Add('filesystem mount path is empty') }
    }
    $disks = @(Get-PropertyValue $latest 'disks' @())
    if ($disks.Count -eq 0) {
        # Windows virtual storage drivers may not support IOCTL_DISK_PERFORMANCE;
        # acceptable only when diskio is supported=true and unavailable with the
        # non-failure temporarily-unavailable/actionable-detail state.
        $cfgNow = Get-DevMachineConfiguration -MachineId $Context.MachineId
        $mapNow = Get-CollectorMap -Configuration $cfgNow
        $diskEntry = $mapNow['diskio']
        $diskOk = $false
        if ($null -ne $diskEntry) {
            $supportedFlag = [bool](Get-PropertyValue $diskEntry 'supported' $true)
            $availableFlag = [bool](Get-PropertyValue $diskEntry 'available' $true)
            $reason = [string](Get-PropertyValue $diskEntry 'reason' '')
            $detail = [string](Get-PropertyValue $diskEntry 'detail' '')
            if ($supportedFlag -and -not $availableFlag -and (@('temporarily-unavailable', 'permission-denied') -contains $reason) -and -not [string]::IsNullOrWhiteSpace($detail)) {
                $diskOk = $true
            }
        }
        if (-not $diskOk) { [void]$problems.Add('disk inventory samples present (diskio collector produced no samples and did not report temporarily-unavailable/permission-denied with actionable detail)') }
    }
    $network = @(Get-PropertyValue $latest 'network' @())
    if ($network.Count -eq 0) { [void]$problems.Add('network interface samples present (empty)') }
    $interfaces = @(Get-PropertyValue $detail 'interfaces' @())
    if ($interfaces.Count -eq 0) {
        $ifDeadline = (Get-Date).AddSeconds([Math]::Min($TelemetryTimeoutSeconds, 15))
        do {
            Start-Sleep -Milliseconds 1000
            $detail = Get-DevMachineDetail -MachineId $Context.MachineId
            $interfaces = @(Get-PropertyValue $detail 'interfaces' @())
            if ($interfaces.Count -gt 0) { break }
        } while ((Get-Date) -lt $ifDeadline)
    }
    if ($interfaces.Count -eq 0) { [void]$problems.Add('machine network interfaces populated (empty)') }

    # Processes endpoint should reflect process inventory if available.
    $procRes = Invoke-DevApi -Method Get -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($Context.MachineId) + '/processes') -AllowFailure
    if (-not $procRes.Success) {
        [void]$problems.Add('processes endpoint request failed (HTTP ' + [string]$procRes.StatusCode + ')')
    } else {
        $procSnapshot = Get-PropertyValue $procRes.Body 'snapshot' $null
        $procList = @(Get-PropertyValue $procSnapshot 'processes' @())
        if ($procList.Count -eq 0) {
            $procList = @(Get-PropertyValue $procRes.Body 'processes' @())
            if ($procList.Count -eq 0 -and $procRes.Body -is [array]) { $procList = @($procRes.Body) }
        }
        if ($procList.Count -eq 0) { [void]$problems.Add('processes endpoint returns process inventory (empty)') }
    }
    Save-SanitizedText -Name 'machine-detail.json' -Text ($detail | ConvertTo-Json -Depth 12)
    Save-SanitizedText -Name 'machine-latest.json' -Text ($latest | ConvertTo-Json -Depth 12)
    if ($problems.Count -gt 0) { throw ('Inventory/metrics failures: ' + ($problems -join '; ')) }
}
# ---------------------------------------------------------------------------
# Centralized configuration, restart identity, optional dependencies
# ---------------------------------------------------------------------------
function Invoke-CentralConfigChange {
    param($Context)
    Require-DevApi
    $before = Get-DevMachineConfiguration -MachineId $Context.MachineId
    Assert-True ($null -ne $before) 'configuration DTO available before change'
    $platformInfo = Get-PropertyValue $before 'platform' $null
    Assert-Equal ([string](Get-PropertyValue $platformInfo 'platform' '')) 'windows' 'configuration platform before change'
    $version = [int](Get-PropertyValue $before 'version' 0)
    $reportedBefore = Get-PropertyValue $before 'reported' $null
    $effectiveBefore = Get-PropertyValue $reportedBefore 'effectiveConfig' $null
    if ($null -eq $effectiveBefore) { $effectiveBefore = Get-PropertyValue $before 'resolvedConfig' $null }
    $intervalsBefore = Get-PropertyValue $effectiveBefore 'intervals' $null
    $currentCpu = [int](Get-PropertyValue $intervalsBefore 'cpu' 5000)
    $newCpu = 7000
    if ($currentCpu -eq 7000) { $newCpu = 8000 }

    # Ensure local agent.json is not modified by remote overlay (check later).
    $configBefore = Get-ConfigObject $Context.ConfigPath
    $localIntervalsBefore = (Get-PropertyValue $configBefore 'intervals' $null)

    $proposal = @{
        expectedVersion = $version
        mode            = 'managed'
        overrides       = @{ intervals = @{ cpu = $newCpu } }
    }
    $configPath = '/api/v1/machines/' + [System.Uri]::EscapeDataString($Context.MachineId) + '/configuration'
    $preview = Invoke-DevApi -Method Post -Path ($configPath + '/preview') -Body $proposal
    $fingerprint = [string](Get-PropertyValue $preview.Body 'fingerprint' '')
    Assert-NotNullOrEmpty $fingerprint 'configuration preview fingerprint'
    $body = @{
        expectedVersion    = $version
        previewFingerprint = $fingerprint
        mode               = 'managed'
        overrides          = @{ intervals = @{ cpu = $newCpu } }
        reason             = 'windows-harness-central-config-change'
    }
    $res = Invoke-DevApi -Method Patch -Path $configPath -Body $body
    Assert-True ([bool](Get-PropertyValue $res.Body 'changed' $false)) 'configuration change reported changed=true'
    $revision = [int](Get-PropertyValue $res.Body 'revision' 0)
    Assert-True ($revision -gt 0) 'configuration revision > 0'

    $deadline = (Get-Date).AddSeconds($ConfigTimeoutSeconds)
    $last = $null
    $applied = $false
    do {
        $cfg = Get-DevMachineConfiguration -MachineId $Context.MachineId
        $last = $cfg
        $reported = Get-PropertyValue $cfg 'reported' $null
        $effective = Get-PropertyValue $reported 'effectiveConfig' $null
        $intervals = Get-PropertyValue $effective 'intervals' $null
        $cpuVal = Get-PropertyValue $intervals 'cpu' $null
        $lastApplied = [int](Get-PropertyValue $reported 'lastAppliedRevision' 0)
        $appliedStatus = [string](Get-PropertyValue $reported 'appliedStatus' '')
        $appliedRev = [int](Get-PropertyValue $cfg 'appliedRevision' 0)
        if (($null -ne $cpuVal) -and ([int]$cpuVal -eq $newCpu) -and (($lastApplied -ge $revision) -or ($appliedRev -ge $revision))) {
            $applied = $true
            break
        }
        Start-Sleep -Milliseconds 1000
    } while ((Get-Date) -lt $deadline)
    if (-not $applied) {
        $summaryText = ''
        if ($null -ne $last) { $summaryText = ($last | ConvertTo-Json -Depth 8 -Compress); if ($summaryText.Length -gt 700) { $summaryText = $summaryText.Substring(0, 700) } }
        throw ('Centralized configuration revision ' + [string]$revision + ' was not acknowledged with cpu=' + [string]$newCpu + ' within ' + [string]$ConfigTimeoutSeconds + 's: ' + $summaryText)
    }
    $configAfter = Get-ConfigObject $Context.ConfigPath
    $localIntervalsAfter = (Get-PropertyValue $configAfter 'intervals' $null)
    $beforeJson = ($localIntervalsBefore | ConvertTo-Json -Depth 5 -Compress)
    $afterJson = ($localIntervalsAfter | ConvertTo-Json -Depth 5 -Compress)
    Assert-Equal $afterJson $beforeJson 'remote overlay did not modify local agent.json intervals'
    Assert-False ([bool](Get-PropertyValue $configAfter 'allowInsecureTls' $false)) 'agent config allowInsecureTls stays false'
    Save-SanitizedText -Name 'machine-configuration.json' -Text ($last | ConvertTo-Json -Depth 12)

    # Restore local configuration ownership so repeated harness runs do not accumulate overrides.
    try {
        $restoreVersion = [int](Get-PropertyValue $last 'version' 0)
        $restoreProposal = @{ expectedVersion = $restoreVersion; mode = 'local' }
        $restorePreview = Invoke-DevApi -Method Post -Path ($configPath + '/preview') -Body $restoreProposal -AllowFailure
        if ($restorePreview.Success) {
            $restoreBody = @{ expectedVersion = $restoreVersion; previewFingerprint = [string](Get-PropertyValue $restorePreview.Body 'fingerprint' ''); mode = 'local'; reason = 'windows-harness-restore' }
            $null = Invoke-DevApi -Method Patch -Path $configPath -Body $restoreBody -AllowFailure
        }
    } catch { }
    return [pscustomobject]@{ Revision = $revision; CpuIntervalMs = $newCpu }
}

function Invoke-RestartIdentityCheck {
    param($Context)
    Require-DevApi
    $before = Get-ConfigIdentity $Context.ConfigPath
    Assert-NotNullOrEmpty $before.MachineId 'machineId before restart'
    $detailBefore = Wait-MachineOnline -Context $Context
    $firstSeenBefore = Get-PropertyValue $detailBefore 'firstSeenAt' $null
    $activeBefore = Get-PropertyValue $detailBefore 'sessionId' $null
    $lastHeartbeatBefore = Get-PropertyValue $detailBefore 'lastHeartbeatAt' $null
    $oldPid = 0
    if ($Context.Mode -eq 'foreground') {
        $oldPid = [int]$Context.ProcessId
        Assert-True (Test-ProcessRunning $oldPid) 'foreground process running before restart'
        Stop-ForegroundProcess $Context
        Start-ForegroundProcess $Context
        $newPid = [int]$Context.ProcessId
        Assert-NotNullOrEmpty ([string]$newPid) 'new foreground pid'
        Assert-NotEqual $newPid $oldPid 'foreground process restarted with a new pid'
    } else {
        $oldPid = Get-ServiceProcessId -ServiceName 'RackonteAgent'
        Assert-True ($oldPid -gt 0) 'service process id before restart'
        $res = Invoke-AgentCommand -Exe $Context.BinaryPath -Config $Context.ConfigPath -CommandArgs @('service', 'restart') -TimeoutSeconds 120
        if ($res.ExitCode -ne 0) { throw ('Service restart failed: ' + (($res.StdErr + ' ' + $res.StdOut).Trim())) }
        $null = Wait-ServiceRunning -Name 'RackonteAgent'
        $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
        $newPid = Get-ServiceProcessId -ServiceName 'RackonteAgent'
        Assert-True ($newPid -gt 0) 'service process id after restart'
        Assert-NotEqual $newPid $oldPid 'service restarted with a new pid'
    }
    $after = Get-ConfigIdentity $Context.ConfigPath
    Assert-Equal $after.MachineId $before.MachineId 'machineId preserved across restart'
    Assert-Equal $after.CredentialSha256 $before.CredentialSha256 'machine credential preserved across restart'
    Assert-False $after.HasEnrollmentToken 'no enrollment token stored after restart'
    Assert-ProtectedAcl -Path $Context.ConfigPath -RequireInheritanceDisabled -Label 'agent config after restart'

    $detailAfter = Wait-MachineOnline -Context $Context
    $firstSeenAfter = Get-PropertyValue $detailAfter 'firstSeenAt' $null
    Assert-Equal ([string]$firstSeenAfter) ([string]$firstSeenBefore) 'server firstSeenAt preserved (same machine identity)'
    $sessionAfter = Get-PropertyValue $detailAfter 'sessionId' $null
    $heartbeatAfter = Get-PropertyValue $detailAfter 'lastHeartbeatAt' $null
    $deadline = (Get-Date).AddSeconds($TelemetryTimeoutSeconds)
    $reconnected = $false
    do {
        $detailAfter = Get-DevMachineDetail -MachineId $Context.MachineId
        $sessionAfter = Get-PropertyValue $detailAfter 'sessionId' $null
        $heartbeatAfter = Get-PropertyValue $detailAfter 'lastHeartbeatAt' $null
        if (($sessionAfter -ne $activeBefore) -or ($heartbeatAfter -ne $lastHeartbeatBefore)) { $reconnected = $true; break }
        Start-Sleep -Milliseconds 750
    } while ((Get-Date) -lt $deadline)
    Assert-True $reconnected 'server observed a new session/heartbeat after agent restart'
    # Fresh telemetry after restart.
    $Context.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $null = Wait-FreshTelemetry -Context $Context
    return [pscustomobject]@{ OldPid = $oldPid; NewPid = $newPid; MachineId = $after.MachineId }
}

function Invoke-OptionalDependencyCheck {
    param($Context)
    Require-DevApi
    $collectorInfo = Assert-WindowsCollectorSupport -Context $Context
    $presence = $collectorInfo.Presence
    # Doctor report checks iperf3/docker/tailscale diagnostics.
    $exe = $Context.BinaryPath
    $doctor = Get-DoctorReport -Exe $exe -Config $Context.ConfigPath
    Assert-True ($null -ne $doctor.Report) ('doctor --json returned parseable JSON (exit ' + [string]$doctor.ExitCode + ')')
    Assert-Equal ([string](Get-PropertyValue $doctor.Report 'platform' '')) 'windows' 'doctor platform'
    Assert-Equal ([bool](Get-PropertyValue $doctor.Report 'configValid' $false)) $true 'doctor configValid'
    $locations = Get-PropertyValue $doctor.Report 'locations' $null
    Assert-True ($null -ne $locations) 'doctor locations present'
    $doctorExecutables = @(Get-PropertyValue $doctor.Report 'executables' @())
    $exeMap = @{}
    foreach ($item in $doctorExecutables) {
        $key = [string](Get-PropertyValue $item 'name' '')
        if ($key) { $exeMap[$key] = $item }
    }
    foreach ($name in @('docker', 'tailscale', 'iperf3')) {
        if (-not $exeMap.ContainsKey($name)) { throw ('doctor diagnostics missing executable entry: ' + $name) }
        $entry = $exeMap[$name]
        $available = [bool](Get-PropertyValue $entry 'available' $false)
        $detailText = [string](Get-PropertyValue $entry 'detail' '')
        $pathText = [string](Get-PropertyValue $entry 'path' '')
        if ($name -eq 'iperf3') {
            if (-not $presence.Iperf3Present) {
                Assert-False $available 'iperf3 reported unavailable when absent'
                Assert-NotNullOrEmpty ($detailText + $pathText) 'iperf3 missing dependency detail is actionable' 
            }
        }
        if ($name -eq 'docker' -and -not $presence.DockerPresent) {
            Assert-False $available 'docker reported unavailable when absent'
            Assert-NotNullOrEmpty ($detailText + $pathText) 'docker missing dependency detail is actionable'
        }
        if ($name -eq 'tailscale' -and -not $presence.TailscalePresent) {
            Assert-False $available 'tailscale reported unavailable when absent'
            Assert-NotNullOrEmpty ($detailText + $pathText) 'tailscale missing dependency detail is actionable'
        }
    }
    # Check no repeated failure-loop spam in agent logs for optional dependencies.
    $logText = Get-ContextLogText -Context $Context
    $errorLines = @()
    if ($logText.Length -gt 0) {
        foreach ($line in ($logText -split "`r?`n")) {
            if ($line -match '"level"\s*:\s*"error"') {
                if ($line -match '(?i)(docker|tailscale|iperf3|temperature|gpu)') { $errorLines += $line }
            }
        }
        Assert-True ($errorLines.Count -le 10) ('optional dependency missing errors are not spammed in logs (found ' + [string]$errorLines.Count + ')')
        [void](Save-SanitizedText -Name 'optional-dependency-log-scan.txt' -Text ('optional dependency error lines: ' + [string]$errorLines.Count + "`n" + ($errorLines -join "`n")))
    }
    $detail = Get-DevMachineDetail -MachineId $Context.MachineId
    Assert-Equal ([string](Get-PropertyValue $detail 'status' '')) 'online' 'machine stays online when optional dependencies are absent'
    return [pscustomobject]@{ DockerPresent = $presence.DockerPresent; TailscalePresent = $presence.TailscalePresent; Iperf3Present = $presence.Iperf3Present; ErrorLines = $errorLines.Count }
}

# ---------------------------------------------------------------------------
# Artifact / installer rejection, upgrade/rollback, uninstall/reinstall
# ---------------------------------------------------------------------------
function Test-PeFileValid {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    try {
        $bytes = [System.IO.File]::ReadAllBytes($Path)
        if ($bytes.Length -lt 64) { return $false }
        if ($bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A) { return $false }
        $peOffset = [BitConverter]::ToInt32($bytes, 0x3C)
        if ($peOffset -lt 64 -or ($peOffset + 4) -gt $bytes.Length) { return $false }
        if ($bytes[$peOffset] -ne 0x50 -or $bytes[$peOffset + 1] -ne 0x45 -or $bytes[$peOffset + 2] -ne 0 -or $bytes[$peOffset + 3] -ne 0) { return $false }
        return $true
    } catch { return $false }
}

function Invoke-InvalidArtifactRejection {
    $invalidDir = Join-Path $script:TestRoot 'invalid'
    Assert-True (-not (Test-Path -LiteralPath $invalidDir)) 'invalid artifact staging directory does not exist yet'
    Ensure-ProtectedDirectory $invalidDir
    Assert-True (Test-PeFileValid $ArtifactPath) 'main artifact is a valid PE executable'

    $textFile = Join-Path $invalidDir 'not-an-executable.exe'
    [System.IO.File]::WriteAllText($textFile, 'this is not a PE executable', (New-Object System.Text.UTF8Encoding($false)))
    $zeroFile = Join-Path $invalidDir 'zero-byte.exe'
    [System.IO.File]::WriteAllBytes($zeroFile, [byte[]]@())
    $truncated = Join-Path $invalidDir 'truncated.exe'
    $allBytes = [System.IO.File]::ReadAllBytes($ArtifactPath)
    $take = [Math]::Min(128, $allBytes.Length)
    $trunc = New-Object byte[] $take
    [Array]::Copy($allBytes, 0, $trunc, 0, $take)
    [System.IO.File]::WriteAllBytes($truncated, $trunc)

    foreach ($candidate in @($textFile, $zeroFile, $truncated)) {
        Assert-False (Test-PeFileValid $candidate) ('corrupt fixture rejected by PE check: ' + (Split-Path -Leaf $candidate))
        $res = Invoke-ProcessCapture -FilePath $candidate -ArgumentList @('--version') -TimeoutSeconds 15
        Assert-True ($res.ExitCode -ne 0) ('corrupt executable rejected by OS loader: ' + (Split-Path -Leaf $candidate) + ' (exit ' + [string]$res.ExitCode + ')')
        Assert-True ($res.StdOut -notmatch 'monitoring-agent-go\s+\d') 'corrupt executable did not print an agent version'
    }
    return 'rejected text, zero-byte and truncated PE fixtures'
}

function Invoke-InstallerRejectCorrupt {
    if (-not $script:InstallerFile) { Throw-Skip 'No installer script available' }
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    Assert-NativeDefaultsSafe
    $invalidDir = Join-Path $script:TestRoot 'invalid'
    if (-not (Test-Path -LiteralPath $invalidDir)) { Ensure-ProtectedDirectory $invalidDir }
    $corrupt = Join-Path $invalidDir 'corrupt-installer.exe'
    [System.IO.File]::WriteAllText($corrupt, 'corrupt PE payload for installer rejection test', (New-Object System.Text.UTF8Encoding($false)))
    $corruptHash = Get-FileSha256Hex $corrupt
    $dummyToken = 'enr_' + ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N'))
    Register-Secret $dummyToken
    $dummyTokenFile = New-TempProtectedTokenFile -Token $dummyToken
    $logs = @()

    try {
        # 1. Checksum mismatch must fail before touching installation.
        $args1 = @(
            '-ServerUrl', (Format-InstallerArgument $script:ServerBaseUrl),
            '-ArtifactPath', (Format-InstallerArgument $ArtifactPath),
            '-ArtifactSha256', (Format-InstallerArgument ('0' * 64)),
            '-EnrollmentTokenFile', (Format-InstallerArgument $dummyTokenFile)
        )
        $res1 = Invoke-InstallerScript -Arguments $args1 -TimeoutSeconds 180
        $out1 = ($res1.StdOut + ' ' + $res1.StdErr)
        $logs += ('[checksum-mismatch exit=' + [string]$res1.ExitCode + ']' + "`n" + $out1)
        Assert-True ($res1.ExitCode -ne 0) 'installer rejected artifact with mismatched SHA-256'
        Assert-Match ($out1.ToLowerInvariant()) 'sha-?256|checksum' 'installer checksum mismatch error message'
        $svc1 = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
        Assert-True ($null -eq $svc1) 'checksum mismatch did not create RackonteAgent service'
        Assert-PathMissing (Join-Path $script:ProductInstallDir 'monitoring-agent.exe') 'checksum mismatch did not install binary'

        # 2. Corrupt PE with matching checksum must be rejected with clean rollback (no services/binary left).
        $args2 = @(
            '-ServerUrl', (Format-InstallerArgument $script:ServerBaseUrl),
            '-ArtifactPath', (Format-InstallerArgument $corrupt),
            '-ArtifactSha256', (Format-InstallerArgument $corruptHash),
            '-EnrollmentTokenFile', (Format-InstallerArgument $dummyTokenFile)
        )
        $res2 = Invoke-InstallerScript -Arguments $args2 -TimeoutSeconds 180
        $out2 = ($res2.StdOut + ' ' + $res2.StdErr)
        $logs += ('[corrupt-pe exit=' + [string]$res2.ExitCode + ']' + "`n" + $out2)
        Assert-True ($res2.ExitCode -ne 0) 'installer rejected corrupt PE artifact with matching checksum (or failed cleanly)'
        $svc2 = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
        $helper2 = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
        if ($null -ne $svc2) {
            # Roll back any accidental service creation from the corrupt payload and fail.
            Remove-HarnessCreatedNativeResources -Reason 'corrupt artifact cleanup'
            throw 'Installer left a RackonteAgent service registered after corrupt PE failure'
        }
        if ($null -ne $helper2) {
            Remove-HarnessCreatedNativeResources -Reason 'corrupt artifact cleanup'
            throw 'Installer left a RackonteAgentUpdater service registered after corrupt PE failure'
        }
        $leftover = Join-Path $script:ProductInstallDir 'monitoring-agent.exe'
        if (Test-Path -LiteralPath $leftover) {
            Remove-HarnessCreatedNativeResources -Reason 'corrupt artifact cleanup'
            throw ('Installer left corrupt binary behind after failed install: ' + $leftover)
        }
        $installerLog = Join-Path (Join-Path $script:ProductDataDir 'logs') 'install.log'
        if (Test-Path -LiteralPath $installerLog -PathType Leaf) {
            [void](Save-SanitizedFile -Source $installerLog -Name 'logs\installer-reject-corrupt.log')
        }
        [void](Save-SanitizedText -Name 'logs\installer-rejection-output.txt' -Text ($logs -join "`n`n"))
    } finally {
        Remove-TempTokenFiles
        # The installer may have created empty protected product directories; remove them so later fresh install starts clean.
        if ($null -eq (Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue)) {
            Remove-HarnessCreatedNativeResources -Reason 'corrupt artifact cleanup'
        }
    }
    return 'checksum mismatch and corrupt PE rejected with clean rollback'
}

function Invoke-ServiceInvalidUpdateRejected {
    param($Context)
    if (-not $script:InstallerFile) { Throw-Skip 'No installer script available for update rejection test' }
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    $identityBefore = Get-ConfigIdentity $Context.ConfigPath
    $hashBefore = Get-FileSha256Hex $Context.BinaryPath
    $pidBefore = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    $invalidDir = Join-Path $script:TestRoot 'invalid'
    if (-not (Test-Path -LiteralPath $invalidDir)) { Ensure-ProtectedDirectory $invalidDir }
    $wrongArtifact = Join-Path $invalidDir 'wrong-update.exe'
    [System.IO.File]::WriteAllText($wrongArtifact, 'not a valid agent update', (New-Object System.Text.UTF8Encoding($false)))

    # Installer offline re-run (existing enrolled config, no token required; pass token file only if installer demands).
    $args = @(
        '-ServerUrl', (Format-InstallerArgument $script:ServerBaseUrl),
        '-ArtifactPath', (Format-InstallerArgument $wrongArtifact),
        '-ArtifactSha256', (Format-InstallerArgument ('f' * 64))
    )
    $res = Invoke-InstallerScript -Arguments $args -TimeoutSeconds 180
    $out = ($res.StdOut + ' ' + $res.StdErr)
    Assert-True ($res.ExitCode -ne 0) 'invalid update artifact was rejected by installer'
    Assert-Match ($out.ToLowerInvariant()) 'sha-?256|checksum' 'update rejection reports checksum failure'
    Assert-FileExists $Context.BinaryPath 'agent binary still present after rejected update'
    $hashAfter = Get-FileSha256Hex $Context.BinaryPath
    Assert-Equal $hashAfter $hashBefore 'binary unchanged after rejected update'
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    $pidAfter = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    Assert-Equal ([string]$pidAfter) ([string]$pidBefore) 'running service was not restarted by rejected update'
    $identityAfter = Get-ConfigIdentity $Context.ConfigPath
    Assert-Equal $identityAfter.MachineId $identityBefore.MachineId 'identity unchanged after rejected update'
    Assert-Equal $identityAfter.CredentialSha256 $identityBefore.CredentialSha256 'credential unchanged after rejected update'
    $null = Wait-MachineOnline -Context $Context

    # Helper-level rejection of forged/corrupt local update requests when agent_update.v1 is advertised.
    $detail = Get-DevMachineDetail -MachineId $Context.MachineId
    $caps = @(Get-PropertyValue $detail 'capabilities' @())
    $helperChecks = 'agent_update.v1 not advertised; helper request rejection not exercised'
    if ($caps -contains 'agent_update.v1') {
        $stateDir = Join-Path $script:ProductDataDir 'state'
        Ensure-ProtectedDirectory $stateDir
        $requestPath = Join-Path $stateDir 'update-request.json'
        $statePath = Join-Path $stateDir 'update-state.json'
        $pidBeforeHelper = Get-ServiceProcessId -ServiceName 'RackonteAgent'
        $hashBeforeHelper = Get-FileSha256Hex $Context.BinaryPath
        # 1. Malformed JSON request must be removed without touching the service/binary.
        Write-ProtectedTextFile -Path $requestPath -Content '{ this is not valid json'
        $removed = $false
        $deadline = (Get-Date).AddSeconds(12)
        do {
            if (-not (Test-Path -LiteralPath $requestPath)) { $removed = $true; break }
            Start-Sleep -Milliseconds 500
        } while ((Get-Date) -lt $deadline)
        Assert-True $removed 'helper removed malformed update-request.json'
        Assert-Equal ([string](Get-FileSha256Hex $Context.BinaryPath)) $hashBeforeHelper 'binary unchanged after malformed update request'

        # 2. Well-formed forged request must fail closed (missing signed metadata) and remove the request.
        $forged = [ordered]@{
            requestId = [guid]::NewGuid().ToString()
            version   = '9.9.9'
            platform  = 'windows'
            arch      = 'amd64'
            checksum  = ('a' * 64)
            operation = 'update'
        }
        Write-ProtectedTextFile -Path $requestPath -Content ($forged | ConvertTo-Json -Compress)
        $forgedRemoved = $false
        $deadline = (Get-Date).AddSeconds(15)
        do {
            if (-not (Test-Path -LiteralPath $requestPath)) { $forgedRemoved = $true; break }
            Start-Sleep -Milliseconds 500
        } while ((Get-Date) -lt $deadline)
        Assert-True $forgedRemoved 'helper removed forged update-request.json'
        if (Test-Path -LiteralPath $statePath -PathType Leaf) {
            $stateObj = $null
            try { $stateObj = [System.IO.File]::ReadAllText($statePath) | ConvertFrom-Json } catch { }
            if ($null -ne $stateObj) {
                Assert-Equal ([string](Get-PropertyValue $stateObj 'state' '')) 'failed' 'forged update request recorded as failed state'
                Assert-Equal ([string](Get-PropertyValue $stateObj 'requestId' '')) $forged.requestId 'failed update state matches forged requestId'
                [void](Save-SanitizedFile -Source $statePath -Name 'logs\forged-update-state.json')
            } else {
                throw 'helper left unparseable update-state.json after forged request'
            }
        } else {
            throw 'helper did not persist failed update-state.json for forged request'
        }
        # 3. Request with an arbitrary url field must be rejected by strict schema.
        $badField = [ordered]@{
            requestId = [guid]::NewGuid().ToString()
            version   = '9.9.9'
            platform  = 'windows'
            arch      = 'amd64'
            checksum  = ('b' * 64)
            operation = 'update'
            url       = 'http://127.0.0.1:9/evil.exe'
        }
        Write-ProtectedTextFile -Path $requestPath -Content ($badField | ConvertTo-Json -Compress)
        $badRemoved = $false
        $deadline = (Get-Date).AddSeconds(12)
        do {
            if (-not (Test-Path -LiteralPath $requestPath)) { $badRemoved = $true; break }
            Start-Sleep -Milliseconds 500
        } while ((Get-Date) -lt $deadline)
        Assert-True $badRemoved 'helper removed update request containing arbitrary url field'
        $null = Wait-ServiceRunning -Name 'RackonteAgent'
        $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
        Assert-Equal ([string](Get-ServiceProcessId -ServiceName 'RackonteAgent')) ([string]$pidBeforeHelper) 'agent process unchanged after forged update requests'
        Assert-Equal ([string](Get-FileSha256Hex $Context.BinaryPath)) $hashBeforeHelper 'binary unchanged after forged update requests'
        $helperChecks = 'helper rejected malformed, forged-signature and arbitrary-url update requests with failed durable state and no service mutation'
    }
    return ('wrong-checksum update rejected; running service, binary and identity unchanged; ' + $helperChecks)
}

function Invoke-ServiceUpgradeRollback {
    param($ServiceContext)
    if ([string]::IsNullOrWhiteSpace($PreviousArtifactPath)) {
        Throw-Skip 'No -PreviousArtifactPath provided; upgrade from earlier build scenario skipped'
    }
    if (-not $script:InstallerFile) {
        Throw-Skip 'Upgrade/rollback scenario requires the installer script (-InstallerPath or repo deploy/scripts/install-rackonte.ps1)'
    }
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    if ($script:PreviousArtifactVersion -eq $script:ArtifactVersion) {
        Throw-Skip 'PreviousArtifactPath version equals current artifact version; provide an earlier build version for upgrade testing'
    }
    # Clean up current installation first, then install previous build fresh, enroll, and upgrade to current.
    if ($null -ne $ServiceContext) {
        Collect-ContextLogs -Context $ServiceContext -Tag 'service-before-upgrade'
        if (Test-Path -LiteralPath $ServiceContext.BinaryPath -PathType Leaf) {
            $null = Invoke-AgentCommand -Exe $ServiceContext.BinaryPath -Config $ServiceContext.ConfigPath -CommandArgs @('service', 'uninstall', '--purge') -TimeoutSeconds 120
        }
        $script:ServiceCtx = $null
        Remove-HarnessCreatedNativeResources -Reason 'pre-upgrade reset'
    }
    Assert-NativeDefaultsSafe

    # Install previous build via installer offline (new token/machine).
    $prevToken = Get-NextEnrollmentToken
    $prevTokenFile = New-TempProtectedTokenFile -Token $prevToken
    $prevSha = Get-FileSha256Hex $PreviousArtifactPath
    $argsPrev = @(
        '-ServerUrl', (Format-InstallerArgument $script:ServerBaseUrl),
        '-ArtifactPath', (Format-InstallerArgument $PreviousArtifactPath),
        '-ArtifactSha256', (Format-InstallerArgument $prevSha),
        '-EnrollmentTokenFile', (Format-InstallerArgument $prevTokenFile)
    )
    $resPrev = Invoke-InstallerScript -Arguments $argsPrev -TimeoutSeconds 300
    Remove-TempTokenFiles
    if ($resPrev.ExitCode -ne 0) {
        $detail = ($resPrev.StdErr + ' ' + $resPrev.StdOut).Trim()
        if ($detail.Length -gt 800) { $detail = $detail.Substring($detail.Length - 800) }
        throw ('Fresh install of previous build failed (exit ' + [string]$resPrev.ExitCode + '): ' + $detail)
    }
    $script:NativeInstallAttempted = $true
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    $installedBinary = Join-Path $script:ProductInstallDir 'monitoring-agent.exe'
    $verPrevRes = Invoke-ProcessCapture -FilePath $installedBinary -ArgumentList @('--version') -TimeoutSeconds 20
    Assert-Equal $verPrevRes.ExitCode 0 'previous build --version'
    Assert-Match $verPrevRes.StdOut ([regex]::Escape($script:PreviousArtifactVersion)) 'previous build version installed'
    $identityPrev = Get-ConfigIdentity $script:ProductConfigPath
    Assert-NotNullOrEmpty $identityPrev.MachineId 'previous build machineId'
    $prevHash = Get-FileSha256Hex $installedBinary
    $prevPid = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    if (-not $script:CreatedMachineIds.Contains($identityPrev.MachineId)) { [void]$script:CreatedMachineIds.Add($identityPrev.MachineId) }

    # Upgrade to current build by re-running installer (existing config/identity preserved).
    $upgradeTokenFile = New-TempProtectedTokenFile -Token ('enr_' + [guid]::NewGuid().ToString('N'))
    $argsUp = @(
        '-ServerUrl', (Format-InstallerArgument $script:ServerBaseUrl),
        '-ArtifactPath', (Format-InstallerArgument $ArtifactPath),
        '-ArtifactSha256', (Format-InstallerArgument $script:ArtifactSha256),
        '-EnrollmentTokenFile', (Format-InstallerArgument $upgradeTokenFile)
    )
    $resUp = Invoke-InstallerScript -Arguments $argsUp -TimeoutSeconds 300
    Remove-TempTokenFiles
    if ($resUp.ExitCode -ne 0) {
        $detail = ($resUp.StdErr + ' ' + $resUp.StdOut).Trim()
        if ($detail.Length -gt 800) { $detail = $detail.Substring($detail.Length - 800) }
        throw ('Upgrade to current build failed (exit ' + [string]$resUp.ExitCode + '): ' + $detail)
    }
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    $verCurRes = Invoke-ProcessCapture -FilePath $installedBinary -ArgumentList @('--version') -TimeoutSeconds 20
    Assert-Match $verCurRes.StdOut ([regex]::Escape($script:ArtifactVersion)) 'current build version installed after upgrade'
    $curHash = Get-FileSha256Hex $installedBinary
    Assert-Equal $curHash $script:ArtifactSha256 'current build binary matches artifact after upgrade'
    $identityCur = Get-ConfigIdentity $script:ProductConfigPath
    Assert-Equal $identityCur.MachineId $identityPrev.MachineId 'machineId preserved across upgrade'
    Assert-Equal $identityCur.CredentialSha256 $identityPrev.CredentialSha256 'credential preserved across upgrade'
    $backupPath = Join-Path $script:ProductInstallDir 'monitoring-agent.exe.previous'
    if (Test-Path -LiteralPath $backupPath -PathType Leaf) {
        Assert-Equal (Get-FileSha256Hex $backupPath) $prevHash 'installer kept previous binary backup'
    }
    $upgradedCtx = [pscustomobject]@{
        Mode          = 'service'
        Root          = $script:ProductDataDir
        InstallDir    = $script:ProductInstallDir
        DataDir       = $script:ProductDataDir
        ConfigPath    = $script:ProductConfigPath
        BinaryPath    = $installedBinary
        StdoutPath    = ''
        StderrPath    = ''
        ProcessId     = (Get-ServiceProcessId -ServiceName 'RackonteAgent')
        StartedAt     = Get-Date
        StartedAtMs   = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        MachineId     = $identityCur.MachineId
        CredentialSha = $identityCur.CredentialSha256
        Enrolled      = $true
        Stopped       = $false
        Uninstalled   = $false
        Method        = 'installer-upgrade'
    }
    $script:ServiceCtx = $upgradedCtx
    $null = Wait-MachineOnline -Context $upgradedCtx
    $null = Wait-FreshTelemetry -Context $upgradedCtx

    # Failed-upgrade recovery: corrupt PE with matching checksum (passes checksum, must fail install and roll back).
    $invalidDir = Join-Path $script:TestRoot 'invalid'
    if (-not (Test-Path -LiteralPath $invalidDir)) { Ensure-ProtectedDirectory $invalidDir }
    $badUpdate = Join-Path $invalidDir 'bad-upgrade.exe'
    [System.IO.File]::WriteAllText($badUpdate, 'corrupt update payload that passes sha256 but is not a PE', (New-Object System.Text.UTF8Encoding($false)))
    $badHash = Get-FileSha256Hex $badUpdate
    $argsBad = @(
        '-ServerUrl', (Format-InstallerArgument $script:ServerBaseUrl),
        '-ArtifactPath', (Format-InstallerArgument $badUpdate),
        '-ArtifactSha256', (Format-InstallerArgument $badHash)
    )
    $resBad = Invoke-InstallerScript -Arguments $argsBad -TimeoutSeconds 240
    $outBad = ($resBad.StdOut + ' ' + $resBad.StdErr)
    [void](Save-SanitizedText -Name 'logs\failed-upgrade-installer.txt' -Text $outBad)
    Assert-True ($resBad.ExitCode -ne 0) 'corrupt upgrade artifact failed installation'
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    $postFailHash = Get-FileSha256Hex $installedBinary
    Assert-Equal $postFailHash $script:ArtifactSha256 'failed upgrade rolled back to current binary'
    $postFailIdentity = Get-ConfigIdentity $script:ProductConfigPath
    Assert-Equal $postFailIdentity.MachineId $identityCur.MachineId 'identity preserved after failed upgrade rollback'
    $postFailVer = Invoke-ProcessCapture -FilePath $installedBinary -ArgumentList @('--version') -TimeoutSeconds 20
    Assert-Match $postFailVer.StdOut ([regex]::Escape($script:ArtifactVersion)) 'version restored after failed upgrade rollback'
    $null = Wait-MachineOnline -Context $upgradedCtx
    $null = Wait-FreshTelemetry -Context $upgradedCtx

    # Optional secure agent_update.v1 helper rollback path if the build/server advertise it.
    $detail = Get-DevMachineDetail -MachineId $identityCur.MachineId
    $caps = @(Get-PropertyValue $detail 'capabilities' @())
    $secureUpdateNote = 'agent_update.v1 not advertised; secure helper rollback flow not exercised by this scenario'
    if ($caps -contains 'agent_update.v1') {
        $secureUpdateNote = 'agent_update.v1 advertised; secure helper update/rollback covered by updater tests, not this installer-focused scenario'
    }
    return ('upgraded ' + $script:PreviousArtifactVersion + ' -> ' + $script:ArtifactVersion + ' preserving identity; corrupt upgrade failed and rolled back; ' + $secureUpdateNote)
}

function Invoke-ServiceUninstallReinstall {
    param($ServiceContext)
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    if ($null -eq $ServiceContext -or $ServiceContext.Uninstalled) {
        Throw-Skip 'No installed service context available for uninstall/reinstall'
    }
    Collect-ContextLogs -Context $ServiceContext -Tag 'service-before-uninstall'
    $identityBefore = Get-ConfigIdentity $ServiceContext.ConfigPath
    $machineId = $identityBefore.MachineId
    $credentialSha = $identityBefore.CredentialSha256
    $binaryPath = $ServiceContext.BinaryPath
    $installDir = $ServiceContext.InstallDir
    $configPath = $ServiceContext.ConfigPath
    $dataDir = $ServiceContext.DataDir
    $machineIdsBefore = @()
    if ($script:ApiSessionAvailable) {
        foreach ($m in @(Get-DevMachines)) { $machineIdsBefore += [string](Get-PropertyValue $m 'id' '') }
        $machineIdsBefore = @($machineIdsBefore | Sort-Object)
    }

    # 1. Clean uninstall without purge via the installed binary CLI itself:
    # services and binary must be removed immediately (no reboot), config/data retained.
    $res = Invoke-AgentCommand -Exe $binaryPath -Config $configPath -CommandArgs @('service', 'uninstall') -TimeoutSeconds 120
    if ($res.ExitCode -ne 0) { throw ('Clean uninstall failed (exit ' + [string]$res.ExitCode + '): ' + (($res.StdErr + ' ' + $res.StdOut).Trim())) }
    $uninstallOutput = ($res.StdOut + ' ' + $res.StdErr)
    Assert-True ($uninstallOutput -notmatch 'scheduled for the next system restart') 'installed-binary uninstall did not defer binary deletion to reboot'
    # The installed binary launches a detached temporary helper which waits for
    # the original process to exit before deleting the installed executable.
    $null = Wait-Until -Description 'Rackonte services and binary removed by uninstall helper' -TimeoutSeconds 45 -Condition {
        ($null -eq (Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue)) -and
        ($null -eq (Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue)) -and
        (-not (Test-Path -LiteralPath $binaryPath))
    }
    Assert-True ($null -eq (Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue)) 'RackonteAgent service removed by uninstall'
    Assert-True ($null -eq (Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue)) 'RackonteAgentUpdater service removed by uninstall'
    Assert-PathMissing $binaryPath 'agent binary removed immediately by installed-binary CLI uninstall'
    Assert-FileExists $configPath 'config retained by non-purge uninstall'
    Assert-True (Test-Path -LiteralPath $dataDir -PathType Container) 'data directory retained by non-purge uninstall'
    Assert-ProtectedAcl -Path $configPath -RequireInheritanceDisabled -Label 'retained config'
    $retained = Get-ConfigIdentity $configPath
    Assert-Equal $retained.MachineId $machineId 'identity retained after non-purge uninstall'
    Assert-Equal $retained.CredentialSha256 $credentialSha 'credential retained after non-purge uninstall'

    # 2. Reinstall without re-enrollment using retained identity (installer if available, otherwise agent CLI).
    $reinstallError = ''
    if ($script:InstallerFile) {
        $argsRe = @(
            '-ServerUrl', (Format-InstallerArgument $script:ServerBaseUrl),
            '-ArtifactPath', (Format-InstallerArgument $ArtifactPath),
            '-ArtifactSha256', (Format-InstallerArgument $script:ArtifactSha256)
        )
        $resRe = Invoke-InstallerScript -Arguments $argsRe -TimeoutSeconds 300
        if ($resRe.ExitCode -ne 0) {
            $detail = ($resRe.StdErr + ' ' + $resRe.StdOut).Trim()
            if ($detail.Length -gt 800) { $detail = $detail.Substring($detail.Length - 800) }
            $reinstallError = ('Installer reinstall failed (exit ' + [string]$resRe.ExitCode + '): ' + $detail)
        }
    } else {
        $resRe = Invoke-AgentCommand -Exe $ArtifactPath -Config $configPath -CommandArgs @('service', 'install') -TimeoutSeconds 120
        if ($resRe.ExitCode -ne 0) { $reinstallError = ('service install failed: ' + (($resRe.StdErr + ' ' + $resRe.StdOut).Trim())) }
        if (-not $reinstallError) {
            $resStart = Invoke-AgentCommand -Exe $binaryPath -Config $configPath -CommandArgs @('service', 'start') -TimeoutSeconds 120
            if ($resStart.ExitCode -ne 0) { $reinstallError = ('service start failed: ' + (($resStart.StdErr + ' ' + $resStart.StdOut).Trim())) }
        }
    }
    if ($reinstallError) { throw $reinstallError }
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    Assert-FileExists $binaryPath 'binary restored on reinstall'
    $identityAfter = Get-ConfigIdentity $configPath
    Assert-Equal $identityAfter.MachineId $machineId 'machineId preserved across uninstall/reinstall'
    Assert-Equal $identityAfter.CredentialSha256 $credentialSha 'credential preserved across uninstall/reinstall'
    Assert-False $identityAfter.HasEnrollmentToken 'no new enrollment token after reinstall'
    Assert-ProtectedAcl -Path $configPath -RequireInheritanceDisabled -Label 'config after reinstall'
    $ServiceContext.ProcessId = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    $ServiceContext.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($script:ApiSessionAvailable) {
        $null = Wait-MachineOnline -Context $ServiceContext
        $null = Wait-FreshTelemetry -Context $ServiceContext
        $machineIdsAfter = @()
        foreach ($m in @(Get-DevMachines)) { $machineIdsAfter += [string](Get-PropertyValue $m 'id' '') }
        $machineIdsAfter = @($machineIdsAfter | Sort-Object)
        Assert-Equal ($machineIdsAfter -join ',') ($machineIdsBefore -join ',') 'reinstall did not create duplicate machine identity on server'
    }

    # 3. Final clean uninstall with --purge removes services, binary, config and data.
    # Prefer installer -Uninstall -Purge to exercise the installer entry point; it
    # delegates to the installed binary CLI which must self-relaunch from a temp copy.
    Collect-ContextLogs -Context $ServiceContext -Tag 'service-before-purge'
    $purgeVia = 'installed-binary CLI'
    $resPurge = $null
    if ($script:InstallerFile) {
        $purgeVia = 'installer -Uninstall -Purge'
        $resPurge = Invoke-InstallerScript -Arguments @('-Uninstall', '-Purge') -TimeoutSeconds 180
    } else {
        $resPurge = Invoke-AgentCommand -Exe $binaryPath -Config $configPath -CommandArgs @('service', 'uninstall', '--purge') -TimeoutSeconds 120
    }
    if ($resPurge.ExitCode -ne 0) { throw ('Clean uninstall --purge via ' + $purgeVia + ' failed (exit ' + [string]$resPurge.ExitCode + '): ' + (($resPurge.StdErr + ' ' + $resPurge.StdOut).Trim())) }
    $null = Wait-Until -Description 'purge uninstall removed services, binary, config and data' -TimeoutSeconds 45 -Condition {
        if (($null -ne (Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue)) -or
            ($null -ne (Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue)) -or
            (Test-Path -LiteralPath $binaryPath) -or
            (Test-Path -LiteralPath $configPath)) { return $false }
        if (Test-Path -LiteralPath $dataDir) {
            return (@(Get-ChildItem -LiteralPath $dataDir -Force -ErrorAction SilentlyContinue).Count -eq 0)
        }
        return $true
    }
    Assert-True ($null -eq (Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue)) 'RackonteAgent service removed by purge uninstall'
    Assert-True ($null -eq (Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue)) 'RackonteAgentUpdater service removed by purge uninstall'
    Assert-PathMissing $binaryPath 'binary removed immediately by purge uninstall'
    Assert-PathMissing $configPath 'config removed by purge uninstall'
    if (Test-Path -LiteralPath $dataDir) {
        # Remove any empty residual directory created by us if agent uninstall left it empty.
        $remaining = @(Get-ChildItem -LiteralPath $dataDir -Force -ErrorAction SilentlyContinue)
        if ($remaining.Count -gt 0) { throw ('Data directory not empty after purge uninstall: ' + $dataDir) }
        Remove-Item -LiteralPath $dataDir -Force -ErrorAction SilentlyContinue
    }
    $ServiceContext.Uninstalled = $true
    return ('installed-binary CLI uninstall removed services/binary immediately without reboot and retained identity; reinstall preserved machineId without duplicate; ' + $purgeVia + ' purge uninstall removed services/binary/config/data immediately')
}

# ---------------------------------------------------------------------------
# Performance soak
# ---------------------------------------------------------------------------
function Get-LogDirectoryStats {
    param($Context)
    $files = @()
    $total = [int64]0
    if ($Context.Mode -eq 'foreground') {
        foreach ($p in @($Context.StdoutPath, $Context.StderrPath)) {
            if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) {
                $fi = Get-Item -LiteralPath $p
                $total += [int64]$fi.Length
                $files += $fi
            }
        }
    } else {
        $logDir = Join-Path $script:ProductDataDir 'logs'
        if (Test-Path -LiteralPath $logDir) {
            foreach ($fi in @(Get-ChildItem -LiteralPath $logDir -File -ErrorAction SilentlyContinue)) {
                $total += [int64]$fi.Length
                $files += $fi
            }
        }
    }
    return [pscustomobject]@{ Bytes = $total; FileCount = $files.Count }
}

function Get-NetworkTotalBytes {
    $total = [int64]0
    try {
        foreach ($nic in @(Get-NetAdapterStatistics -ErrorAction Stop)) {
            $total += [int64]$nic.ReceivedBytes + [int64]$nic.SentBytes
        }
    } catch { }
    return $total
}

function Get-AgentProcessMetrics {
    param($Context)
    $agentPid = 0
    if ($Context.Mode -eq 'foreground') { $agentPid = [int]$Context.ProcessId }
    else { $agentPid = Get-ServiceProcessId -ServiceName 'RackonteAgent' }
    if ($agentPid -le 0) { return $null }
    $proc = Get-Process -Id $agentPid -ErrorAction SilentlyContinue
    if ($null -eq $proc) { return $null }
    $children = @()
    try {
        $children = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + [string]$agentPid) -ErrorAction Stop)
    } catch { }
    $childNames = @()
    foreach ($c in $children) { $childNames += [string]$c.Name }
    $logStats = Get-LogDirectoryStats -Context $Context
    return [pscustomobject]@{
        Timestamp    = (Get-Date).ToString('o')
        Pid          = $agentPid
        CpuTotalSec  = [double]$proc.CPU
        WorkingSetMB = [Math]::Round($proc.WorkingSet64 / 1MB, 2)
        PrivateMB    = [Math]::Round($proc.PrivateMemorySize64 / 1MB, 2)
        Handles      = [int]$proc.HandleCount
        Threads      = [int]$proc.Threads.Count
        LogBytes     = [int64]$logStats.Bytes
        LogFiles     = [int]$logStats.FileCount
        NetBytes     = (Get-NetworkTotalBytes)
        ChildCount   = [int]$childNames.Count
        ChildNames   = ($childNames -join ',')
    }
}

function Invoke-SoakScenario {
    if ($SoakSeconds -le 0) { Throw-Skip 'Soak skipped (pass -SoakSeconds 1800 or another positive duration)' }
    if ($SoakSeconds -lt 1800 -and -not $AllowShortSoak) { Throw-Skip ('Soak duration ' + [string]$SoakSeconds + 's is below the 1800s requirement; pass -AllowShortSoak for a short diagnostic soak') }
    $ctx = $null
    if ($null -ne $script:ServiceCtx -and -not $script:ServiceCtx.Uninstalled -and $null -ne (Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue)) {
        $ctx = $script:ServiceCtx
    } elseif ($null -ne $script:Foreground -and (Test-ProcessRunning $script:Foreground.ProcessId)) {
        $ctx = $script:Foreground
    } elseif ((Get-NativeServiceBlockReason) -eq '') {
        $ctx = Get-OrStartServiceAgent
    } else {
        $ctx = Get-OrStartForegroundAgent
    }
    $intervalSeconds = 5
    if ($SoakSeconds -lt 60) { $intervalSeconds = 2 }
    $startTime = Get-Date
    $samples = New-Object System.Collections.ArrayList
    $baseline = Get-AgentProcessMetrics -Context $ctx
    if ($null -eq $baseline) { throw 'Unable to sample agent process at soak start' }
    $initialPid = $baseline.Pid
    $prev = $baseline
    [void]$samples.Add($baseline)
    $endTime = $startTime.AddSeconds($SoakSeconds)
    $apiChecks = 0
    $apiFailures = 0
    $restartsDetected = 0
    $lastApiCheck = Get-Date
    Write-HarnessLog 'INFO' ('Starting soak for ' + [string]$SoakSeconds + 's on ' + $ctx.Mode + ' agent pid=' + [string]$initialPid)
    while ((Get-Date) -lt $endTime) {
        $remaining = ($endTime - (Get-Date)).TotalSeconds
        $sleepSeconds = [Math]::Min([double]$intervalSeconds, [Math]::Max(0.5, $remaining))
        Start-Sleep -Milliseconds ([int]($sleepSeconds * 1000))
        $sample = Get-AgentProcessMetrics -Context $ctx
        if ($null -eq $sample) {
            $restartsDetected++
            if ($restartsDetected -ge 3) { throw 'Agent process disappeared during soak' }
            continue
        }
        if ($sample.Pid -ne $initialPid) {
            $restartsDetected++
            throw ('Agent process pid changed during soak (' + [string]$initialPid + ' -> ' + [string]$sample.Pid + ')')
        }
        [void]$samples.Add($sample)
        $prev = $sample
        if ($script:ApiSessionAvailable -and ((Get-Date) - $lastApiCheck).TotalSeconds -ge 30) {
            $lastApiCheck = Get-Date
            $apiChecks++
            try {
                $detail = Get-DevMachineDetail -MachineId $ctx.MachineId -AllowMissing
                if ($null -eq $detail) { $apiFailures++ }
                elseif ([string](Get-PropertyValue $detail 'status' '') -ne 'online') { $apiFailures++ }
            } catch { $apiFailures++ }
        }
    }
    $final = $samples[$samples.Count - 1]
    $durationSeconds = [Math]::Round(((Get-Date) - $startTime).TotalSeconds, 1)
    # Derived CPU utilization from process CPU delta and logical processors.
    $cores = [Environment]::ProcessorCount
    if ($cores -lt 1) { $cores = 1 }
    $cpuPctValues = @()
    for ($i = 1; $i -lt $samples.Count; $i++) {
        $t0 = [DateTime]::Parse($samples[$i - 1].Timestamp)
        $t1 = [DateTime]::Parse($samples[$i].Timestamp)
        $dt = ($t1 - $t0).TotalSeconds
        if ($dt -le 0) { continue }
        $dcpu = [double]$samples[$i].CpuTotalSec - [double]$samples[$i - 1].CpuTotalSec
        $pct = [Math]::Round(($dcpu / $dt / $cores) * 100, 3)
        if ($pct -lt 0) { $pct = 0 }
        $cpuPctValues += $pct
    }
    $cpuAvg = 0; $cpuMax = 0
    if ($cpuPctValues.Count -gt 0) {
        $cpuAvg = [Math]::Round((($cpuPctValues | Measure-Object -Average).Average), 3)
        $cpuMax = [Math]::Round((($cpuPctValues | Measure-Object -Maximum).Maximum), 3)
    }
    $workingSetValues = @($samples | ForEach-Object { [double]$_.WorkingSetMB })
    $handleValues = @($samples | ForEach-Object { [double]$_.Handles })
    $threadValues = @($samples | ForEach-Object { [double]$_.Threads })
    $wsAvg = [Math]::Round((($workingSetValues | Measure-Object -Average).Average), 2)
    $wsPeak = [Math]::Round((($workingSetValues | Measure-Object -Maximum).Maximum), 2)
    $handlePeak = [int](($handleValues | Measure-Object -Maximum).Maximum)
    $threadPeak = [int](($threadValues | Measure-Object -Maximum).Maximum)
    $logGrowth = [int64]$final.LogBytes - [int64]$baseline.LogBytes
    $netGrowth = [int64]$final.NetBytes - [int64]$baseline.NetBytes
    $lingeringChildren = @($samples | Where-Object { $_.ChildCount -gt 0 } | Select-Object -Last 1)
    $finalChildren = @()
    try {
        $finalChildren = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + [string]$initialPid) -ErrorAction SilentlyContinue)
    } catch { }

    $report = [ordered]@{
        mode                  = $ctx.Mode
        machineId             = $ctx.MachineId
        pid                   = $initialPid
        requestedSeconds      = $SoakSeconds
        actualSeconds         = $durationSeconds
        sampleIntervalSeconds = $intervalSeconds
        sampleCount           = $samples.Count
        cpuPercentAvg         = $cpuAvg
        cpuPercentMax         = $cpuMax
        workingSetMBStart     = $baseline.WorkingSetMB
        workingSetMBAvg       = $wsAvg
        workingSetMBPeak      = $wsPeak
        workingSetMBEnd       = $final.WorkingSetMB
        privateMBEnd          = $final.PrivateMB
        handlesStart          = $baseline.Handles
        handlesPeak           = $handlePeak
        handlesEnd            = $final.Handles
        threadsStart          = $baseline.Threads
        threadsPeak           = $threadPeak
        threadsEnd            = $final.Threads
        logBytesStart         = $baseline.LogBytes
        logBytesEnd           = $final.LogBytes
        logBytesGrowth        = $logGrowth
        logFilesEnd           = $final.LogFiles
        networkBytesDelta     = $netGrowth
        apiChecks             = $apiChecks
        apiFailures           = $apiFailures
        restartsDetected      = $restartsDetected
        finalChildProcesses   = @($finalChildren | ForEach-Object { [string]$_.Name })
        goroutineNote         = 'Go goroutine count is not exposed by the agent CLI/telemetry; OS process metrics are sampled.'
    }
    $script:CurrentSoak = $report
    $csvLines = @('timestamp,pid,cpuTotalSec,workingSetMB,privateMB,handles,threads,logBytes,logFiles,netBytes,childCount,childNames')
    foreach ($s in $samples) {
        $csvLines += ('{0},{1},{2},{3},{4},{5},{6},{7},{8},{9},{10},"{11}"' -f $s.Timestamp, $s.Pid, $s.CpuTotalSec, $s.WorkingSetMB, $s.PrivateMB, $s.Handles, $s.Threads, $s.LogBytes, $s.LogFiles, $s.NetBytes, $s.ChildCount, $s.ChildNames)
    }
    [void](Save-SanitizedText -Name 'soak-samples.csv' -Text ($csvLines -join [Environment]::NewLine))
    [void](Save-SanitizedText -Name 'soak-summary.json' -Text ($report | ConvertTo-Json -Depth 8))

    Assert-True ($apiFailures -eq 0) ('server remained online throughout soak API checks (' + [string]$apiFailures + ' failures of ' + [string]$apiChecks + ')')
    Assert-True ($restartsDetected -eq 0) 'agent process did not restart during soak'
    Assert-True ($final.WorkingSetMB -le ([double]$baseline.WorkingSetMB + 256)) ('working set grew by at most 256 MB (start ' + [string]$baseline.WorkingSetMB + ' MB, end ' + [string]$final.WorkingSetMB + ' MB)')
    Assert-True ($final.Handles -le ([int]$baseline.Handles + 500)) ('handle count grew by at most 500 (start ' + [string]$baseline.Handles + ', end ' + [string]$final.Handles + ')')
    Assert-True ($final.Threads -le ([int]$baseline.Threads + 100)) ('thread count grew by at most 100 (start ' + [string]$baseline.Threads + ', end ' + [string]$final.Threads + ')')
    Assert-True (@($finalChildren).Count -eq 0) ('no lingering child processes at soak end (' + (($finalChildren | ForEach-Object { $_.Name }) -join ',') + ')')
    $maxLogGrowth = [int64]($durationSeconds * 1024 * 1024)
    if ($maxLogGrowth -lt 16MB) { $maxLogGrowth = 16MB }
    Assert-True ($logGrowth -le $maxLogGrowth) ('log growth bounded (' + [string]$logGrowth + ' bytes over ' + [string]$durationSeconds + 's)')
    $shortNote = ''
    if ($durationSeconds -lt 1800) { $shortNote = ' [SHORT SOAK: <1800s, -AllowShortSoak]' }
    return ('duration=' + [string]$durationSeconds + 's samples=' + [string]$samples.Count + ' cpuAvg=' + [string]$cpuAvg + '% cpuMax=' + [string]$cpuMax + '% wsStart=' + [string]$baseline.WorkingSetMB + 'MB wsPeak=' + [string]$wsPeak + 'MB handlesStart=' + [string]$baseline.Handles + ' handlesPeak=' + [string]$handlePeak + ' threadsStart=' + [string]$baseline.Threads + ' threadsPeak=' + [string]$threadPeak + ' logGrowth=' + [string]$logGrowth + 'B netDelta=' + [string]$netGrowth + 'B' + $shortNote)
}
# ---------------------------------------------------------------------------
# Scenario wrapper, preflight, cleanup, summary, main
# ---------------------------------------------------------------------------
function Invoke-Scenario {
    param([string]$Name, [scriptblock]$Body)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $result = & $Body
        $sw.Stop()
        $detail = 'completed'
        if ($null -ne $result) {
            if ($result -is [string]) { $detail = $result }
            elseif ($result -is [pscustomobject] -or $result -is [hashtable]) {
                try {
                    $detail = ($result | ConvertTo-Json -Depth 6 -Compress)
                } catch { $detail = [string]$result }
            } else { $detail = [string]$result }
        }
        Add-CheckResult -Name $Name -Status 'PASS' -Detail $detail -DurationMs $sw.Elapsed.TotalMilliseconds
    } catch {
        $sw.Stop()
        $ex = $_.Exception
        if ($ex.Message -eq 'not selected') { return }
        $isSkip = $false
        try { if ($ex.Data -and $ex.Data['HarnessSkip'] -eq $true) { $isSkip = $true } } catch { }
        if ($isSkip) {
            Add-CheckResult -Name $Name -Status 'SKIP' -Detail $ex.Message -DurationMs $sw.Elapsed.TotalMilliseconds
        } else {
            Add-CheckResult -Name $Name -Status 'FAIL' -Detail $ex.Message -DurationMs $sw.Elapsed.TotalMilliseconds
            try { Collect-ContextLogs -Context $script:Foreground -Tag ('failure-' + $Name) } catch { }
            try { Collect-ContextLogs -Context $script:ServiceCtx -Tag ('failure-' + $Name) } catch { }
            try {
                $detailText = ($_ | Out-String)
                if ($_.ScriptStackTrace) { $detailText += "`nScriptStackTrace:`n" + $_.ScriptStackTrace }
                [void](Save-SanitizedText -Name ('failures\' + $Name + '.txt') -Text $detailText)
            } catch { }
        }
    }
}

function Write-SummaryAndReport {
    $passCount = 0; $failCount = 0; $skipCount = 0
    foreach ($check in $script:Checks) {
        if ($check.Status -eq 'PASS') { $passCount++ }
        elseif ($check.Status -eq 'FAIL') { $failCount++ }
        elseif ($check.Status -eq 'SKIP') { $skipCount++ }
    }
    $finishedAt = Get-Date
    $duration = [Math]::Round(($finishedAt - $script:RunStartedAt).TotalSeconds, 1)
    $summary = [ordered]@{
        runId          = $script:RunId
        startedAt      = $script:RunStartedAt.ToString('o')
        finishedAt     = $finishedAt.ToString('o')
        durationSeconds = $duration
        passed         = $passCount
        failed         = $failCount
        skipped        = $skipCount
        checks         = $script:Checks
        cleanupNotes   = $script:CleanupNotes
        soak           = $script:CurrentSoak
        environment    = [ordered]@{
            serverUrl          = $script:ServerBaseUrl
            artifactVersion    = $script:ArtifactVersion
            artifactSha256     = $script:ArtifactSha256
            previousArtifactVersion = $script:PreviousArtifactVersion
            testRoot           = $script:TestRoot
            installDir         = $script:InstallDir
            dataDir            = $script:DataDir
            configPath         = $script:ConfigPath
            serviceName        = $script:ServiceName
            helperServiceName  = $script:HelperServiceName
            nativeDefaults     = [bool]($AllowDefaultServiceNames -and $AllowDefaultPaths)
            elevated           = $script:IsElevated
            powerShellVersion  = $PSVersionTable.PSVersion.ToString()
        }
    }
    [void](Save-SanitizedText -Name 'summary.json' -Text ($summary | ConvertTo-Json -Depth 12))
    $textLines = @()
    $textLines += ('Rackonte Windows agent harness run ' + $script:RunId)
    $textLines += ('Artifact: ' + $script:ArtifactPath + ' version=' + $script:ArtifactVersion + ' sha256=' + $script:ArtifactSha256)
    $textLines += ('Server: ' + $script:ServerBaseUrl)
    $modeLabel = 'isolated'
    if ($AllowDefaultServiceNames -and $AllowDefaultPaths) { $modeLabel = 'native-defaults (explicit)' }
    $textLines += ('Mode: ' + $modeLabel + '; elevated=' + [string]$script:IsElevated + '; PowerShell=' + $PSVersionTable.PSVersion.ToString())
    $textLines += ''
    foreach ($check in $script:Checks) {
        $line = ('[{0}] {1} ({2} ms)' -f $check.Status, $check.Name, [string]$check.DurationMs)
        if ($check.Detail) { $line += ' - ' + $check.Detail }
        $textLines += $line
    }
    if ($script:CleanupNotes.Count -gt 0) {
        $textLines += ''
        $textLines += 'Cleanup:'
        foreach ($note in $script:CleanupNotes) { $textLines += ('  - ' + $note) }
    }
    $textLines += ''
    $textLines += ('Summary: {0} passed, {1} failed, {2} skipped in {3}s' -f $passCount, $failCount, $skipCount, [string]$duration)
    $textLines += ('Result directory: ' + $script:ResultDir)
    [void](Save-SanitizedText -Name 'summary.txt' -Text ($textLines -join [Environment]::NewLine))
    Write-Host ''
    Write-Host '================ Rackonte Windows agent harness summary ================'
    foreach ($line in $textLines) { Write-Host $line }
    Write-Host '======================================================================='
    return [pscustomobject]@{ Passed = $passCount; Failed = $failCount; Skipped = $skipCount; ExitCode = 0 }
}

function Invoke-HarnessCleanup {
    try { Collect-ContextLogs -Context $script:Foreground -Tag 'final-foreground' } catch { }
    try { Collect-ContextLogs -Context $script:ServiceCtx -Tag 'final-service' } catch { }
    try { Save-SanitizedConfigSummary -ConfigPath $script:ConfigPath -Name 'logs\final-config-summary.json' } catch { }
    if ($SkipCleanup) {
        Add-CleanupNote '-SkipCleanup specified; leaving harness-created processes and resources in place'
        return
    }
    if ($null -ne $script:Foreground) {
        $cleanupPid = [int]$script:Foreground.ProcessId
        try { Stop-ForegroundProcess $script:Foreground; Add-CleanupNote ('stopped foreground agent pid ' + [string]$cleanupPid) } catch { Add-CleanupNote ('foreground stop error: ' + $_.Exception.Message) }
    }
    if (-not $script:NativeInstallAttempted) {
        $leaked = @()
        if (-not $script:ProductInstallExistedBefore -and (Test-Path -LiteralPath $script:ProductInstallDir)) { $leaked += $script:ProductInstallDir }
        if (-not $script:ProductDataExistedBefore -and (Test-Path -LiteralPath $script:ProductDataDir)) { $leaked += $script:ProductDataDir }
        if ($leaked.Count -gt 0) {
            foreach ($leakPath in $leaked) {
                try { Remove-Item -LiteralPath $leakPath -Recurse -Force -ErrorAction Stop; Add-CleanupNote ('removed product default path created by isolated run: ' + $leakPath) } catch { Add-CleanupNote ('failed to remove isolated-created product path ' + $leakPath + ': ' + $_.Exception.Message) }
            }
            if (-not $script:ProductDataParentExistedBefore) {
                $parent = Split-Path -Parent $script:ProductDataDir
                if ((Test-Path -LiteralPath $parent) -and (@(Get-ChildItem -LiteralPath $parent -Force -ErrorAction SilentlyContinue).Count -eq 0)) { Remove-Item -LiteralPath $parent -Force -ErrorAction SilentlyContinue }
            }
            if (-not $script:ProductInstallParentExistedBefore) {
                $parent = Split-Path -Parent $script:ProductInstallDir
                if ((Test-Path -LiteralPath $parent) -and (@(Get-ChildItem -LiteralPath $parent -Force -ErrorAction SilentlyContinue).Count -eq 0)) { Remove-Item -LiteralPath $parent -Force -ErrorAction SilentlyContinue }
            }
        }
    }
    if ($script:NativeInstallAttempted) {
        $preexisting = ($script:ProductInstallExistedBefore -or $script:ProductDataExistedBefore -or $script:ProductConfigExistedBefore -or $script:ExistingDefaultServices.Count -gt 0)
        if ($preexisting) {
            Add-CleanupNote 'Native default resources pre-existed before run; harness will not remove them'
        } else {
            $svcAgent = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
            $svcHelper = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
            $needCleanup = ($null -ne $svcAgent) -or ($null -ne $svcHelper) -or (Test-Path -LiteralPath $script:ProductInstallDir) -or (Test-Path -LiteralPath $script:ProductDataDir) -or (Test-Path -LiteralPath $script:ProductConfigPath)
            if ($needCleanup) {
                if ($null -ne $svcAgent -or $null -ne $svcHelper) {
                    $uninstallExe = $script:ArtifactPath
                    if (-not $uninstallExe -or -not (Test-Path -LiteralPath $uninstallExe -PathType Leaf)) { $uninstallExe = Join-Path $script:ProductInstallDir 'monitoring-agent.exe' }
                    if (Test-Path -LiteralPath $uninstallExe -PathType Leaf) {
                        try {
                            $res = Invoke-AgentCommand -Exe $uninstallExe -Config $script:ProductConfigPath -CommandArgs @('service', 'uninstall', '--purge') -TimeoutSeconds 120
                            Add-CleanupNote ('native agent uninstall exit=' + [string]$res.ExitCode)
                        } catch { Add-CleanupNote ('native agent uninstall error: ' + $_.Exception.Message) }
                    }
                }
                Remove-HarnessCreatedNativeResources -Reason 'final cleanup'
                if ($null -ne (Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue)) { Add-CleanupNote 'WARNING: RackonteAgent service still registered after cleanup' }
                if ($null -ne (Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue)) { Add-CleanupNote 'WARNING: RackonteAgentUpdater service still registered after cleanup' }
                if (Test-Path -LiteralPath $script:ProductInstallDir) { Add-CleanupNote ('WARNING: product install dir still exists: ' + $script:ProductInstallDir) }
                if (Test-Path -LiteralPath $script:ProductDataDir) { Add-CleanupNote ('WARNING: product data dir still exists: ' + $script:ProductDataDir) }
                if (-not ($null -ne (Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue)) -and -not (Test-Path -LiteralPath $script:ProductInstallDir) -and -not (Test-Path -LiteralPath $script:ProductDataDir)) {
                    Add-CleanupNote 'removed harness-created native services, binary, config and data directories'
                }
            } else {
                Add-CleanupNote 'no harness-created native resources remained to clean up'
            }
            if (-not $script:ProductInstallParentExistedBefore) {
                $parent = Split-Path -Parent $script:ProductInstallDir
                if ((Test-Path -LiteralPath $parent) -and (@(Get-ChildItem -LiteralPath $parent -Force -ErrorAction SilentlyContinue).Count -eq 0)) {
                    Remove-Item -LiteralPath $parent -Force -ErrorAction SilentlyContinue
                    Add-CleanupNote ('removed empty parent directory created by harness: ' + $parent)
                }
            }
            if (-not $script:ProductDataParentExistedBefore) {
                $parent = Split-Path -Parent $script:ProductDataDir
                if ((Test-Path -LiteralPath $parent) -and (@(Get-ChildItem -LiteralPath $parent -Force -ErrorAction SilentlyContinue).Count -eq 0)) {
                    Remove-Item -LiteralPath $parent -Force -ErrorAction SilentlyContinue
                    Add-CleanupNote ('removed empty parent directory created by harness: ' + $parent)
                }
            }
        }
    }
    if ($script:CreatedTestRoot) {
        if ($KeepTestRoot) {
            Add-CleanupNote ('kept test root (requested): ' + $script:TestRoot)
        } elseif (Test-Path -LiteralPath $script:TestRoot) {
            try {
                Remove-Item -LiteralPath $script:TestRoot -Recurse -Force -ErrorAction Stop
                Add-CleanupNote ('removed test root: ' + $script:TestRoot)
            } catch {
                Add-CleanupNote ('failed to remove test root ' + $script:TestRoot + ': ' + $_.Exception.Message)
            }
        }
    }
    Remove-TempTokenFiles
    if ($script:ApiSessionAvailable) {
        foreach ($tokenId in $script:CreatedTokenIds) {
            try { $null = Invoke-DevApi -Method Delete -Path ('/api/v1/enrollment-tokens/' + [System.Uri]::EscapeDataString($tokenId)) -AllowFailure } catch { }
        }
        if ($CleanupServerMachine) {
            foreach ($mid in $script:CreatedMachineIds) {
                try {
                    $res = Invoke-DevApi -Method Delete -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($mid)) -Body @{ force = $true } -AllowFailure
                    Add-CleanupNote ('server machine cleanup ' + $mid + ' HTTP ' + [string]$res.StatusCode)
                } catch { Add-CleanupNote ('server machine cleanup error ' + $mid + ': ' + $_.Exception.Message) }
            }
        }
    }
}

# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------
function Test-ScenarioSelected {
    param([string]$Name)
    if ($script:SelectedScenarios.Count -eq 0) { return $true }
    foreach ($s in $script:SelectedScenarios) { if ($s -ieq $Name) { return $true } }
    return $false
}

$setupFailed = $false
$preflightCheckRecorded = $false
try {
    # Basic argument validation.
    if ($Scenario -and $Scenario.Count -gt 0) {
        foreach ($name in $Scenario) {
            $matched = $false
            foreach ($known in $script:AllScenarios) { if ($known -ieq $name) { $matched = $true; break } }
            if (-not $matched) { throw ("Unknown scenario '{0}'. Use -ListScenarios to see valid names." -f $name) }
        }
        $script:SelectedScenarios = @($Scenario)
    }

    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
        throw 'This harness must be run on Windows.'
    }
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $script:IsElevated = (New-Object System.Security.Principal.WindowsPrincipal($identity)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not [Environment]::Is64BitProcess) { throw 'Run the harness from 64-bit PowerShell.' }
    if ($PSVersionTable.PSVersion.Major -lt 5 -or ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -lt 1)) {
        throw 'PowerShell 5.1 or PowerShell 7+ is required.'
    }
    Set-ProtocolTls12

    if ([string]::IsNullOrWhiteSpace($ArtifactPath)) { throw '-ArtifactPath is required' }
    if (-not (Test-Path -LiteralPath $ArtifactPath -PathType Leaf)) { throw ('Artifact not found: ' + $ArtifactPath) }
    $ArtifactPath = Get-NormalizedPath $ArtifactPath
    $script:ArtifactPath = $ArtifactPath
    if (-not [string]::IsNullOrWhiteSpace($PreviousArtifactPath)) {
        if (-not (Test-Path -LiteralPath $PreviousArtifactPath -PathType Leaf)) { throw ('Previous artifact not found: ' + $PreviousArtifactPath) }
        $PreviousArtifactPath = Get-NormalizedPath $PreviousArtifactPath
    }
    $script:PreviousArtifactPath = $PreviousArtifactPath

    # Determine if any selected scenario needs the dev server URL.
    $serverRequired = $false
    $enrollmentRequired = $false
    $serviceScenarios = @('InstallerRejectsCorruptArtifact', 'ServiceFreshInstallEnrollStart', 'ServiceConnectivityTelemetry', 'ServiceInventoryMetrics', 'ServiceCentralConfigChange', 'ServiceRestartIdentity', 'ServiceOptionalDependencies', 'ServiceInvalidUpdateRejected', 'ServiceUpgradeRollback', 'ServiceUninstallReinstall')
    foreach ($name in $script:AllScenarios) {
        if (-not (Test-ScenarioSelected $name)) { continue }
        if ($name -notin @('ArtifactCli', 'InvalidArtifactRejection')) { $serverRequired = $true }
        if ($name -like 'Isolated*') { $enrollmentRequired = $true }
        if ($serviceScenarios -contains $name -and $name -ne 'InstallerRejectsCorruptArtifact') { $enrollmentRequired = $true }
        if ($name -eq 'Soak' -and $SoakSeconds -gt 0) { $enrollmentRequired = $true }
    }
    if ($serverRequired -and [string]::IsNullOrWhiteSpace($ServerUrl)) { throw '-ServerUrl is required for the selected scenarios' }
    if (-not [string]::IsNullOrWhiteSpace($ServerUrl)) {
        $script:ServerBaseUrl = Assert-ServerUrlSafe -Candidate $ServerUrl
    } else {
        $script:ServerBaseUrl = ''
    }
    if (-not [string]::IsNullOrWhiteSpace($ApiUrl)) {
        $script:ApiBaseUrl = Assert-ServerUrlSafe -Candidate $ApiUrl
    } else {
        $script:ApiBaseUrl = $script:ServerBaseUrl
    }
    $script:UseDevEnrollmentApi = [bool]$UseDevEnrollmentApi

    if (-not [string]::IsNullOrWhiteSpace($InstallerPath)) {
        if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) { throw ('Installer script not found: ' + $InstallerPath) }
        $script:InstallerFile = Get-NormalizedPath $InstallerPath
    } else {
        if (-not [string]::IsNullOrWhiteSpace($PSCommandPath)) {
            $scriptDir = Split-Path -Parent $PSCommandPath
            $repoRoot = Split-Path -Parent $scriptDir
            $candidate = Join-Path (Join-Path (Join-Path $repoRoot 'deploy') 'scripts') 'install-rackonte.ps1'
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $script:InstallerFile = Get-NormalizedPath $candidate }
        }
    }

    Initialize-PathsAndGuards
    Initialize-ResultDirectory

    # Create isolated test root only after guards pass.
    if (Test-Path -LiteralPath $script:TestRoot) {
        if (Test-Path -LiteralPath $script:TestRoot -PathType Leaf) { throw ('TestRoot is a file: ' + $script:TestRoot) }
        $existing = @(Get-ChildItem -LiteralPath $script:TestRoot -Force -ErrorAction SilentlyContinue)
        if ($existing.Count -gt 0) { throw ('TestRoot already exists and is not empty: ' + $script:TestRoot) }
        Set-ProtectedAcl -Path $script:TestRoot -Directory
    } else {
        Ensure-Directory (Split-Path -Parent $script:TestRoot)
        [void](New-Item -ItemType Directory -Force -Path $script:TestRoot)
        Set-ProtectedAcl -Path $script:TestRoot -Directory
        $script:CreatedTestRoot = $true
    }

    # Probe artifact metadata.
    if (-not (Test-PeFileValid $ArtifactPath)) { throw ('Artifact is not a valid PE executable: ' + $ArtifactPath) }
    $script:ArtifactSha256 = Get-FileSha256Hex $ArtifactPath
    $verRes = Invoke-ProcessCapture -FilePath $ArtifactPath -ArgumentList @('--version') -TimeoutSeconds 20
    if ($verRes.ExitCode -ne 0) { throw ('Artifact --version failed (exit ' + [string]$verRes.ExitCode + '): ' + $verRes.StdErr) }
    if ($verRes.StdOut -match 'monitoring-agent-go\s+([^\s\(]+)') { $script:ArtifactVersion = $Matches[1] }
    elseif ($verRes.StdOut -match 'Rackonte Agent[^\d]*([0-9][^\s\(]*)') { $script:ArtifactVersion = $Matches[1] }
    else { throw ('Unable to parse artifact version from: ' + $verRes.StdOut) }
    if ($PreviousArtifactPath) {
        $prevRes = Invoke-ProcessCapture -FilePath $PreviousArtifactPath -ArgumentList @('--version') -TimeoutSeconds 20
        if ($prevRes.ExitCode -ne 0) { throw ('Previous artifact --version failed (exit ' + [string]$prevRes.ExitCode + '): ' + $prevRes.StdErr) }
        if ($prevRes.StdOut -match 'monitoring-agent-go\s+([^\s\(]+)') { $script:PreviousArtifactVersion = $Matches[1] }
        elseif ($prevRes.StdOut -match 'Rackonte Agent[^\d]*([0-9][^\s\(]*)') { $script:PreviousArtifactVersion = $Matches[1] }
        else { throw ('Unable to parse previous artifact version from: ' + $prevRes.StdOut) }
    }

    # Re-write environment.json with artifact metadata.
    $psVersion = $PSVersionTable.PSVersion.ToString()
    $osCaption = ''
    try { $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop; $osCaption = ($os.Caption + ' ' + $os.Version + ' build ' + $os.BuildNumber) } catch { $osCaption = [Environment]::OSVersion.VersionString }
    $envInfo = [ordered]@{
        runId                   = $script:RunId
        startedAt               = $script:RunStartedAt.ToString('o')
        computerName            = $env:COMPUTERNAME
        userName                = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        elevated                = $script:IsElevated
        is64BitProcess          = [Environment]::Is64BitProcess
        powershellVersion       = $psVersion
        powershellEdition       = $PSVersionTable.PSEdition
        os                      = $osCaption
        serverUrl               = $script:ServerBaseUrl
        artifactPath            = $ArtifactPath
        artifactVersion         = $script:ArtifactVersion
        artifactSha256          = $script:ArtifactSha256
        previousArtifactPath    = $PreviousArtifactPath
        previousArtifactVersion = $script:PreviousArtifactVersion
        installerPath           = $script:InstallerFile
        testRoot                = $script:TestRoot
        installDir              = $script:InstallDir
        dataDir                 = $script:DataDir
        configPath              = $script:ConfigPath
        serviceName             = $script:ServiceName
        helperServiceName       = $script:HelperServiceName
        nativeDefaultsAllowed   = [bool]($AllowDefaultServiceNames -and $AllowDefaultPaths)
        allowReboot             = [bool]$AllowReboot
        soakSeconds             = $SoakSeconds
    }
    [void](Save-SanitizedText -Name 'environment.json' -Text ($envInfo | ConvertTo-Json -Depth 8))

    Initialize-TokenSources

    if ($enrollmentRequired -and -not $UseDevEnrollmentApi -and $script:EnrollmentTokenQueue.Count -eq 0 -and -not $PromptEnrollmentToken -and [string]::IsNullOrWhiteSpace($EnrollmentTokenFile) -and $null -eq $EnrollmentToken) {
        throw 'Selected scenarios require an enrollment token source: provide -EnrollmentTokenFile, -EnrollmentToken/-PromptEnrollmentToken, or -UseDevEnrollmentApi'
    }

    $nativeBlock = Get-NativeServiceBlockReason
    $modeText = 'isolated'
    if ($nativeBlock -eq '') { $modeText = 'isolated + native-default (explicitly authorized)' }
    Write-HarnessLog 'INFO' ('Harness run ' + $script:RunId + ' mode=' + $modeText)
    Write-HarnessLog 'INFO' ('Agent ingress URL=' + $script:ServerBaseUrl + ' admin API URL=' + $script:ApiBaseUrl)
    Write-HarnessLog 'INFO' ('Artifact ' + $ArtifactPath + ' version=' + $script:ArtifactVersion + ' sha256=' + $script:ArtifactSha256)
    Write-HarnessLog 'INFO' ('TestRoot=' + $script:TestRoot + ' InstallDir=' + $script:InstallDir + ' DataDir=' + $script:DataDir + ' ConfigPath=' + $script:ConfigPath)
    Write-HarnessLog 'INFO' ('ServiceName=' + $script:ServiceName + ' HelperServiceName=' + $script:HelperServiceName + ' elevated=' + [string]$script:IsElevated)
    if ($script:InstallerFile) { Write-HarnessLog 'INFO' ('Installer=' + $script:InstallerFile) } else { Write-HarnessLog 'INFO' 'Installer script not found; installer-specific scenarios will be skipped' }
    if ($nativeBlock -ne '') { Write-HarnessLog 'INFO' ('Native-default service scenarios disabled: ' + $nativeBlock) }
    Add-CheckResult -Name 'Preflight' -Status 'PASS' -Detail ('Windows x64 PowerShell ' + $psVersion + '; elevated=' + [string]$script:IsElevated + '; mode=' + $modeText + '; server=' + $script:ServerBaseUrl + '; api=' + $script:ApiBaseUrl + '; artifact=' + $script:ArtifactVersion)
    $preflightCheckRecorded = $true
} catch {
    $setupFailed = $true
    $message = Protect-Text $_.Exception.Message
    Write-Host ('[FAIL] Preflight - ' + $message) -ForegroundColor Red
    if ($script:TranscriptFile) {
        Write-TranscriptLine ('[FAIL] Preflight - ' + $message)
        Add-CheckResult -Name 'Preflight' -Status 'FAIL' -Detail $message
    }
    if ($script:ResultDir -and (Test-Path -LiteralPath $script:ResultDir)) {
        try {
            [void](Save-SanitizedText -Name 'failures\Preflight.txt' -Text (($_ | Out-String) + "`n" + $_.ScriptStackTrace))
        } catch { }
    }
}

if (-not $setupFailed) {
    try {
        Invoke-Scenario -Name 'ArtifactCli' -Body {
            if (-not (Test-ScenarioSelected 'ArtifactCli')) { Throw-Skip 'not selected' }
            $ver = Invoke-ProcessCapture -FilePath $ArtifactPath -ArgumentList @('--version') -TimeoutSeconds 20
            Assert-Equal $ver.ExitCode 0 'artifact --version exit code'
            Assert-Match $ver.StdOut ([regex]::Escape($script:ArtifactVersion)) 'artifact --version output'
            $help = Invoke-ProcessCapture -FilePath $ArtifactPath -ArgumentList @('--help') -TimeoutSeconds 20
            Assert-Equal $help.ExitCode 0 'artifact --help exit code'
            foreach ($token in @('service', 'doctor', 'enroll', 'run', '--config', '--check-config')) {
                Assert-Contains $help.StdOut $token ('help text includes ' + $token)
            }
            $cliRoot = Join-Path $script:TestRoot 'cli'
            $cfgPath = Join-Path (Join-Path $cliRoot 'config') 'agent.json'
            $dataDir = Join-Path $cliRoot 'data'
            $dummyToken = 'enr_' + ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N'))
            $cfg = [ordered]@{ serverUrl = $script:ServerBaseUrl; dataDir = $dataDir; dockerEnabled = $true; updatesEnabled = $true; bufferLimit = 720; logLevel = 'info'; enrollmentToken = $dummyToken }
            if (-not $script:ServerBaseUrl) { $cfg.serverUrl = 'http://127.0.0.1:9' }
            Write-ProtectedTextFile -Path $cfgPath -Content (($cfg | ConvertTo-Json -Depth 5) + "`n")
            $check = Invoke-AgentCommand -Exe $ArtifactPath -Config $cfgPath -CommandArgs @('--check-config') -TimeoutSeconds 20
            Assert-Equal $check.ExitCode 0 ('--check-config exit code: ' + $check.StdErr)
            Assert-Contains $check.StdOut 'config valid' '--check-config summary'
            $badConfig = Join-Path $cliRoot 'bad-config.json'
            Write-ProtectedTextFile -Path $badConfig -Content '{ not valid json'
            $bad = Invoke-AgentCommand -Exe $ArtifactPath -Config $badConfig -CommandArgs @('--check-config') -TimeoutSeconds 20
            Assert-True ($bad.ExitCode -ne 0) 'invalid JSON config rejected by --check-config'
            $badCfg = [ordered]@{ serverUrl = 'ftp://invalid'; dataDir = $dataDir; bufferLimit = 999999; logLevel = 'bogus' }
            $badConfig2 = Join-Path $cliRoot 'bad-values.json'
            Write-ProtectedTextFile -Path $badConfig2 -Content (($badCfg | ConvertTo-Json -Depth 5) + "`n")
            $bad2 = Invoke-AgentCommand -Exe $ArtifactPath -Config $badConfig2 -CommandArgs @('--check-config') -TimeoutSeconds 20
            Assert-True ($bad2.ExitCode -ne 0) 'invalid config values rejected by --check-config'
            'CLI version/help/config validation passed'
        }

        Invoke-Scenario -Name 'InvalidArtifactRejection' -Body {
            if (-not (Test-ScenarioSelected 'InvalidArtifactRejection')) { Throw-Skip 'not selected' }
            Invoke-InvalidArtifactRejection
        }

        Invoke-Scenario -Name 'InstallerRejectsCorruptArtifact' -Body {
            if (-not (Test-ScenarioSelected 'InstallerRejectsCorruptArtifact')) { Throw-Skip 'not selected' }
            Invoke-InstallerRejectCorrupt
        }

        Invoke-Scenario -Name 'IsolatedStartConnectivity' -Body {
            if (-not (Test-ScenarioSelected 'IsolatedStartConnectivity')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartForegroundAgent
            Assert-ProtectedAcl -Path $ctx.ConfigPath -RequireInheritanceDisabled -Label 'isolated config'
            $cfg = Get-ConfigObject $ctx.ConfigPath
            Assert-Equal ([string](Get-PropertyValue $cfg 'serverUrl' '')) $script:ServerBaseUrl 'isolated config serverUrl'
            Assert-Equal (Get-NormalizedPath ([string](Get-PropertyValue $cfg 'dataDir' ''))) $ctx.DataDir 'isolated config dataDir'
            Assert-False ([bool](Get-PropertyValue $cfg 'allowInsecureTls' $false)) 'isolated config allowInsecureTls stays false'
            $core = Assert-ConnectivityAndTelemetryCore -Context $ctx
            'isolated foreground agent enrolled, connected and delivered telemetry; identity preserved in protected config'
        }

        Invoke-Scenario -Name 'IsolatedInventoryMetrics' -Body {
            if (-not (Test-ScenarioSelected 'IsolatedInventoryMetrics')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartForegroundAgent
            Assert-InventoryAndMetrics -Context $ctx
            'inventory, services, filesystems, disks, network and process metrics verified'
        }

        Invoke-Scenario -Name 'IsolatedCentralConfigChange' -Body {
            if (-not (Test-ScenarioSelected 'IsolatedCentralConfigChange')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartForegroundAgent
            $r = Invoke-CentralConfigChange -Context $ctx
            ('centralized config revision ' + [string]$r.Revision + ' applied cpu=' + [string]$r.CpuIntervalMs + 'ms without modifying local agent.json')
        }

        Invoke-Scenario -Name 'IsolatedRestartIdentity' -Body {
            if (-not (Test-ScenarioSelected 'IsolatedRestartIdentity')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartForegroundAgent
            $r = Invoke-RestartIdentityCheck -Context $ctx
            ('foreground agent restarted pid ' + [string]$r.OldPid + ' -> ' + [string]$r.NewPid + ' with same machineId and credential')
        }

        Invoke-Scenario -Name 'IsolatedOptionalDependencies' -Body {
            if (-not (Test-ScenarioSelected 'IsolatedOptionalDependencies')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartForegroundAgent
            $r = Invoke-OptionalDependencyCheck -Context $ctx
            ('optional dependency behavior verified (dockerPresent=' + [string]$r.DockerPresent + ' tailscalePresent=' + [string]$r.TailscalePresent + ' iperf3Present=' + [string]$r.Iperf3Present + ')')
        }

        Invoke-Scenario -Name 'ServiceFreshInstallEnrollStart' -Body {
            if (-not (Test-ScenarioSelected 'ServiceFreshInstallEnrollStart')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartServiceAgent
            $registration = Assert-ServiceRegistration -Context $ctx
            $doctor = Get-DoctorReport -Exe $ctx.BinaryPath -Config $ctx.ConfigPath
            Assert-True ($null -ne $doctor.Report) ('service doctor --json returned parseable JSON (exit ' + [string]$doctor.ExitCode + ')')
            Assert-Equal ([string](Get-PropertyValue $doctor.Report 'platform' '')) 'windows' 'doctor platform'
            Assert-Equal ([bool](Get-PropertyValue $doctor.Report 'configValid' $false)) $true 'doctor configValid'
            $enrollment = Get-PropertyValue $doctor.Report 'enrollment' $null
            Assert-Equal ([bool](Get-PropertyValue $enrollment 'enrolled' $false)) $true 'doctor enrollment.enrolled'
            Assert-Equal ([bool](Get-PropertyValue $enrollment 'credentialConfigured' $false)) $true 'doctor credentialConfigured'
            Assert-Equal ([bool](Get-PropertyValue $enrollment 'enrollmentTokenPending' $true)) $false 'doctor enrollmentTokenPending'
            $connectivity = Get-PropertyValue $doctor.Report 'connectivity' $null
            Assert-Equal ([bool](Get-PropertyValue $connectivity 'reachable' $false)) $true ('doctor connectivity reachable: ' + [string](Get-PropertyValue $connectivity 'error' ''))
            Assert-Equal ([bool](Get-PropertyValue $connectivity 'tlsVerificationDisabled' $false)) $false 'doctor TLS verification not disabled'
            $svcInfo = Get-PropertyValue $doctor.Report 'service' $null
            $helperInfo = Get-PropertyValue $doctor.Report 'helperService' $null
            Assert-Equal ([bool](Get-PropertyValue $svcInfo 'installed' $false)) $true 'doctor service installed'
            Assert-Equal ([bool](Get-PropertyValue $helperInfo 'installed' $false)) $true 'doctor helper service installed'
            Assert-Equal ([string](Get-PropertyValue $svcInfo 'state' '')) 'running' 'doctor service state'
            [void](Save-SanitizedText -Name 'doctor-service-install.json' -Text ($doctor.Report | ConvertTo-Json -Depth 10))
            ('fresh service install via ' + $ctx.Method + '; account=' + $registration.AgentStartName + '; helper=installed/running; doctor ok')
        }

        Invoke-Scenario -Name 'ServiceConnectivityTelemetry' -Body {
            if (-not (Test-ScenarioSelected 'ServiceConnectivityTelemetry')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartServiceAgent
            $core = Assert-ConnectivityAndTelemetryCore -Context $ctx
            ('service agent online with platform=windows, version=' + $script:ArtifactVersion + ', fresh telemetry and plausible metrics')
        }

        Invoke-Scenario -Name 'ServiceInventoryMetrics' -Body {
            if (-not (Test-ScenarioSelected 'ServiceInventoryMetrics')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartServiceAgent
            Assert-InventoryAndMetrics -Context $ctx
            'service inventory (hardware, services, filesystems, disks, interfaces) and metrics verified'
        }

        Invoke-Scenario -Name 'ServiceCentralConfigChange' -Body {
            if (-not (Test-ScenarioSelected 'ServiceCentralConfigChange')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartServiceAgent
            $r = Invoke-CentralConfigChange -Context $ctx
            ('centralized config revision ' + [string]$r.Revision + ' applied cpu=' + [string]$r.CpuIntervalMs + 'ms to service agent without modifying local agent.json')
        }

        Invoke-Scenario -Name 'ServiceRestartIdentity' -Body {
            if (-not (Test-ScenarioSelected 'ServiceRestartIdentity')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartServiceAgent
            $r = Invoke-RestartIdentityCheck -Context $ctx
            ('service restarted pid ' + [string]$r.OldPid + ' -> ' + [string]$r.NewPid + ' with same machineId and credential')
        }

        Invoke-Scenario -Name 'ServiceOptionalDependencies' -Body {
            if (-not (Test-ScenarioSelected 'ServiceOptionalDependencies')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartServiceAgent
            $r = Invoke-OptionalDependencyCheck -Context $ctx
            ('service optional dependencies handled cleanly (dockerPresent=' + [string]$r.DockerPresent + ' tailscalePresent=' + [string]$r.TailscalePresent + ' iperf3Present=' + [string]$r.Iperf3Present + ')')
        }

        Invoke-Scenario -Name 'ServiceInvalidUpdateRejected' -Body {
            if (-not (Test-ScenarioSelected 'ServiceInvalidUpdateRejected')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartServiceAgent
            Invoke-ServiceInvalidUpdateRejected -Context $ctx
        }

        Invoke-Scenario -Name 'ServiceUpgradeRollback' -Body {
            if (-not (Test-ScenarioSelected 'ServiceUpgradeRollback')) { Throw-Skip 'not selected' }
            $ctx = $script:ServiceCtx
            if ($null -eq $ctx) {
                $ctx = Get-OrStartServiceAgent
            }
            Invoke-ServiceUpgradeRollback -ServiceContext $ctx
        }

        Invoke-Scenario -Name 'Soak' -Body {
            if (-not (Test-ScenarioSelected 'Soak')) { Throw-Skip 'not selected' }
            Invoke-SoakScenario
        }

        Invoke-Scenario -Name 'IsolatedStop' -Body {
            if (-not (Test-ScenarioSelected 'IsolatedStop')) { Throw-Skip 'not selected' }
            $ctx = $script:Foreground
            if ($null -eq $ctx) { Throw-Skip 'isolated foreground agent was not started' }
            Collect-ContextLogs -Context $ctx -Tag 'isolated-stop'
            $oldPid = [int]$ctx.ProcessId
            Stop-ForegroundProcess $ctx
            Assert-False (Test-ProcessRunning $oldPid) 'foreground agent stopped'
            $ctx.Stopped = $true
            $leaks = @()
            if (-not $script:ProductInstallExistedBefore -and (Test-Path -LiteralPath $script:ProductInstallDir)) { $leaks += $script:ProductInstallDir }
            if (-not $script:ProductDataExistedBefore -and (Test-Path -LiteralPath $script:ProductDataDir)) { $leaks += $script:ProductDataDir }
            if (-not $script:ProductConfigExistedBefore -and (Test-Path -LiteralPath $script:ProductConfigPath)) { $leaks += $script:ProductConfigPath }
            if ($leaks.Count -gt 0) { throw ('Isolated agent wrote to product default paths: ' + ($leaks -join ', ')) }
            ('foreground agent pid ' + [string]$oldPid + ' stopped; sanitized logs collected; no product default paths touched')
        }

        Invoke-Scenario -Name 'ServiceUninstallReinstall' -Body {
            if (-not (Test-ScenarioSelected 'ServiceUninstallReinstall')) { Throw-Skip 'not selected' }
            $ctx = $script:ServiceCtx
            if ($null -eq $ctx -or $ctx.Uninstalled) {
                $ctx = Get-OrStartServiceAgent
            }
            Invoke-ServiceUninstallReinstall -ServiceContext $ctx
        }
    } finally {
        try { Invoke-HarnessCleanup } catch { Add-CleanupNote ('cleanup error: ' + $_.Exception.Message) }
    }
}

if ($setupFailed) {
    if ($script:ResultDir -and $script:TranscriptFile) {
        try { Invoke-HarnessCleanup } catch { }
        try { $null = Write-SummaryAndReport } catch { }
    }
    exit 2
}
$summary = Write-SummaryAndReport
if ($summary.Failed -gt 0) { exit 1 }
if ($FailOnSkip -and $summary.Skipped -gt 0) { exit 1 }
exit 0
