import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { enrollmentTokens } from '@monitoring/database'
import { type EnrollmentRequest, EnrollmentRequestSchema } from '@monitoring/protocol'
import { PROTOCOL_VERSION } from '@monitoring/shared'
import { hashToken } from '@monitoring/shared/crypto.ts'
import { eq } from 'drizzle-orm'
import type { Hono } from 'hono'
import { requireAuth } from '../../auth/middleware.ts'
import type { AppEnv } from '../../auth/types.ts'
import { ApiError } from '../../http/errors.ts'
import { normalizedArch } from '../../http/identity.ts'
import type { AppDependencies } from '../../http/types.ts'
import { parseBody } from '../../http/validation.ts'
import { installScript } from './install-script.ts'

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
        machineId: request.machineId ?? randomUUID(),
        hostname: request.hostname,
        os: request.os,
        osVersion: request.osVersion ?? '',
        kernel: request.kernel ?? '',
        arch: request.arch,
        agentVersion: request.agentVersion,
        protocolVersion: request.protocolVersion,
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
    await tokenForDownload(c.req.query('token'))
    const arch = normalizedArch(c.req.query('arch') ?? null)
    const release = services.releases.latest(arch)
    if (!release) throw new ApiError(404, 'release_not_found', `No agent release for ${arch}`)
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
        'content-disposition': `attachment; filename="monitoring-agent-${release.version}-linux-${arch}"`,
        'x-checksum-sha256': release.checksum,
        'cache-control': 'no-store',
      },
    })
  })

  app.get('/install.sh', async (c) => {
    const token = c.req.query('token')
    await tokenForDownload(token)
    const base = config.appUrl.replace(/\/$/, '')
    const agentServer = (config.agentPublicUrl || base).replace(/\/$/, '')
    const script = installScript(base, agentServer, token ?? '')
    return new Response(script, {
      headers: { 'content-type': 'text/x-shellscript; charset=utf-8', 'cache-control': 'no-store' },
    })
  })

  app.get('/api/v1/agents/install-info', requireAuth(), (c) => {
    const base = config.appUrl.replace(/\/$/, '')
    return c.json({
      appUrl: base,
      agentUrl: config.agentPublicUrl,
      protocols: PROTOCOL_VERSION,
      arches: ['amd64', 'arm64'],
      installCommand: `curl -fsSL '${base}/install.sh?token=<ENROLLMENT_TOKEN>' | sudo sh`,
      uninstallCommand:
        'sudo systemctl disable --now monitoring-agent.service rackonte-agent-uninstall.path && sudo rm -f /etc/systemd/system/monitoring-agent.service /etc/systemd/system/rackonte-agent.service /etc/systemd/system/rackonte-agent-uninstall.service /etc/systemd/system/rackonte-agent-uninstall.path /usr/local/bin/monitoring-agent /usr/local/bin/rackonte-agent && sudo rm -rf /etc/monitoring-agent /var/lib/monitoring-agent /usr/local/lib/rackonte-agent && sudo systemctl daemon-reload && sudo userdel monitoring-agent',
      rotateCommand: 'Create a recovery token for the machine, then run the install command again.',
    })
  })
}
