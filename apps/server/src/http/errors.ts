import type { Hono } from 'hono'
import type { AppEnv } from '../auth/types.ts'
import type { Logger } from '../logger.ts'

/**
 * Errors that are safe to expose to API clients.
 *
 * The status and code are part of the public HTTP contract: keep them stable
 * when moving route handlers between modules.
 */
export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * Domain errors raised by services use their class name as the discriminator
 * because the service layer does not depend on HTTP status codes.
 */
const DOMAIN_ERROR_NAMES = new Set([
  'AgentConfigurationError',
  'AgentUpdateError',
  'EnrollmentError',
  'ProvisioningError',
  'OperationsError',
  'LatencyError',
  'MachineDeletionError',
  'SpeedtestError',
  'RolloutError',
  'DemoModeError',
  'BackupSettingsError',
  'BackupActionError',
])

export function registerErrorHandler(app: Hono<AppEnv>, logger: Logger): void {
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return c.json({ error: { code: error.code, message: error.message } }, error.status)
    }
    if (error instanceof Error && DOMAIN_ERROR_NAMES.has(error.name)) {
      const known = error as Error & { code: string; status: number }
      return c.json({ error: { code: known.code, message: error.message } }, known.status as never)
    }
    if (error instanceof Error && error.name === 'MachineNotFoundError') {
      return c.json({ error: { code: 'machine_not_found', message: error.message } }, 404)
    }
    logger.error('http.unhandled_error', {
      path: c.req.path,
      method: c.req.method,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : null,
    })
    return c.json({ error: { code: 'internal_error', message: 'Internal server error' } }, 500)
  })
}
