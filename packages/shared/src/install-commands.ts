function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '')
}

/** Quote a value as a PowerShell single-quoted literal (no expansion). */
export function powerShellSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/**
 * Native PowerShell onboarding command for Windows.
 *
 * It is intended to be pasted into an elevated Windows PowerShell 5.1 or
 * PowerShell 7+ session. The download runs in a fresh unique temp path and
 * only starts the child installer after a successful, non-empty download; any
 * failure cleans up the partial file and never executes a stale script.
 */
export function windowsPowerShellInstallCommand(
  serverUrl: string,
  agentUrl?: string | null,
): string {
  const base = trimTrailingSlashes(serverUrl.trim())
  const normalizedAgent = agentUrl ? trimTrailingSlashes(agentUrl.trim()) : ''
  const agentArgument =
    normalizedAgent && normalizedAgent !== base
      ? ` -AgentUrl ${powerShellSingleQuoted(normalizedAgent)}`
      : ''
  const installerUrl = `${base}/install.ps1`
  return `$p = Join-Path ([System.IO.Path]::GetTempPath()) ('install-rackonte-' + [guid]::NewGuid().ToString('N') + '.ps1'); try { Invoke-WebRequest -UseBasicParsing -Uri ${powerShellSingleQuoted(installerUrl)} -OutFile $p -ErrorAction Stop; if (-not (Test-Path -LiteralPath $p -PathType Leaf) -or (Get-Item -LiteralPath $p).Length -le 0) { throw 'Installer download failed or returned an empty file.' }; & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p -ServerUrl ${powerShellSingleQuoted(base)}${agentArgument} } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }`
}

/** Native PowerShell uninstall command for an installed Windows agent. */
export function windowsPowerShellUninstallCommand(): string {
  return `& (Join-Path (Join-Path (Join-Path $env:ProgramFiles 'Rackonte') 'Agent') 'monitoring-agent.exe') service uninstall --purge`
}
