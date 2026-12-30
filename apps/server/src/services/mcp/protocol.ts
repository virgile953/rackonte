import { getServerBuildInfo } from '../../build-info.ts'
import type { Logger } from '../../logger.ts'
import { executeMcpTool, listMcpTools, type McpToolContext } from './tools.ts'

export const MCP_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const
export const DEFAULT_MCP_PROTOCOL_VERSION = '2025-06-18'

export interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

export interface McpProtocolContext extends McpToolContext {
  logger: Logger
}

export interface McpHttpResult {
  status: number
  body?: unknown
}

function result(id: JsonRpcRequest['id'], value: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result: value }
}

function error(id: JsonRpcRequest['id'], code: number, message: string, data?: unknown) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  }
}

function isRequest(value: unknown): value is JsonRpcRequest {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function auditToolCall(ctx: McpProtocolContext, tool: string, ok: boolean, errorCode?: string) {
  ctx.services.audit.log(
    { type: ctx.principal.actorType, id: ctx.principal.actorId, ip: ctx.ip },
    'mcp.tool.called',
    { type: 'mcp_tool', id: tool },
    {
      tool,
      ok,
      role: ctx.principal.role,
      credential: ctx.principal.kind,
      ...(ctx.principal.clientId ? { clientId: ctx.principal.clientId } : {}),
      ...(errorCode ? { error: errorCode } : {}),
    },
  )
}

async function handleRequest(
  request: JsonRpcRequest,
  ctx: McpProtocolContext,
): Promise<unknown | null> {
  const isNotification = !Object.hasOwn(request, 'id')
  if (request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return isNotification ? null : error(request.id, -32600, 'Invalid Request')
  }
  const params =
    typeof request.params === 'object' && request.params !== null && !Array.isArray(request.params)
      ? request.params
      : {}
  const id = request.id

  if (isNotification) {
    // MCP notifications (initialized, cancelled, progress) intentionally have no response.
    return null
  }

  switch (request.method) {
    case 'initialize': {
      const requested =
        typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined
      const protocolVersion =
        requested && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : DEFAULT_MCP_PROTOCOL_VERSION
      const info = getServerBuildInfo()
      return result(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: 'rackonte',
          title: 'Rackonte',
          version: info.version,
        },
        instructions:
          'Rackonte infrastructure monitoring and fleet management. Use list_machines to discover machine ids/names, get_machine_details for inventory and software, get_machine_usage for current and historical resource averages, get_logs for events/audit/operations, list_backups/create_backup for backups, create_enrollment_token to onboard machines, and refresh_latency_probes for latency troubleshooting.',
      })
    }
    case 'ping':
      return result(id, {})
    case 'tools/list':
      return result(id, { tools: listMcpTools() })
    case 'tools/call': {
      const toolName = typeof params.name === 'string' ? params.name : ''
      if (!toolName) {
        return error(id, -32602, 'Invalid params: tool name is required')
      }
      const outcome = await executeMcpTool(toolName, params.arguments, ctx)
      if (outcome.error) {
        auditToolCall(ctx, toolName, false, outcome.error.code)
        return result(id, {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: outcome.error }) }],
          structuredContent: { error: outcome.error },
        })
      }
      auditToolCall(ctx, toolName, true)
      const structured =
        typeof outcome.result === 'object' && outcome.result !== null
          ? (outcome.result as Record<string, unknown>)
          : undefined
      return result(id, {
        content: [{ type: 'text', text: JSON.stringify(outcome.result, null, 2) }],
        ...(structured ? { structuredContent: structured } : {}),
      })
    }
    default:
      return error(id, -32601, `Method not found: ${request.method}`)
  }
}

export async function handleMcpRequest(
  payload: unknown,
  ctx: McpProtocolContext,
): Promise<McpHttpResult> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return { status: 200, body: error(null, -32600, 'Invalid Request') }
    }
    const responses: unknown[] = []
    for (const entry of payload) {
      if (!isRequest(entry)) {
        responses.push(error(null, -32600, 'Invalid Request'))
        continue
      }
      const response = await handleRequest(entry, ctx)
      if (response !== null) responses.push(response)
    }
    if (responses.length === 0) return { status: 202 }
    return { status: 200, body: responses }
  }
  if (!isRequest(payload)) {
    return { status: 200, body: error(null, -32600, 'Invalid Request') }
  }
  const response = await handleRequest(payload, ctx)
  if (response === null) return { status: 202 }
  return { status: 200, body: response }
}
