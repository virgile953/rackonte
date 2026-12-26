import { existsSync } from 'node:fs'
import { enrollmentTokens } from '@monitoring/database'
import { type EnrollmentRequest, EnrollmentRequestSchema } from '@monitoring/protocol'
import { PROTOCOL_VERSION } from '@monitoring/shared'
import { hashToken } from '@monitoring/shared/crypto.ts'
import { compareSemVer, isSemVer } from '@monitoring/shared/semver.ts'
import { eq } from 'drizzle-orm'
import type { Hono } from 'hono'
import { requireAuth } from '../../auth/middleware.ts'
import type { AppEnv } from '../../auth/types.ts'
import { ApiError } from '../../http/errors.ts'
import { downloadArch } from '../../http/identity.ts'
import type { AppDependencies } from '../../http/types.ts'
import { parseBody } from '../../http/validation.ts'
import { normalizePlatform } from '../../services/platform.ts'
import { installScript } from './install-script.ts'
import { windowsInstallScript } from './windows-install-script.ts'

function signedMetadataCoverage(raw: string | null, platform: string, arch: string): string | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as {
      releases?: unknown
      payload?: { releases?: unknown }
    }
    const catalogEntries = Array.isArray(parsed.payload?.releases) ? parsed.payload.releases : null
    let best: string | null = null
    const consider = (version: unknown) => {
      if (typeof version !== 'string' || !version.trim()) return
      if (best === null || compareSemVer(version, best) > 0) best = version
    }
    if (catalogEntries) {
      for (const candidate of catalogEntries) {
        if (!candidate || typeof candidate !== 'object') continue
        const entry = candidate as {
          component?: string
          version?: string
          revokedAt?: unknown
          protocolRange?: { minimum?: number; maximum?: number } | null
          artifacts?: Array<{ platform?: string; architecture?: string; arch?: string }>
        }
        if (entry.component !== 'agent' || entry.revokedAt != null) continue
        if (!entry.protocolRange) continue
        const minimum = entry.protocolRange.minimum
        const maximum = entry.protocolRange.maximum
        if (
          typeof minimum !== 'number' ||
          typeof maximum !== 'number' ||
          !Number.isInteger(minimum) ||
          !Number.isInteger(maximum) ||
          1 < minimum ||
          1 > maximum
        ) {
          continue
        }
        const artifacts = Array.isArray(entry.artifacts) ? entry.artifacts : []
        if (
          artifacts.some(
            (artifact) =>
              artifact.platform === platform && (artifact.architecture ?? artifact.arch) === arch,
          )
        ) {
          consider(entry.version)
        }
      }
      return best
    }
    const releases = Array.isArray(parsed.releases) ? parsed.releases : []
    for (const candidate of releases) {
      if (!candidate || typeof candidate !== 'object') continue
      const entry = candidate as {
        version?: string
        platform?: string
        arch?: string
        protocolVersion?: number
      }
      if ((entry.platform ?? 'linux') !== platform || entry.arch !== arch) continue
      if (entry.protocolVersion !== 1) continue
      consider(entry.version)
    }
    return best
  } catch {
    return null
  }
}

function chooseSignedMetadataForTarget(
  candidates: Array<string | null>,
  platform: string,
  arch: string,
): string | null {
  let selected: string | null = null
  let selectedVersion: string | null = null
  for (const raw of candidates) {
    const version = signedMetadataCoverage(raw, platform, arch)
    if (!raw || version === null) continue
    if (
      selected === null ||
      selectedVersion === null ||
      compareSemVer(version, selectedVersion) > 0
    ) {
      selected = raw
      selectedVersion = version
    }
  }
  return selected
}

export function registerEnrollmentRoutes(app: Hono<AppEnv>, deps: AppDependencies): void {
  const { config, services, enrollmentLimiter, downloadLimiter } = deps

  app.post('/api/v1/agents/enroll', async (c) => {
    const remote = c.get('clientIp')
    const limit = enrollmentLimiter.check(`enroll:${remote}`, {
      limit: 10,
      windowMs: 60 * 60 * 1000,
    })
    if (!limit.allowed) {
      throw new ApiError(429, 'rate_limited', 'Too many enrollment attempts')
    }
    const request = parseBody(EnrollmentRequestSchema, await c.req.json()) as EnrollmentRequest
    try {
      const result = await services.enrollment.enroll({
        token: request.token,
        machineId: request.machineId ?? '',
        hostname: request.hostname,
        os: request.os,
        osVersion: request.osVersion ?? '',
        kernel: request.kernel ?? '',
        arch: request.arch,
        agentVersion: request.agentVersion,
        protocolVersion: request.protocolVersion,
        platform: request.platform ?? null,
      })
      const machine = services.machines.getRow(result.machineId)
      services.audit.log(
        { type: 'agent', id: result.machineId, ip: c.get('clientIp') },
        'agent.enrolled',
        { type: 'machine', id: result.machineId },
        { protocolVersion: request.protocolVersion, agentVersion: request.agentVersion },
      )
      return c.json({
        machineId: result.machineId,
        credential: result.credential,
        serverTime: Date.now(),
        status: machine?.monitoringEnabled ? 'online' : 'pending',
        protocolVersion: PROTOCOL_VERSION,
        config: {
          intervals: {},
          enabledCollectors: [],
          monitoredServices: [],
          accountingInterfaces: [],
          dockerEnabled: false,
          updatesEnabled: true,
        },
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'EnrollmentError') {
        const known = error as Error & { code: string; status: number }
        throw new ApiError(known.status as 400, known.code, error.message)
      }
      throw error
    }
  })

  async function tokenForDownload(raw: string | undefined): Promise<void> {
    if (!raw?.startsWith('enr_')) {
      throw new ApiError(401, 'invalid_token', 'A valid enrollment token is required')
    }
    const token = services.db
      .select()
      .from(enrollmentTokens)
      .where(eq(enrollmentTokens.tokenHash, hashToken(raw, config.machineTokenPepper)))
      .get()
    if (!token || token.usedAt !== null || token.expiresAt <= Date.now()) {
      throw new ApiError(
        401,
        'invalid_token',
        'Enrollment token is invalid, expired or already used',
      )
    }
  }

  app.get('/api/v1/agents/download', async (c) => {
    const remote = c.get('clientIp')
    const limit = downloadLimiter.check(`download:${remote}`, {
      limit: 60,
      windowMs: 60 * 60 * 1000,
    })
    if (!limit.allowed) throw new ApiError(429, 'rate_limited', 'Too many downloads')
    const headerToken = c.req.header('x-rackonte-enrollment-token')
    await tokenForDownload(headerToken ?? c.req.query('token'))
    const platformInput = c.req.query('platform')
    const platform =
      platformInput === undefined || platformInput.trim() === ''
        ? 'linux'
        : normalizePlatform(platformInput)
    if (!platform) {
      throw new ApiError(
        400,
        'unsupported_platform',
        'Supported agent download platforms are linux and windows',
      )
    }
    const arch = downloadArch(c.req.query('arch'))
    if (!arch) {
      throw new ApiError(
        400,
        'unsupported_architecture',
        'Supported agent download architectures are amd64 and arm64',
      )
    }
    const requestedVersion = c.req.query('version')?.trim()
    if (requestedVersion && (requestedVersion.length > 64 || !isSemVer(requestedVersion))) {
      throw new ApiError(400, 'invalid_version', 'Agent version must be a valid semantic version')
    }
    const release = requestedVersion
      ? services.releases.releaseForVersion(requestedVersion, arch, platform)
      : services.releases.latest(arch, platform)
    if (!release) {
      throw new ApiError(
        404,
        'release_not_found',
        requestedVersion
          ? `No agent release ${requestedVersion} for ${platform}/${arch}`
          : `No agent release for ${platform}/${arch}`,
      )
    }
    if (!existsSync(release.artifactPath)) {
      throw new ApiError(503, 'artifact_missing', 'Agent artifact is missing on the server')
    }
    if (!services.releases.verifyArtifact(release)) {
      throw new ApiError(
        503,
        'artifact_invalid',
        'Agent artifact failed integrity verification on the server',
      )
    }
    const file = Bun.file(release.artifactPath)
    return new Response(file, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(file.size),
        'content-disposition': `attachment; filename="monitoring-agent-${release.version}-${platform}-${arch}${platform === 'windows' ? '.exe' : ''}"`,
        'x-checksum-sha256': release.checksum,
        'cache-control': 'no-store',
      },
    })
  })

  app.get('/api/v1/agents/release-manifest', async (c) => {
    const remote = c.get('clientIp')
    const limit = downloadLimiter.check(`manifest:${remote}`, {
      limit: 60,
      windowMs: 60 * 60 * 1000,
    })
    if (!limit.allowed) throw new ApiError(429, 'rate_limited', 'Too many download requests')
    const headerToken = c.req.header('x-rackonte-enrollment-token')
    await tokenForDownload(headerToken ?? c.req.query('token'))
    const platformInput = c.req.query('platform')
    const platform =
      platformInput === undefined || platformInput.trim() === ''
        ? 'linux'
        : normalizePlatform(platformInput)
    if (!platform) {
      throw new ApiError(
        400,
        'unsupported_platform',
        'Supported agent download platforms are linux and windows',
      )
    }
    const arch = downloadArch(c.req.query('arch'))
    if (!arch) {
      throw new ApiError(
        400,
        'unsupported_architecture',
        'Supported agent download architectures are amd64 and arm64',
      )
    }
    const metadata = chooseSignedMetadataForTarget(
      [
        services.releases.signedManifest(),
        ...services.softwareUpdates.discovery.signedCatalogMetadataCandidates(),
      ],
      platform,
      arch,
    )
    if (!metadata) {
      throw new ApiError(
        404,
        'release_manifest_not_found',
        `No signed agent release metadata is available for ${platform}/${arch}`,
      )
    }
    return new Response(metadata, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  })

  app.get('/install.ps1', () => {
    const script = windowsInstallScript()
    return new Response(script, {
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  })

  app.get('/install.sh', async (c) => {
    const token = c.req.query('token')
    await tokenForDownload(token)
    const base = config.appUrl.replace(/\/$/, '')
    const agentServer = (config.agentPublicUrl || base).replace(/\/$/, '')
    const script = installScript(base, agentServer, token ?? '', c.req.query('recover') === '1')
    return new Response(script, {
      headers: { 'content-type': 'text/x-shellscript; charset=utf-8', 'cache-control': 'no-store' },
    })
  })

  app.get('/api/v1/agents/install-info', requireAuth(), (c) => {
    const base = config.appUrl.replace(/\/+$/, '')
    const agentUrl = config.agentPublicUrl.replace(/\/+$/, '') || base
    const powerShellLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`
    const linuxInstallCommand = `curl -fsSL '${base}/install.sh?token=<ENROLLMENT_TOKEN>' | sudo sh`
    const linuxUninstallCommand =
      'sudo systemctl disable --now monitoring-agent.service rackonte-agent-uninstall.path && sudo rm -f /etc/systemd/system/monitoring-agent.service /etc/systemd/system/rackonte-agent.service /etc/systemd/system/rackonte-agent-uninstall.service /etc/systemd/system/rackonte-agent-uninstall.path /usr/local/bin/monitoring-agent /usr/local/bin/rackonte-agent && sudo rm -rf /etc/monitoring-agent /var/lib/monitoring-agent /usr/local/lib/rackonte-agent && sudo systemctl daemon-reload && sudo userdel monitoring-agent'
    const agentUrlArgument = agentUrl !== base ? ` -AgentUrl ${powerShellLiteral(agentUrl)}` : ''
    const windowsInstallCommand = `powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Join-Path $env:TEMP 'install-rackonte.ps1'; Invoke-WebRequest -UseBasicParsing ${powerShellLiteral(`${base}/install.ps1`)} -OutFile $p; & $p -ServerUrl ${powerShellLiteral(base)}${agentUrlArgument}"`
    const windowsUninstallCommand = `powershell -NoProfile -Command "& (Join-Path (Join-Path (Join-Path $env:ProgramFiles 'Rackonte') 'Agent') 'monitoring-agent.exe') service uninstall --purge"`
    return c.json({
      appUrl: base,
      agentUrl: config.agentPublicUrl,
      protocols: PROTOCOL_VERSION,
      arches: ['amd64', 'arm64'],
      installCommand: linuxInstallCommand,
      uninstallCommand: linuxUninstallCommand,
      platforms: [
        {
          platform: 'linux',
          architectures: ['amd64', 'arm64'],
          installCommand: linuxInstallCommand,
          uninstallCommand: linuxUninstallCommand,
        },
        {
          platform: 'windows',
          architectures: ['amd64'],
          installCommand: windowsInstallCommand,
          uninstallCommand: windowsUninstallCommand,
        },
      ],
      rotateCommand: `Create a machine-bound recovery token for the machine, then rerun the installer with recovery enabled (Linux: curl -fsSL '${base}/install.sh?token=<RECOVERY_TOKEN>&recover=1' | sudo sh; Windows: install-rackonte.ps1 -RecoverIdentity).`,
    })
  })
}
