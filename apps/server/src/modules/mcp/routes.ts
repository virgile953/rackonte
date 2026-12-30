import { user } from '@monitoring/database'
import { eq } from 'drizzle-orm'
import type { Hono } from 'hono'
import type { AppEnv } from '../../auth/types.ts'
import type { AppDependencies } from '../../http/types.ts'
import {
  DEFAULT_MCP_SCOPE,
  type McpOAuthClient,
  McpOAuthError,
  McpOAuthService,
} from '../../services/mcp/oauth.ts'
import { handleMcpRequest, type McpProtocolContext } from '../../services/mcp/protocol.ts'

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function baseUrl(deps: AppDependencies): string {
  return deps.config.appUrl.replace(/\/+$/, '')
}

function disabledResponse() {
  return Response.json(
    { error: { code: 'mcp_disabled', message: 'The MCP server is disabled' } },
    { status: 404 },
  )
}

function protectedResourceMetadata(deps: AppDependencies) {
  const base = baseUrl(deps)
  return {
    resource: `${base}/mcp`,
    resource_name: 'Rackonte MCP',
    authorization_servers: [base],
    scopes_supported: [DEFAULT_MCP_SCOPE],
    bearer_methods_supported: ['header'],
  }
}

function authorizationServerMetadata(deps: AppDependencies) {
  const base = baseUrl(deps)
  return {
    issuer: base,
    authorization_endpoint: `${base}/api/mcp/oauth/authorize`,
    token_endpoint: `${base}/api/mcp/oauth/token`,
    registration_endpoint: `${base}/api/mcp/oauth/register`,
    revocation_endpoint: `${base}/api/mcp/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [DEFAULT_MCP_SCOPE],
  }
}

function redirectError(
  redirectUri: string,
  error: string,
  description?: string,
  state?: string,
): Response {
  const destination = new URL(redirectUri)
  destination.searchParams.set('error', error)
  if (description) destination.searchParams.set('error_description', description)
  if (state) destination.searchParams.set('state', state)
  return new Response(null, { status: 302, headers: { location: destination.toString() } })
}

function consentPage(input: {
  client: McpOAuthClient
  userEmail: string
  userName: string
  role: string
  redirectUri: string
  scope: string
  state?: string
  codeChallenge: string
}): string {
  const hidden = (name: string, value: string) =>
    `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}" />`
  const adminNote =
    input.role === 'admin'
      ? 'Your account is an administrator, so this client can also create enrollment tokens, backups and latency refreshes.'
      : 'Your account is a viewer, so this client can read monitoring data but cannot run administrator actions.'
  let redirectTarget = input.redirectUri
  try {
    const parsed = new URL(input.redirectUri)
    redirectTarget = `${parsed.origin}${parsed.pathname}`
  } catch {
    // Use the raw URI if it cannot be formatted.
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Authorize ${escapeHtml(input.client.clientName)} · Rackonte</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f6f7f9; color: #17181b; padding: 16px; }
  @media (prefers-color-scheme: dark) { body { background: #0f1115; color: #f2f4f8; } .card { background: #171a21; border-color: #2a2f3a; } .muted { color: #9aa3b2; } .code { background: #0d0f13; } }
  .card { width: min(460px, 100%); background: #fff; border: 1px solid #dfe3e8; border-radius: 14px; padding: 24px; box-sizing: border-box; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 13px; line-height: 1.5; margin: 0 0 12px; }
  .muted { color: #667085; }
  .code { font-family: ui-monospace, monospace; font-size: 12px; padding: 8px 10px; border-radius: 8px; background: #f2f4f7; overflow-wrap: anywhere; margin: 4px 0 14px; }
  .actions { display: flex; gap: 8px; margin-top: 18px; }
  button { flex: 1; border-radius: 8px; border: 1px solid #cfd5df; padding: 10px 12px; font-weight: 600; font-size: 13px; cursor: pointer; background: transparent; color: inherit; }
  button[value="approve"] { background: #2563eb; border-color: #2563eb; color: #fff; }
</style>
</head>
<body>
<div class="card">
  <h1>Authorize ${escapeHtml(input.client.clientName)}</h1>
  <p>This MCP client wants to access Rackonte as <strong>${escapeHtml(input.userEmail)}</strong> (${escapeHtml(input.userName)}).</p>
  <p class="muted">Scope: ${escapeHtml(input.scope)}</p>
  <p class="muted">It will be redirected to:</p>
  <div class="code">${escapeHtml(redirectTarget)}</div>
  <p>${escapeHtml(adminNote)}</p>
  <form method="post" action="/api/mcp/oauth/authorize">
    ${hidden('response_type', 'code')}
    ${hidden('client_id', input.client.clientId)}
    ${hidden('redirect_uri', input.redirectUri)}
    ${hidden('code_challenge', input.codeChallenge)}
    ${hidden('code_challenge_method', 'S256')}
    ${hidden('scope', input.scope)}
    ${input.state !== undefined ? hidden('state', input.state) : ''}
    <div class="actions">
      <button type="submit" name="decision" value="deny">Deny</button>
      <button type="submit" name="decision" value="approve">Allow access</button>
    </div>
  </form>
</div>
</body>
</html>`
}

async function parseOAuthBody(c: {
  req: { text: () => Promise<string>; header: (name: string) => string | undefined }
}): Promise<Record<string, string>> {
  const text = await c.req.text().catch(() => '')
  if (!text.trim()) return {}
  const contentType = c.req.header('content-type') ?? ''
  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      return Object.fromEntries(
        Object.entries(parsed).map(([key, value]) => [
          key,
          typeof value === 'string' ? value : String(value),
        ]),
      )
    } catch {
      throw new McpOAuthError('invalid_request', 'Request body must be valid JSON')
    }
  }
  return Object.fromEntries(new URLSearchParams(text).entries())
}

function parseBasicAuthorization(header: string | undefined): {
  clientId?: string
  clientSecret?: string
} {
  if (!header?.startsWith('Basic ')) return {}
  try {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')
    const index = decoded.indexOf(':')
    if (index < 0) return {}
    const decode = (value: string) => {
      try {
        return decodeURIComponent(value)
      } catch {
        return value
      }
    }
    return {
      clientId: decode(decoded.slice(0, index)),
      clientSecret: decode(decoded.slice(index + 1)),
    }
  } catch {
    return {}
  }
}

export function registerMcpRoutes(app: Hono<AppEnv>, deps: AppDependencies): void {
  const enabled = () => deps.config.mcp.enabled
  const oauth = enabled() ? new McpOAuthService(deps.services.db, deps.config, deps.logger) : null

  const metadataHeaders = { 'cache-control': 'no-store', 'access-control-allow-origin': '*' }

  app.get('/.well-known/oauth-protected-resource', (c) => {
    if (!enabled()) return disabledResponse()
    return c.json(protectedResourceMetadata(deps), 200, metadataHeaders)
  })

  app.get('/.well-known/oauth-protected-resource/mcp', (c) => {
    if (!enabled()) return disabledResponse()
    return c.json(protectedResourceMetadata(deps), 200, metadataHeaders)
  })

  app.get('/.well-known/oauth-authorization-server', (c) => {
    if (!enabled()) return disabledResponse()
    return c.json(authorizationServerMetadata(deps), 200, metadataHeaders)
  })

  app.post('/api/mcp/oauth/register', async (c) => {
    if (!enabled() || !oauth) return disabledResponse()
    let parsed: Record<string, unknown>
    try {
      parsed = (await c.req.json()) as Record<string, unknown>
    } catch {
      return c.json(
        { error: 'invalid_client_metadata', error_description: 'Request body must be valid JSON' },
        400,
        { 'cache-control': 'no-store' },
      )
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return c.json(
        { error: 'invalid_client_metadata', error_description: 'Request body must be an object' },
        400,
        { 'cache-control': 'no-store' },
      )
    }
    try {
      const result = oauth.registerClient({
        clientName: parsed.client_name,
        redirectUris: parsed.redirect_uris,
        tokenEndpointAuthMethod: parsed.token_endpoint_auth_method,
        grantTypes: parsed.grant_types,
      })
      return c.json(result, 201, { 'cache-control': 'no-store' })
    } catch (error) {
      if (error instanceof McpOAuthError) {
        return c.json(
          { error: error.error, error_description: error.errorDescription },
          error.status,
          { 'cache-control': 'no-store' },
        )
      }
      return c.json(
        { error: 'invalid_client_metadata', error_description: 'Invalid client metadata' },
        400,
        { 'cache-control': 'no-store' },
      )
    }
  })

  app.get('/api/mcp/oauth/authorize', async (c) => {
    if (!enabled() || !oauth) return disabledResponse()
    const url = new URL(c.req.url)
    const validation = oauth.validateAuthorizationRequest(url.searchParams)
    if (!validation.ok) {
      if (validation.redirectable && validation.redirectUri) {
        return redirectError(
          validation.redirectUri,
          validation.error ?? 'invalid_request',
          validation.errorDescription,
          validation.state,
        )
      }
      return c.json(
        {
          error: validation.error ?? 'invalid_request',
          error_description: validation.errorDescription,
        },
        400,
        { 'cache-control': 'no-store' },
      )
    }
    const session = await deps.auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null)
    if (!session?.user.role) {
      const next = `${url.pathname}${url.search}`
      return new Response(null, {
        status: 302,
        headers: { location: `/login?next=${encodeURIComponent(next)}` },
      })
    }
    const dbUser = deps.services.db.select().from(user).where(eq(user.id, session.user.id)).get()
    if (!dbUser || dbUser.banned || !dbUser.role) {
      return c.text('Account is unavailable or banned', 403)
    }
    return c.html(
      consentPage({
        client: validation.client!,
        userEmail: dbUser.email,
        userName: dbUser.name,
        role: dbUser.role,
        redirectUri: validation.redirectUri!,
        scope: validation.scope!,
        state: validation.state,
        codeChallenge: validation.codeChallenge!,
      }),
      200,
      { 'cache-control': 'no-store' },
    )
  })

  app.post('/api/mcp/oauth/authorize', async (c) => {
    if (!enabled() || !oauth) return disabledResponse()
    const origin = c.req.header('origin')
    if (origin && !deps.config.trustedOrigins.includes(origin)) {
      return c.json({ error: { code: 'invalid_origin', message: 'Origin is not allowed' } }, 403)
    }
    if (c.req.header('sec-fetch-site') === 'cross-site') {
      return c.json(
        { error: { code: 'invalid_origin', message: 'Cross-site request refused' } },
        403,
      )
    }
    let body: Record<string, string>
    try {
      body = await parseOAuthBody(c)
    } catch (error) {
      if (error instanceof McpOAuthError) {
        return c.json({ error: error.error, error_description: error.errorDescription }, 400)
      }
      return c.json({ error: 'invalid_request' }, 400)
    }
    const params = new URLSearchParams(body)
    const validation = oauth.validateAuthorizationRequest(params)
    if (!validation.ok) {
      if (validation.redirectable && validation.redirectUri) {
        return redirectError(
          validation.redirectUri,
          validation.error ?? 'invalid_request',
          validation.errorDescription,
          validation.state,
        )
      }
      return c.json(
        {
          error: validation.error ?? 'invalid_request',
          error_description: validation.errorDescription,
        },
        400,
      )
    }
    const session = await deps.auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null)
    if (!session?.user.role) {
      const next = `/api/mcp/oauth/authorize?${params.toString()}`
      return new Response(null, {
        status: 302,
        headers: { location: `/login?next=${encodeURIComponent(next)}` },
      })
    }
    const dbUser = deps.services.db.select().from(user).where(eq(user.id, session.user.id)).get()
    if (!dbUser || dbUser.banned || !dbUser.role) {
      return c.text('Account is unavailable or banned', 403)
    }
    if (body.decision !== 'approve') {
      return redirectError(
        validation.redirectUri!,
        'access_denied',
        'The user denied the authorization request',
        validation.state,
      )
    }
    const code = oauth.createAuthorizationCode({
      clientId: validation.client!.clientId,
      userId: dbUser.id,
      redirectUri: validation.redirectUri!,
      scope: validation.scope!,
      codeChallenge: validation.codeChallenge!,
    })
    const destination = new URL(validation.redirectUri!)
    destination.searchParams.set('code', code)
    if (validation.state) destination.searchParams.set('state', validation.state)
    destination.searchParams.set('iss', baseUrl(deps))
    return new Response(null, { status: 302, headers: { location: destination.toString() } })
  })

  app.post('/api/mcp/oauth/token', async (c) => {
    if (!enabled() || !oauth) return disabledResponse()
    try {
      const body = await parseOAuthBody(c)
      const basic = parseBasicAuthorization(c.req.header('authorization'))
      const clientId = body.client_id ?? basic.clientId
      const clientSecret = body.client_secret ?? basic.clientSecret
      const client = oauth.authenticateClient(clientId, clientSecret)
      const grantType = body.grant_type
      if (grantType === 'authorization_code') {
        if (!body.code || !body.redirect_uri || !body.code_verifier) {
          throw new McpOAuthError(
            'invalid_request',
            'code, redirect_uri and code_verifier are required',
          )
        }
        const consumed = oauth.exchangeAuthorizationCode({
          code: body.code,
          clientId: client.clientId,
          redirectUri: body.redirect_uri,
          codeVerifier: body.code_verifier,
        })
        const tokens = oauth.issueTokens({
          clientId: client.clientId,
          userId: consumed.userId,
          scope: consumed.scope,
        })
        return c.json(tokens, 200, { 'cache-control': 'no-store', pragma: 'no-cache' })
      }
      if (grantType === 'refresh_token') {
        if (!body.refresh_token) {
          throw new McpOAuthError('invalid_request', 'refresh_token is required')
        }
        const tokens = oauth.refreshTokens({
          refreshToken: body.refresh_token,
          clientId: client.clientId,
        })
        return c.json(tokens, 200, { 'cache-control': 'no-store', pragma: 'no-cache' })
      }
      throw new McpOAuthError('unsupported_grant_type', 'Unsupported grant_type')
    } catch (error) {
      if (error instanceof McpOAuthError) {
        if (error.status === 401) {
          c.header(
            'www-authenticate',
            `Basic realm="Rackonte MCP", error="${error.error === 'invalid_client' ? 'invalid_client' : error.error}"`,
          )
        }
        return c.json(
          { error: error.error, error_description: error.errorDescription },
          error.status,
          { 'cache-control': 'no-store', pragma: 'no-cache' },
        )
      }
      return c.json({ error: 'invalid_request', error_description: 'Invalid token request' }, 400, {
        'cache-control': 'no-store',
      })
    }
  })

  app.post('/api/mcp/oauth/revoke', async (c) => {
    if (!enabled() || !oauth) return disabledResponse()
    try {
      const body = await parseOAuthBody(c)
      const basic = parseBasicAuthorization(c.req.header('authorization'))
      const clientId = body.client_id ?? basic.clientId
      const clientSecret = body.client_secret ?? basic.clientSecret
      const client = oauth.authenticateClient(clientId, clientSecret)
      if (body.token) oauth.revokeToken(body.token, client.clientId)
      return c.json({ revoked: true }, 200, { 'cache-control': 'no-store' })
    } catch (error) {
      if (error instanceof McpOAuthError) {
        return c.json(
          { error: error.error, error_description: error.errorDescription },
          error.status,
          { 'cache-control': 'no-store' },
        )
      }
      return c.json({ error: 'invalid_request' }, 400, { 'cache-control': 'no-store' })
    }
  })

  const authenticate = async (c: { req: { header: (name: string) => string | undefined } }) => {
    if (!oauth) return null
    return oauth.authenticateBearer(c.req.header('authorization'))
  }

  const unauthorized = (
    c: {
      header: (name: string, value: string) => void
      json: (body: unknown, status: 401) => Response
    },
    invalid: boolean,
  ) => {
    const metadataUrl = `${baseUrl(deps)}/.well-known/oauth-protected-resource`
    c.header(
      'www-authenticate',
      `Bearer realm="Rackonte MCP"${invalid ? ', error="invalid_token"' : ''}, resource_metadata="${metadataUrl}"`,
    )
    return c.json(
      {
        error: {
          code: invalid ? 'invalid_token' : 'unauthorized',
          message: 'MCP authentication required',
        },
      },
      401,
    )
  }

  app.get('/mcp', async (c) => {
    if (!enabled() || !oauth) return disabledResponse()
    const authorization = c.req.header('authorization')
    const principal = await authenticate(c)
    if (!principal) return unauthorized(c, Boolean(authorization))
    c.header('cache-control', 'no-store')
    return c.json(
      {
        error: {
          code: 'method_not_allowed',
          message:
            'This stateless MCP server accepts JSON-RPC over POST /mcp; no SSE stream is offered',
        },
      },
      405,
    )
  })

  app.post('/mcp', async (c) => {
    if (!enabled() || !oauth) return disabledResponse()
    const authorization = c.req.header('authorization')
    const principal = await authenticate(c)
    if (!principal) return unauthorized(c, Boolean(authorization))
    const raw = await c.req.text()
    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        400,
        { 'cache-control': 'no-store' },
      )
    }
    const ctx: McpProtocolContext = {
      services: deps.services,
      config: deps.config,
      principal,
      ip: c.get('clientIp'),
      logger: deps.logger,
    }
    const result = await handleMcpRequest(payload, ctx)
    if (result.status === 202) {
      return new Response(null, {
        status: 202,
        headers: { 'cache-control': 'no-store' },
      })
    }
    return c.json(result.body ?? null, 200, { 'cache-control': 'no-store' })
  })
}
