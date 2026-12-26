import { z } from 'zod'
import { CollectorConfigSchema } from './messages.ts'

export const EnrollmentRequestSchema = z.object({
  token: z.string().min(8).max(200),
  machineId: z.string().min(8).max(128).optional(),
  hostname: z.string().min(1).max(255),
  os: z.string().min(1).max(120),
  osVersion: z.string().max(128).optional(),
  kernel: z.string().max(256).optional(),
  arch: z.string().min(1).max(40),
  agentVersion: z.string().min(1).max(40),
  protocolVersion: z.number().int().positive(),
  hardwareSummary: z.string().max(1000).nullable().optional(),
  bootId: z.string().max(200).nullable().optional(),
  platform: z.string().max(32).optional(),
})

export type EnrollmentRequest = z.infer<typeof EnrollmentRequestSchema>

export const EnrollmentResponseSchema = z.object({
  machineId: z.string().min(1),
  credential: z.string().min(20),
  serverTime: z.number().int(),
  status: z.enum(['online', 'pending']),
  /** Protocol version the server speaks; optional for older servers. */
  protocolVersion: z.number().int().positive().optional(),
  /** Initial live configuration; optional for older servers. */
  config: CollectorConfigSchema.optional(),
})

export type EnrollmentResponse = z.infer<typeof EnrollmentResponseSchema>
