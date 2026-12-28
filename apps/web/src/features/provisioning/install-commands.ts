import { windowsPowerShellInstallCommand } from '@monitoring/shared/install-commands.ts'

export type InstallPlatform = 'linux' | 'windows'

export interface PlatformInstallInfoLike {
  platforms?: Array<{
    platform: string
    architectures: string[]
    installCommand: string
    uninstallCommand: string
  }>
  appUrl?: string
  agentUrl?: string
  arches?: string[]
  installCommand?: string
  uninstallCommand?: string
}

export interface InstallCommandInput {
  platform: InstallPlatform
  baseUrl: string
  token: string
  info?: PlatformInstallInfoLike | null
}

function trimBaseUrl(value: string): string {
  return value.replace(/\/+$/, '')
}

export function linuxInstallCommand(baseUrl: string, token: string): string {
  const base = trimBaseUrl(baseUrl)
  return `curl -fsSL '${base}/install.sh?token=${token}' | sudo sh`
}

/**
 * Windows installer command. The enrollment token is deliberately NOT embedded
 * in the command; the installer prompts for it with hidden input or reads it
 * from a protected -EnrollmentTokenFile.
 */
export function windowsInstallCommand(baseUrl: string): string {
  return windowsPowerShellInstallCommand(trimBaseUrl(baseUrl))
}

export function platformInstallInfo(
  info: PlatformInstallInfoLike | null | undefined,
  platform: InstallPlatform,
): { architectures: string[]; installCommand: string; uninstallCommand: string } | null {
  const entry = info?.platforms?.find((item) => item.platform === platform)
  if (entry) return entry
  if (platform === 'linux' && info) {
    return {
      architectures: info.arches ?? ['amd64', 'arm64'],
      installCommand: info.installCommand ?? '',
      uninstallCommand: info.uninstallCommand ?? '',
    }
  }
  return null
}

export function buildInstallCommand(input: InstallCommandInput): string {
  const base = trimBaseUrl(input.baseUrl)
  if (input.platform === 'windows') {
    const infoCommand = platformInstallInfo(input.info, 'windows')?.installCommand
    if (infoCommand && !infoCommand.includes('enr_')) return infoCommand
    return windowsInstallCommand(base)
  }
  return linuxInstallCommand(base, input.token)
}

export function agentDownloadUrl(platform: InstallPlatform, architecture: string): string {
  return `/api/v1/agents/download?platform=${platform}&arch=${encodeURIComponent(architecture)}`
}

/** Public generic installer; no enrollment token or secret is embedded. */
export function publicInstallerUrl(platform: InstallPlatform): string {
  return platform === 'windows' ? '/install.ps1' : '/install.sh'
}

export const PLATFORM_INSTALL_GUIDANCE: Record<
  InstallPlatform,
  {
    label: string
    supported: string
    architectures: string[]
    adminRequirement: string
    steps: string[]
    verification: string[]
    troubleshooting: string[]
    tokenHandling: string
  }
> = {
  linux: {
    label: 'Linux',
    supported: 'Ubuntu, Debian and other systemd-based Linux distributions',
    architectures: ['amd64', 'arm64'],
    adminRequirement: 'Run the installer as root or with sudo; systemd is required.',
    steps: [
      'Create a short-lived enrollment token below and copy the install command.',
      'Run the command in a terminal on the Linux machine.',
      'The installer downloads the signed agent, creates the systemd service, and enrolls the machine.',
    ],
    verification: [
      'The machine appears under Machines as online (approve it first if auto-approve was disabled).',
      'Check systemctl status monitoring-agent.service on the host if it does not connect.',
    ],
    troubleshooting: [
      'Confirm outbound HTTPS and WebSocket access to the Rackonte server.',
      'Verify the token has not expired or been used already.',
      'Check the agent logs on the host and rerun the installer idempotently if needed.',
    ],
    tokenHandling:
      'The token is single-use, scoped to enrollment only, and invalidated after use. Keep it private and revoke unused tokens.',
  },
  windows: {
    label: 'Windows',
    supported: 'Windows 10/11 x64 and Windows Server 2016 or newer (amd64)',
    architectures: ['amd64'],
    adminRequirement:
      'Open PowerShell as Administrator (Windows PowerShell 5.1 or PowerShell 7+); elevation is required for install, upgrade and uninstall.',
    steps: [
      'Create a short-lived enrollment token below.',
      'Open an elevated Windows PowerShell 5.1 or PowerShell 7+ session on the Windows machine and paste the native PowerShell command (no nested powershell -Command quoting; no token is placed in the command).',
      'The command downloads /install.ps1 to a fresh unique temp file and starts it only after the download succeeds. A failed or empty download cleans up and never runs an older temp installer.',
      'When the installer prompts, paste the enrollment token; input is hidden and the token is passed to the agent over stdin only.',
      'The installer verifies signed release metadata and SHA-256, installs monitoring-agent.exe under Program Files, registers RackonteAgent and RackonteAgentUpdater, enrolls and verifies connectivity.',
    ],
    verification: [
      'Run Get-Service RackonteAgent, RackonteAgentUpdater in PowerShell; both should be Running.',
      'The machine appears under Machines as online after enrollment (approve it if auto-approve was disabled).',
      'The installer runs monitoring-agent.exe doctor and reports connectivity diagnostics.',
    ],
    troubleshooting: [
      'Confirm the machine can reach the server URL over outbound HTTPS and WebSocket; no inbound port is needed.',
      'Verify you used an elevated Windows PowerShell 5.1 or PowerShell 7+ session, the server URL uses trusted TLS, and the token has not expired or been used.',
      'Check the Windows services and logs under %ProgramData%\\Rackonte\\Agent\\logs\\agent.log; re-running the installer is idempotent and preserves identity.',
      'For unattended installs use -EnrollmentTokenFile with a protected file readable only by the installing administrator; never pass tokens as arguments or in URLs.',
    ],
    tokenHandling:
      'Do not put enrollment tokens in command lines, URLs, logs or scripts. Paste the token only at the hidden installer prompt or supply it via a protected -EnrollmentTokenFile. Tokens are single-use and expire.',
  },
}
