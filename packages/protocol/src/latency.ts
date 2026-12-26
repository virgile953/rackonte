import { z } from 'zod'

export const LATENCY_TRANSPORTS = ['tailscale', 'lan', 'private', 'public'] as const
export type LatencyTransport = (typeof LATENCY_TRANSPORTS)[number]

export const LATENCY_METHODS = ['icmp', 'tcp', 'tailscale'] as const
export type LatencyMethod = (typeof LATENCY_METHODS)[number]

export const LATENCY_RESOLUTIONS = ['1m', '5m', '1h', '1d'] as const
export type LatencyResolution = (typeof LATENCY_RESOLUTIONS)[number]

export const LatencyMeasurementSchema = z.object({
  targetMachineId: z.string().min(8).max(128),
  transport: z.enum(LATENCY_TRANSPORTS),
  method: z.enum(LATENCY_METHODS),
  address: z.string().min(1).max(255),
  observedAt: z.number().int().nonnegative(),
  minRttMs: z.number().finite().nonnegative().nullable(),
  avgRttMs: z.number().finite().nonnegative().nullable(),
  maxRttMs: z.number().finite().nonnegative().nullable(),
  jitterMs: z.number().finite().nonnegative().nullable(),
  packetLossPct: z.number().finite().min(0).max(100).nullable(),
  probeCount: z.number().int().min(0).max(64),
  successCount: z.number().int().min(0).max(64),
  reachable: z.boolean(),
  directConnection: z.boolean().nullable(),
  relayed: z.boolean().nullable(),
  error: z.string().max(512).nullable(),
})
export type LatencyMeasurementReport = z.infer<typeof LatencyMeasurementSchema>

export const LatencyReportMessageSchema = z.object({
  type: z.literal('latency_report'),
  bootId: z.string().min(1).max(128),
  sessionId: z.string().min(8).max(128),
  batchId: z.string().min(8).max(128),
  observedAt: z.number().int().nonnegative(),
  measurements: z.array(LatencyMeasurementSchema).max(64),
})
export type LatencyReportMessage = z.infer<typeof LatencyReportMessageSchema>

export const AgentCommandKinds = [
  'refresh_inventory',
  'refresh_collectors',
  'refresh_services',
  'refresh_containers',
  'refresh_updates',
  'latency_refresh',
  'speedtest_start',
  'speedtest_cancel',
  'speedtest_probe',
  'self_uninstall',
  'agent_update',
] as const
export type AgentCommandKind = (typeof AgentCommandKinds)[number]

export const AgentCommandResultMessageSchema = z.object({
  type: z.literal('command_result'),
  bootId: z.string().min(1).max(128),
  sessionId: z.string().min(8).max(128),
  requestId: z.string().min(8).max(128),
  ok: z.boolean(),
  completedAt: z.number().int().nonnegative(),
  error: z.string().max(512).nullable(),
  result: z.record(z.string(), z.unknown()).nullable().optional(),
})
export type AgentCommandResultMessage = z.infer<typeof AgentCommandResultMessageSchema>

export const AgentUpdateCommandPayloadSchema = z
  .object({
    requestId: z.string().min(8).max(128),
    version: z
      .string()
      .max(64)
      .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
    platform: z.literal('windows'),
    arch: z.literal('amd64'),
    checksum: z.string().regex(/^[a-f0-9]{64}$/),
    operation: z.enum(['update', 'rollback']).optional(),
    rollbackVersion: z
      .string()
      .max(64)
      .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const operation = value.operation ?? 'update'
    if (operation === 'update' && value.rollbackVersion !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['rollbackVersion'],
        message: 'update payloads must not include rollbackVersion',
      })
    }
    if (operation === 'rollback') {
      if (!value.rollbackVersion) {
        context.addIssue({
          code: 'custom',
          path: ['rollbackVersion'],
          message: 'rollback payloads require rollbackVersion',
        })
      } else if (value.rollbackVersion === value.version) {
        context.addIssue({
          code: 'custom',
          path: ['rollbackVersion'],
          message: 'rollbackVersion must differ from the target version',
        })
      }
    }
  })
export type AgentUpdateCommandPayload = z.infer<typeof AgentUpdateCommandPayloadSchema>

export const ServerCommandSchema = z
  .object({
    type: z.literal('command'),
    requestId: z.string().min(8).max(128),
    command: z.enum(AgentCommandKinds),
    payload: z.record(z.string(), z.unknown()),
    deadline: z.number().int().nonnegative(),
  })
  .superRefine((value, context) => {
    if (value.command !== 'agent_update') return
    const parsed = AgentUpdateCommandPayloadSchema.safeParse(value.payload)
    if (!parsed.success) {
      context.addIssue({
        code: 'custom',
        path: ['payload'],
        message: 'agent_update payload must contain only the strict approved update fields',
      })
    }
  })
export type ServerCommand = z.infer<typeof ServerCommandSchema>

export const LatencyPlanTargetSchema = z.object({
  targetMachineId: z.string().min(8).max(128),
  transport: z.enum(LATENCY_TRANSPORTS),
  method: z.enum(LATENCY_METHODS),
  address: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535).nullable(),
  intervalSeconds: z.number().int().min(30).max(3600),
  offsetSeconds: z.number().int().min(0).max(3600),
})
export type LatencyPlanTarget = z.infer<typeof LatencyPlanTargetSchema>

export const ServerLatencyPlanSchema = z.object({
  type: z.literal('latency_plan'),
  revision: z.string().min(1).max(128),
  targets: z.array(LatencyPlanTargetSchema).max(64),
})
export type ServerLatencyPlan = z.infer<typeof ServerLatencyPlanSchema>
