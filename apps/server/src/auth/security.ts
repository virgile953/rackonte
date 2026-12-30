import { isIP } from 'node:net'
import { createMiddleware } from 'hono/factory'
import type { AppConfig } from '../config.ts'
import type { Logger } from '../logger.ts'
import { clientIp } from '../rate-limit.ts'
import type { AppEnv } from './types.ts'

function normalizeIp(raw: string | null): string | null {
  if (!raw) return null
  let value = raw.trim()
  if (value.startsWith('[') && value.includes(']')) value = value.slice(1, value.indexOf(']'))
  if (value.startsWith('::ffff:')) value = value.slice(7)
  if (value.includes('%')) value = value.split('%')[0] ?? value
  return isIP(value) ? value : null
}

export function isPrivateAddress(raw: string | null): boolean {
  const ip = normalizeIp(raw)
  if (!ip) return false
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split('.').map(Number)
    if (a === 10 || a === 127) return true
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a === 0) return true
    return false
  }
  const lower = ip.toLowerCase()
  if (lower === '::1' || lower === '::') return true
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true
  if (
    lower.startsWith('fe8') ||
    lower.startsWith('fe9') ||
    lower.startsWith('fea') ||
    lower.startsWith('feb')
  ) {
    return true
  }
  return false
}

export function requestContext(config: AppConfig, logger: Logger) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const remoteAddress = c.env?.remoteAddress ?? null
    const ip = clientIp(c.req.raw.headers, remoteAddress, config.trustedProxies)
    const requestId = crypto.randomUUID()
    c.set('requestId', requestId)
    c.set('remoteAddress', remoteAddress)
    c.set('clientIp', ip)
    c.header('x-request-id', requestId)
    const started = performance.now()
    await next()
    const durationMs = Math.round(performance.now() - started)
    if (!c.req.path.startsWith('/assets/')) {
      logger.info('http.request', {
        requestId,
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        durationMs,
        ip,
      })
    }
  })
}

export function securityHeaders(config: AppConfig) {
  return createMiddleware<AppEnv>(async (c, next) => {
    await next()
    const headers = c.res.headers
    headers.set('x-content-type-options', 'nosniff')
    headers.set('x-frame-options', 'DENY')
    headers.set('referrer-policy', 'no-referrer')
    headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()')
    headers.set('cross-origin-opener-policy', 'same-origin')
    if (config.isProduction) {
      headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains')
      headers.set(
        'content-security-policy',
        [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          "font-src 'self' data:",
          "connect-src 'self' ws: wss:",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'self'",
          "frame-ancestors 'none'",
        ].join('; '),
      )
    }
    if (c.req.path.startsWith('/api/')) headers.set('cache-control', 'no-store')
  })
}

export function privateNetworkGate(config: AppConfig) {
  return createMiddleware<AppEnv>(async (c, next) => {
    if (config.dashboardPublic) return next()
    const path = c.req.path
    // These endpoints are credential-gated and must remain reachable for agents
    // and manual installs that live outside the private network.
    const agentPaths = [
      '/api/v1/health',
      '/api/v1/ready',
      '/api/v1/agents/enroll',
      '/api/v1/agents/download',
      '/api/v1/agents/release-manifest',
      '/api/v1/auth/providers',
      '/install.sh',
      '/install.ps1',
    ]
    const mcpPaths = [
      '/mcp',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/api/mcp/oauth/register',
      '/api/mcp/oauth/authorize',
      '/api/mcp/oauth/token',
      '/api/mcp/oauth/revoke',
    ]
    if (agentPaths.includes(path) || mcpPaths.includes(path)) return next()
    const ip = c.get('clientIp')
    if (!isPrivateAddress(ip)) {
      return c.json(
        {
          error: {
            code: 'private_network_required',
            message: 'This dashboard is restricted to the private network.',
          },
        },
        403,
      )
    }
    return next()
  })
}

export function csrfProtection(config: AppConfig) {
  return createMiddleware<AppEnv>(async (c, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next()
    const origin = c.req.header('origin')
    if (origin && !config.trustedOrigins.includes(origin)) {
      return c.json({ error: { code: 'invalid_origin', message: 'Origin is not allowed' } }, 403)
    }
    if (c.req.header('sec-fetch-site') === 'cross-site') {
      return c.json(
        { error: { code: 'invalid_origin', message: 'Cross-site request refused' } },
        403,
      )
    }
    return next()
  })
}

export function noStore() {
  return createMiddleware<AppEnv>(async (c, next) => {
    await next()
    c.header('cache-control', 'no-store')
  })
}
