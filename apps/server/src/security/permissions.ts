import type { ActionDefinition } from '@monitoring/provisioning'
import type { AppConfig, OperatingMode } from '../config.ts'
import type { ExternalOperation } from '../services/execution.ts'

/**
 * Central permission policy.
 *
 * This module intentionally contains no I/O. HTTP middleware, domain services,
 * background workers and WebSocket handlers call these pure decisions so that
 * authorization (who may ask) stays separate from operational availability
 * (whether the request can be carried out right now).
 */

export type UserRole = 'admin' | 'viewer'
export type RouteRequirement = 'authenticated' | 'admin' | 'admin-fresh'

export type PermissionCategory =
  'authentication' | 'authorization' | 'configuration' | 'availability' | 'demonstration'

export type PermissionReasonCode =
  | 'allowed'
  | 'unauthorized'
  | 'forbidden'
  | 'reauth_required'
  | 'two_factor_required'
  | 'demo_mode'
  | 'management_disabled'
  | 'provisioning_disabled'
  | 'machine_management_disabled'
  | 'agent_offline'
  | 'agent_capability_missing'
  | 'ssh_management_incomplete'
  | 'host_key_not_approved'
  | 'host_not_allowed'
  | 'target_not_authorized'
  | 'sudo_unavailable'
  | 'worker_unavailable'
  | 'wol_not_configured'
  | 'wol_relay_required'
  | 'unsupported_operation'
  | 'unsupported_platform'

export interface PermissionDecision {
  allowed: boolean
  code: PermissionReasonCode
  message: string
  category: PermissionCategory
  /** Suggested HTTP status when a route or service exposes the denial. */
  status: 200 | 401 | 403 | 409 | 422 | 503
}

export const FRESH_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000

export function permissionAllowed(): PermissionDecision {
  return {
    allowed: true,
    code: 'allowed',
    message: 'Allowed',
    category: 'authorization',
    status: 200,
  }
}

export function permissionDenied(
  code: PermissionReasonCode,
  message: string,
  category: PermissionCategory,
  status: PermissionDecision['status'],
): PermissionDecision {
  return { allowed: false, code, message, category, status }
}

export interface PolicyContext {
  operatingMode: OperatingMode
  managementEnabled: boolean
  provisioningEnabled: boolean
  demoMode: boolean
}

export function policyContext(
  config: Pick<
    AppConfig,
    'operatingMode' | 'managementEnabled' | 'provisioningEnabled' | 'demoMode'
  >,
): PolicyContext {
  return {
    operatingMode: config.operatingMode,
    managementEnabled: config.managementEnabled,
    provisioningEnabled: config.provisioningEnabled,
    demoMode: config.demoMode,
  }
}

export interface UserAccessInput {
  role?: UserRole | string | null
  sessionCreatedAt?: number | string | Date | null
  requirement: RouteRequirement
  twoFactorRequired?: boolean
  twoFactorEnabled?: boolean
  now?: number
}

export function evaluateUserAccess(input: UserAccessInput): PermissionDecision {
  if (!input.role) {
    return permissionDenied('unauthorized', 'Authentication required', 'authentication', 401)
  }
  if (input.requirement === 'authenticated') return permissionAllowed()
  if (input.role !== 'admin') {
    return permissionDenied('forbidden', 'Administrator role required', 'authorization', 403)
  }
  if (input.twoFactorRequired && !input.twoFactorEnabled) {
    return permissionDenied(
      'two_factor_required',
      'Two-factor authentication is required for administrator accounts',
      'authentication',
      403,
    )
  }
  if (input.requirement === 'admin') return permissionAllowed()

  const createdAt =
    input.sessionCreatedAt instanceof Date
      ? input.sessionCreatedAt.getTime()
      : typeof input.sessionCreatedAt === 'number'
        ? input.sessionCreatedAt
        : input.sessionCreatedAt
          ? new Date(input.sessionCreatedAt).getTime()
          : Number.NaN
  const now = input.now ?? Date.now()
  if (!Number.isFinite(createdAt) || now - createdAt >= FRESH_SESSION_MAX_AGE_MS) {
    return permissionDenied(
      'reauth_required',
      'Sign in again: this operation requires a session younger than 24 hours',
      'authentication',
      403,
    )
  }
  return permissionAllowed()
}

export function evaluateDemonstrationExecution(
  config: Pick<AppConfig, 'demoMode'>,
  _operation: ExternalOperation,
): PermissionDecision {
  if (!config.demoMode) return permissionAllowed()
  return permissionDenied(
    'demo_mode',
    'This action is disabled in demonstration mode because it could contact real infrastructure.',
    'demonstration',
    403,
  )
}

export function evaluateManagementEnabled(
  config: Pick<AppConfig, 'managementEnabled'>,
): PermissionDecision {
  if (config.managementEnabled) return permissionAllowed()
  return permissionDenied(
    'management_disabled',
    'Remote management is disabled: this installation is in monitoring-only mode',
    'configuration',
    403,
  )
}

export function evaluateProvisioningEnabled(
  config: Pick<AppConfig, 'provisioningEnabled'>,
): PermissionDecision {
  if (config.provisioningEnabled) return permissionAllowed()
  return permissionDenied(
    'provisioning_disabled',
    'SSH provisioning is disabled on this server',
    'configuration',
    403,
  )
}

export interface MachineOperationMachine {
  status: string
  platform?: string | null
  managementEnabled: boolean
  capabilities: string[]
  sshHost: string | null
  sshPort: number | null
  sshUsername: string | null
  sshCredentialRef: string | null
  sshHostKeyFingerprint: string | null
  passwordlessSudo: boolean | null
}

export interface MachineOperationContext {
  managementEnabled: boolean
  provisioningEnabled: boolean
  provisioningHostsAllowed: boolean
  hostKeyApproved: boolean
  authorized: (kind: 'service' | 'backup') => boolean
  /** Checked for container actions when provided; defaults to authorized-style lookup. */
  targetAuthorized?: (kind: 'service' | 'container' | 'backup', target?: string) => boolean
}

export interface MachineOperationInput {
  machine: MachineOperationMachine
  action: Pick<ActionDefinition, 'id' | 'executor' | 'requiredCapabilities'>
  context: MachineOperationContext
}

/**
 * Evaluate whether a machine operation is allowed by configuration, machine
 * capability and trust state. The returned reason codes are stable; messages
 * remain user-facing descriptions.
 */
export function evaluateMachineOperation(input: MachineOperationInput): PermissionDecision {
  const { action, context, machine } = input
  if (!context.managementEnabled) {
    return permissionDenied(
      'management_disabled',
      'Remote management is disabled: this installation is in monitoring-only mode',
      'configuration',
      403,
    )
  }
  if (action.executor === 'agent') {
    if (machine.platform === 'windows' && !machine.managementEnabled) {
      return permissionDenied(
        'machine_management_disabled',
        'Remote management is not enabled',
        'configuration',
        422,
      )
    }
    if (machine.status !== 'online' && machine.status !== 'degraded') {
      return permissionDenied('agent_offline', 'Agent is not connected', 'availability', 422)
    }
    if (!machine.capabilities.includes('commands')) {
      return permissionDenied(
        'agent_capability_missing',
        'Agent does not accept commands',
        'availability',
        422,
      )
    }
    return permissionAllowed()
  }
  if (!machine.managementEnabled) {
    return permissionDenied(
      'machine_management_disabled',
      'Remote management is not enabled',
      'configuration',
      422,
    )
  }
  if (!machine.sshHost || !machine.sshUsername || !machine.sshCredentialRef) {
    return permissionDenied(
      'ssh_management_incomplete',
      'SSH management is incomplete',
      'configuration',
      422,
    )
  }
  if (!context.hostKeyApproved) {
    return permissionDenied(
      'host_key_not_approved',
      'SSH host key is not approved',
      'configuration',
      422,
    )
  }
  if (!context.provisioningHostsAllowed) {
    return permissionDenied(
      'host_not_allowed',
      'No SSH hosts are allowlisted',
      'configuration',
      422,
    )
  }
  if (action.id.startsWith('service.') || action.id === 'backup.run') {
    const kind = action.id === 'backup.run' ? 'backup' : 'service'
    if (!context.authorized(kind)) {
      return permissionDenied(
        'target_not_authorized',
        kind === 'backup'
          ? 'No backup action is authorized for this machine'
          : 'No service actions are authorized for this machine',
        'authorization',
        403,
      )
    }
  }
  if (action.id.startsWith('container.') && context.targetAuthorized) {
    if (!context.targetAuthorized('container')) {
      return permissionDenied(
        'target_not_authorized',
        'No container actions are authorized for this machine',
        'authorization',
        403,
      )
    }
  }
  if (action.requiredCapabilities.includes('sudo') && machine.passwordlessSudo === false) {
    return permissionDenied(
      'sudo_unavailable',
      'Passwordless sudo is not available',
      'availability',
      422,
    )
  }
  return permissionAllowed()
}

/** Whether a management request may change machine management configuration. */
export function evaluateManagementConfiguration(
  config: Pick<AppConfig, 'managementEnabled'>,
): PermissionDecision {
  return evaluateManagementEnabled(config)
}

export function decisionToErrorBody(decision: PermissionDecision) {
  return { error: { code: decision.code, message: decision.message } }
}
