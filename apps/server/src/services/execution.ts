import type { AppConfig } from '../config.ts'
import { evaluateDemonstrationExecution } from '../security/permissions.ts'

/**
 * External execution boundaries.
 *
 * Demonstration installations must remain useful without ever reaching real
 * infrastructure. HTTP path filtering is a convenience for the dashboard, but
 * it is not sufficient on its own: new routes, background workers and
 * WebSocket handlers can all trigger work without passing through the API
 * middleware. Every boundary below is checked again immediately before the
 * side effect, so a missed route cannot start a real operation.
 */
export type ExternalOperation =
  | 'backup-s3'
  | 'server-update'
  | 'agent-command'
  | 'agent-configuration-publish'
  | 'connectivity-probe'
  | 'enrollment'
  | 'machine-operation'
  | 'notification-delivery'
  | 'provisioning'
  | 'speedtest'
  | 'synthetic-monitor'
  | 'wake-on-lan'

export class DemoModeError extends Error {
  readonly code = 'demo_mode'
  readonly status = 403

  constructor(readonly operation: ExternalOperation) {
    super(
      'This action is disabled in demonstration mode because it could contact real infrastructure.',
    )
    this.name = 'DemoModeError'
  }
}

export function externalExecutionAllowed(config: Pick<AppConfig, 'demoMode'>): boolean {
  return evaluateDemonstrationExecution(config, 'machine-operation').allowed
}

export function assertExternalExecutionAllowed(
  config: Pick<AppConfig, 'demoMode'>,
  operation: ExternalOperation,
): void {
  if (!evaluateDemonstrationExecution(config, operation).allowed) throw new DemoModeError(operation)
}
