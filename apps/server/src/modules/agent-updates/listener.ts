import type { AppConfig } from '../../config.ts'
import type { Logger } from '../../logger.ts'
import { AgentUpdateError } from '../../services/agent-updates/errors.ts'
import type { AgentUpdatesService } from '../../services/agent-updates/service.ts'
import type { EnrollmentService } from '../../services/enrollment.ts'

export interface AgentUpdateListenerDeps {
  config: Pick<AppConfig, 'demoMode'>
  services: {
    enrollment: Pick<EnrollmentService, 'authenticate'>
    agentUpdates: Pick<AgentUpdatesService, 'serveMetadata' | 'serveArtifact'>
  }
  logger: Logger
}

function errorResponse(status: number, code: string, message: string): Response {
  return Response.json(
    { error: { code, message } },
    {
      status,
      headers: {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    },
  )
}

/**
 * Authenticated machine-bound download transport for agent_update.v1 over the
 * existing outbound agent listener. Only the fixed metadata/artifact routes are
 * served; authentication uses the machine credential in the Authorization
 * header (never a query token), and the job grant is short-lived and bound to
 * the authenticated machine id.
 */
export function handleAgentUpdateListenerRequest(
  request: Request,
  url: URL,
  deps: AgentUpdateListenerDeps,
): Response {
  if (deps.config.demoMode) {
    return errorResponse(
      403,
      'demo_mode',
      'This action is disabled in demonstration mode because it could contact real infrastructure.',
    )
  }
  if (request.method !== 'GET') {
    return new Response(
      JSON.stringify({ error: { code: 'method_not_allowed', message: 'Use GET' } }),
      {
        status: 405,
        headers: {
          allow: 'GET',
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      },
    )
  }
  const authorization = request.headers.get('authorization') ?? ''
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : ''
  const credential = token ? deps.services.enrollment.authenticate(token) : null
  if (!credential) {
    return errorResponse(401, 'unauthorized', 'A valid machine credential is required')
  }
  const match = /^\/api\/v1\/agent-updates\/([^/]+)\/(metadata|artifact)$/.exec(url.pathname)
  if (!match) {
    return errorResponse(404, 'not_found', 'Agent update endpoint not found')
  }
  let requestId: string
  try {
    requestId = decodeURIComponent(match[1] ?? '')
  } catch {
    return errorResponse(404, 'update_not_found', 'Update job not found')
  }
  try {
    if (match[2] === 'metadata') {
      const metadata = deps.services.agentUpdates.serveMetadata(requestId, credential.machineId)
      return new Response(metadata, {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      })
    }
    const artifact = deps.services.agentUpdates.serveArtifact(requestId, credential.machineId)
    return new Response(Bun.file(artifact.artifactPath), {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(artifact.sizeBytes),
        'content-disposition': `attachment; filename="monitoring-agent-${artifact.version}-windows-amd64.exe"`,
        'x-checksum-sha256': artifact.checksum,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    })
  } catch (error) {
    if (error instanceof AgentUpdateError) {
      return errorResponse(error.status, error.code, error.message)
    }
    deps.logger.error('agent_updates.download_failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return errorResponse(500, 'internal', 'Unable to serve agent update')
  }
}
