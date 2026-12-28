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

.PARAMETER AgentUrl
Optional agent ingress origin passed to the installer as -AgentUrl for
split-origin online installs (metadata/download from -ServerUrl dashboard
origin, agent enrollment/WebSocket against -AgentUrl ingress origin). When
omitted, the installer uses -ServerUrl for both (single-origin/agent-ingress
only mode must serve /install.ps1, release-manifest and download on that
origin).

.PARAMETER ArtifactPath
Path to the Windows amd64 monitoring-agent.exe build under test.

.PARAMETER PreviousArtifactPath
Optional older Windows build path used by ServiceUpgradeRollback (that
scenario is skipped when omitted) and REQUIRED by ServiceServerUpdateRollback,
which fails clearly when omitted because server-authorized update/rollback
needs an older enrolled build and a matching server release.

.PARAMETER FailedUpdateVersion
Version of a server-registered, signed Windows agent release whose executable
fails local startup/verification (for example 0.8.1). Required by the
ServiceServerUpdateFailedRecovery scenario to validate server-authorized
failed-update automatic rollback end to end.

.PARAMETER InstallerPath
Optional path to deploy/scripts/install-rackonte.ps1 or the served /install.ps1
script. Defaults to <repo>/deploy/scripts/install-rackonte.ps1 when present.

.PARAMETER ReleasePublicKey
Optional trusted Ed25519 release public key (inline PEM or path readable on the
test machine) passed to the installer as -ReleasePublicKey for privately signed
development release metadata. Never use a production private key; only the
public key is passed.

.PARAMETER InterruptedDownloadUrl
Optional HTTPS origin (for example a loopback TLS fault proxy) used by the
OnlineInstallInterruptedDownload scenario. The origin serves a valid signed
release metadata response but truncates the artifact download.

.PARAMETER InvalidMetadataUrl
Optional HTTPS origin used by OnlineInstallRejectsInvalidMetadata to return
signed metadata whose Ed25519 signature is tampered.

.PARAMETER MalformedMetadataUrl
Optional HTTPS origin used by OnlineInstallRejectsInvalidMetadata to return
malformed JSON release metadata.

.PARAMETER MissingReleaseUrl
Optional HTTPS origin used by OnlineInstallRejectsInvalidMetadata to return
HTTP 404 release_manifest_not_found from the release-manifest endpoint.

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
Allows plain HTTP to a private non-loopback development server for harness
API/agent checks outside the installer. Installer and online-install scenarios
still require HTTPS for non-loopback origins (matching the installer TLS
validation; no TLS bypass); selecting them with a non-loopback HTTP origin
fails preflight with an explicit message. TLS verification is never disabled
and agent allowInsecureTls is never enabled.

.PARAMETER AllowNonPrivateServer
Allows a non-private (non-loopback/non-RFC1918/non-CGNAT/tailnet) server URL.
Never use with production systems.

.PARAMETER AllowReboot
Explicit authorization for the opt-in two-phase reboot lifecycle validation.
These scenarios are not part of the default suite and MUST be run as two
separate harness invocations:
  1) -Scenario ServiceRebootAutostartPrepare -AllowReboot -SkipCleanup
     -RebootStateFile C:\RackonteHarness\reboot-state.json (other usual args)
     -- verifies services/identity, refuses if visible interactive application
        windows exist, writes state, schedules reboot.
  2) After the VM restarts, run a separate invocation:
     -Scenario ServiceRebootAutostartVerify -RebootStateFile ... (same server/
     API args) -- verifies both services auto-started without manual start,
     virtual service account, preserved binary/identity, and fresh telemetry.
Selecting Prepare and Verify together in one invocation is rejected.

.PARAMETER RebootStateFile
Path used by ServiceRebootAutostartPrepare to persist expected identity,
binary hash, version and boot timestamp for ServiceRebootAutostartVerify after
the reboot (for example C:\RackonteHarness\reboot-state.json).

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
    [string]$AgentUrl = '',
    [string]$ArtifactPath = '',
    [string]$PreviousArtifactPath = '',
    [string]$InstallerPath = '',
    [string]$ReleasePublicKey = '',
    [string]$FailedUpdateVersion = '',
    [string]$InterruptedDownloadUrl = '',
    [string]$InvalidMetadataUrl = '',
    [string]$MalformedMetadataUrl = '',
    [string]$MissingReleaseUrl = '',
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
    [string]$RebootStateFile = '',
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
$script:AgentBaseUrl = ''
$script:UseDevEnrollmentApi = $false
$script:ArtifactPath = ''
$script:PreviousArtifactPath = ''
$script:ArtifactVersion = ''
$script:ArtifactSha256 = ''
$script:PreviousArtifactVersion = ''
$script:InstallerFile = ''
$script:OnlineInstallerScript = ''
$script:ReleasePublicKey = ''
$script:PreservedReleaseKeyPath = ''
$script:RebootStateFile = ''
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
    'ServiceCredentialRecovery',
    'ServiceStopStart',
    'ServiceCrashRecovery',
    'ServiceOptionalDependencies',
    'ServiceInvalidUpdateRejected',
    'ServiceUpgradeRollback',
    'ServiceServerUpdateRollback',
    'ServiceServerUpdateFailedRecovery',
    'Soak',
    'IsolatedStop',
    'ServiceUninstallReinstall',
    'OnlineInstallRejectsInvalidToken',
    'OnlineInstallInterruptedDownload',
    'OnlineInstallRejectsInvalidMetadata',
    'OnlineInstallFlow',
    'ServiceRemoteSelfUninstall'
)

# Opt-in scenarios are never executed in the default suite and must be selected
# explicitly. Reboot Prepare/Verify MUST be separate invocations (before/after reboot).
$script:OptInScenarios = @(
    'ServiceRebootAutostartPrepare',
    'ServiceRebootAutostartVerify'
)

if ($ListScenarios) {
    Write-Output 'Available scenarios (executed in this default order; Preflight always runs first):'
    foreach ($name in $script:AllScenarios) { Write-Output ('  ' + $name) }
    Write-Output ''
    Write-Output 'Opt-in scenarios (NOT in default order; select explicitly with -Scenario):'
    foreach ($name in $script:OptInScenarios) { Write-Output ('  ' + $name) }
    Write-Output ''
    Write-Output 'Notes:'
    Write-Output '  - Isolated* scenarios use alternate config/data/install directories and never touch product defaults.'
    Write-Output '  - Service* scenarios require -AllowDefaultServiceNames -AllowDefaultPaths, elevated PowerShell,'
    Write-Output '    native product defaults and a dedicated test machine without an existing Rackonte installation.'
    Write-Output '  - Soak is skipped unless -SoakSeconds > 0; >=1800 is required unless -AllowShortSoak (diagnostic only).'
    Write-Output '  - Reboot lifecycle is two separate invocations: ServiceRebootAutostartPrepare with -AllowReboot -RebootStateFile'
    Write-Output '    -SkipCleanup, then after reboot ServiceRebootAutostartVerify with the same -RebootStateFile.'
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

function Get-HostPowerShellExe {
    if ($PSVersionTable.PSEdition -eq 'Core') {
        $current = ''
        try { $current = (Get-Process -Id $PID -ErrorAction Stop).Path } catch { $current = '' }
        if ($current -and (Test-Path -LiteralPath $current -PathType Leaf)) { return $current }
        $candidate = Join-Path $PSHOME 'pwsh.exe'
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path -LiteralPath $psExe -PathType Leaf)) { $psExe = 'powershell.exe' }
    return $psExe
}

function Invoke-InstallerScript {
    param([string[]]$Arguments = @(), [int]$TimeoutSeconds = 300, [string]$ScriptPath = '')
    if ([string]::IsNullOrWhiteSpace($ScriptPath)) { $ScriptPath = $script:InstallerFile }
    if (-not $ScriptPath) { Throw-Skip 'No installer script available (pass -InstallerPath or use a repo checkout with deploy/scripts/install-rackonte.ps1)' }
    Assert-FileExists $ScriptPath 'installer script'
    $psExe = Get-HostPowerShellExe
    $pathLiteral = $ScriptPath.Replace("'", "''")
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
        serverUrl      = (Get-ExpectedAgentServerUrl)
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
        $installerArgs = Add-InstallerCommonArguments -Arguments $installerArgs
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
            serverUrl      = (Get-ExpectedAgentServerUrl)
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

function Get-ServiceAccountSidString {
    param([string]$Account)
    if ([string]::IsNullOrWhiteSpace($Account)) { return '' }
    $trimmed = $Account.Trim()
    if ($trimmed -match '^S-1-[0-9-]+$') { return $trimmed }
    try {
        return (New-Object System.Security.Principal.NTAccount($trimmed)).Translate([System.Security.Principal.SecurityIdentifier]).Value
    } catch {
        return ''
    }
}

function Get-AgentServiceVirtualSidString {
    $sha1 = [System.Security.Cryptography.SHA1]::Create()
    try {
        $bytes = [System.Text.Encoding]::Unicode.GetBytes('RACKONTEAGENT')
        $hash = $sha1.ComputeHash($bytes)
    } finally {
        $sha1.Dispose()
    }
    $parts = New-Object System.Collections.Generic.List[string]
    for ($index = 0; $index -lt 5; $index++) {
        $parts.Add([string][BitConverter]::ToUInt32($hash, $index * 4))
    }
    return 'S-1-5-80-' + ($parts -join '-')
}

function Test-ServiceAccountMatches {
    param([string]$ActualAccount, [string]$InvariantName, [string]$ExpectedSid)
    if ([string]::IsNullOrWhiteSpace($ActualAccount)) { return $false }
    if ($ActualAccount.Trim() -ieq $InvariantName) { return $true }
    $actualSid = Get-ServiceAccountSidString $ActualAccount
    return (-not [string]::IsNullOrWhiteSpace($actualSid)) -and ($actualSid -ieq $ExpectedSid)
}

function Assert-ServiceRegistration {
    param($Context, [string]$ExpectedBinarySha256 = '')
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
    if (-not (Test-ServiceAccountMatches -ActualAccount $startName -InvariantName 'NT SERVICE\RackonteAgent' -ExpectedSid (Get-AgentServiceVirtualSidString))) {
        throw ('RackonteAgent must run as the least-privilege virtual service account NT SERVICE\RackonteAgent; LocalSystem or another account is a failure (got: ' + $startName + ')')
    }
    $helperStartName = [string]$helperCim.StartName
    if (-not (Test-ServiceAccountMatches -ActualAccount $helperStartName -InvariantName 'LocalSystem' -ExpectedSid 'S-1-5-18')) {
        throw ('RackonteAgentUpdater must run as LocalSystem; got: ' + $helperStartName)
    }
    Assert-FileExists $Context.BinaryPath 'installed agent binary'
    $installedHash = Get-FileSha256Hex $Context.BinaryPath
    $expectedSha = $ExpectedBinarySha256
    if ([string]::IsNullOrWhiteSpace($expectedSha)) { $expectedSha = $script:ArtifactSha256 }
    Assert-Equal $installedHash $expectedSha 'installed binary matches artifact SHA-256'
    return [pscustomobject]@{ AgentStartName = $startName; HelperStartName = $helperStartName }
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
    $pending = @('collector-wait-not-run')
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
                $pending += ($key + ':initializing(timeout=' + [string]$TelemetryTimeoutSeconds + 's)')
            }
        }
        if ($pending.Count -eq 0) { break }
        Start-Sleep -Milliseconds 1000
        $cfg = Get-DevMachineConfiguration -MachineId $Context.MachineId
        $map = Get-CollectorMap -Configuration $cfg
    } while ((Get-Date) -lt $deadline)
    if ($pending.Count -gt 0) {
        throw ('Collector readiness timed out after ' + [string]$TelemetryTimeoutSeconds + 's; pending: ' + ($pending -join '; '))
    }
    foreach ($key in $critical) {
        $entry = $map[$key]
        if ($null -eq $entry) { throw ('Collector ' + $key + ' is missing from reported collector states') }
        Assert-True ([bool](Get-PropertyValue $entry 'supported' $true)) ('Collector ' + $key + ' is marked supported')
        Assert-True ([bool](Get-PropertyValue $entry 'available' $false)) ('Collector ' + $key + ' is available: ' + [string](Get-PropertyValue $entry 'detail' ''))
    }

    # updates must report unsupported-platform and never claim zero pending updates.
    $updates = $map['updates']
    Assert-True ($null -ne $updates) 'updates collector state must be reported on Windows (not silently omitted)'
    Assert-Equal ([bool](Get-PropertyValue $updates 'supported' $true)) $false 'updates collector supported=false on Windows'
    Assert-Equal ([bool](Get-PropertyValue $updates 'available' $true)) $false 'updates collector available=false on Windows'
    Assert-Equal ([string](Get-PropertyValue $updates 'reason' '')) 'unsupported-platform' 'updates collector reason'
    $updatesDetail = [string](Get-PropertyValue $updates 'detail' '')
    Assert-NotNullOrEmpty $updatesDetail 'updates collector unavailable detail is populated'
    $detail = Get-DevMachineDetail -MachineId $Context.MachineId
    $pendingUpdates = Get-PropertyValue $detail 'pendingUpdates' $null
    if ($null -ne $pendingUpdates) {
        throw ('Windows machine reports a pendingUpdates object despite updates collector being unsupported (value: ' + ($pendingUpdates | ConvertTo-Json -Depth 5 -Compress) + ')')
    }

    # Temperature: best effort, never fabricated 0C; required state must be present and actionable.
    $temp = $map['temperature']
    Assert-True ($null -ne $temp) 'temperature collector state must be reported on Windows (not silently omitted)'
    Assert-True ([bool](Get-PropertyValue $temp 'supported' $true)) 'temperature collector supported=true'
    $tempAvailable = [bool](Get-PropertyValue $temp 'available' $false)
    if ($tempAvailable) {
        Assert-NotNullOrEmpty ([string](Get-PropertyValue $temp 'detail' '')) 'temperature available detail'
    } else {
        $reason = [string](Get-PropertyValue $temp 'reason' '')
        Assert-True (@('temporarily-unavailable', 'missing-dependency', 'permission-denied') -contains $reason) ('temperature unavailable reason is non-failure code (got ' + $reason + ')')
        Assert-NotNullOrEmpty ([string](Get-PropertyValue $temp 'detail' '')) 'temperature unavailable detail is actionable'
    }
    $snapTemp = Get-PropertyValue $detail 'temperatureMaxC' $null
    if ($null -ne $snapTemp) {
        Assert-True (([double]$snapTemp -gt 0) -and ([double]$snapTemp -lt 150)) 'temperature metric is never fabricated 0C'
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

function Invoke-ServiceCredentialRecovery {
    param($Context)
    Require-DevApi
    $cfgBefore = Get-ConfigObject $Context.ConfigPath
    $before = Get-ConfigIdentity $Context.ConfigPath
    Assert-NotNullOrEmpty $before.MachineId 'machineId before credential recovery'
    $binaryHashBefore = Get-FileSha256Hex $Context.BinaryPath
    $tokenRes = Invoke-DevApi -Method Post -Path '/api/v1/enrollment-tokens' -Body @{
        label = 'harness-recovery-' + $script:RunId
        ttlSeconds = 900
        autoApprove = $true
        machineId = $Context.MachineId
        kind = 'recover'
    } -TimeoutSeconds 30
    $token = [string](Get-PropertyValue $tokenRes.Body 'token' '')
    $tokenId = [string](Get-PropertyValue $tokenRes.Body 'id' '')
    Assert-NotNullOrEmpty $token 'machine-bound recovery token returned'
    Register-Secret $token
    if ($tokenId) { [void]$script:CreatedTokenIds.Add($tokenId) }
    $credsBeforeRes = Invoke-DevApi -Method Get -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($Context.MachineId) + '/credentials') -AllowFailure
    $credsBefore = @()
    if ($credsBeforeRes.Success) {
        $cb = $credsBeforeRes.Body
        if ($cb -is [array]) { $credsBefore = @($cb) } else { $credsBefore = @(Get-PropertyValue $cb 'credentials' @()) }
    }
    $activeBeforeIds = @()
    foreach ($c in $credsBefore) {
        if ($null -eq (Get-PropertyValue $c 'revokedAt' $null)) { $activeBeforeIds += [string](Get-PropertyValue $c 'id' '') }
    }
    $tokenFile = New-TempProtectedTokenFile -Token $token
    try {
        $res = Invoke-AgentCommand -Exe $Context.BinaryPath -Config $Context.ConfigPath -CommandArgs @('enroll', '--replace-identity') -StdIn $token -TimeoutSeconds 90
        $out = ($res.StdOut + ' ' + $res.StdErr)
        Assert-Equal $res.ExitCode 0 ('credential recovery enroll --replace-identity exit code: ' + (Protect-Text $out))
        Assert-Contains $res.StdOut 'Enrollment complete' 'credential recovery enrollment output'
        Assert-True ($out -notmatch [regex]::Escape($token)) 'credential recovery output did not leak the recovery token'
    } finally {
        Remove-TempTokenFiles
    }
    $after = Get-ConfigIdentity $Context.ConfigPath
    Assert-Equal $after.MachineId $before.MachineId 'machineId preserved across credential recovery'
    Assert-NotEqual $after.CredentialSha256 $before.CredentialSha256 'machine credential rotated by recovery'
    Assert-True $after.HasCredential 'new machine credential persisted after recovery'
    Assert-False $after.HasEnrollmentToken 'recovery token removed from config'
    Assert-ProtectedAcl -Path $Context.ConfigPath -RequireInheritanceDisabled -Label 'recovered agent config'
    $cfgAfter = Get-ConfigObject $Context.ConfigPath
    foreach ($field in @('serverUrl', 'dataDir', 'dockerEnabled', 'updatesEnabled', 'allowInsecureTls', 'bufferLimit', 'logLevel')) {
        $vBefore = [string](Get-PropertyValue $cfgBefore $field '')
        $vAfter = [string](Get-PropertyValue $cfgAfter $field '')
        Assert-Equal $vAfter $vBefore ('config field ' + $field + ' preserved across credential recovery')
    }
    Assert-ProtectedAcl -Path $Context.ConfigPath -RequireInheritanceDisabled -Label 'config after credential recovery'
    $restartRes = Invoke-AgentCommand -Exe $Context.BinaryPath -Config $Context.ConfigPath -CommandArgs @('service', 'restart') -TimeoutSeconds 120
    if ($restartRes.ExitCode -ne 0) { throw ('Service restart after credential recovery failed: ' + (($restartRes.StdErr + ' ' + $restartRes.StdOut).Trim())) }
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    $null = Assert-ServiceRegistration -Context $Context
    Assert-Equal (Get-FileSha256Hex $Context.BinaryPath) $binaryHashBefore 'installed binary hash preserved by credential recovery'
    $oldCredentialRevoked = $false
    if ($activeBeforeIds.Count -gt 0) {
        $credsAfterRes = Invoke-DevApi -Method Get -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($Context.MachineId) + '/credentials') -AllowFailure
        if ($credsAfterRes.Success) {
            $cb = $credsAfterRes.Body
            if ($cb -is [array]) { $credsAfter = @($cb) } else { $credsAfter = @(Get-PropertyValue $cb 'credentials' @()) }
            foreach ($oldId in $activeBeforeIds) {
                foreach ($c in $credsAfter) {
                    if ([string](Get-PropertyValue $c 'id' '') -eq $oldId -and $null -ne (Get-PropertyValue $c 'revokedAt' $null)) { $oldCredentialRevoked = $true }
                }
            }
            Assert-True $oldCredentialRevoked 'previous machine credential revoked after credential recovery'
        }
    }
    $Context.ProcessId = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    $Context.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $null = Wait-MachineOnline -Context $Context
    $null = Wait-FreshTelemetry -Context $Context
    return ('credential recovery via enroll --replace-identity preserved machineId/local config, rotated credential (old credential revoked=' + [string]$oldCredentialRevoked + '), preserved binary/virtual account, restarted service and delivered fresh telemetry')
}

function Invoke-ServiceStopStart {
    param($Context)
    Require-DevApi
    $before = Get-ConfigIdentity $Context.ConfigPath
    $oldPid = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    $oldHelperPid = Get-ServiceProcessId -ServiceName 'RackonteAgentUpdater'
    Assert-True ($oldPid -gt 0) 'agent service process id before graceful stop/start'
    Write-HarnessLog 'INFO' ('Graceful service stop/start: stopping services via installed CLI (agent pid=' + [string]$oldPid + ' helper pid=' + [string]$oldHelperPid + ')')
    $stopRes = Invoke-AgentCommand -Exe $Context.BinaryPath -Config $Context.ConfigPath -CommandArgs @('service', 'stop') -TimeoutSeconds 120
    if ($stopRes.ExitCode -ne 0) { throw ('Service stop failed (exit ' + [string]$stopRes.ExitCode + '): ' + (($stopRes.StdErr + ' ' + $stopRes.StdOut).Trim())) }
    $null = Wait-Until -Description 'RackonteAgent and RackonteAgentUpdater stopped' -TimeoutSeconds 45 -Condition {
        $a = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
        $h = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
        if ($null -ne $a -and $a.Status -ne 'Stopped') { return $false }
        if ($null -ne $h -and $h.Status -ne 'Stopped') { return $false }
        return $true
    }
    $stillRunning = 0
    foreach ($pidCheck in @($oldPid, $oldHelperPid)) {
        if ($pidCheck -gt 0 -and (Test-ProcessRunning $pidCheck)) { $stillRunning++ }
    }
    Assert-Equal $stillRunning 0 'agent/helper processes exited after graceful service stop'
    Start-Sleep -Seconds 2
    $agentAfterStop = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
    if ($null -ne $agentAfterStop) {
        Assert-Equal ([string]$agentAfterStop.Status) 'Stopped' 'RackonteAgent remains stopped after graceful stop (no restart loop)'
    }
    $startRes = Invoke-AgentCommand -Exe $Context.BinaryPath -Config $Context.ConfigPath -CommandArgs @('service', 'start') -TimeoutSeconds 120
    if ($startRes.ExitCode -ne 0) { throw ('Service start failed (exit ' + [string]$startRes.ExitCode + '): ' + (($startRes.StdErr + ' ' + $startRes.StdOut).Trim())) }
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    $newPid = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    Assert-True ($newPid -gt 0) 'agent service process id after graceful start'
    Assert-NotEqual $newPid $oldPid 'graceful stop/start produced a new agent pid'
    $null = Assert-ServiceRegistration -Context $Context
    $after = Get-ConfigIdentity $Context.ConfigPath
    Assert-Equal $after.MachineId $before.MachineId 'machineId preserved across graceful stop/start'
    Assert-Equal $after.CredentialSha256 $before.CredentialSha256 'machine credential preserved across graceful stop/start'
    Assert-False $after.HasEnrollmentToken 'no enrollment token stored after graceful stop/start'
    Assert-ProtectedAcl -Path $Context.ConfigPath -RequireInheritanceDisabled -Label 'agent config after graceful stop/start'
    $Context.ProcessId = $newPid
    $Context.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $null = Wait-MachineOnline -Context $Context
    $null = Wait-FreshTelemetry -Context $Context
    $logText = Get-ContextLogText -Context $Context
    Assert-True (($logText -match '"message":"agent stopped"') -or ($logText -match 'service-stop')) 'agent log records graceful service stop'
    return ('graceful service stop/start: pid ' + [string]$oldPid + ' -> ' + [string]$newPid + '; services stopped cleanly without restart loop, then restarted; identity preserved; fresh telemetry delivered')
}

function Invoke-ServiceCrashRecovery {
    param($Context)
    Require-DevApi
    $before = Get-ConfigIdentity $Context.ConfigPath
    $oldPid = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    Assert-True ($oldPid -gt 0) 'agent service process id before unexpected termination'
    Write-HarnessLog 'INFO' ('Terminating RackonteAgent process ' + [string]$oldPid + ' without graceful stop to validate SCM recovery')
    Stop-Process -Id $oldPid -Force -ErrorAction Stop
    $deadline = (Get-Date).AddSeconds(45)
    $restarted = $false
    $newPid = 0
    do {
        Start-Sleep -Milliseconds 750
        $svc = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
        if ($null -ne $svc -and $svc.Status -eq 'Running') {
            $candidate = Get-ServiceProcessId -ServiceName 'RackonteAgent'
            if ($candidate -gt 0 -and $candidate -ne $oldPid) {
                $newPid = $candidate
                $restarted = $true
                break
            }
        }
    } while ((Get-Date) -lt $deadline)
    Assert-True $restarted ('SCM recovery restarted RackonteAgent after unexpected termination (old=' + [string]$oldPid + ' new=' + [string]$newPid + ')')
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    $after = Get-ConfigIdentity $Context.ConfigPath
    Assert-Equal $after.MachineId $before.MachineId 'machineId preserved across crash recovery'
    Assert-Equal $after.CredentialSha256 $before.CredentialSha256 'machine credential preserved across crash recovery'
    Assert-False $after.HasEnrollmentToken 'no enrollment token stored after crash recovery'
    Assert-ProtectedAcl -Path $Context.ConfigPath -RequireInheritanceDisabled -Label 'agent config after crash recovery'
    $Context.ProcessId = $newPid
    $Context.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $null = Wait-MachineOnline -Context $Context
    $null = Wait-FreshTelemetry -Context $Context
    return ('unexpected termination of pid ' + [string]$oldPid + ' recovered by SCM with new pid ' + [string]$newPid + '; identity preserved and fresh telemetry delivered')
}

function Get-VisibleInteractiveWindowList {
    $ignored = @('explorer', 'ShellExperienceHost', 'StartMenuExperienceHost', 'SearchHost', 'SystemSettings', 'TextInputHost', 'LockApp', 'Taskmgr')
    $items = @()
    foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
        try {
            if ($p.MainWindowHandle -ne 0 -and -not [string]::IsNullOrWhiteSpace($p.MainWindowTitle)) {
                $name = $p.ProcessName.ToLowerInvariant()
                if ($ignored -notcontains $name) {
                    $items += ($p.ProcessName + '[' + [string]$p.Id + '] "' + $p.MainWindowTitle + '"')
                }
            }
        } catch { }
    }
    return $items
}

function Invoke-ServiceRebootAutostartPrepare {
    if (-not $AllowReboot) { throw 'ServiceRebootAutostartPrepare requires explicit -AllowReboot -SkipCleanup -RebootStateFile after confirming no active user session or unsaved work.' }
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    Require-DevApi
    $ctx = Get-OrStartServiceAgent
    $registration = Assert-ServiceRegistration -Context $ctx
    $identity = Get-ConfigIdentity $ctx.ConfigPath
    $hash = Get-FileSha256Hex $ctx.BinaryPath
    $detail = Wait-MachineOnline -Context $ctx
    $visible = @(Get-VisibleInteractiveWindowList)
    $sessions = @()
    try {
        $q = & query.exe user 2>&1
        if ($null -ne $q) { $sessions = @($q | ForEach-Object { [string]$_ }) }
    } catch { }
    if ($visible.Count -gt 0) {
        throw ('Refusing reboot lifecycle validation: visible interactive application windows detected: ' + ($visible -join '; '))
    }
    $stateFile = $script:RebootStateFile
    if ([string]::IsNullOrWhiteSpace($stateFile)) { $stateFile = Join-Path $script:TestRoot 'reboot-state.json' }
    $os = Get-CimInstance Win32_OperatingSystem
    $state = [ordered]@{
        preparedAt            = (Get-Date).ToString('o')
        preparedAtMs          = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        machineId             = [string]$identity.MachineId
        credentialSha256      = [string]$identity.CredentialSha256
        binarySha256          = [string]$hash
        version               = [string]$script:ArtifactVersion
        agentAccount          = [string]$registration.AgentStartName
        helperAccount         = [string]$registration.HelperStartName
        bootId                = [string](Get-PropertyValue $detail 'bootId' '')
        lastBootUpTime        = [string]$os.LastBootUpTime
        interactiveSessions   = @($sessions)
        visibleAppWindows     = @($visible)
        servicePid            = [int]$ctx.ProcessId
    }
    $parent = Split-Path -Parent $stateFile
    if ($parent) { Ensure-Directory $parent }
    [System.IO.File]::WriteAllText($stateFile, ($state | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
    [void](Save-SanitizedText -Name 'reboot-state.json' -Text ($state | ConvertTo-Json -Depth 8))
    $script:SkipCleanup = $true
    Write-HarnessLog 'INFO' ('Reboot lifecycle prepare: no visible interactive app windows; sessions=' + ($sessions -join ' | ') + '; state=' + $stateFile + '; scheduling shutdown.exe /r /t 5 /f')
    $shutdownExe = Join-Path $env:SystemRoot 'System32\shutdown.exe'
    $shutdownOut = (& $shutdownExe /r /t 5 /f 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        throw ('shutdown.exe /r /t 5 /f failed (exit ' + [string]$LASTEXITCODE + '): ' + $shutdownOut)
    }
    return ('reboot scheduled at ' + (Get-Date).ToString('o') + ' (state=' + $stateFile + ', shutdownExit=0); after VM restarts run ServiceRebootAutostartVerify with -RebootStateFile and admin API args')
}

function Invoke-ServiceRebootAutostartVerify {
    if ([string]::IsNullOrWhiteSpace($script:RebootStateFile) -or -not (Test-Path -LiteralPath $script:RebootStateFile -PathType Leaf)) {
        throw 'ServiceRebootAutostartVerify requires -RebootStateFile produced by a separate ServiceRebootAutostartPrepare invocation before the reboot; run it as a separate post-reboot invocation.'
    }
    Require-DevApi
    $state = [System.IO.File]::ReadAllText($script:RebootStateFile) | ConvertFrom-Json
    $preparedAtMs = [int64](Get-PropertyValue $state 'preparedAtMs' 0)
    $expectedMachineId = [string](Get-PropertyValue $state 'machineId' '')
    $expectedCred = [string](Get-PropertyValue $state 'credentialSha256' '')
    $expectedHash = [string](Get-PropertyValue $state 'binarySha256' '')
    $expectedVersion = [string](Get-PropertyValue $state 'version' '')
    $os = Get-CimInstance Win32_OperatingSystem
    $lastBootMs = ([DateTimeOffset]$os.LastBootUpTime).ToUnixTimeMilliseconds()
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    Assert-True ($lastBootMs -gt $preparedAtMs) ('VM actually rebooted after prepare (lastBoot=' + [string]$lastBootMs + ' > prepared=' + [string]$preparedAtMs + ')')
    $svc = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
    $helper = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
    Assert-True ($null -ne $svc) 'RackonteAgent service registered after reboot'
    Assert-Equal ([string]$svc.Status) 'Running' 'RackonteAgent auto-started after reboot without manual start'
    Assert-True ($null -ne $helper) 'RackonteAgentUpdater service registered after reboot'
    Assert-Equal ([string]$helper.Status) 'Running' 'RackonteAgentUpdater auto-started after reboot without manual start'
    $cim = Get-CimInstance Win32_Service -Filter "Name='RackonteAgent'" -ErrorAction Stop
    $helperCim = Get-CimInstance Win32_Service -Filter "Name='RackonteAgentUpdater'" -ErrorAction Stop
    Assert-Equal ([string]$cim.StartMode) 'Auto' 'RackonteAgent startup mode Automatic'
    Assert-Equal ([string]$helperCim.StartMode) 'Auto' 'RackonteAgentUpdater startup mode Automatic'
    Assert-True (Test-ServiceAccountMatches -ActualAccount ([string]$cim.StartName) -InvariantName 'NT SERVICE\RackonteAgent' -ExpectedSid (Get-AgentServiceVirtualSidString)) 'RackonteAgent virtual service account after reboot'
    Assert-True (Test-ServiceAccountMatches -ActualAccount ([string]$helperCim.StartName) -InvariantName 'LocalSystem' -ExpectedSid 'S-1-5-18') 'RackonteAgentUpdater LocalSystem account after reboot'
    $binaryPath = Join-Path $script:ProductInstallDir 'monitoring-agent.exe'
    Assert-FileExists $binaryPath 'installed binary after reboot'
    Assert-Equal (Get-FileSha256Hex $binaryPath) $expectedHash 'installed binary hash preserved across reboot'
    $identity = Get-ConfigIdentity $script:ProductConfigPath
    Assert-Equal $identity.MachineId $expectedMachineId 'machineId preserved across reboot'
    Assert-Equal $identity.CredentialSha256 $expectedCred 'credential preserved across reboot'
    Assert-False $identity.HasEnrollmentToken 'no enrollment token stored after reboot'
    Assert-ProtectedAcl -Path $script:ProductConfigPath -RequireInheritanceDisabled -Label 'agent config after reboot'
    $pidNow = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    Assert-True ($pidNow -gt 0) 'agent service process id after reboot'
    $proc = Get-Process -Id $pidNow -ErrorAction Stop
    Assert-Equal ([int]$proc.SessionId) 0 'agent service runs in session 0 after reboot'
    $ctx = [pscustomobject]@{
        Mode = 'service'; Root = $script:ProductDataDir; InstallDir = $script:ProductInstallDir; DataDir = $script:ProductDataDir
        ConfigPath = $script:ProductConfigPath; BinaryPath = $binaryPath; StdoutPath = ''; StderrPath = ''
        ProcessId = $pidNow; StartedAt = Get-Date; StartedAtMs = ($nowMs - 5000); MachineId = $expectedMachineId
        CredentialSha = $expectedCred; Enrolled = $true; Stopped = $false; Uninstalled = $false; Method = 'reboot-verify'
    }
    $script:ServiceCtx = $ctx
    $null = Assert-ServiceRegistration -Context $ctx
    $detail = Wait-MachineOnline -Context $ctx
    Assert-Equal ([string](Get-PropertyValue $detail 'agentVersion' '')) $expectedVersion 'server reports expected version after reboot'
    $null = Wait-FreshTelemetry -Context $ctx
    $telemetry = Get-DevLatestSnapshot -MachineId $expectedMachineId
    $snap = Get-PropertyValue $telemetry 'snapshot' $null
    $receivedAt = [int64](Get-PropertyValue $snap 'receivedAt' 0)
    Assert-True ($receivedAt -ge ($lastBootMs - 5000)) ('fresh telemetry received after reboot (receivedAt=' + [string]$receivedAt + ' lastBoot=' + [string]$lastBootMs + ')')
    $currentBootId = [string](Get-PropertyValue $detail 'bootId' '')
    Assert-True (-not [string]::IsNullOrWhiteSpace($currentBootId)) 'server reports bootId after reboot'
    $uptimeSeconds = 0.0
    try { $uptimeSeconds = [Math]::Round(((Get-Date) - $proc.StartTime).TotalSeconds, 1) } catch { }
    $result = [ordered]@{
        verifiedAt = (Get-Date).ToString('o'); lastBootUpTime = [string]$os.LastBootUpTime; machineId = $expectedMachineId
        agentPid = $pidNow; agentUptimeSeconds = $uptimeSeconds; bootId = $currentBootId; telemetryReceivedAt = $receivedAt
        version = $expectedVersion; binarySha256 = $expectedHash; account = 'NT SERVICE\RackonteAgent'; helperAccount = 'LocalSystem'
    }
    [void](Save-SanitizedText -Name 'reboot-verify-result.json' -Text ($result | ConvertTo-Json -Depth 8))
    $script:NativeInstallAttempted = $true
    return ('after VM reboot RackonteAgent/RackonteAgentUpdater auto-started (Automatic, NT SERVICE\RackonteAgent/LocalSystem, pid ' + [string]$pidNow + ', session 0); binary/identity/protected config preserved; machine online with fresh telemetry after boot; bootId=' + $currentBootId + ' uptime=' + [string]$uptimeSeconds + 's')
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
        $args1 = Add-InstallerCommonArguments -Arguments @(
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
        $args2 = Add-InstallerCommonArguments -Arguments @(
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
    $args = Add-InstallerCommonArguments -Arguments @(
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
    $argsPrev = Add-InstallerCommonArguments -Arguments @(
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
    $argsUp = Add-InstallerCommonArguments -Arguments @(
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
    $argsBad = Add-InstallerCommonArguments -Arguments @(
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
        $argsRe = Add-InstallerCommonArguments -Arguments @(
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
# Online installation workflow (served /install.ps1 + signed metadata + download)
# ---------------------------------------------------------------------------
function Invoke-TrustedHttpGet {
    param([string]$Uri, [hashtable]$Headers = @{}, [int]$TimeoutSeconds = 30)
    Set-ProtocolTls12
    $params = @{
        UseBasicParsing = $true
        Uri             = $Uri
        TimeoutSec      = $TimeoutSeconds
        ErrorAction     = 'Stop'
    }
    if ($Headers -and $Headers.Count -gt 0) { $params.Headers = $Headers }
    try {
        $resp = Invoke-WebRequest @params
        $text = ''
        if ($resp.Content -is [byte[]]) { $text = [System.Text.Encoding]::UTF8.GetString($resp.Content) }
        else { $text = [string]$resp.Content }
        return [pscustomobject]@{
            Success    = $true
            StatusCode = [int]$resp.StatusCode
            Content    = $text
            Headers    = $resp.Headers
            Error      = ''
        }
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
        return [pscustomobject]@{
            Success    = $false
            StatusCode = $status
            Content    = (Protect-Text $raw)
            Headers    = $null
            Error      = (Protect-Text $_.Exception.Message)
        }
    }
}

function Get-ServedInstallerScript {
    if ($script:OnlineInstallerScript -and (Test-Path -LiteralPath $script:OnlineInstallerScript -PathType Leaf)) {
        return $script:OnlineInstallerScript
    }
    $url = $script:ServerBaseUrl + '/install.ps1'
    $res = Invoke-TrustedHttpGet -Uri $url -TimeoutSeconds 30
    if (-not $res.Success) {
        throw ('Failed to download /install.ps1 from ' + $url + ' (HTTP ' + [string]$res.StatusCode + '): ' + $res.Error)
    }
    Assert-Equal $res.StatusCode 200 '/install.ps1 HTTP status'
    $content = [string]$res.Content
    Assert-True ($content.Length -gt 1000) '/install.ps1 content is non-trivial'
    Assert-Contains $content '#Requires -Version 5.1' 'served installer requires PowerShell 5.1+'
    Assert-Contains $content 'RackonteReleaseVerifier' 'served installer contains Ed25519 verifier'
    Assert-Contains $content '-ReleasePublicKey' 'served installer supports -ReleasePublicKey'
    $dir = Join-Path $script:TestRoot 'online'
    Ensure-Directory $dir
    $path = Join-Path $dir 'install-rackonte.ps1'
    [System.IO.File]::WriteAllText($path, $content, (New-Object System.Text.UTF8Encoding($false)))
    $script:OnlineInstallerScript = $path
    $hash = Get-FileSha256Hex $path
    if ($script:InstallerFile -and (Test-Path -LiteralPath $script:InstallerFile -PathType Leaf)) {
        $localHash = Get-FileSha256Hex $script:InstallerFile
        if ($localHash -ne $hash) {
            Write-HarnessLog 'WARN' ('Served /install.ps1 sha256 differs from local -InstallerPath copy (' + $hash + ' vs ' + $localHash + ')')
        }
    }
    Write-HarnessLog 'INFO' ('Downloaded /install.ps1 from ' + $url + ' (' + [string]$content.Length + ' chars sha256=' + $hash + ')')
    [void](Save-SanitizedText -Name 'logs\served-install-info.txt' -Text ('url=' + $url + "`nsha256=" + $hash + "`nlength=" + [string]$content.Length + "`n"))
    return $path
}

function Get-EffectiveReleasePublicKeyArgument {
    if (-not [string]::IsNullOrWhiteSpace($script:ReleasePublicKey)) { return [string]$script:ReleasePublicKey }
    if ($script:PreservedReleaseKeyPath -and (Test-Path -LiteralPath $script:PreservedReleaseKeyPath -PathType Leaf)) {
        return [string]$script:PreservedReleaseKeyPath
    }
    return ''
}

function Add-InstallerCommonArguments {
    param([string[]]$Arguments = @())
    $out = @($Arguments)
    if (-not [string]::IsNullOrWhiteSpace($script:AgentBaseUrl)) {
        $out += @('-AgentUrl', (Format-InstallerArgument $script:AgentBaseUrl))
    }
    $keyArg = Get-EffectiveReleasePublicKeyArgument
    if (-not [string]::IsNullOrWhiteSpace($keyArg)) {
        $out += @('-ReleasePublicKey', (Format-InstallerArgument $keyArg))
    }
    return $out
}

function Get-ExpectedAgentServerUrl {
    if (-not [string]::IsNullOrWhiteSpace($script:AgentBaseUrl)) { return [string]$script:AgentBaseUrl }
    return [string]$script:ServerBaseUrl
}

function Get-OnlineInstallerArguments {
    param([string]$Url, [string]$TokenFile)
    $installerArgs = @(
        '-ServerUrl', (Format-InstallerArgument $Url),
        '-EnrollmentTokenFile', (Format-InstallerArgument $TokenFile)
    )
    return (Add-InstallerCommonArguments -Arguments $installerArgs)
}

function Get-NativeInstallSnapshot {
    $svc = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
    $helper = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
    $binary = Join-Path $script:ProductInstallDir 'monitoring-agent.exe'
    $binaryExists = Test-Path -LiteralPath $binary -PathType Leaf
    $binaryHash = ''
    if ($binaryExists) { try { $binaryHash = Get-FileSha256Hex $binary } catch { $binaryHash = '' } }
    $configExists = Test-Path -LiteralPath $script:ProductConfigPath -PathType Leaf
    $machineId = ''
    $credSha = ''
    if ($configExists) {
        try {
            $id = Get-ConfigIdentity $script:ProductConfigPath
            $machineId = [string]$id.MachineId
            $credSha = [string]$id.CredentialSha256
        } catch { }
    }
    $agentStatus = ''
    if ($null -ne $svc) { $agentStatus = [string]$svc.Status }
    $helperStatus = ''
    if ($null -ne $helper) { $helperStatus = [string]$helper.Status }
    return [pscustomobject]@{
        AgentServicePresent  = ($null -ne $svc)
        AgentServiceStatus   = $agentStatus
        HelperServicePresent = ($null -ne $helper)
        HelperServiceStatus  = $helperStatus
        BinaryExists         = $binaryExists
        BinarySha256         = $binaryHash
        ConfigExists         = $configExists
        MachineId            = $machineId
        CredentialSha256     = $credSha
        InstallDirExists     = (Test-Path -LiteralPath $script:ProductInstallDir)
        DataDirExists        = (Test-Path -LiteralPath $script:ProductDataDir)
    }
}

function Assert-OnlineFailureLeftClean {
    param([string]$Label)
    $after = Get-NativeInstallSnapshot
    Assert-False $after.AgentServicePresent ($Label + ': no RackonteAgent service registered')
    Assert-False $after.HelperServicePresent ($Label + ': no RackonteAgentUpdater service registered')
    Assert-False $after.BinaryExists ($Label + ': no agent binary installed')
    Assert-False $after.ConfigExists ($Label + ': no agent config written')
    if (-not $script:ProductInstallExistedBefore) {
        Assert-False $after.InstallDirExists ($Label + ': product install directory not left behind')
    }
    if (-not $script:ProductDataExistedBefore) {
        Assert-False $after.DataDirExists ($Label + ': product data directory not left behind')
    }
    $svc = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
    if ($null -ne $svc) { throw ($Label + ': RackonteAgent service exists after failed online install') }
}

function Invoke-OnlineInstallRejectsInvalidToken {
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    Assert-NativeDefaultsSafe
    Require-DevApi
    $scriptPath = Get-ServedInstallerScript
    $before = Get-NativeInstallSnapshot
    $dummyToken = 'enr_' + ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N'))
    Register-Secret $dummyToken
    $tokenFile = New-TempProtectedTokenFile -Token $dummyToken
    $logs = @()
    try {
        $args = Get-OnlineInstallerArguments -Url $script:ServerBaseUrl -TokenFile $tokenFile
        $res = Invoke-InstallerScript -Arguments $args -TimeoutSeconds 180 -ScriptPath $scriptPath
        $out = ($res.StdOut + "`n" + $res.StdErr)
        $logs += ('[invalid-token exit=' + [string]$res.ExitCode + ']' + "`n" + $out)
        [void](Save-SanitizedText -Name 'logs\online-invalid-token.txt' -Text ($logs -join "`n`n"))
        Assert-True (-not $res.TimedOut) 'invalid token install did not hang'
        Assert-True ($res.ExitCode -ne 0) 'installer rejected invalid enrollment token'
        Assert-Match $out '(?i)(401|invalid|expired|already used|token)' 'invalid token failure reports a clear token error'
        Assert-True ($out -notmatch [regex]::Escape($dummyToken)) 'installer output did not leak the enrollment token value'
        Assert-OnlineFailureLeftClean -Label 'invalid-token online install'
        $after = Get-NativeInstallSnapshot
        Assert-Equal ([string]$after.BinaryExists) ([string]$before.BinaryExists) 'invalid token install left binary state unchanged'
        Assert-Equal ([string]$after.ConfigExists) ([string]$before.ConfigExists) 'invalid token install left config state unchanged'
    } finally {
        Remove-TempTokenFiles
    }
    return 'served installer rejected invalid enrollment token with a clear error and no service/binary/config created'
}

function Invoke-OnlineInstallInterruptedDownload {
    if ([string]::IsNullOrWhiteSpace($InterruptedDownloadUrl)) {
        throw 'OnlineInstallInterruptedDownload requires -InterruptedDownloadUrl (a trusted TLS fault origin that serves valid signed metadata but truncates /api/v1/agents/download); refusing to silently skip a required online fault scenario.'
    }
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    Assert-NativeDefaultsSafe
    Require-DevApi
    $faultUrl = Assert-ServerUrlSafe -Candidate $InterruptedDownloadUrl
    $scriptPath = Get-ServedInstallerScript
    $before = Get-NativeInstallSnapshot
    $tempBefore = @(Get-ChildItem -LiteralPath ([System.IO.Path]::GetTempPath()) -directory -Filter 'rackonte-install-*' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    $tokenFile = New-TempProtectedTokenFile -Token (Get-NextEnrollmentToken)
    try {
        $args = Get-OnlineInstallerArguments -Url $faultUrl -TokenFile $tokenFile
        $res = Invoke-InstallerScript -Arguments $args -TimeoutSeconds 240 -ScriptPath $scriptPath
        $out = ($res.StdOut + "`n" + $res.StdErr)
        [void](Save-SanitizedText -Name 'logs\online-interrupted-download.txt' -Text ('faultUrl=' + $faultUrl + "`nexit=" + [string]$res.ExitCode + "`n" + $out))
        Assert-True (-not $res.TimedOut) 'interrupted download install did not hang'
        Assert-True ($res.ExitCode -ne 0) 'installer rejected interrupted/truncated artifact download'
        Assert-Match $out '(?i)(size mismatch|checksum|premature|truncat|unexpected|ended|response|download|content)' 'interrupted download failure reports a clear download/integrity error'
        Assert-OnlineFailureLeftClean -Label 'interrupted download online install'
        $after = Get-NativeInstallSnapshot
        Assert-Equal ([string]$after.BinaryExists) ([string]$before.BinaryExists) 'interrupted download left binary state unchanged'
        Assert-Equal ([string]$after.ConfigExists) ([string]$before.ConfigExists) 'interrupted download left config state unchanged'
        $tempAfter = @(Get-ChildItem -LiteralPath ([System.IO.Path]::GetTempPath()) -directory -Filter 'rackonte-install-*' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
        foreach ($p in $tempAfter) {
            if ($tempBefore -notcontains $p) { throw ('Installer left temporary work directory behind after failed download: ' + $p) }
        }
    } finally {
        Remove-TempTokenFiles
    }
    return ('served installer rejected truncated artifact download from ' + $faultUrl + ' with a clear integrity/download error and no service/binary/config/temp leftovers')
}

function Invoke-OnlineInstallRejectsInvalidMetadata {
    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace($InvalidMetadataUrl)) { $candidates += @{ Label = 'tampered-signature'; Url = $InvalidMetadataUrl; Pattern = '(?i)(signature|verif|trusted|release metadata)' } }
    if (-not [string]::IsNullOrWhiteSpace($MalformedMetadataUrl)) { $candidates += @{ Label = 'malformed-json'; Url = $MalformedMetadataUrl; Pattern = '(?i)(json|metadata|parse|invalid|release)' } }
    if (-not [string]::IsNullOrWhiteSpace($MissingReleaseUrl)) { $candidates += @{ Label = 'missing-release'; Url = $MissingReleaseUrl; Pattern = '(?i)(404|not found|release|metadata|manifest)' } }
    if ($candidates.Count -eq 0) {
        throw 'OnlineInstallRejectsInvalidMetadata requires fault metadata URLs (pass -InvalidMetadataUrl, -MalformedMetadataUrl and/or -MissingReleaseUrl); refusing to silently skip a required online fault scenario.'
    }
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    Assert-NativeDefaultsSafe
    Require-DevApi
    $scriptPath = Get-ServedInstallerScript
    $before = Get-NativeInstallSnapshot
    $results = @()
    foreach ($candidate in $candidates) {
        $faultUrl = Assert-ServerUrlSafe -Candidate ([string]$candidate.Url)
        $tokenFile = New-TempProtectedTokenFile -Token (Get-NextEnrollmentToken)
        try {
            $args = Get-OnlineInstallerArguments -Url $faultUrl -TokenFile $tokenFile
            $res = Invoke-InstallerScript -Arguments $args -TimeoutSeconds 180 -ScriptPath $scriptPath
            $out = ($res.StdOut + "`n" + $res.StdErr)
            [void](Save-SanitizedText -Name ('logs\online-invalid-metadata-' + $candidate.Label + '.txt') -Text ('faultUrl=' + $faultUrl + "`nexit=" + [string]$res.ExitCode + "`n" + $out))
            Assert-True (-not $res.TimedOut) ($candidate.Label + ': metadata failure did not hang')
            Assert-True ($res.ExitCode -ne 0) ($candidate.Label + ': installer rejected invalid release metadata')
            Assert-Match $out ([string]$candidate.Pattern) ($candidate.Label + ': clear metadata error message')
            Assert-OnlineFailureLeftClean -Label ($candidate.Label + ' metadata')
            $after = Get-NativeInstallSnapshot
            Assert-Equal ([string]$after.BinaryExists) ([string]$before.BinaryExists) ($candidate.Label + ': binary state unchanged')
            Assert-Equal ([string]$after.ConfigExists) ([string]$before.ConfigExists) ($candidate.Label + ': config state unchanged')
            $results += $candidate.Label
        } finally {
            Remove-TempTokenFiles
        }
    }
    return ('served installer rejected invalid release metadata (' + ($results -join ', ') + ') with clear errors and no service/binary/config created')
}

function Invoke-OnlineInstallFlow {
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    Assert-NativeDefaultsSafe
    Require-DevApi
    $scriptPath = Get-ServedInstallerScript
    $before = Get-NativeInstallSnapshot
    Assert-False $before.AgentServicePresent 'clean VM before online install (no RackonteAgent service)'
    Assert-False $before.BinaryExists 'clean VM before online install (no agent binary)'
    $script:NativeInstallAttempted = $true
    $machineIdsBefore = @()
    foreach ($m in @(Get-DevMachines)) { $machineIdsBefore += [string](Get-PropertyValue $m 'id' '') }

    # 1. Fresh online install using the served /install.ps1 script and signed metadata.
    $token1 = Get-NextEnrollmentToken
    $tokenFile1 = New-TempProtectedTokenFile -Token $token1
    $args1 = Get-OnlineInstallerArguments -Url $script:ServerBaseUrl -TokenFile $tokenFile1
    Write-HarnessLog 'INFO' ('Running served /install.ps1 online against ' + $script:ServerBaseUrl)
    $res1 = Invoke-InstallerScript -Arguments $args1 -TimeoutSeconds 300 -ScriptPath $scriptPath
    Remove-TempTokenFiles
    $out1 = ($res1.StdOut + "`n" + $res1.StdErr)
    [void](Save-SanitizedText -Name 'logs\online-install-fresh.txt' -Text ('url=' + $script:ServerBaseUrl + "`nexit=" + [string]$res1.ExitCode + "`n" + $out1))
    if ($res1.ExitCode -ne 0) {
        $detail = $out1.Trim()
        if ($detail.Length -gt 1200) { $detail = $detail.Substring($detail.Length - 1200) }
        throw ('Online install via served /install.ps1 failed (exit ' + [string]$res1.ExitCode + '): ' + $detail)
    }
    Assert-Match $out1 '(?i)Verified signed release (metadata|manifest|catalog)' 'installer verified signed release metadata from the server'
    Assert-Match $out1 '(?i)Downloading Rackonte Agent' 'installer downloaded the Windows artifact online'
    Assert-Match $out1 '(?i)Verified agent artifact SHA-256' 'installer verified downloaded artifact checksum'
    Assert-Contains $out1 'installed and connected' 'installer reported installed and connected'
    Assert-True ($out1 -notmatch [regex]::Escape($token1)) 'installer output did not leak the enrollment token value'
    $ctx = [pscustomobject]@{
        Mode          = 'service'
        Root          = $script:ProductDataDir
        InstallDir    = $script:ProductInstallDir
        DataDir       = $script:ProductDataDir
        ConfigPath    = $script:ProductConfigPath
        BinaryPath    = (Join-Path $script:ProductInstallDir 'monitoring-agent.exe')
        StdoutPath    = ''
        StderrPath    = ''
        ProcessId     = 0
        StartedAt     = Get-Date
        StartedAtMs   = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        MachineId     = ''
        CredentialSha = ''
        Enrolled      = $true
        Stopped       = $false
        Uninstalled   = $false
        Method        = 'online-installer'
    }
    $identity = Get-ConfigIdentity $ctx.ConfigPath
    Assert-NotNullOrEmpty $identity.MachineId 'online install persisted machineId'
    Assert-True $identity.HasCredential 'online install persisted machine credential'
    Assert-False $identity.HasEnrollmentToken 'online install removed single-use enrollment token from config'
    Assert-ProtectedAcl -Path $ctx.ConfigPath -RequireInheritanceDisabled -Label 'online installed agent config'
    $ctx.MachineId = $identity.MachineId
    $ctx.CredentialSha = $identity.CredentialSha256
    if (-not $script:CreatedMachineIds.Contains($ctx.MachineId)) { [void]$script:CreatedMachineIds.Add($ctx.MachineId) }
    $script:ServiceCtx = $ctx
    $registration = Assert-ServiceRegistration -Context $ctx
    $cfg = Get-ConfigObject $ctx.ConfigPath
    $expectedAgentUrl = $script:ServerBaseUrl
    if (-not [string]::IsNullOrWhiteSpace($script:AgentBaseUrl)) { $expectedAgentUrl = $script:AgentBaseUrl }
    Assert-Equal ([string](Get-PropertyValue $cfg 'serverUrl' '')) $expectedAgentUrl 'online installed config serverUrl matches -AgentUrl when supplied, otherwise -ServerUrl'
    Assert-False ([bool](Get-PropertyValue $cfg 'allowInsecureTls' $false)) 'online installed config allowInsecureTls stays false'
    $ctx.ProcessId = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    $procObj = Get-Process -Id $ctx.ProcessId -ErrorAction Stop
    Assert-Equal ([int]$procObj.SessionId) 0 'RackonteAgent service runs in session 0 without an interactive login'
    $doctor = Get-DoctorReport -Exe $ctx.BinaryPath -Config $ctx.ConfigPath
    Assert-True ($null -ne $doctor.Report) ('online install doctor --json returned parseable JSON (exit ' + [string]$doctor.ExitCode + ')')
    Assert-Equal ([bool](Get-PropertyValue $doctor.Report 'configValid' $false)) $true 'online doctor configValid'
    $enrollment = Get-PropertyValue $doctor.Report 'enrollment' $null
    Assert-Equal ([bool](Get-PropertyValue $enrollment 'enrolled' $false)) $true 'online doctor enrollment.enrolled'
    Assert-Equal ([bool](Get-PropertyValue $enrollment 'credentialConfigured' $false)) $true 'online doctor credentialConfigured'
    Assert-Equal ([bool](Get-PropertyValue $enrollment 'enrollmentTokenPending' $true)) $false 'online doctor enrollmentTokenPending'
    $connectivity = Get-PropertyValue $doctor.Report 'connectivity' $null
    Assert-Equal ([bool](Get-PropertyValue $connectivity 'reachable' $false)) $true ('online doctor connectivity reachable: ' + [string](Get-PropertyValue $connectivity 'error' ''))
    Assert-Equal ([bool](Get-PropertyValue $connectivity 'tlsVerificationDisabled' $false)) $false 'online doctor TLS verification not disabled'
    [void](Save-SanitizedText -Name 'doctor-online-install.json' -Text ($doctor.Report | ConvertTo-Json -Depth 10))
    $core = Assert-ConnectivityAndTelemetryCore -Context $ctx
    $caps = @(Get-PropertyValue $core.Detail 'capabilities' @())
    foreach ($cap in @('platform.windows', 'commands', 'monitoring_config.v1', 'agent_update.v1', 'self-uninstall')) {
        Assert-True ($caps -contains $cap) ('online install capabilities include ' + $cap + ' (' + ($caps -join ',') + ')')
    }

    # Verify the signed metadata endpoint directly against the downloaded artifact identity.
    $metadataToken = Get-NextEnrollmentToken
    $metadataRes = Invoke-TrustedHttpGet -Uri ($script:ServerBaseUrl + '/api/v1/agents/release-manifest?platform=windows&arch=amd64') -Headers @{ 'X-Rackonte-Enrollment-Token' = $metadataToken } -TimeoutSeconds 30
    Assert-True $metadataRes.Success ('signed release metadata endpoint reachable (HTTP ' + [string]$metadataRes.StatusCode + ')')
    Assert-Equal $metadataRes.StatusCode 200 'signed release metadata HTTP status'
    $metadataJson = $null
    try { $metadataJson = $metadataRes.Content | ConvertFrom-Json } catch { throw 'signed release metadata endpoint did not return JSON' }
    Assert-True ($null -ne (Get-PropertyValue $metadataJson 'signature' $null)) 'signed release metadata includes a signature'
    $releases = @(Get-PropertyValue $metadataJson 'releases' @())
    Assert-True ($releases.Count -gt 0) 'signed release metadata includes releases'
    $matched = $false
    foreach ($entry in $releases) {
        if ([string](Get-PropertyValue $entry 'platform' 'linux') -eq 'windows' -and [string](Get-PropertyValue $entry 'arch' '') -eq 'amd64' -and ([string](Get-PropertyValue $entry 'checksum' '')).ToLowerInvariant() -eq $script:ArtifactSha256) { $matched = $true }
    }
    Assert-True $matched 'signed release metadata checksum matches the installed artifact SHA-256'
    [void](Save-SanitizedText -Name 'online-release-manifest.json' -Text $metadataRes.Content)

    # 2. Re-running online with the already-used single-use token must fail clearly and leave the installation untouched.
    $beforeUsed = Get-NativeInstallSnapshot
    $tokenFileUsed = New-TempProtectedTokenFile -Token $token1
    try {
        $argsUsed = Get-OnlineInstallerArguments -Url $script:ServerBaseUrl -TokenFile $tokenFileUsed
        $resUsed = Invoke-InstallerScript -Arguments $argsUsed -TimeoutSeconds 180 -ScriptPath $scriptPath
        $outUsed = ($resUsed.StdOut + "`n" + $resUsed.StdErr)
        [void](Save-SanitizedText -Name 'logs\online-install-used-token.txt' -Text ('exit=' + [string]$resUsed.ExitCode + "`n" + $outUsed))
        Assert-True ($resUsed.ExitCode -ne 0) 'online reinstall with used enrollment token rejected'
        Assert-Match $outUsed '(?i)(401|invalid|expired|already used|token)' 'used token rejection reports a clear error'
        $afterUsed = Get-NativeInstallSnapshot
        Assert-True $afterUsed.AgentServicePresent 'service still registered after used-token rejection'
        Assert-Equal $afterUsed.AgentServiceStatus 'Running' 'service still running after used-token rejection'
        Assert-Equal $afterUsed.BinarySha256 $beforeUsed.BinarySha256 'binary unchanged after used-token rejection'
        Assert-Equal $afterUsed.MachineId $beforeUsed.MachineId 'machineId unchanged after used-token rejection'
        Assert-Equal $afterUsed.CredentialSha256 $beforeUsed.CredentialSha256 'credential unchanged after used-token rejection'
    } finally {
        Remove-TempTokenFiles
    }

    # 3. Idempotent online reinstall with a fresh token preserves identity and does not duplicate the machine.
    $freshToken = Get-NextEnrollmentToken
    $freshTokenFile = New-TempProtectedTokenFile -Token $freshToken
    try {
        $args2 = Get-OnlineInstallerArguments -Url $script:ServerBaseUrl -TokenFile $freshTokenFile
        $res2 = Invoke-InstallerScript -Arguments $args2 -TimeoutSeconds 300 -ScriptPath $scriptPath
        $out2 = ($res2.StdOut + "`n" + $res2.StdErr)
        [void](Save-SanitizedText -Name 'logs\online-install-reinstall.txt' -Text ('exit=' + [string]$res2.ExitCode + "`n" + $out2))
        if ($res2.ExitCode -ne 0) {
            $detail = $out2.Trim()
            if ($detail.Length -gt 1200) { $detail = $detail.Substring($detail.Length - 1200) }
            throw ('Online idempotent reinstall failed (exit ' + [string]$res2.ExitCode + '): ' + $detail)
        }
        Assert-Match $out2 '(?i)Existing enrolled configuration detected' 'online reinstall detected existing enrolled configuration'
        Assert-Match $out2 '(?i)Verified signed release (metadata|manifest|catalog)' 'online reinstall verified signed metadata'
        Assert-Match $out2 '(?i)Verified agent artifact SHA-256' 'online reinstall verified downloaded artifact'
        Assert-True ($out2 -notmatch [regex]::Escape($freshToken)) 'online reinstall output did not leak the enrollment token value'
        $ctx.ProcessId = Get-ServiceProcessId -ServiceName 'RackonteAgent'
        $ctx.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $registration2 = Assert-ServiceRegistration -Context $ctx
        $after2 = Get-NativeInstallSnapshot
        Assert-Equal $after2.BinarySha256 $script:ArtifactSha256 'online reinstall produced the signed artifact binary'
        Assert-Equal $after2.MachineId $ctx.MachineId 'machineId preserved across online reinstall'
        Assert-Equal $after2.CredentialSha256 $ctx.CredentialSha 'credential preserved across online reinstall'
        Assert-ProtectedAcl -Path $ctx.ConfigPath -RequireInheritanceDisabled -Label 'agent config after online reinstall'
        $identityAfter2 = Get-ConfigIdentity $ctx.ConfigPath
        Assert-False $identityAfter2.HasEnrollmentToken 'no enrollment token stored after online reinstall'
        $machineIdsAfter = @()
        foreach ($m in @(Get-DevMachines)) { $machineIdsAfter += [string](Get-PropertyValue $m 'id' '') }
        $expectedIds = @($machineIdsBefore + $ctx.MachineId | Sort-Object -Unique)
        Assert-Equal (($machineIdsAfter | Sort-Object) -join ',') ($expectedIds -join ',') 'online install/reinstall created exactly one new machine identity'
        $null = Wait-MachineOnline -Context $ctx
        $null = Wait-FreshTelemetry -Context $ctx
    } finally {
        Remove-TempTokenFiles
    }
    return ('served /install.ps1 online signed install succeeded; account=' + $registration.AgentStartName + '; session=0; signed metadata/download verified; used token rejected without mutation; idempotent reinstall preserved machineId/credential without duplicate')
}

function Invoke-ServiceRemoteSelfUninstall {
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    Require-DevApi
    $ctx = Get-OrStartServiceAgent
    $detail = Get-DevMachineDetail -MachineId $ctx.MachineId
    $caps = @(Get-PropertyValue $detail 'capabilities' @())
    Assert-True ($caps -contains 'commands') 'agent advertises commands capability for remote self-uninstall'
    Assert-True ($caps -contains 'self-uninstall') ('agent advertises self-uninstall capability with helper operational (' + ($caps -join ',') + ')')
    $binaryPath = $ctx.BinaryPath
    $configPath = $ctx.ConfigPath
    $dataDir = $ctx.DataDir
    $installDir = $ctx.InstallDir
    $identityBefore = Get-ConfigIdentity $configPath
    $agentPidBefore = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    $helperPidBefore = Get-ServiceProcessId -ServiceName 'RackonteAgentUpdater'
    [void](Enable-DevMachineManagement -MachineId $ctx.MachineId)
    Write-HarnessLog 'INFO' ('Requesting remote self-uninstall via DELETE /api/v1/machines/' + $ctx.MachineId + ' (agent pid=' + [string]$agentPidBefore + ' helper pid=' + [string]$helperPidBefore + ')')
    $res = Invoke-DevApi -Method Delete -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($ctx.MachineId)) -Body @{} -TimeoutSeconds 60
    $resultBody = $res.Body
    [void](Save-SanitizedText -Name 'remote-self-uninstall-response.json' -Text ($resultBody | ConvertTo-Json -Depth 6))
    Assert-True ([bool](Get-PropertyValue $resultBody 'removed' $false)) 'server reported machine removed after remote self-uninstall'
    Assert-True ([bool](Get-PropertyValue $resultBody 'agentUninstalled' $false)) 'server reported agentUninstalled=true for remote self-uninstall'
    Assert-False ([bool](Get-PropertyValue $resultBody 'localOnly' $true)) 'remote self-uninstall was not a local-only removal'
    $gone = Get-DevMachineDetail -MachineId $ctx.MachineId -AllowMissing
    Assert-True ($null -eq $gone) 'machine record removed from server after remote self-uninstall'

    $deadline = (Get-Date).AddSeconds(45)
    $cleanupComplete = $false
    do {
        $svcAgent = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
        $svcHelper = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
        if (($null -eq $svcAgent) -and ($null -eq $svcHelper) -and (-not (Test-Path -LiteralPath $binaryPath)) -and (-not (Test-Path -LiteralPath $configPath)) -and (-not (Test-Path -LiteralPath $dataDir))) {
            $cleanupComplete = $true
            break
        }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)

    $residualFiles = @()
    if (Test-Path -LiteralPath $installDir) {
        $residualFiles = @(Get-ChildItem -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    }
    $tempDirPath = [System.IO.Path]::GetTempPath()
    $tempUninstallFiles = @(Get-ChildItem -LiteralPath $tempDirPath -Filter 'rackonte-remote-uninstall-*.exe' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    $cleanupSnapshot = [ordered]@{
        cleanupCompleteWithin45s = $cleanupComplete
        agentServicePresent = ($null -ne (Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue))
        helperServicePresent = ($null -ne (Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue))
        binaryPresent = (Test-Path -LiteralPath $binaryPath)
        configPresent = (Test-Path -LiteralPath $configPath)
        dataDirPresent = (Test-Path -LiteralPath $dataDir)
        installDirResidualFiles = @($residualFiles)
        tempRemoteUninstallExeFiles = @($tempUninstallFiles)
        agentPidBefore = $agentPidBefore
        helperPidBefore = $helperPidBefore
        machineId = [string]$identityBefore.MachineId
    }
    [void](Save-SanitizedText -Name 'remote-self-uninstall-state.json' -Text ($cleanupSnapshot | ConvertTo-Json -Depth 6))
    Assert-True (-not $cleanupSnapshot.agentServicePresent) 'RackonteAgent service removed by remote self-uninstall'
    Assert-True (-not $cleanupSnapshot.helperServicePresent) 'RackonteAgentUpdater service removed by remote self-uninstall'
    Assert-True (-not $cleanupSnapshot.binaryPresent) ('installed agent binary removed immediately by remote self-uninstall without reboot; binary still present after 45s, residual install files=' + ($residualFiles -join '; ') + ' (if the helper scheduled deletion for reboot this is a product defect, not a pass)')
    Assert-True (-not $cleanupSnapshot.configPresent) 'agent config purged by remote self-uninstall'
    Assert-True (-not $cleanupSnapshot.dataDirPresent) 'agent data directory purged by remote self-uninstall'
    if (-not $cleanupComplete) {
        throw ('Remote self-uninstall cleanup did not complete within 45 seconds: ' + ($cleanupSnapshot | ConvertTo-Json -Compress))
    }
    $deadlineProc = (Get-Date).AddSeconds(20)
    $lingering = @()
    do {
        $lingering = @()
        try {
            $allProcs = @(Get-CimInstance Win32_Process -ErrorAction Stop)
            $tempNorm = $tempDirPath.TrimEnd('\').ToLowerInvariant()
            $lingering = @($allProcs | Where-Object {
                $name = [string]$_.Name
                $exePath = [string]$_.ExecutablePath
                $cmdLine = [string]$_.CommandLine
                if ($_.ProcessId -eq $agentPidBefore -or $_.ProcessId -eq $helperPidBefore) { return $true }
                if ($name -ieq 'monitoring-agent.exe' -and $exePath -like '*Rackonte\Agent*') { return $true }
                if ($name -like 'rackonte-remote-uninstall-*.exe') { return $true }
                if ($exePath -and $exePath.ToLowerInvariant().StartsWith($tempNorm) -and $exePath -like '*rackonte-remote-uninstall-*.exe') { return $true }
                if ($cmdLine -match 'rackonte-remote-uninstall-[^\\/"'']+\.exe') { return $true }
                return $false
            })
        } catch { }
        if ($lingering.Count -eq 0) { break }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadlineProc)
    Assert-True ($lingering.Count -eq 0) ('no lingering monitoring-agent.exe or TEMP\rackonte-remote-uninstall-*.exe helper processes after remote self-uninstall (' + (($lingering | ForEach-Object { [string]$_.Name + ':' + [string]$_.ProcessId }) -join ',') + ')')
    $providerPresent = $true
    try { $null = Get-WinEvent -ListProvider 'RackonteAgent' -ErrorAction Stop } catch { $providerPresent = $false }
    if ($providerPresent) {
        # Some Windows builds keep a manifest provider registration visible; record
        # this as a non-fatal observation rather than a service/process leak.
        Write-HarnessLog 'WARN' 'RackonteAgent Event Log provider entry still visible after remote self-uninstall'
    }
    if (Test-Path -LiteralPath $installDir) {
        $remainingInstall = @(Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue)
        if ($remainingInstall.Count -eq 0) {
            Remove-Item -LiteralPath $installDir -Force -ErrorAction SilentlyContinue
        }
    }
    $ctx.Uninstalled = $true
    $script:ServiceCtx = $ctx
    $script:NativeInstallAttempted = $true
    return ('remote self-uninstall through DELETE /api/v1/machines removed services, binary, config/data immediately (identity=' + [string]$identityBefore.MachineId + '); no lingering processes; eventProviderVisible=' + [string]$providerPresent)
}

function Reset-NativeInstallForScenario {
    param([string]$Reason = 'scenario reset')
    $installed = Join-Path $script:ProductInstallDir 'monitoring-agent.exe'
    $trustedKeyPath = Join-Path $script:ProductInstallDir 'trusted-release-keys.pem'
    if (Test-Path -LiteralPath $trustedKeyPath -PathType Leaf) {
        try {
            $keyText = [System.IO.File]::ReadAllText($trustedKeyPath)
            if (-not [string]::IsNullOrWhiteSpace($keyText)) {
                $secretsDir = Join-Path $script:TestRoot 'secrets'
                Ensure-ProtectedDirectory $secretsDir
                $backupKeyPath = Join-Path $secretsDir 'preserved-trusted-release-keys.pem'
                Write-ProtectedTextFile -Path $backupKeyPath -Content $keyText
                $script:PreservedReleaseKeyPath = $backupKeyPath
            }
        } catch {
            Write-HarnessLog 'WARN' ('Could not preserve trusted-release-keys.pem before reset: ' + $_.Exception.Message)
        }
    }
    $svcA = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
    $svcH = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
    if ($null -ne $svcA -or $null -ne $svcH -or (Test-Path -LiteralPath $installed) -or (Test-Path -LiteralPath $script:ProductConfigPath)) {
        if (Test-Path -LiteralPath $installed) {
            try { $null = Invoke-AgentCommand -Exe $installed -Config $script:ProductConfigPath -CommandArgs @('service', 'uninstall', '--purge') -TimeoutSeconds 120 } catch { }
        } else {
            try { $null = Invoke-AgentCommand -Exe $ArtifactPath -Config $script:ProductConfigPath -CommandArgs @('service', 'uninstall', '--purge') -TimeoutSeconds 120 } catch { }
        }
        $deadline = (Get-Date).AddSeconds(35)
        do {
            $a = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
            $h = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
            if ($null -eq $a -and $null -eq $h -and -not (Test-Path -LiteralPath $installed) -and -not (Test-Path -LiteralPath $script:ProductConfigPath) -and -not (Test-Path -LiteralPath $script:ProductDataDir)) { break }
            Start-Sleep -Milliseconds 500
        } while ((Get-Date) -lt $deadline)
    }
    Remove-HarnessCreatedNativeResources -Reason $Reason
    $script:ServiceCtx = $null
}

function Install-NativeArtifactFresh {
    param([string]$ArtifactFile, [string]$ArtifactSha, [string]$Label)
    if (-not $script:InstallerFile) { throw ('Scenario ' + $Label + ' requires -InstallerPath or the repository installer') }
    Reset-NativeInstallForScenario -Reason ('before ' + $Label)
    Assert-NativeDefaultsSafe
    $token = Get-NextEnrollmentToken
    $tokenFile = New-TempProtectedTokenFile -Token $token
    try {
        $args = Add-InstallerCommonArguments -Arguments @(
            '-ServerUrl', (Format-InstallerArgument $script:ServerBaseUrl),
            '-ArtifactPath', (Format-InstallerArgument $ArtifactFile),
            '-ArtifactSha256', (Format-InstallerArgument $ArtifactSha),
            '-EnrollmentTokenFile', (Format-InstallerArgument $tokenFile)
        )
        Write-HarnessLog 'INFO' ('Installing native Windows service for ' + $Label + ' (offline artifact verified by SHA-256)')
        $res = Invoke-InstallerScript -Arguments $args -TimeoutSeconds 300
        if ($res.ExitCode -ne 0) {
            $detail = ($res.StdErr + ' ' + $res.StdOut).Trim()
            if ($detail.Length -gt 1200) { $detail = $detail.Substring($detail.Length - 1200) }
            throw ('Installer failed for ' + $Label + ' (exit ' + [string]$res.ExitCode + '): ' + $detail)
        }
    } finally {
        Remove-TempTokenFiles
    }
    $script:NativeInstallAttempted = $true
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    $ctx = [pscustomobject]@{
        Mode          = 'service'
        Root          = $script:ProductDataDir
        InstallDir    = $script:ProductInstallDir
        DataDir       = $script:ProductDataDir
        ConfigPath    = $script:ProductConfigPath
        BinaryPath    = (Join-Path $script:ProductInstallDir 'monitoring-agent.exe')
        StdoutPath    = ''
        StderrPath    = ''
        ProcessId     = (Get-ServiceProcessId -ServiceName 'RackonteAgent')
        StartedAt     = Get-Date
        StartedAtMs   = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        MachineId     = ''
        CredentialSha = ''
        Enrolled      = $true
        Stopped       = $false
        Uninstalled   = $false
        Method        = ('installer-' + $Label)
    }
    $identity = Get-ConfigIdentity $ctx.ConfigPath
    Assert-NotNullOrEmpty $identity.MachineId 'machineId after fresh native install'
    $ctx.MachineId = $identity.MachineId
    $ctx.CredentialSha = $identity.CredentialSha256
    if (-not $script:CreatedMachineIds.Contains($ctx.MachineId)) { [void]$script:CreatedMachineIds.Add($ctx.MachineId) }
    $script:ServiceCtx = $ctx
    $null = Assert-ServiceRegistration -Context $ctx -ExpectedBinarySha256 $ArtifactSha
    $null = Wait-MachineOnline -Context $ctx
    $null = Wait-FreshTelemetry -Context $ctx
    return $ctx
}

function Get-DevAgentReleaseByVersion {
    param([string]$Version, [string]$Platform = 'windows', [string]$Arch = 'amd64')
    $res = Invoke-DevApi -Method Get -Path '/api/v1/agent-releases' -TimeoutSeconds 30
    $items = @()
    if ($res.Body -is [array]) { $items = @($res.Body) }
    else {
        $nested = Get-PropertyValue $res.Body 'releases' $null
        if ($null -ne $nested) { $items = @($nested) }
        elseif ($null -ne $res.Body) { $items = @($res.Body) }
    }
    foreach ($r in $items) {
        $v = [string](Get-PropertyValue $r 'version' '')
        $p = [string](Get-PropertyValue $r 'platform' 'linux')
        $a = [string](Get-PropertyValue $r 'arch' '')
        if ($v -eq $Version -and $p -eq $Platform -and $a -eq $Arch) { return $r }
    }
    return $null
}

function Enable-DevMachineManagement {
    param([string]$MachineId)
    try {
        $res = Invoke-DevApi -Method Patch -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($MachineId) + '/management') -Body @{ enabled = $true } -TimeoutSeconds 30
        return $res.Body
    } catch {
        throw ('Unable to enable machine management for server-authorized agent update (development server must run with OPERATING_MODE=managed or provisioning and administration enabled): ' + (Protect-Text $_.Exception.Message))
    }
}

function Wait-DevAgentUpdateJob {
    param([string]$JobId, [int]$TimeoutSeconds = 240)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $last = $null
    do {
        $res = Invoke-DevApi -Method Get -Path ('/api/v1/software-updates/agent-updates/jobs/' + [System.Uri]::EscapeDataString($JobId)) -TimeoutSeconds 30
        $last = $res.Body
        $state = [string](Get-PropertyValue $last 'state' '')
        if (@('completed', 'failed', 'rolled_back') -contains $state) { return $last }
        Start-Sleep -Milliseconds 1000
    } while ((Get-Date) -lt $deadline)
    $summary = ''
    if ($null -ne $last) { $summary = ($last | ConvertTo-Json -Depth 8 -Compress); if ($summary.Length -gt 800) { $summary = $summary.Substring(0, 800) } }
    throw ('Timed out after ' + [string]$TimeoutSeconds + 's waiting for server-authorized agent update job ' + $JobId + ' terminal state: ' + $summary)
}

function Invoke-ServiceServerUpdateRollback {
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    Assert-NativeDefaultsSafe
    Require-DevApi
    if (-not $script:InstallerFile) { throw 'ServiceServerUpdateRollback requires -InstallerPath (or repository installer copy)' }
    if ([string]::IsNullOrWhiteSpace($PreviousArtifactPath)) {
        throw 'ServiceServerUpdateRollback requires -PreviousArtifactPath pointing to an older enrolled Windows build (for example 0.7.99) and server signed releases for both previous and target versions.'
    }
    if ($script:PreviousArtifactVersion -eq $script:ArtifactVersion) {
        throw 'PreviousArtifactPath version equals current ArtifactPath version; a newer target build is required for server-authorized update testing.'
    }
    $prevVersion = [string]$script:PreviousArtifactVersion
    $targetVersion = [string]$script:ArtifactVersion
    $prevSha = Get-FileSha256Hex $PreviousArtifactPath
    $targetSha = [string]$script:ArtifactSha256
    $targetRelease = Get-DevAgentReleaseByVersion -Version $targetVersion
    $prevRelease = Get-DevAgentReleaseByVersion -Version $prevVersion
    if ($null -eq $targetRelease) { throw ('Server release inventory has no approved Windows/amd64 release ' + $targetVersion + '; publish signed dev Windows release metadata/artifacts on the development server first') }
    if ($null -eq $prevRelease) { throw ('Server release inventory has no approved Windows/amd64 release ' + $prevVersion + '; include both releases in signed dev metadata/artifacts for rollback testing') }

    Write-HarnessLog 'INFO' ('Server update/rollback test: installing previous build ' + $prevVersion + ' then server-authorized update to ' + $targetVersion)
    $ctx = Install-NativeArtifactFresh -ArtifactFile $PreviousArtifactPath -ArtifactSha $prevSha -Label 'server-update-previous'
    $installedBinary = $ctx.BinaryPath
    $prevInstalledHash = Get-FileSha256Hex $installedBinary
    Assert-Equal $prevInstalledHash $prevSha 'previous build installed binary hash'
    $verPrev = Invoke-ProcessCapture -FilePath $installedBinary -ArgumentList @('--version') -TimeoutSeconds 20
    Assert-Match $verPrev.StdOut ([regex]::Escape($prevVersion)) 'previous build version installed'
    $identityBefore = Get-ConfigIdentity $ctx.ConfigPath
    $detailBefore = Wait-MachineOnline -Context $ctx
    $caps = @(Get-PropertyValue $detailBefore 'capabilities' @())
    Assert-True ($caps -contains 'agent_update.v1') ('previous build advertises agent_update.v1 (' + ($caps -join ',') + ')')
    Assert-True ($caps -contains 'commands') 'previous build advertises commands'
    [void](Enable-DevMachineManagement -MachineId $ctx.MachineId)

    # 1. Server-authorized signed update
    $updateJobRes = Invoke-DevApi -Method Post -Path '/api/v1/software-updates/agent-updates/jobs' -Body @{ machineId = $ctx.MachineId; operation = 'update'; version = $targetVersion } -TimeoutSeconds 30
    $updateJobId = [string](Get-PropertyValue $updateJobRes.Body 'id' '')
    Assert-NotNullOrEmpty $updateJobId 'server update job id'
    Write-HarnessLog 'INFO' ('Enqueued server-authorized agent update job ' + $updateJobId + ' -> ' + $targetVersion)
    $updateJob = Wait-DevAgentUpdateJob -JobId $updateJobId -TimeoutSeconds 240
    [void](Save-SanitizedText -Name 'logs\server-update-job.json' -Text ($updateJob | ConvertTo-Json -Depth 12))
    $updateState = [string](Get-PropertyValue $updateJob 'state' '')
    Assert-Equal $updateState 'completed' ('server-authorized update job completed (detail=' + [string](Get-PropertyValue $updateJob 'detail' '') + ')')
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    $installedHashAfterUpdate = Get-FileSha256Hex $installedBinary
    Assert-Equal $installedHashAfterUpdate $targetSha 'server-authorized update installed the signed target artifact'
    $verUpdated = Invoke-ProcessCapture -FilePath $installedBinary -ArgumentList @('--version') -TimeoutSeconds 20
    Assert-Match $verUpdated.StdOut ([regex]::Escape($targetVersion)) 'updated binary reports target version'
    $identityAfterUpdate = Get-ConfigIdentity $ctx.ConfigPath
    Assert-Equal $identityAfterUpdate.MachineId $identityBefore.MachineId 'machineId preserved across server-authorized update'
    Assert-Equal $identityAfterUpdate.CredentialSha256 $identityBefore.CredentialSha256 'credential preserved across server-authorized update'
    Assert-False $identityAfterUpdate.HasEnrollmentToken 'no enrollment token stored after server-authorized update'
    Assert-ProtectedAcl -Path $ctx.ConfigPath -RequireInheritanceDisabled -Label 'agent config after server-authorized update'
    $ctx.ProcessId = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    $ctx.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $null = Wait-MachineOnline -Context $ctx
    $null = Wait-FreshTelemetry -Context $ctx
    $detailAfterUpdate = Wait-MachineOnline -Context $ctx
    Assert-Equal ([string](Get-PropertyValue $detailAfterUpdate 'agentVersion' '')) $targetVersion 'server observed updated agent version'
    Assert-Equal ([string](Get-PropertyValue $detailAfterUpdate 'agentPreviousVersion' $prevVersion)) $prevVersion 'server retained previous version for rollback'
    Assert-ServiceRegistration -Context $ctx | Out-Null

    # 2. Explicit server-authorized rollback using the retained previous release
    $rollbackJobRes = Invoke-DevApi -Method Post -Path '/api/v1/software-updates/agent-updates/rollback' -Body @{ machineId = $ctx.MachineId; version = $prevVersion; rollbackVersion = $targetVersion } -TimeoutSeconds 30
    $rollbackJobId = [string](Get-PropertyValue $rollbackJobRes.Body 'id' '')
    Assert-NotNullOrEmpty $rollbackJobId 'server rollback job id'
    Write-HarnessLog 'INFO' ('Enqueued explicit server-authorized agent rollback job ' + $rollbackJobId + ' -> ' + $prevVersion)
    $rollbackJob = Wait-DevAgentUpdateJob -JobId $rollbackJobId -TimeoutSeconds 240
    [void](Save-SanitizedText -Name 'logs\server-rollback-job.json' -Text ($rollbackJob | ConvertTo-Json -Depth 12))
    $rollbackState = [string](Get-PropertyValue $rollbackJob 'state' '')
    Assert-Equal $rollbackState 'rolled_back' ('explicit server-authorized rollback job reached rolled_back (detail=' + [string](Get-PropertyValue $rollbackJob 'detail' '') + ')')
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    $installedHashAfterRollback = Get-FileSha256Hex $installedBinary
    Assert-Equal $installedHashAfterRollback $prevSha 'explicit rollback restored retained previous binary'
    $verRolled = Invoke-ProcessCapture -FilePath $installedBinary -ArgumentList @('--version') -TimeoutSeconds 20
    Assert-Match $verRolled.StdOut ([regex]::Escape($prevVersion)) 'rolled back binary reports previous version'
    $identityAfterRollback = Get-ConfigIdentity $ctx.ConfigPath
    Assert-Equal $identityAfterRollback.MachineId $identityBefore.MachineId 'machineId preserved across explicit rollback'
    Assert-Equal $identityAfterRollback.CredentialSha256 $identityBefore.CredentialSha256 'credential preserved across explicit rollback'
    Assert-False $identityAfterRollback.HasEnrollmentToken 'no enrollment token stored after explicit rollback'
    Assert-ProtectedAcl -Path $ctx.ConfigPath -RequireInheritanceDisabled -Label 'agent config after explicit rollback'
    $ctx.ProcessId = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    $ctx.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $null = Wait-MachineOnline -Context $ctx
    $null = Wait-FreshTelemetry -Context $ctx
    $detailAfterRollback = Wait-MachineOnline -Context $ctx
    Assert-Equal ([string](Get-PropertyValue $detailAfterRollback 'agentVersion' '')) $prevVersion 'server observed rolled-back agent version'
    Assert-ServiceRegistration -Context $ctx -ExpectedBinarySha256 $prevSha | Out-Null
    $script:ServiceCtx = $ctx
    return ('server-authorized update ' + $prevVersion + ' -> ' + $targetVersion + ' completed (job ' + $updateJobId + ') and explicit rollback -> ' + $prevVersion + ' reached rolled_back (job ' + $rollbackJobId + '); binaries/hash, virtual service account, protected config and identity preserved; fresh telemetry verified')
}

function Invoke-ServiceServerUpdateFailedRecovery {
    $block = Get-NativeServiceBlockReason
    if ($block -ne '') { Throw-Skip $block }
    Assert-NativeDefaultsSafe
    Require-DevApi
    if (-not $script:InstallerFile) { throw 'ServiceServerUpdateFailedRecovery requires -InstallerPath (or repository installer copy)' }
    if ([string]::IsNullOrWhiteSpace($FailedUpdateVersion)) {
        throw 'ServiceServerUpdateFailedRecovery requires -FailedUpdateVersion pointing to a signed server release whose executable fails startup/verification (for example 0.8.1).'
    }
    $failedVersion = [string]$FailedUpdateVersion
    if ($failedVersion -eq $script:ArtifactVersion) {
        throw 'FailedUpdateVersion must differ from the installed ArtifactPath version for failed-update recovery testing.'
    }
    $failedRelease = Get-DevAgentReleaseByVersion -Version $failedVersion
    if ($null -eq $failedRelease) { throw ('Server release inventory has no approved Windows/amd64 release ' + $failedVersion + ' for failed-update recovery testing') }
    $baselineSha = [string]$script:ArtifactSha256
    $baselineVersion = [string]$script:ArtifactVersion
    $ctx = Install-NativeArtifactFresh -ArtifactFile $ArtifactPath -ArtifactSha $baselineSha -Label 'failed-update-baseline'
    $installedBinary = $ctx.BinaryPath
    Assert-Equal (Get-FileSha256Hex $installedBinary) $baselineSha 'baseline current binary installed'
    $identityBefore = Get-ConfigIdentity $ctx.ConfigPath
    $detailBefore = Wait-MachineOnline -Context $ctx
    $caps = @(Get-PropertyValue $detailBefore 'capabilities' @())
    Assert-True ($caps -contains 'agent_update.v1') 'baseline build advertises agent_update.v1'
    [void](Enable-DevMachineManagement -MachineId $ctx.MachineId)
    Write-HarnessLog 'INFO' ('Enqueueing server-authorized failed-update recovery job for version ' + $failedVersion + ' on top of ' + $baselineVersion)
    $jobRes = Invoke-DevApi -Method Post -Path '/api/v1/software-updates/agent-updates/jobs' -Body @{ machineId = $ctx.MachineId; operation = 'update'; version = $failedVersion } -TimeoutSeconds 30
    $jobId = [string](Get-PropertyValue $jobRes.Body 'id' '')
    Assert-NotNullOrEmpty $jobId 'failed-update recovery job id'
    $stateFilePath = Join-Path (Join-Path $script:ProductDataDir 'state') 'update-state.json'
    $observedJobStates = @()
    $observedDurableStates = @()
    $job = $null
    $deadline = (Get-Date).AddSeconds(240)
    do {
        $jobPoll = Invoke-DevApi -Method Get -Path ('/api/v1/software-updates/agent-updates/jobs/' + [System.Uri]::EscapeDataString($jobId)) -TimeoutSeconds 30
        $job = $jobPoll.Body
        $jobStateNow = [string](Get-PropertyValue $job 'state' '')
        if ($jobStateNow -and ($observedJobStates -notcontains $jobStateNow)) { $observedJobStates += $jobStateNow }
        if (Test-Path -LiteralPath $stateFilePath -PathType Leaf) {
            try {
                $durableNow = [System.IO.File]::ReadAllText($stateFilePath) | ConvertFrom-Json
                if ([string](Get-PropertyValue $durableNow 'requestId' '') -eq $jobId) {
                    $durableStateNow = [string](Get-PropertyValue $durableNow 'state' '')
                    if ($durableStateNow -and ($observedDurableStates -notcontains $durableStateNow)) { $observedDurableStates += $durableStateNow }
                }
            } catch { }
        }
        if (@('completed', 'failed', 'rolled_back') -contains $jobStateNow) { break }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    $state = ''
    if ($null -ne $job) { $state = [string](Get-PropertyValue $job 'state' '') }
    if (@('completed', 'failed', 'rolled_back') -notcontains $state) {
        throw ('Timed out waiting for failed-update recovery job ' + $jobId + ' terminal state (last=' + $state + ', observed job states=' + ($observedJobStates -join ',') + ', observed durable states=' + ($observedDurableStates -join ',') + ')')
    }
    [void](Save-SanitizedText -Name 'logs\server-failed-update-job.json' -Text ($job | ConvertTo-Json -Depth 12))
    $jobDetail = [string](Get-PropertyValue $job 'detail' '')
    Assert-True (@('rolled_back', 'failed') -contains $state) ('failed-update recovery job ended in rolled_back or failed (got ' + $state + ', detail=' + $jobDetail + ')')
    Assert-True ($observedDurableStates -contains 'rolling_back') ('helper durable state proves rollback was executed for failed update (observed durable states: ' + ($observedDurableStates -join ',') + ')')
    $installAttempted = $false
    foreach ($st in @('verifying', 'installing', 'restarting')) {
        if ($observedDurableStates -contains $st) { $installAttempted = $true }
    }
    Assert-True $installAttempted ('helper durable state proves target version was actually staged/installed/restarted before rollback, not rejected pre-install (observed durable states: ' + ($observedDurableStates -join ',') + ')')
    Assert-True (Test-Path -LiteralPath $stateFilePath -PathType Leaf) 'helper durable update-state.json persisted after failed update recovery'
    $durableFinal = $null
    try { $durableFinal = [System.IO.File]::ReadAllText($stateFilePath) | ConvertFrom-Json } catch { }
    Assert-True ($null -ne $durableFinal) 'helper durable update-state.json is parseable JSON'
    Assert-Equal ([string](Get-PropertyValue $durableFinal 'requestId' '')) $jobId 'durable update state requestId matches server job'
    Assert-Equal ([string](Get-PropertyValue $durableFinal 'version' '')) $failedVersion 'durable update state proves failed target version was attempted'
    Assert-Equal ([string](Get-PropertyValue $durableFinal 'previousVersion' '')) $baselineVersion 'durable update state records baseline previousVersion'
    Assert-True ([bool](Get-PropertyValue $durableFinal 'rollbackAttempted' $false)) 'durable update state rolled back failed update (rollbackAttempted=true)'
    $durableFinalState = [string](Get-PropertyValue $durableFinal 'state' '')
    Assert-True (@('rolled_back', 'failed') -contains $durableFinalState) ('durable update state final state is rolled_back/failed after attempted rollback (got ' + $durableFinalState + ')')
    if ($durableFinalState -eq 'failed') {
        $durableDetailText = [string](Get-PropertyValue $durableFinal 'detail' '')
        Assert-Match ($jobDetail + ' ' + $durableDetailText) '(?i)(rollback|restor)' 'failed durable state reports rollback/recovery semantics'
    }
    [void](Save-SanitizedText -Name 'logs\server-failed-update-durable-state.json' -Text ($durableFinal | ConvertTo-Json -Depth 12))
    [void](Save-SanitizedText -Name 'logs\server-failed-update-observed-states.txt' -Text ('jobStates=' + ($observedJobStates -join ',') + "`ndurableStates=" + ($observedDurableStates -join ',') + "`n"))
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    Assert-Equal (Get-FileSha256Hex $installedBinary) $baselineSha 'failed update automatically restored verified baseline binary'
    $verRestored = Invoke-ProcessCapture -FilePath $installedBinary -ArgumentList @('--version') -TimeoutSeconds 20
    Assert-Match $verRestored.StdOut ([regex]::Escape($baselineVersion)) 'restored binary reports baseline version'
    $identityAfter = Get-ConfigIdentity $ctx.ConfigPath
    Assert-Equal $identityAfter.MachineId $identityBefore.MachineId 'machineId preserved across failed update auto-recovery'
    Assert-Equal $identityAfter.CredentialSha256 $identityBefore.CredentialSha256 'credential preserved across failed update auto-recovery'
    Assert-False $identityAfter.HasEnrollmentToken 'no enrollment token stored after failed update recovery'
    Assert-ProtectedAcl -Path $ctx.ConfigPath -RequireInheritanceDisabled -Label 'agent config after failed update recovery'
    $stablePid = Get-ServiceProcessId -ServiceName 'RackonteAgent'
    $ctx.ProcessId = $stablePid
    $ctx.StartedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    Start-Sleep -Seconds 3
    $null = Wait-ServiceRunning -Name 'RackonteAgent'
    $null = Wait-ServiceRunning -Name 'RackonteAgentUpdater'
    Assert-Equal ([int](Get-ServiceProcessId -ServiceName 'RackonteAgent')) $stablePid 'agent service stayed stable after automatic rollback (no rollback loop)'
    $null = Wait-MachineOnline -Context $ctx
    $null = Wait-FreshTelemetry -Context $ctx
    $detailAfter = Wait-MachineOnline -Context $ctx
    Assert-Equal ([string](Get-PropertyValue $detailAfter 'agentVersion' '')) $baselineVersion 'server observed restored baseline version after failed update'
    Assert-ServiceRegistration -Context $ctx | Out-Null
    $script:ServiceCtx = $ctx
    return ('server-authorized update to failing release ' + $failedVersion + ' attempted install/restart (durable states ' + ($observedDurableStates -join ',') + ') then ended in state ' + $state + ' with verified auto-rollback to ' + $baselineVersion + ' (binary hash restored, service stable without rollback loop, identity preserved, fresh telemetry verified; detail=' + $jobDetail + ')')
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

function Get-NetworkTotals {
    $rx = [int64]0
    $tx = [int64]0
    try {
        foreach ($nic in @(Get-NetAdapterStatistics -ErrorAction Stop)) {
            $rx += [int64]$nic.ReceivedBytes
            $tx += [int64]$nic.SentBytes
        }
    } catch { }
    return [pscustomobject]@{ RxBytes = $rx; TxBytes = $tx; TotalBytes = ($rx + $tx) }
}

function Get-MetricStats {
    param($Values, [int]$Digits = 2, $StartValue = $null, $EndValue = $null)
    $arr = @()
    foreach ($v in @($Values)) {
        if ($null -ne $v) { $arr += [double]$v }
    }
    if ($arr.Count -eq 0) {
        return [ordered]@{
            count       = 0
            min         = $null
            avg         = $null
            median      = $null
            p95         = $null
            max         = $null
            start       = $StartValue
            end         = $EndValue
            p95Method   = 'nearest-rank'
        }
    }
    $sorted = @($arr | Sort-Object)
    $sum = 0.0
    foreach ($x in $arr) { $sum += $x }
    $mid = [int][Math]::Floor($sorted.Count / 2)
    $median = 0.0
    if (($sorted.Count % 2) -eq 1) { $median = [double]$sorted[$mid] }
    else { $median = ([double]$sorted[$mid - 1] + [double]$sorted[$mid]) / 2.0 }
    $rank = [int][Math]::Ceiling(0.95 * $sorted.Count)
    $idx = $rank - 1
    if ($idx -lt 0) { $idx = 0 }
    if ($idx -ge $sorted.Count) { $idx = $sorted.Count - 1 }
    return [ordered]@{
        count     = $arr.Count
        min       = [Math]::Round([double]$sorted[0], $Digits)
        avg       = [Math]::Round($sum / $arr.Count, $Digits)
        median    = [Math]::Round($median, $Digits)
        p95       = [Math]::Round([double]$sorted[$idx], $Digits)
        max       = [Math]::Round([double]$sorted[$sorted.Count - 1], $Digits)
        start     = $StartValue
        end       = $EndValue
        p95Method = 'nearest-rank'
    }
}

function Get-UpdaterProcessMetrics {
    $helperPid = Get-ServiceProcessId -ServiceName 'RackonteAgentUpdater'
    if ($helperPid -le 0) { return $null }
    $proc = Get-Process -Id $helperPid -ErrorAction SilentlyContinue
    if ($null -eq $proc) { return $null }
    return [pscustomobject]@{
        Pid          = $helperPid
        CpuTotalSec  = [double]$proc.CPU
        WorkingSetMB = [Math]::Round($proc.WorkingSet64 / 1MB, 2)
        PrivateMB    = [Math]::Round($proc.PrivateMemorySize64 / 1MB, 2)
        Handles      = [int]$proc.HandleCount
        Threads      = [int]$proc.Threads.Count
    }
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
    $network = Get-NetworkTotals
    $updater = $null
    if ($Context.Mode -eq 'service') { $updater = Get-UpdaterProcessMetrics }
    $updaterPid = 0
    $updaterCpu = [double]0
    $updaterWs = [double]0
    $updaterPrivate = [double]0
    $updaterHandles = 0
    $updaterThreads = 0
    if ($null -ne $updater) {
        $updaterPid = [int]$updater.Pid
        $updaterCpu = [double]$updater.CpuTotalSec
        $updaterWs = [double]$updater.WorkingSetMB
        $updaterPrivate = [double]$updater.PrivateMB
        $updaterHandles = [int]$updater.Handles
        $updaterThreads = [int]$updater.Threads
    }
    return [pscustomobject]@{
        Timestamp        = (Get-Date).ToString('o')
        Pid              = $agentPid
        CpuTotalSec      = [double]$proc.CPU
        WorkingSetMB     = [Math]::Round($proc.WorkingSet64 / 1MB, 2)
        PrivateMB        = [Math]::Round($proc.PrivateMemorySize64 / 1MB, 2)
        Handles          = [int]$proc.HandleCount
        Threads          = [int]$proc.Threads.Count
        LogBytes         = [int64]$logStats.Bytes
        LogFiles         = [int]$logStats.FileCount
        NetBytes         = [int64]$network.TotalBytes
        NetRxBytes       = [int64]$network.RxBytes
        NetTxBytes       = [int64]$network.TxBytes
        ChildCount       = [int]$childNames.Count
        ChildNames       = ($childNames -join ',')
        UpdaterPid       = $updaterPid
        UpdaterCpuTotalSec = $updaterCpu
        UpdaterWorkingSetMB = $updaterWs
        UpdaterPrivateMB = $updaterPrivate
        UpdaterHandles   = $updaterHandles
        UpdaterThreads   = $updaterThreads
    }
}

function Get-ActiveLogReconnectInfo {
    param($Context, [int64]$ActiveLogOffsetStart)
    $text = ''
    $rotated = $false
    if ($Context.Mode -eq 'foreground') {
        foreach ($p in @($Context.StdoutPath, $Context.StderrPath)) {
            if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) {
                try {
                    $fs = [System.IO.File]::Open($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                    try {
                        $reader = New-Object System.IO.StreamReader($fs)
                        $text += $reader.ReadToEnd() + "`n"
                    } finally { $fs.Dispose() }
                } catch { }
            }
        }
    } else {
        $logPath = Join-Path (Join-Path $script:ProductDataDir 'logs') 'agent.log'
        if (Test-Path -LiteralPath $logPath -PathType Leaf) {
            try {
                $fs = [System.IO.File]::Open($logPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                try {
                    if ($fs.Length -lt $ActiveLogOffsetStart) {
                        $rotated = $true
                        [void]$fs.Seek(0, [System.IO.SeekOrigin]::Begin)
                    } elseif ($ActiveLogOffsetStart -gt 0) {
                        [void]$fs.Seek($ActiveLogOffsetStart, [System.IO.SeekOrigin]::Begin)
                    }
                    $reader = New-Object System.IO.StreamReader($fs)
                    $text = $reader.ReadToEnd()
                } finally { $fs.Dispose() }
            } catch { }
        }
    }
    $count = 0
    $samples = @()
    foreach ($line in ($text -split "`r?`n")) {
        if ($line -match '"(message|msg)"\s*:\s*"(reconnect scheduled|websocket connection failed|connection closed[^"]*)"') {
            $count++
            if ($samples.Count -lt 5) { $samples += $line }
        }
    }
    return [pscustomobject]@{ Count = $count; Rotated = $rotated; Samples = $samples }
}

function Get-SoakCollectorSnapshot {
    param([string]$MachineId)
    $map = @{}
    try {
        $cfg = Get-DevMachineConfiguration -MachineId $MachineId
        $reported = Get-PropertyValue $cfg 'reported' $null
        foreach ($c in @(Get-PropertyValue $reported 'collectors' @())) {
            $key = [string](Get-PropertyValue $c 'key' '')
            if (-not $key) { continue }
            $map[$key] = [pscustomobject]@{
                Key           = $key
                Supported     = [bool](Get-PropertyValue $c 'supported' $true)
                Available     = [bool](Get-PropertyValue $c 'available' $false)
                Reason        = [string](Get-PropertyValue $c 'reason' '')
                LastSuccessAt = [int64](Get-PropertyValue $c 'lastSuccessAt' 0)
                LastErrorAt   = [int64](Get-PropertyValue $c 'lastErrorAt' 0)
            }
        }
    } catch { }
    return $map
}

function Get-SoakLiveState {
    param([string]$MachineId, [int64]$NowMs)
    $result = [ordered]@{
        ApiOk               = $false
        Status              = ''
        SessionId           = ''
        TelemetryReceivedAt = [int64]0
        TelemetryObservedAt = [int64]0
        TelemetryFreshMs    = [int64]-1
        SnapshotObservedAt  = [int64]0
        FilesystemsObservedAt = [int64]0
        DisksObservedAt     = [int64]0
        DiskSampleCount     = 0
        NetworkObservedAt   = [int64]0
        ProcessesObservedAt = [int64]0
        ProcessCount        = 0
        Collectors          = @{}
        Error               = ''
    }
    try {
        $detail = Get-DevMachineDetail -MachineId $MachineId -AllowMissing
        if ($null -eq $detail) {
            $result.Error = 'machine-not-found'
            return [pscustomobject]$result
        }
        $result.ApiOk = $true
        $result.Status = [string](Get-PropertyValue $detail 'status' '')
        $result.SessionId = [string](Get-PropertyValue $detail 'sessionId' '')
    } catch {
        $result.Error = (Protect-Text $_.Exception.Message)
        return [pscustomobject]$result
    }
    try {
        $latest = Get-DevLatestSnapshot -MachineId $MachineId
        $snap = Get-PropertyValue $latest 'snapshot' $null
        if ($null -ne $snap) {
            $result.TelemetryReceivedAt = [int64](Get-PropertyValue $snap 'receivedAt' 0)
            $result.TelemetryObservedAt = [int64](Get-PropertyValue $snap 'observedAt' 0)
            $result.SnapshotObservedAt = [int64](Get-PropertyValue $snap 'observedAt' 0)
            if ($result.TelemetryReceivedAt -gt 0) {
                $result.TelemetryFreshMs = $NowMs - $result.TelemetryReceivedAt
            }
        }
        $maxFs = [int64]0
        foreach ($fs in @(Get-PropertyValue $latest 'filesystems' @())) {
            $o = [int64](Get-PropertyValue $fs 'observedAt' 0)
            if ($o -gt $maxFs) { $maxFs = $o }
        }
        $result.FilesystemsObservedAt = $maxFs
        $maxDisk = [int64]0
        $disks = @(Get-PropertyValue $latest 'disks' @())
        $result.DiskSampleCount = $disks.Count
        foreach ($d in $disks) {
            $o = [int64](Get-PropertyValue $d 'observedAt' 0)
            if ($o -gt $maxDisk) { $maxDisk = $o }
        }
        $result.DisksObservedAt = $maxDisk
        $maxNet = [int64]0
        foreach ($n in @(Get-PropertyValue $latest 'network' @())) {
            $o = [int64](Get-PropertyValue $n 'observedAt' 0)
            if ($o -gt $maxNet) { $maxNet = $o }
        }
        $result.NetworkObservedAt = $maxNet
    } catch {
        $result.Error = 'latest-failed'
    }
    try {
        $procRes = Invoke-DevApi -Method Get -Path ('/api/v1/machines/' + [System.Uri]::EscapeDataString($MachineId) + '/processes') -AllowFailure -TimeoutSeconds 20
        if ($procRes.Success -and $null -ne $procRes.Body) {
            $procSnap = Get-PropertyValue $procRes.Body 'snapshot' $null
            if ($null -ne $procSnap) {
                $result.ProcessesObservedAt = [int64](Get-PropertyValue $procSnap 'observedAt' 0)
                $result.ProcessCount = [int](Get-PropertyValue $procSnap 'totalProcessCount' 0)
            }
        }
    } catch { }
    try { $result.Collectors = Get-SoakCollectorSnapshot -MachineId $MachineId } catch { }
    return [pscustomobject]$result
}

function Invoke-SoakLiveCheck {
    param([string]$MachineId, [hashtable]$State, [int]$TelemetryMaxAgeMs = 60000)
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $live = Get-SoakLiveState -MachineId $MachineId -NowMs $nowMs
    $State.ApiChecks = [int]$State.ApiChecks + 1
    if (-not $live.ApiOk -or $live.Status -ne 'online') {
        $State.ApiFailures = [int]$State.ApiFailures + 1
    }
    if ($live.SessionId) {
        if ($State.SessionId -and $live.SessionId -ne [string]$State.SessionId) {
            $State.WsSessionChanges = [int]$State.WsSessionChanges + 1
        }
        $State.SessionId = $live.SessionId
    }
    $State.TelemetryChecks = [int]$State.TelemetryChecks + 1
    if ($live.TelemetryReceivedAt -le 0) {
        $State.TelemetryFailures = [int]$State.TelemetryFailures + 1
        $State.TelemetryStaleFailures = [int]$State.TelemetryStaleFailures + 1
    } else {
        if ([int64]$State.TelemetryReceivedAtStart -eq 0) {
            $State.TelemetryReceivedAtStart = $live.TelemetryReceivedAt
        }
        if ($live.TelemetryFreshMs -gt $TelemetryMaxAgeMs -or $live.TelemetryFreshMs -lt -30000) {
            $State.TelemetryStaleFailures = [int]$State.TelemetryStaleFailures + 1
            $State.TelemetryFailures = [int]$State.TelemetryFailures + 1
        }
        if ([int64]$State.LastTelemetryReceivedAt -gt 0) {
            $elapsedMs = $nowMs - [int64]$State.LastTelemetryCheckAtMs
            if ($elapsedMs -ge 15000 -and $live.TelemetryReceivedAt -le [int64]$State.LastTelemetryReceivedAt) {
                $State.TelemetryAdvanceFailures = [int]$State.TelemetryAdvanceFailures + 1
                $State.TelemetryFailures = [int]$State.TelemetryFailures + 1
            }
        }
        if ($live.TelemetryReceivedAt -gt [int64]$State.LastTelemetryReceivedAt) {
            $State.LastTelemetryReceivedAt = $live.TelemetryReceivedAt
        }
        $State.LastTelemetryCheckAtMs = $nowMs
        $State.TelemetryReceivedAtEnd = $live.TelemetryReceivedAt
        $State.TelemetryFreshMsEnd = $live.TelemetryFreshMs
    }
    if ($live.Collectors.Count -eq 0) {
        $State.CollectorSnapshotFailures = [int]$State.CollectorSnapshotFailures + 1
    } else {
        foreach ($k in $live.Collectors.Keys) {
            if (-not $State.CollectorSeen.ContainsKey($k)) {
                $State.CollectorSeen[$k] = $true
                $State.CollectorUpdates[$k] = 0
                $State.CollectorAvailChanges[$k] = 0
            }
            $cur = $live.Collectors[$k]
            if ($State.CollectorPrev.ContainsKey($k)) {
                $prevC = $State.CollectorPrev[$k]
                if ($cur.LastSuccessAt -gt $prevC.LastSuccessAt) {
                    $State.CollectorUpdates[$k] = [int]$State.CollectorUpdates[$k] + 1
                }
                if ($cur.Available -ne $prevC.Available) {
                    $State.CollectorAvailChanges[$k] = [int]$State.CollectorAvailChanges[$k] + 1
                }
            }
            $State.CollectorPrev[$k] = $cur
        }
    }
    $markers = @{
        cpu        = [int64]$live.SnapshotObservedAt
        memory     = [int64]$live.SnapshotObservedAt
        network    = [int64]$(if ([int64]$live.NetworkObservedAt -gt 0) { $live.NetworkObservedAt } else { $live.SnapshotObservedAt })
        filesystem = [int64]$live.FilesystemsObservedAt
        diskio     = [int64]$live.DisksObservedAt
        processes  = [int64]$live.ProcessesObservedAt
    }
    foreach ($mk in $markers.Keys) {
        $mv = [int64]$markers[$mk]
        if ($mv -le 0) { continue }
        if (-not $State.DataMarkerStart.ContainsKey($mk) -or [int64]$State.DataMarkerStart[$mk] -eq 0) {
            $State.DataMarkerStart[$mk] = $mv
        }
        $State.DataMarkerEnd[$mk] = $mv
        if ($mv -gt [int64]$State.DataMarkerMax[$mk]) { $State.DataMarkerMax[$mk] = $mv }
    }
    return $live
}

function Invoke-SoakScenario {
    if ($SoakSeconds -le 0) { Throw-Skip 'Soak skipped (pass -SoakSeconds 1800 or another positive duration)' }
    if ($SoakSeconds -lt 1800 -and -not $AllowShortSoak) {
        throw ('Soak duration ' + [string]$SoakSeconds + 's is below the mandatory 1800s requirement; refusing to pass a short soak. Pass -AllowShortSoak only for an explicitly diagnostic non-final run.')
    }
    if (-not $script:ApiSessionAvailable) {
        throw 'Soak requires a real authenticated development server admin API session (-UseDevEnrollmentApi with admin credentials) so API, telemetry freshness, collector and WebSocket checks are genuine and never vacuously pass.'
    }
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
    $startedAtIso = $startTime.ToString('o')
    $samples = New-Object System.Collections.ArrayList
    $baseline = Get-AgentProcessMetrics -Context $ctx
    if ($null -eq $baseline) { throw 'Unable to sample agent process at soak start' }
    $initialPid = $baseline.Pid
    $initialUpdaterPid = [int]$baseline.UpdaterPid
    [void]$samples.Add($baseline)
    $endTime = $startTime.AddSeconds($SoakSeconds)
    $restartsDetected = 0
    $updaterRestarts = 0
    $lastApiCheck = Get-Date

    $updaterPresentStart = $false
    $updaterStatusStart = ''
    $updaterStatusEnd = ''
    $updaterAccount = ''
    if ($ctx.Mode -eq 'service') {
        $helperSvcStart = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
        if ($null -ne $helperSvcStart) {
            $updaterPresentStart = $true
            $updaterStatusStart = [string]$helperSvcStart.Status
        }
        try {
            $helperCim = Get-CimInstance Win32_Service -Filter "Name='RackonteAgentUpdater'" -ErrorAction Stop
            if ($null -ne $helperCim) { $updaterAccount = [string]$helperCim.StartName }
        } catch { }
    }

    $soakState = @{
        ApiChecks                = 0
        ApiFailures              = 0
        SessionId                = ''
        WsSessionChanges         = 0
        TelemetryChecks          = 0
        TelemetryFailures        = 0
        TelemetryStaleFailures   = 0
        TelemetryAdvanceFailures = 0
        TelemetryReceivedAtStart = [int64]0
        TelemetryReceivedAtEnd   = [int64]0
        TelemetryFreshMsEnd      = [int64]-1
        LastTelemetryReceivedAt  = [int64]0
        LastTelemetryCheckAtMs   = [int64]0
        CollectorSnapshotFailures = 0
        CollectorSeen            = @{}
        CollectorPrev            = @{}
        CollectorUpdates         = @{}
        CollectorAvailChanges    = @{}
        DataMarkerStart          = @{}
        DataMarkerEnd            = @{}
        DataMarkerMax            = @{}
    }
    $startLive = Invoke-SoakLiveCheck -MachineId $ctx.MachineId -State $soakState
    $startCollectors = $startLive.Collectors
    foreach ($k in $startCollectors.Keys) {
        $soakState.CollectorSeen[$k] = $true
        $soakState.CollectorPrev[$k] = $startCollectors[$k]
        $soakState.CollectorUpdates[$k] = 0
        $soakState.CollectorAvailChanges[$k] = 0
    }
    if ($startLive.SessionId) { $soakState.SessionId = $startLive.SessionId }

    $activeLogOffsetStart = [int64]0
    if ($ctx.Mode -eq 'service') {
        $activeLogPath = Join-Path (Join-Path $script:ProductDataDir 'logs') 'agent.log'
        if (Test-Path -LiteralPath $activeLogPath -PathType Leaf) {
            try { $activeLogOffsetStart = [int64](Get-Item -LiteralPath $activeLogPath).Length } catch { }
        }
    }
    $maxChildrenObserved = [int]$baseline.ChildCount
    $childNamesObserved = New-Object System.Collections.ArrayList
    if ($baseline.ChildNames) {
        foreach ($n in ($baseline.ChildNames -split ',')) {
            if ($n -and -not $childNamesObserved.Contains($n)) { [void]$childNamesObserved.Add($n) }
        }
    }

    Write-HarnessLog 'INFO' ('Starting soak for ' + [string]$SoakSeconds + 's on ' + $ctx.Mode + ' agent pid=' + [string]$initialPid + ' interval=' + [string]$intervalSeconds + 's apiCheck=30s initialStatus=' + $startLive.Status + ' telemetryReceivedAt=' + [string]$startLive.TelemetryReceivedAt + ' collectors=' + [string]$startCollectors.Count)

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
        if ($ctx.Mode -eq 'service' -and $initialUpdaterPid -gt 0 -and [int]$sample.UpdaterPid -gt 0 -and [int]$sample.UpdaterPid -ne $initialUpdaterPid) {
            $updaterRestarts++
            $initialUpdaterPid = [int]$sample.UpdaterPid
        }
        [void]$samples.Add($sample)
        if ([int]$sample.ChildCount -gt $maxChildrenObserved) { $maxChildrenObserved = [int]$sample.ChildCount }
        if ($sample.ChildNames) {
            foreach ($n in ($sample.ChildNames -split ',')) {
                if ($n -and -not $childNamesObserved.Contains($n)) { [void]$childNamesObserved.Add($n) }
            }
        }
        if (((Get-Date) - $lastApiCheck).TotalSeconds -ge 30) {
            $lastApiCheck = Get-Date
            $null = Invoke-SoakLiveCheck -MachineId $ctx.MachineId -State $soakState
        }
    }
    $endLive = Invoke-SoakLiveCheck -MachineId $ctx.MachineId -State $soakState
    $endCollectors = $endLive.Collectors
    $finishedAt = Get-Date
    $apiChecks = [int]$soakState.ApiChecks
    $apiFailures = [int]$soakState.ApiFailures
    $telemetryChecks = [int]$soakState.TelemetryChecks
    $telemetryFailures = [int]$soakState.TelemetryFailures
    $wsSessionChanges = [int]$soakState.WsSessionChanges
    $collectorSeen = $soakState.CollectorSeen
    $collectorUpdates = $soakState.CollectorUpdates
    $collectorAvailChanges = $soakState.CollectorAvailChanges
    $final = $samples[$samples.Count - 1]
    $durationSeconds = [Math]::Round(($finishedAt - $startTime).TotalSeconds, 1)
    $cores = [Environment]::ProcessorCount
    if ($cores -lt 1) { $cores = 1 }

    $cpuPctByIndex = @()
    $updaterCpuPctByIndex = @()
    for ($i = 0; $i -lt $samples.Count; $i++) {
        if ($i -eq 0) {
            $cpuPctByIndex += $null
            $updaterCpuPctByIndex += $null
            continue
        }
        $s0 = $samples[$i - 1]
        $s1 = $samples[$i]
        $t0 = [DateTime]::Parse($s0.Timestamp)
        $t1 = [DateTime]::Parse($s1.Timestamp)
        $dt = ($t1 - $t0).TotalSeconds
        if ($dt -le 0) {
            $cpuPctByIndex += $null
        } else {
            $pct = [Math]::Round(((([double]$s1.CpuTotalSec - [double]$s0.CpuTotalSec) / $dt) / $cores) * 100, 3)
            if ($pct -lt 0) { $pct = 0 }
            $cpuPctByIndex += $pct
        }
        if ($dt -gt 0 -and [int]$s0.UpdaterPid -gt 0 -and [int]$s1.UpdaterPid -gt 0 -and [int]$s0.UpdaterPid -eq [int]$s1.UpdaterPid) {
            $upct = [Math]::Round(((([double]$s1.UpdaterCpuTotalSec - [double]$s0.UpdaterCpuTotalSec) / $dt) / $cores) * 100, 3)
            if ($upct -lt 0) { $upct = 0 }
            $updaterCpuPctByIndex += $upct
        } else {
            $updaterCpuPctByIndex += $null
        }
    }

    $cpuPctValues = @($cpuPctByIndex | Where-Object { $null -ne $_ })
    $cpuStats = Get-MetricStats -Values $cpuPctValues -Digits 3
    $wsStats = Get-MetricStats -Values @($samples | ForEach-Object { [double]$_.WorkingSetMB }) -Digits 2 -StartValue $baseline.WorkingSetMB -EndValue $final.WorkingSetMB
    $privateStats = Get-MetricStats -Values @($samples | ForEach-Object { [double]$_.PrivateMB }) -Digits 2 -StartValue $baseline.PrivateMB -EndValue $final.PrivateMB
    $handleStats = Get-MetricStats -Values @($samples | ForEach-Object { [double]$_.Handles }) -Digits 0 -StartValue $baseline.Handles -EndValue $final.Handles
    $threadStats = Get-MetricStats -Values @($samples | ForEach-Object { [double]$_.Threads }) -Digits 0 -StartValue $baseline.Threads -EndValue $final.Threads

    $updaterWsStats = Get-MetricStats -Values @($samples | Where-Object { [int]$_.UpdaterPid -gt 0 } | ForEach-Object { [double]$_.UpdaterWorkingSetMB }) -Digits 2 -StartValue $baseline.UpdaterWorkingSetMB -EndValue $final.UpdaterWorkingSetMB
    $updaterPrivateStats = Get-MetricStats -Values @($samples | Where-Object { [int]$_.UpdaterPid -gt 0 } | ForEach-Object { [double]$_.UpdaterPrivateMB }) -Digits 2 -StartValue $baseline.UpdaterPrivateMB -EndValue $final.UpdaterPrivateMB
    $updaterHandleStats = Get-MetricStats -Values @($samples | Where-Object { [int]$_.UpdaterPid -gt 0 } | ForEach-Object { [double]$_.UpdaterHandles }) -Digits 0 -StartValue $baseline.UpdaterHandles -EndValue $final.UpdaterHandles
    $updaterThreadStats = Get-MetricStats -Values @($samples | Where-Object { [int]$_.UpdaterPid -gt 0 } | ForEach-Object { [double]$_.UpdaterThreads }) -Digits 0 -StartValue $baseline.UpdaterThreads -EndValue $final.UpdaterThreads
    $updaterCpuStats = Get-MetricStats -Values @($updaterCpuPctByIndex | Where-Object { $null -ne $_ }) -Digits 3

    $logGrowth = [int64]$final.LogBytes - [int64]$baseline.LogBytes
    $netRxDelta = [int64]$final.NetRxBytes - [int64]$baseline.NetRxBytes
    $netTxDelta = [int64]$final.NetTxBytes - [int64]$baseline.NetTxBytes
    $netGrowth = [int64]$final.NetBytes - [int64]$baseline.NetBytes
    $finalChildren = @()
    try {
        $finalChildren = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + [string]$initialPid) -ErrorAction SilentlyContinue)
    } catch { }
    $finalChildNames = @($finalChildren | ForEach-Object { [string]$_.Name })

    if ($ctx.Mode -eq 'service') {
        $helperSvcEnd = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
        if ($null -ne $helperSvcEnd) { $updaterStatusEnd = [string]$helperSvcEnd.Status }
    }

    $collectorItems = @()
    $coreCollectorKeys = @('cpu', 'memory', 'network', 'filesystem', 'processes')
    $coreNotAdvanced = @()
    $coreMissing = @()
    $advancedCore = @()
    $coreReportedAdvanced = @()
    if ($script:ApiSessionAvailable) {
        $endCollectors = Get-SoakCollectorSnapshot -MachineId $ctx.MachineId
    }
    foreach ($key in @($collectorSeen.Keys | Sort-Object)) {
        $startC = $null
        if ($startCollectors.ContainsKey($key)) { $startC = $startCollectors[$key] }
        $endC = $null
        if ($endCollectors.ContainsKey($key)) { $endC = $endCollectors[$key] }
        $startLast = [int64]0
        $endLast = [int64]0
        $supportedFlag = $true
        $availableFlag = $false
        $reasonText = ''
        if ($null -ne $startC) {
            $startLast = [int64]$startC.LastSuccessAt
            $supportedFlag = [bool]$startC.Supported
        }
        if ($null -ne $endC) {
            $endLast = [int64]$endC.LastSuccessAt
            $supportedFlag = [bool]$endC.Supported
            $availableFlag = [bool]$endC.Available
            $reasonText = [string]$endC.Reason
        } elseif ($null -ne $startC) {
            $availableFlag = [bool]$startC.Available
            $reasonText = [string]$startC.Reason
        }
        $reportedAdvanced = ($endLast -gt $startLast)
        $dataStart = [int64]0
        $dataEnd = [int64]0
        if ($soakState.DataMarkerStart.ContainsKey($key)) { $dataStart = [int64]$soakState.DataMarkerStart[$key] }
        if ($soakState.DataMarkerEnd.ContainsKey($key)) { $dataEnd = [int64]$soakState.DataMarkerEnd[$key] }
        $dataAdvanced = ($dataStart -gt 0 -and $dataEnd -gt $dataStart)
        $collectorItems += [ordered]@{
            key                    = [string]$key
            supported              = $supportedFlag
            available              = $availableFlag
            reason                 = $reasonText
            startLastSuccessAt     = $startLast
            endLastSuccessAt       = $endLast
            reportedAdvanced       = $reportedAdvanced
            dataObservedAtStart    = $dataStart
            dataObservedAtEnd      = $dataEnd
            dataAdvanced           = $dataAdvanced
            advanced               = ($reportedAdvanced -or $dataAdvanced)
            observedSuccessUpdates = [int]$collectorUpdates[$key]
            availabilityChanges    = [int]$collectorAvailChanges[$key]
        }
        if ($coreCollectorKeys -contains $key) {
            if ($reportedAdvanced) { $coreReportedAdvanced += [string]$key }
            if ($dataAdvanced) { $advancedCore += [string]$key }
            else {
                $coreNotAdvanced += ([string]$key + ' (reported lastSuccessAt ' + [string]$startLast + ' -> ' + [string]$endLast + '; data observedAt ' + [string]$dataStart + ' -> ' + [string]$dataEnd + ')')
            }
        }
    }
    foreach ($key in $coreCollectorKeys) {
        if (-not $collectorSeen.ContainsKey($key)) { $coreMissing += [string]$key }
    }

    $wsReconnectLog = Get-ActiveLogReconnectInfo -Context $ctx -ActiveLogOffsetStart $activeLogOffsetStart
    $wsReconnectTotal = $wsSessionChanges + $wsReconnectLog.Count
    $logHardCapBytes = [int64]25165824
    $logFilesMaxAllowed = 5
    $collectorSnapshotFailures = [int]$soakState.CollectorSnapshotFailures
    $telemetryReceivedAtStart = [int64]$soakState.TelemetryReceivedAtStart
    $telemetryReceivedAtEnd = [int64]$soakState.TelemetryReceivedAtEnd
    $telemetryFreshMsEnd = [int64]$soakState.TelemetryFreshMsEnd
    $telemetryStaleFailures = [int]$soakState.TelemetryStaleFailures
    $telemetryAdvanceFailures = [int]$soakState.TelemetryAdvanceFailures

    $report = [ordered]@{
        mode                  = $ctx.Mode
        machineId             = $ctx.MachineId
        pid                   = $initialPid
        requestedSeconds      = $SoakSeconds
        actualSeconds         = $durationSeconds
        sampleIntervalSeconds = $intervalSeconds
        sampleCount           = $samples.Count
        startedAt             = $startedAtIso
        finishedAt            = $finishedAt.ToString('o')
        cpuPercent            = $cpuStats
        workingSetMB          = $wsStats
        privateMB             = $privateStats
        handles               = $handleStats
        threads               = $threadStats
        cpuPercentAvg         = $cpuStats.avg
        cpuPercentMax         = $cpuStats.max
        workingSetMBStart     = $baseline.WorkingSetMB
        workingSetMBAvg       = $wsStats.avg
        workingSetMBPeak      = $wsStats.max
        workingSetMBEnd       = $final.WorkingSetMB
        privateMBEnd          = $final.PrivateMB
        handlesStart          = $baseline.Handles
        handlesPeak           = [int]$handleStats.max
        handlesEnd            = $final.Handles
        threadsStart          = $baseline.Threads
        threadsPeak           = [int]$threadStats.max
        threadsEnd            = $final.Threads
        logBytesStart         = $baseline.LogBytes
        logBytesEnd           = $final.LogBytes
        logBytesGrowth        = $logGrowth
        logFilesEnd           = $final.LogFiles
        maxLogBytesAllowed    = $logHardCapBytes
        logFilesMaxAllowed    = $logFilesMaxAllowed
        network               = [ordered]@{
            rxBytesStart    = $baseline.NetRxBytes
            rxBytesEnd      = $final.NetRxBytes
            rxBytesDelta    = $netRxDelta
            txBytesStart    = $baseline.NetTxBytes
            txBytesEnd      = $final.NetTxBytes
            txBytesDelta    = $netTxDelta
            totalBytesDelta = $netGrowth
        }
        networkBytesDelta     = $netGrowth
        apiChecks             = $apiChecks
        apiFailures           = $apiFailures
        telemetryChecks       = $telemetryChecks
        telemetryFailures     = $telemetryFailures
        telemetry             = [ordered]@{
            receivedAtStart      = $telemetryReceivedAtStart
            receivedAtEnd        = $telemetryReceivedAtEnd
            freshMsEnd           = $telemetryFreshMsEnd
            maxFreshMsAllowed    = 60000
            staleFailures        = $telemetryStaleFailures
            advanceFailures      = $telemetryAdvanceFailures
            note                 = 'Harness requires telemetry receivedAt to be fresh (<=60 s) at every check and to advance during the soak; end receivedAt must strictly exceed start receivedAt.'
        }
        collectorSnapshotFailures = $collectorSnapshotFailures
        wsReconnects          = [ordered]@{
            sessionChanges    = $wsSessionChanges
            reconnectLogLines = $wsReconnectLog.Count
            total             = $wsReconnectTotal
            logRotated        = $wsReconnectLog.Rotated
            sampleLines       = @($wsReconnectLog.Samples)
            note              = 'WS reconnects counted from server sessionId changes observed during 30s API checks plus agent reconnect/websocket-failure log lines written during the soak window.'
        }
        restartsDetected      = $restartsDetected
        updaterRestarts       = $updaterRestarts
        childProcesses        = [ordered]@{
            maxObserved   = $maxChildrenObserved
            observedNames = @($childNamesObserved)
            finalCount    = @($finalChildren).Count
            finalNames    = @($finalChildNames)
        }
        finalChildProcesses   = @($finalChildNames)
        updaterService        = [ordered]@{
            name           = 'RackonteAgentUpdater'
            account        = $updaterAccount
            presentAtStart = $updaterPresentStart
            statusStart    = $updaterStatusStart
            statusEnd      = $updaterStatusEnd
            initialPid     = $baseline.UpdaterPid
            finalPid       = $final.UpdaterPid
            restarts       = $updaterRestarts
            cpuPercent     = $updaterCpuStats
            workingSetMB   = $updaterWsStats
            privateMB      = $updaterPrivateStats
            handles        = $updaterHandleStats
            threads        = $updaterThreadStats
        }
        collectors            = [ordered]@{
            note         = 'Collector execution durations are not exposed by the agent protocol/DTO; the harness records both reported lastSuccessAt and per-collector data observedAt advancement (telemetry snapshot/filesystems/network/processes endpoints) plus availability changes observed during soak API checks.'
            coreKeys     = @($coreCollectorKeys)
            coreAdvanced = @($advancedCore)
            coreAdvancedCount = @($advancedCore).Count
            coreReportedLastSuccessAdvanced = @($coreReportedAdvanced)
            coreMissing  = @($coreMissing)
            items        = @($collectorItems)
        }
        goroutineNote         = 'Go goroutine count is not exposed by the agent CLI/protocol; OS process threads/handles are sampled instead.'
    }
    $script:CurrentSoak = $report

    $fmt = [System.Globalization.CultureInfo]::InvariantCulture
    $csvLines = @('timestamp,elapsedSeconds,pid,cpuTotalSec,cpuPercent,workingSetMB,privateMB,handles,threads,logBytes,logFiles,netRxBytes,netTxBytes,childCount,childNames,updaterPid,updaterCpuTotalSec,updaterWorkingSetMB,updaterPrivateMB,updaterHandles,updaterThreads')
    for ($i = 0; $i -lt $samples.Count; $i++) {
        $s = $samples[$i]
        $elapsed = [Math]::Round(([DateTime]::Parse($s.Timestamp) - $startTime).TotalSeconds, 3)
        $cpuCell = ''
        if ($null -ne $cpuPctByIndex[$i]) { $cpuCell = ([double]$cpuPctByIndex[$i]).ToString('0.###', $fmt) }
        $line = [string]::Format(
            $fmt,
            '{0},{1},{2},{3},{4},{5},{6},{7},{8},{9},{10},{11},{12},{13},"{14}",{15},{16},{17},{18},{19},{20}',
            $s.Timestamp, $elapsed, $s.Pid, ([double]$s.CpuTotalSec).ToString('0.000', $fmt), $cpuCell,
            ([double]$s.WorkingSetMB).ToString('0.00', $fmt), ([double]$s.PrivateMB).ToString('0.00', $fmt),
            $s.Handles, $s.Threads, $s.LogBytes, $s.LogFiles, $s.NetRxBytes, $s.NetTxBytes,
            $s.ChildCount, $s.ChildNames, $s.UpdaterPid,
            ([double]$s.UpdaterCpuTotalSec).ToString('0.000', $fmt), ([double]$s.UpdaterWorkingSetMB).ToString('0.00', $fmt),
            ([double]$s.UpdaterPrivateMB).ToString('0.00', $fmt), $s.UpdaterHandles, $s.UpdaterThreads
        )
        $csvLines += $line
    }
    [void](Save-SanitizedText -Name 'soak-samples.csv' -Text ($csvLines -join [Environment]::NewLine))
    [void](Save-SanitizedText -Name 'soak-summary.json' -Text ($report | ConvertTo-Json -Depth 12))

    Assert-True ($apiChecks -gt 0) ('real development-server API checks ran during soak (apiChecks=' + [string]$apiChecks + ')')
    Assert-True ($telemetryChecks -gt 0) ('real telemetry freshness checks ran during soak (telemetryChecks=' + [string]$telemetryChecks + ')')
    Assert-True ($apiFailures -eq 0) ('server remained online throughout soak API checks (' + [string]$apiFailures + ' failures of ' + [string]$apiChecks + ')')
    Assert-True ($telemetryFailures -eq 0) ('telemetry snapshots remained fresh and advancing during soak (' + [string]$telemetryFailures + ' failures of ' + [string]$telemetryChecks + '; stale=' + [string]$telemetryStaleFailures + ' advance=' + [string]$telemetryAdvanceFailures + ')')
    Assert-True ($telemetryReceivedAtStart -gt 0 -and $telemetryReceivedAtEnd -gt $telemetryReceivedAtStart) ('telemetry receivedAt advanced during soak (' + [string]$telemetryReceivedAtStart + ' -> ' + [string]$telemetryReceivedAtEnd + ')')
    Assert-True ($telemetryFreshMsEnd -le 60000 -and $telemetryFreshMsEnd -ge -30000) ('final telemetry snapshot is fresh (' + [string]$telemetryFreshMsEnd + ' ms old)')
    Assert-True ($restartsDetected -eq 0) 'agent process did not restart during soak'
    Assert-True ($wsReconnectTotal -eq 0) ('no WebSocket reconnects during soak (sessionChanges=' + [string]$wsSessionChanges + ' reconnectLogLines=' + [string]$wsReconnectLog.Count + ')')
    Assert-True ($final.WorkingSetMB -le ([double]$baseline.WorkingSetMB + 256)) ('working set grew by at most 256 MB (start ' + [string]$baseline.WorkingSetMB + ' MB, end ' + [string]$final.WorkingSetMB + ' MB)')
    Assert-True ($final.Handles -le ([int]$baseline.Handles + 500)) ('handle count grew by at most 500 (start ' + [string]$baseline.Handles + ', end ' + [string]$final.Handles + ')')
    Assert-True ($final.Threads -le ([int]$baseline.Threads + 100)) ('thread count grew by at most 100 (start ' + [string]$baseline.Threads + ', end ' + [string]$final.Threads + ')')
    Assert-True (@($finalChildren).Count -eq 0) ('no lingering child processes at soak end (' + ($finalChildNames -join ',') + ')')
    Assert-True ($final.LogBytes -le $logHardCapBytes) ('log directory total bounded by rotation cap (start ' + [string]$baseline.LogBytes + ' B, end ' + [string]$final.LogBytes + ' B, cap ' + [string]$logHardCapBytes + ' B)')
    Assert-True ($logGrowth -le $logHardCapBytes) ('log growth bounded by rotation cap (' + [string]$logGrowth + ' bytes over ' + [string]$durationSeconds + 's, cap ' + [string]$logHardCapBytes + ')')
    Assert-True ($final.LogFiles -le $logFilesMaxAllowed) ('log file count bounded by rotation policy (end ' + [string]$final.LogFiles + ', max ' + [string]$logFilesMaxAllowed + ')')
    if ($ctx.Mode -eq 'service' -and $updaterPresentStart) {
        Assert-Equal ([int]$final.UpdaterPid) ([int]$baseline.UpdaterPid) 'updater helper process stayed the same instance during soak'
        Assert-Equal $updaterRestarts 0 'updater helper did not restart during soak'
        Assert-Equal $updaterStatusEnd 'Running' 'updater helper service still running at soak end'
        Assert-True ($final.UpdaterWorkingSetMB -le ([double]$baseline.UpdaterWorkingSetMB + 128)) ('updater working set grew by at most 128 MB (start ' + [string]$baseline.UpdaterWorkingSetMB + ' MB, end ' + [string]$final.UpdaterWorkingSetMB + ' MB)')
        Assert-True ($final.UpdaterHandles -le ([int]$baseline.UpdaterHandles + 500)) ('updater handle count grew by at most 500 (start ' + [string]$baseline.UpdaterHandles + ', end ' + [string]$final.UpdaterHandles + ')')
    }
    Assert-True ($collectorSnapshotFailures -eq 0) ('collector snapshots were available at every soak check (failures=' + [string]$collectorSnapshotFailures + ')')
    Assert-True ($startCollectors.Count -gt 0 -and $endCollectors.Count -gt 0) ('collector reported state snapshot present at soak start and end (start=' + [string]$startCollectors.Count + ' end=' + [string]$endCollectors.Count + ')')
    Assert-True ($coreMissing.Count -eq 0) ('all explicit core collector keys present in soak collector snapshot: ' + ($coreCollectorKeys -join ',') + ' (missing: ' + ($coreMissing -join ',') + ')')
    if ($SoakSeconds -ge 1800) {
        Assert-True ($durationSeconds -ge ([double]$SoakSeconds - 5.0)) ('soak ran for the requested full duration (actual=' + [string]$durationSeconds + 's requested=' + [string]$SoakSeconds + 's)')
    }
    if ($durationSeconds -ge 60) {
        $collectorAdvanceDetail = 'core collectors advanced during soak (data observedAt or reported lastSuccessAt), core=' + ($coreCollectorKeys -join ',') + ' advanced=' + [string]$advancedCore.Count + '/' + [string]$coreCollectorKeys.Count + ' [' + ($advancedCore -join ',') + ']'
        if ($coreNotAdvanced.Count -gt 0) { $collectorAdvanceDetail += '; not advanced: ' + ($coreNotAdvanced -join '; ') }
        Assert-True ($coreNotAdvanced.Count -eq 0) $collectorAdvanceDetail
    } else {
        Assert-True ($advancedCore.Count -gt 0 -and $durationSeconds -gt 0) ('at least one explicit core collector advanced during short diagnostic soak: ' + ($advancedCore -join ','))
    }
    $shortNote = ''
    if ($durationSeconds -lt 1800) { $shortNote = ' [SHORT SOAK: <1800s, -AllowShortSoak]' }
    return ('duration=' + [string]$durationSeconds + 's samples=' + [string]$samples.Count + ' cpuMin/Avg/Median/P95/Max=' + [string]$cpuStats.min + '/' + [string]$cpuStats.avg + '/' + [string]$cpuStats.median + '/' + [string]$cpuStats.p95 + '/' + [string]$cpuStats.max + '% wsStart/End/Peak=' + [string]$baseline.WorkingSetMB + '/' + [string]$final.WorkingSetMB + '/' + [string]$wsStats.max + 'MB handlesStart/End/Peak=' + [string]$baseline.Handles + '/' + [string]$final.Handles + '/' + [string]$handleStats.max + ' threadsStart/End/Peak=' + [string]$baseline.Threads + '/' + [string]$final.Threads + '/' + [string]$threadStats.max + ' updaterPid=' + [string]$final.UpdaterPid + ' updaterWsStart/End/Peak=' + [string]$baseline.UpdaterWorkingSetMB + '/' + [string]$final.UpdaterWorkingSetMB + '/' + [string]$updaterWsStats.max + 'MB wsReconnects=' + [string]$wsReconnectTotal + ' apiFailures=' + [string]$apiFailures + ' apiChecks=' + [string]$apiChecks + ' telemetryFailures=' + [string]$telemetryFailures + ' telemetryChecks=' + [string]$telemetryChecks + ' telemetryReceivedAt=' + [string]$telemetryReceivedAtStart + '->' + [string]$telemetryReceivedAtEnd + ' collectorsAdvanced=' + [string]$advancedCore.Count + '/5 logGrowth=' + [string]$logGrowth + 'B logEnd=' + [string]$final.LogBytes + 'B logCap=' + [string]$logHardCapBytes + 'B netDelta=' + [string]$netGrowth + 'B' + $shortNote)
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

function Test-OptInScenarioSelected {
    param([string]$Name)
    if ($script:SelectedScenarios.Count -eq 0) { return $false }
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
            if (-not $matched) {
                foreach ($known in $script:OptInScenarios) { if ($known -ieq $name) { $matched = $true; break } }
            }
            if (-not $matched) { throw ("Unknown scenario '{0}'. Use -ListScenarios to see valid names." -f $name) }
        }
        $script:SelectedScenarios = @($Scenario)
        $selectedRebootPrepare = $false
        $selectedRebootVerify = $false
        foreach ($name in $script:SelectedScenarios) {
            if ($name -ieq 'ServiceRebootAutostartPrepare') { $selectedRebootPrepare = $true }
            if ($name -ieq 'ServiceRebootAutostartVerify') { $selectedRebootVerify = $true }
        }
        if ($selectedRebootPrepare -and $selectedRebootVerify) {
            throw 'ServiceRebootAutostartPrepare and ServiceRebootAutostartVerify cannot run in the same invocation; run Prepare before reboot, then Verify as a separate invocation after reboot with the same -RebootStateFile.'
        }
        if ($selectedRebootVerify -and ([string]::IsNullOrWhiteSpace($RebootStateFile))) {
            throw 'ServiceRebootAutostartVerify requires -RebootStateFile from a separate ServiceRebootAutostartPrepare invocation.'
        }
        if ($selectedRebootPrepare -and -not $AllowReboot) {
            throw 'ServiceRebootAutostartPrepare requires explicit -AllowReboot.'
        }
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
    $serviceScenarios = @('InstallerRejectsCorruptArtifact', 'ServiceFreshInstallEnrollStart', 'ServiceConnectivityTelemetry', 'ServiceInventoryMetrics', 'ServiceCentralConfigChange', 'ServiceRestartIdentity', 'ServiceCredentialRecovery', 'ServiceStopStart', 'ServiceCrashRecovery', 'ServiceRebootAutostartPrepare', 'ServiceOptionalDependencies', 'ServiceInvalidUpdateRejected', 'ServiceUpgradeRollback', 'ServiceServerUpdateRollback', 'ServiceServerUpdateFailedRecovery', 'ServiceUninstallReinstall', 'OnlineInstallRejectsInvalidToken', 'OnlineInstallInterruptedDownload', 'OnlineInstallRejectsInvalidMetadata', 'OnlineInstallFlow', 'ServiceRemoteSelfUninstall')
    foreach ($name in @($script:AllScenarios + $script:OptInScenarios)) {
        if ($script:OptInScenarios -contains $name) {
            if (-not (Test-OptInScenarioSelected $name)) { continue }
        } elseif (-not (Test-ScenarioSelected $name)) { continue }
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
    $script:ReleasePublicKey = [string]$ReleasePublicKey
    $script:RebootStateFile = [string]$RebootStateFile
    if (-not [string]::IsNullOrWhiteSpace($AgentUrl)) {
        $script:AgentBaseUrl = Assert-ServerUrlSafe -Candidate $AgentUrl
    } else {
        $script:AgentBaseUrl = ''
    }
    $installerScenarioNames = @(
        'InstallerRejectsCorruptArtifact', 'ServiceFreshInstallEnrollStart', 'ServiceConnectivityTelemetry',
        'ServiceInventoryMetrics', 'ServiceCentralConfigChange', 'ServiceRestartIdentity', 'ServiceStopStart',
        'ServiceCrashRecovery', 'ServiceRebootAutostartPrepare', 'ServiceOptionalDependencies',
        'ServiceInvalidUpdateRejected', 'ServiceUpgradeRollback', 'ServiceServerUpdateRollback',
        'ServiceServerUpdateFailedRecovery', 'ServiceUninstallReinstall',
        'OnlineInstallRejectsInvalidToken', 'OnlineInstallInterruptedDownload',
        'OnlineInstallRejectsInvalidMetadata', 'OnlineInstallFlow', 'ServiceRemoteSelfUninstall'
    )
    $installerScenarioSelected = $false
    foreach ($candidateName in $installerScenarioNames) {
        if (Test-ScenarioSelected $candidateName) { $installerScenarioSelected = $true; break }
    }
    if ($installerScenarioSelected) {
        foreach ($origin in @($script:ServerBaseUrl, $script:AgentBaseUrl)) {
            if ([string]::IsNullOrWhiteSpace($origin)) { continue }
            $originUri = [System.Uri]$origin
            if (($originUri.Scheme -eq 'http' -or $originUri.Scheme -eq 'ws') -and -not ($originUri.IsLoopback -or $originUri.Host -ieq 'localhost')) {
                throw ('Installer/online scenarios require HTTPS/wss for non-loopback origin ' + $origin + '; -AllowPlainHttpDevServer applies only to harness API/agent checks and never bypasses installer TLS validation.')
            }
        }
    }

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
    $onlineScenarios = @('OnlineInstallRejectsInvalidToken', 'OnlineInstallInterruptedDownload', 'OnlineInstallRejectsInvalidMetadata', 'OnlineInstallFlow')
    $selectedOnline = @()
    foreach ($name in $onlineScenarios) {
        if (Test-ScenarioSelected $name) { $selectedOnline += $name }
    }
    if ($selectedOnline.Count -gt 0 -and -not $script:ApiSessionAvailable) {
        throw ('Online scenarios (' + ($selectedOnline -join ', ') + ') require an authenticated development server admin API session (-UseDevEnrollmentApi with -DevAdminEmail and admin password) so verification and telemetry assertions are real; refusing to run or silently skip them.')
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
            Assert-Equal ([string](Get-PropertyValue $cfg 'serverUrl' '')) (Get-ExpectedAgentServerUrl) 'isolated config serverUrl matches -AgentUrl when supplied, otherwise -ServerUrl'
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

        Invoke-Scenario -Name 'ServiceCredentialRecovery' -Body {
            if (-not (Test-ScenarioSelected 'ServiceCredentialRecovery')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartServiceAgent
            Invoke-ServiceCredentialRecovery -Context $ctx
        }

        Invoke-Scenario -Name 'ServiceStopStart' -Body {
            if (-not (Test-ScenarioSelected 'ServiceStopStart')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartServiceAgent
            Invoke-ServiceStopStart -Context $ctx
        }

        Invoke-Scenario -Name 'ServiceCrashRecovery' -Body {
            if (-not (Test-ScenarioSelected 'ServiceCrashRecovery')) { Throw-Skip 'not selected' }
            $ctx = Get-OrStartServiceAgent
            Invoke-ServiceCrashRecovery -Context $ctx
        }

        Invoke-Scenario -Name 'ServiceRebootAutostartPrepare' -Body {
            if (-not (Test-OptInScenarioSelected 'ServiceRebootAutostartPrepare')) { Throw-Skip 'not selected' }
            Invoke-ServiceRebootAutostartPrepare
        }

        Invoke-Scenario -Name 'ServiceRebootAutostartVerify' -Body {
            if (-not (Test-OptInScenarioSelected 'ServiceRebootAutostartVerify')) { Throw-Skip 'not selected' }
            Invoke-ServiceRebootAutostartVerify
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

        Invoke-Scenario -Name 'ServiceServerUpdateRollback' -Body {
            if (-not (Test-ScenarioSelected 'ServiceServerUpdateRollback')) { Throw-Skip 'not selected' }
            Invoke-ServiceServerUpdateRollback
        }

        Invoke-Scenario -Name 'ServiceServerUpdateFailedRecovery' -Body {
            if (-not (Test-ScenarioSelected 'ServiceServerUpdateFailedRecovery')) { Throw-Skip 'not selected' }
            Invoke-ServiceServerUpdateFailedRecovery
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

        Invoke-Scenario -Name 'OnlineInstallRejectsInvalidToken' -Body {
            if (-not (Test-ScenarioSelected 'OnlineInstallRejectsInvalidToken')) { Throw-Skip 'not selected' }
            Invoke-OnlineInstallRejectsInvalidToken
        }

        Invoke-Scenario -Name 'OnlineInstallInterruptedDownload' -Body {
            if (-not (Test-ScenarioSelected 'OnlineInstallInterruptedDownload')) { Throw-Skip 'not selected' }
            Invoke-OnlineInstallInterruptedDownload
        }

        Invoke-Scenario -Name 'OnlineInstallRejectsInvalidMetadata' -Body {
            if (-not (Test-ScenarioSelected 'OnlineInstallRejectsInvalidMetadata')) { Throw-Skip 'not selected' }
            Invoke-OnlineInstallRejectsInvalidMetadata
        }

        Invoke-Scenario -Name 'OnlineInstallFlow' -Body {
            if (-not (Test-ScenarioSelected 'OnlineInstallFlow')) { Throw-Skip 'not selected' }
            Invoke-OnlineInstallFlow
        }

        Invoke-Scenario -Name 'ServiceRemoteSelfUninstall' -Body {
            if (-not (Test-ScenarioSelected 'ServiceRemoteSelfUninstall')) { Throw-Skip 'not selected' }
            Invoke-ServiceRemoteSelfUninstall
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
