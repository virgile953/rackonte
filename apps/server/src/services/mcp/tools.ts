import {
  availabilityEvents,
  machineCollectors,
  machines,
  networkInterfaces,
} from '@monitoring/database'
import { and, desc, eq, gte, lte } from 'drizzle-orm'
import { z } from 'zod'
import type { AppConfig } from '../../config.ts'
import type { ServiceContainer } from '../../context.ts'
import { getSettings } from '../../settings.ts'
import type { McpPrincipal } from './oauth.ts'
import { machineUsageSummary } from './usage.ts'

export class McpToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 400,
  ) {
    super(message)
    this.name = 'McpToolError'
  }
}

export interface McpToolContext {
  services: ServiceContainer
  config: AppConfig
  principal: McpPrincipal
  ip: string
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  role: 'authenticated' | 'admin'
  readOnly: boolean
  destructive: boolean
  schema: z.ZodType<Record<string, unknown>>
  execute: (args: Record<string, unknown>, ctx: McpToolContext) => Promise<unknown> | unknown
}

function objectSchema(shape: Record<string, unknown>, required: string[] = []) {
  return {
    type: 'object',
    properties: shape,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  }
}

function resolveMachine(ctx: McpToolContext, identifier: string) {
  const value = identifier.trim()
  if (!value) throw new McpToolError('invalid_machine', 'Machine identifier is required')
  const exact = ctx.services.machines.getRow(value)
  if (exact) return exact
  const lower = value.toLowerCase()
  const matches = ctx.services.machines
    .listRows()
    .filter(
      (row) =>
        row.displayName.toLowerCase() === lower ||
        row.hostname.toLowerCase() === lower ||
        row.id.toLowerCase() === lower,
    )
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    throw new McpToolError(
      'ambiguous_machine',
      `Multiple machines match "${identifier}": ${matches.map((row) => `${row.displayName} (${row.id})`).join(', ')}`,
      409,
    )
  }
  throw new McpToolError('machine_not_found', `Machine not found: ${identifier}`, 404)
}

function requireAdmin(ctx: McpToolContext) {
  if (ctx.principal.role !== 'admin') {
    throw new McpToolError('forbidden', 'Administrator role required for this MCP tool', 403)
  }
  if (ctx.principal.kind === 'oauth') {
    const settings = getSettings(ctx.services.db)
    if (settings.authentication.twoFactorRequiredForAdmins && !ctx.principal.twoFactorEnabled) {
      throw new McpToolError(
        'two_factor_required',
        'Two-factor authentication is required for administrator accounts',
        403,
      )
    }
  }
}

function assertMutationAllowed(ctx: McpToolContext) {
  if (ctx.config.demoMode) {
    throw new McpToolError(
      'demo_mode',
      'This action is disabled in demonstration mode because it could contact real infrastructure.',
      403,
    )
  }
}

function toToolError(error: unknown): never {
  if (error instanceof McpToolError) throw error
  if (error instanceof Error) {
    const known = error as Error & { code?: string; status?: number }
    if (known.code && typeof known.status === 'number') {
      throw new McpToolError(known.code, error.message, known.status)
    }
  }
  throw error
}

const listMachinesSchema = z
  .object({
    status: z.string().trim().max(32).optional(),
    category: z.string().trim().max(32).optional(),
    provider: z.string().trim().max(64).optional(),
    tag: z.string().trim().max(64).optional(),
    search: z.string().trim().max(128).optional(),
  })
  .strict()

const machineArgumentSchema = z.object({ machine: z.string().trim().min(1).max(256) }).strict()

const getLogsSchema = z
  .object({
    machine: z.string().trim().min(1).max(256).optional(),
    scope: z.enum(['events', 'audit', 'operations', 'all']).default('events'),
    limit: z.number().int().min(1).max(200).default(50),
    action: z.string().trim().max(128).optional(),
    since: z.number().int().nonnegative().optional(),
    before: z.number().int().nonnegative().optional(),
  })
  .strict()

const createEnrollmentTokenSchema = z
  .object({
    label: z.string().trim().min(1).max(60).default('mcp'),
    ttlSeconds: z.number().int().min(60).max(86_400).default(3600),
    autoApprove: z.boolean().default(false),
    kind: z.enum(['enroll', 'recover']).default('enroll'),
    machine: z.string().trim().min(1).max(256).optional(),
  })
  .strict()

const listBackupsSchema = z.object({ limit: z.number().int().min(1).max(200).default(20) }).strict()

const createBackupSchema = z.object({ wait: z.boolean().default(false) }).strict()

const tools: McpToolDefinition[] = [
  {
    name: 'list_machines',
    description:
      'List monitored machines with status, platform, OS, tags, addresses, CPU/memory/storage and network rates, last-seen timestamps and active incident counts. Supports optional filters.',
    inputSchema: objectSchema({
      status: { type: 'string', description: 'Filter by status (online, offline, degraded, ...)' },
      category: { type: 'string', description: 'Filter by category' },
      provider: { type: 'string', description: 'Filter by provider' },
      tag: { type: 'string', description: 'Filter by tag' },
      search: {
        type: 'string',
        description: 'Case-insensitive search on name, hostname or provider',
      },
    }),
    role: 'authenticated',
    readOnly: true,
    destructive: false,
    schema: listMachinesSchema,
    execute(args, ctx) {
      const status = args.status as string | undefined
      const category = args.category as string | undefined
      const provider = args.provider as string | undefined
      const tag = args.tag as string | undefined
      const search = (args.search as string | undefined)?.toLowerCase()
      const rows = ctx.services.machines.listSummaries().filter((row) => {
        if (status && row.status !== status) return false
        if (category && row.category !== category) return false
        if (provider && row.provider !== provider) return false
        if (tag && !row.tags.includes(tag)) return false
        if (
          search &&
          !`${row.displayName} ${row.hostname} ${row.provider ?? ''}`.toLowerCase().includes(search)
        ) {
          return false
        }
        return true
      })
      return { count: rows.length, machines: rows }
    },
  },
  {
    name: 'get_machine_details',
    description:
      'Get full details for one machine by id, display name or hostname: hardware/system inventory, network interfaces, services, containers, software updates, recent events/operations and management metadata.',
    inputSchema: objectSchema(
      { machine: { type: 'string', description: 'Machine id, display name or hostname' } },
      ['machine'],
    ),
    role: 'authenticated',
    readOnly: true,
    destructive: false,
    schema: machineArgumentSchema,
    execute(args, ctx) {
      try {
        const row = resolveMachine(ctx, args.machine as string)
        const detail = ctx.services.machines.detail(row.id)
        const collectors = ctx.services.db
          .select()
          .from(machineCollectors)
          .where(eq(machineCollectors.machineId, row.id))
          .all()
        return {
          ...detail,
          management: ctx.services.operations.management(row),
          actions: ctx.services.operations.actionsFor(row),
          authorizations: ctx.services.operations.authorizations(row.id),
          wol: ctx.services.operations.wol(row.id),
          recentOperations: ctx.services.operations.listJobs(row.id, 25),
          collectors,
        }
      } catch (error) {
        toToolError(error)
      }
    },
  },
  {
    name: 'get_logs',
    description:
      'Retrieve recent logs for Rackonte: infrastructure/availability events and operation history by default (optionally filtered to one machine), audit logs with scope=audit (admin only), or all sources with scope=all (admin only). Supports action, since and before filters.',
    inputSchema: objectSchema({
      machine: { type: 'string', description: 'Optional machine id, display name or hostname' },
      scope: {
        type: 'string',
        enum: ['events', 'audit', 'operations', 'all'],
        default: 'events',
        description: 'Log source to return; audit and all require an administrator',
      },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      action: {
        type: 'string',
        description: 'Filter by exact audit action or operation action id',
      },
      since: { type: 'integer', description: 'Only entries at or after this epoch millisecond' },
      before: { type: 'integer', description: 'Only entries at or before this epoch millisecond' },
    }),
    role: 'authenticated',
    readOnly: true,
    destructive: false,
    schema: getLogsSchema,
    execute(args, ctx) {
      try {
        const scope = args.scope as 'events' | 'audit' | 'operations' | 'all'
        if (scope === 'audit' || scope === 'all') requireAdmin(ctx)
        const row = args.machine ? resolveMachine(ctx, args.machine as string) : null
        const limit = args.limit as number
        const now = Date.now()
        const before = (args.before as number | undefined) ?? now
        const since = args.since as number | undefined
        const action = args.action as string | undefined
        const includeEvents = scope === 'events' || scope === 'all'
        const includeAudit = scope === 'audit' || scope === 'all'
        const includeOperations = scope === 'operations' || scope === 'events' || scope === 'all'

        const eventRows = includeEvents
          ? ctx.services.db
              .select({ event: availabilityEvents, machineName: machines.displayName })
              .from(availabilityEvents)
              .innerJoin(machines, eq(machines.id, availabilityEvents.machineId))
              .where(
                and(
                  row ? eq(availabilityEvents.machineId, row.id) : undefined,
                  gte(availabilityEvents.at, since ?? 0),
                  lte(availabilityEvents.at, before),
                ),
              )
              .orderBy(desc(availabilityEvents.at))
              .limit(limit)
              .all()
              .filter((entry) => !action || entry.event.type === action)
              .map((entry) => ({
                ...ctx.services.machines.eventDto(entry.event),
                machineName: entry.machineName,
              }))
          : []

        const operationRows = includeOperations
          ? ctx.services.operations
              .listJobs(row?.id, Math.min(limit * 2, 400))
              .filter(
                (job) =>
                  job.createdAt >= (since ?? 0) &&
                  job.createdAt <= before &&
                  (!action || job.action === action),
              )
              .slice(0, limit)
          : []

        const auditRows = includeAudit
          ? ctx.services.audit
              .list(limit, before, action, {
                since,
                targetType: row ? 'machine' : undefined,
                targetId: row?.id,
              })
              .filter((entry) => entry.at >= (since ?? 0))
          : []

        return {
          ...(row
            ? {
                machine: {
                  id: row.id,
                  displayName: row.displayName,
                  hostname: row.hostname,
                },
              }
            : {}),
          scope,
          ...(includeEvents ? { events: eventRows } : {}),
          ...(includeOperations ? { operations: operationRows } : {}),
          ...(includeAudit ? { audit: auditRows } : {}),
        }
      } catch (error) {
        toToolError(error)
      }
    },
  },
  {
    name: 'create_enrollment_token',
    description:
      'Create a single-use enrollment token for installing Rackonte Agent on a new machine (admin only). Returns the token and ready-to-run install command. Use autoApprove=true to approve the new machine automatically, or bind a machine for a recovery token.',
    inputSchema: objectSchema({
      label: { type: 'string', maxLength: 60, default: 'mcp' },
      ttlSeconds: { type: 'integer', minimum: 60, maximum: 86400, default: 3600 },
      autoApprove: { type: 'boolean', default: false },
      kind: { type: 'string', enum: ['enroll', 'recover'], default: 'enroll' },
      machine: {
        type: 'string',
        description: 'Existing machine id/name for kind=recover',
      },
    }),
    role: 'admin',
    readOnly: false,
    destructive: false,
    schema: createEnrollmentTokenSchema,
    execute(args, ctx) {
      try {
        requireAdmin(ctx)
        assertMutationAllowed(ctx)
        const kind = args.kind as 'enroll' | 'recover'
        const machine = args.machine ? resolveMachine(ctx, args.machine as string) : null
        if (kind === 'recover' && !machine) {
          throw new McpToolError(
            'machine_required',
            'Recovery tokens must be bound to a machine',
            400,
          )
        }
        const created = ctx.services.enrollment.createToken({
          label: (args.label as string) || 'mcp',
          ttlSeconds: args.ttlSeconds as number,
          autoApprove: args.autoApprove as boolean,
          kind,
          machineId: machine?.id ?? null,
          createdBy: ctx.principal.userId ?? ctx.principal.actorId,
        })
        ctx.services.audit.log(
          { type: ctx.principal.actorType, id: ctx.principal.actorId, ip: ctx.ip },
          'enrollment_token.created',
          { type: 'enrollment_token', id: created.id },
          {
            machineId: created.machineId,
            kind: created.kind,
            ttlSeconds: args.ttlSeconds,
            via: 'mcp',
          },
        )
        const base = ctx.config.appUrl.replace(/\/+$/, '')
        return {
          ...created,
          approvalRequired: !created.autoApprove && kind !== 'recover',
          installCommand: `curl -fsSL '${base}/install.sh?token=${created.token}' | sudo sh`,
          recoveryInstallCommand:
            kind === 'recover'
              ? `curl -fsSL '${base}/install.sh?token=${created.token}&recover=1' | sudo sh`
              : undefined,
        }
      } catch (error) {
        toToolError(error)
      }
    },
  },
  {
    name: 'list_backups',
    description:
      'List database backup states with status, timestamps, size, checksum, trigger, error and offsite (S3) copy status.',
    inputSchema: objectSchema({
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 20 },
    }),
    role: 'authenticated',
    readOnly: true,
    destructive: false,
    schema: listBackupsSchema,
    execute(args, ctx) {
      return {
        backups: ctx.services.backups.list(args.limit as number),
      }
    },
  },
  {
    name: 'create_backup',
    description:
      'Create a new manual SQLite database backup (admin only). By default the backup runs in the background and returns a pending record; poll list_backups for status. Set wait=true to wait for completion and integrity verification.',
    inputSchema: objectSchema({
      wait: { type: 'boolean', default: false },
    }),
    role: 'admin',
    readOnly: false,
    destructive: false,
    schema: createBackupSchema,
    execute: async (args, ctx) => {
      try {
        requireAdmin(ctx)
        assertMutationAllowed(ctx)
        if (args.wait) {
          const backup = await ctx.services.backups.create('manual')
          ctx.services.audit.log(
            { type: ctx.principal.actorType, id: ctx.principal.actorId, ip: ctx.ip },
            'backup.created',
            { type: 'backup', id: backup.id },
            { sizeBytes: backup.sizeBytes, status: backup.status, via: 'mcp' },
          )
          return { backup }
        }
        const backup = ctx.services.backups.startManual('manual')
        ctx.services.audit.log(
          { type: ctx.principal.actorType, id: ctx.principal.actorId, ip: ctx.ip },
          'backup.created',
          { type: 'backup', id: backup.id },
          { sizeBytes: backup.sizeBytes, status: backup.status, via: 'mcp' },
        )
        return {
          backup,
          message: 'Backup started in the background. Use list_backups to track progress.',
        }
      } catch (error) {
        toToolError(error)
      }
    },
  },
  {
    name: 'refresh_latency_probes',
    description:
      'Request an immediate latency probe refresh for one machine (admin only). Queues an agent.latency_refresh command for the connected agent and returns the operation job.',
    inputSchema: objectSchema(
      { machine: { type: 'string', description: 'Machine id, display name or hostname' } },
      ['machine'],
    ),
    role: 'admin',
    readOnly: false,
    destructive: false,
    schema: machineArgumentSchema,
    execute(args, ctx) {
      try {
        requireAdmin(ctx)
        assertMutationAllowed(ctx)
        const row = resolveMachine(ctx, args.machine as string)
        const job = ctx.services.operations.createOperation({
          machineId: row.id,
          actionId: 'agent.latency_refresh',
          params: {},
          actor: ctx.principal.userId ?? ctx.principal.actorId,
        })
        return {
          machine: { id: row.id, displayName: row.displayName, hostname: row.hostname },
          job,
        }
      } catch (error) {
        toToolError(error)
      }
    },
  },
  {
    name: 'get_machine_usage',
    description:
      'Get current CPU, memory, storage/filesystems, disks, network and GPU usage for one machine plus averages (and CPU/temperature ranges) over the last 5 minutes, 30 minutes, 1 hour and 6 hours.',
    inputSchema: objectSchema(
      { machine: { type: 'string', description: 'Machine id, display name or hostname' } },
      ['machine'],
    ),
    role: 'authenticated',
    readOnly: true,
    destructive: false,
    schema: machineArgumentSchema,
    execute(args, ctx) {
      try {
        const row = resolveMachine(ctx, args.machine as string)
        const usage = machineUsageSummary(ctx.services.db, row.id, Date.now())
        const interfaces = ctx.services.db
          .select()
          .from(networkInterfaces)
          .where(eq(networkInterfaces.machineId, row.id))
          .all()
        const summary = ctx.services.machines.summary(
          row,
          ctx.services.machines.detail(row.id).activeIncidents,
        )
        return {
          machine: {
            id: row.id,
            displayName: row.displayName,
            hostname: row.hostname,
            status: summary.status,
            platform: summary.platform,
            os: summary.os,
            osVersion: summary.osVersion,
            architecture: summary.architecture,
          },
          ...usage,
          interfaces,
        }
      } catch (error) {
        toToolError(error)
      }
    },
  },
]

export function listMcpTools(): Array<{
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: {
    title?: string
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint?: boolean
  }
}> {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      readOnlyHint: tool.readOnly,
      destructiveHint: tool.destructive,
      idempotentHint: tool.readOnly,
    },
  }))
}

export async function executeMcpTool(
  name: string,
  rawArgs: unknown,
  ctx: McpToolContext,
): Promise<{ result?: unknown; error?: { code: string; message: string } }> {
  const tool = tools.find((entry) => entry.name === name)
  if (!tool) {
    return { error: { code: 'unknown_tool', message: `Unknown tool: ${name}` } }
  }
  const parsed = tool.schema.safeParse(rawArgs ?? {})
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return {
      error: {
        code: 'invalid_arguments',
        message: issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid tool arguments',
      },
    }
  }
  try {
    if (tool.role === 'admin') requireAdmin(ctx)
    const result = await tool.execute(parsed.data as Record<string, unknown>, ctx)
    return { result }
  } catch (error) {
    if (error instanceof McpToolError) {
      return { error: { code: error.code, message: error.message } }
    }
    if (error instanceof Error) {
      const known = error as Error & { code?: string }
      return {
        error: {
          code: known.code ?? 'tool_failed',
          message: error.message,
        },
      }
    }
    return { error: { code: 'tool_failed', message: String(error) } }
  }
}
