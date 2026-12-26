import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../auth/types.ts'
import type { AppConfig } from '../config.ts'
import { ApiError } from './errors.ts'

/**
 * Demonstration HTTP policy.
 *
 * Demonstration installations run with synthetic machines. Read-only viewing
 * is always available. Mutations are denied unless they are explicitly known
 * to be local-only: authentication, preferences, incident/alert bookkeeping
 * and local inventory metadata. New mutation routes are therefore blocked by
 * default until someone deliberately classifies them.
 *
 * This middleware is only the first line of defence. Background workers,
 * WebSocket handlers and internal service calls do not pass through it, so
 * every external side effect also checks `assertExternalExecutionAllowed` in
 * `services/execution.ts` immediately before executing.
 */
export function demoModeGuard(config: AppConfig): MiddlewareHandler<AppEnv> {
  if (!config.demoMode) return async (_c, next) => next()
  return async (c, next) => {
    if (demoMutationAllowed(c.req.method, c.req.path)) return next()
    throw new ApiError(
      403,
      'demo_mode',
      'This action is disabled in demonstration mode because it could contact real infrastructure.',
    )
  }
}

interface Rule {
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: RegExp
}

const LOCAL_ONLY_MUTATIONS: Rule[] = [
  // Sign-in and sign-out are local authentication flows.
  { method: 'POST', path: /^\/api\/v1\/auth\/.+$/ },
  // Dashboard and collector settings are stored in the local database.
  { method: 'PATCH', path: /^\/api\/v1\/settings\/[^/]+\/?$/ },
  // Local incident and alert state.
  { method: 'POST', path: /^\/api\/v1\/incidents\/[^/]+\/(acknowledge|resolve)\/?$/ },
  { method: 'PATCH', path: /^\/api\/v1\/alert-rules\/[^/]+\/?$/ },
  // Notification destinations may be edited locally; delivery and tests are
  // separate routes below and are always denied.
  { method: 'POST', path: /^\/api\/v1\/notifications\/?$/ },
  { method: 'PATCH', path: /^\/api\/v1\/notifications\/[^/]+\/?$/ },
  { method: 'DELETE', path: /^\/api\/v1\/notifications\/[^/]+\/?$/ },
  // Inventory metadata and local service labels.
  { method: 'PATCH', path: /^\/api\/v1\/machines\/[^/]+\/?$/ },
  { method: 'PATCH', path: /^\/api\/v1\/services\/[^/]+\/[^/]+\/?$/ },
  // Quotas are computed from local data.
  { method: 'POST', path: /^\/api\/v1\/quotas\/?$/ },
  { method: 'PATCH', path: /^\/api\/v1\/quotas\/[^/]+\/?$/ },
  { method: 'DELETE', path: /^\/api\/v1\/quotas\/[^/]+\/?$/ },
  // Local release compatibility preview. It does not dispatch anything.
  { method: 'POST', path: /^\/api\/v1\/agent-releases\/preview\/?$/ },
  // Local database backup management. Offsite upload is denied below at the
  // execution boundary and the explicit sync route is not on this allowlist.
  { method: 'POST', path: /^\/api\/v1\/backups\/?$/ },
  { method: 'POST', path: /^\/api\/v1\/backups\/[^/]+\/retry\/?$/ },
  { method: 'DELETE', path: /^\/api\/v1\/backups\/[^/]+\/?$/ },
  // Centralized agent configuration is stored locally and simulated for
  // synthetic machines in demonstration mode. No real agent is contacted.
  { method: 'PATCH', path: /^\/api\/v1\/agent-configuration\/defaults\/?$/ },
  { method: 'POST', path: /^\/api\/v1\/agent-configuration\/defaults\/preview\/?$/ },
  { method: 'POST', path: /^\/api\/v1\/agent-configuration\/profiles\/?$/ },
  { method: 'POST', path: /^\/api\/v1\/agent-configuration\/profiles\/preview\/?$/ },
  { method: 'POST', path: /^\/api\/v1\/agent-configuration\/profiles\/[^/]+\/preview\/?$/ },
  { method: 'POST', path: /^\/api\/v1\/agent-configuration\/profiles\/[^/]+\/duplicate\/?$/ },
  { method: 'PATCH', path: /^\/api\/v1\/agent-configuration\/profiles\/[^/]+\/?$/ },
  { method: 'DELETE', path: /^\/api\/v1\/agent-configuration\/profiles\/[^/]+\/?$/ },
  { method: 'PATCH', path: /^\/api\/v1\/machines\/[^/]+\/configuration\/?$/ },
  {
    method: 'POST',
    path: /^\/api\/v1\/machines\/[^/]+\/configuration\/(preview|reset|retry|rollback\/preview|rollback)\/?$/,
  },
  { method: 'POST', path: /^\/api\/v1\/agent-configuration\/bulk\/(preview|apply)\/?$/ },
  // Software update preferences, synthetic discovery and local cache metadata.
  // Real artifact downloads are still denied at the service execution boundary.
  { method: 'PATCH', path: /^\/api\/v1\/software-updates\/settings\/?$/ },
  { method: 'POST', path: /^\/api\/v1\/software-updates\/check\/?$/ },
  { method: 'PATCH', path: /^\/api\/v1\/software-updates\/preferences\/?$/ },
  { method: 'POST', path: /^\/api\/v1\/software-updates\/import-local\/?$/ },
  { method: 'POST', path: /^\/api\/v1\/software-updates\/artifacts\/[^/]+\/(verify|pin)\/?$/ },
  { method: 'DELETE', path: /^\/api\/v1\/software-updates\/artifacts\/[^/]+\/?$/ },
  { method: 'POST', path: /^\/api\/v1\/software-updates\/cache\/enforce-retention\/?$/ },
]

export function demoMutationAllowed(method: string, path: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true
  return LOCAL_ONLY_MUTATIONS.some(
    (rule) => rule.method === method && rule.path.test(path.split('?')[0] ?? path),
  )
}
