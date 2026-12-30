import { createHash, randomUUID } from 'node:crypto'
import type { AppDatabase } from '@monitoring/database'
import { mcpOauthClients, mcpOauthCodes, mcpOauthTokens, user } from '@monitoring/database'
import { hashToken, randomToken, safeCompare, safeEqualHex } from '@monitoring/shared/crypto.ts'
import { and, eq, isNull, lt, or } from 'drizzle-orm'
import type { AppConfig } from '../../config.ts'
import type { Logger } from '../../logger.ts'

export const MCP_CODE_TTL_MS = 5 * 60_000
export const MCP_ACCESS_TTL_SECONDS = 60 * 60
export const MCP_REFRESH_TTL_MS = 30 * 24 * 60 * 60_000
export const DEFAULT_MCP_SCOPE = 'mcp'
export const ALLOWED_AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const
export type McpClientAuthMethod = (typeof ALLOWED_AUTH_METHODS)[number]

export class McpOAuthError extends Error {
  constructor(
    readonly error: string,
    readonly errorDescription: string,
    readonly status: 400 | 401 = 400,
  ) {
    super(errorDescription)
    this.name = 'McpOAuthError'
  }
}

export interface McpOAuthClient {
  clientId: string
  clientName: string
  clientSecretHash: string | null
  tokenEndpointAuthMethod: string
  redirectUris: string[]
  grantTypes: string[]
  createdAt: number
}

export interface McpPrincipal {
  kind: 'api-token' | 'oauth'
  actorType: 'system' | 'user'
  actorId: string
  userId: string | null
  label: string
  role: 'admin' | 'viewer'
  twoFactorEnabled: boolean
  clientId?: string
  tokenId?: string
}

export interface OAuthTokenResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

export interface AuthorizationRequestValidation {
  ok: boolean
  client?: McpOAuthClient
  redirectUri?: string
  scope?: string
  state?: string
  codeChallenge?: string
  error?: string
  errorDescription?: string
  redirectable?: boolean
}

function normalizeScope(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return DEFAULT_MCP_SCOPE
  const scopes = raw
    .split(/\s+/)
    .filter((entry) => /^[A-Za-z0-9:_./-]{1,64}$/.test(entry))
    .slice(0, 16)
  return scopes.length ? [...new Set(scopes)].join(' ') : DEFAULT_MCP_SCOPE
}

function validateRedirectUri(value: string): string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 2048) {
    throw new McpOAuthError('invalid_redirect_uri', 'Redirect URI is missing or too long')
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new McpOAuthError('invalid_redirect_uri', 'Redirect URI must be an absolute URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new McpOAuthError('invalid_redirect_uri', 'Redirect URI must use http or https')
  }
  if (url.hash)
    throw new McpOAuthError('invalid_redirect_uri', 'Redirect URI must not contain a fragment')
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)
  if (url.protocol === 'http:' && !loopback) {
    throw new McpOAuthError('invalid_redirect_uri', 'Redirect URI must use https outside localhost')
  }
  return value
}

function mapClient(row: typeof mcpOauthClients.$inferSelect): McpOAuthClient {
  return {
    clientId: row.clientId,
    clientName: row.clientName,
    clientSecretHash: row.clientSecretHash,
    tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
    redirectUris: Array.isArray(row.redirectUris) ? row.redirectUris : [],
    grantTypes: Array.isArray(row.grantTypes) ? row.grantTypes : [],
    createdAt: row.createdAt,
  }
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

export class McpOAuthService {
  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  private hash(value: string): string {
    return hashToken(value, this.config.machineTokenPepper)
  }

  pruneExpired(now = Date.now()): void {
    try {
      this.db
        .delete(mcpOauthCodes)
        .where(
          or(
            lt(mcpOauthCodes.expiresAt, now - 60 * 60_000),
            and(lt(mcpOauthCodes.usedAt, now - 60 * 60_000)),
          ),
        )
        .run()
      this.db
        .delete(mcpOauthTokens)
        .where(
          or(
            lt(mcpOauthTokens.refreshExpiresAt, now),
            and(isNull(mcpOauthTokens.refreshExpiresAt), lt(mcpOauthTokens.accessExpiresAt, now)),
            and(lt(mcpOauthTokens.revokedAt, now - 30 * 24 * 60 * 60_000)),
          ),
        )
        .run()
    } catch (error) {
      this.logger.warn('mcp.oauth.prune_failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async authenticateBearer(
    authorizationHeader: string | null | undefined,
  ): Promise<McpPrincipal | null> {
    if (!authorizationHeader) return null
    const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim())
    if (!match) return null
    const token = match[1]?.trim() ?? ''
    if (!token) return null

    const apiToken = this.config.mcp.apiToken
    if (apiToken && safeCompare(token, apiToken)) {
      return {
        kind: 'api-token',
        actorType: 'system',
        actorId: 'mcp-api-token',
        userId: null,
        label: 'MCP API token',
        role: this.config.mcp.tokenRole,
        twoFactorEnabled: true,
      }
    }

    const hash = this.hash(token)
    const row = this.db
      .select({ token: mcpOauthTokens, user })
      .from(mcpOauthTokens)
      .innerJoin(user, eq(user.id, mcpOauthTokens.userId))
      .where(and(eq(mcpOauthTokens.accessTokenHash, hash), isNull(mcpOauthTokens.revokedAt)))
      .get()
    if (!row) return null
    const now = Date.now()
    if (row.token.accessExpiresAt <= now) return null
    if (row.user.banned) return null
    if (!row.user.role) return null
    if (!row.token.lastUsedAt || now - row.token.lastUsedAt > 60_000) {
      this.db
        .update(mcpOauthTokens)
        .set({ lastUsedAt: now })
        .where(eq(mcpOauthTokens.id, row.token.id))
        .run()
    }
    return {
      kind: 'oauth',
      actorType: 'user',
      actorId: row.user.id,
      userId: row.user.id,
      label: row.user.email,
      role: row.user.role === 'admin' ? 'admin' : 'viewer',
      twoFactorEnabled: Boolean(row.user.twoFactorEnabled),
      clientId: row.token.clientId,
      tokenId: row.token.id,
    }
  }

  registerClient(input: {
    clientName?: unknown
    redirectUris: unknown
    tokenEndpointAuthMethod?: unknown
    grantTypes?: unknown
  }): Record<string, unknown> {
    if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0) {
      throw new McpOAuthError('invalid_redirect_uri', 'redirect_uris must be a non-empty array')
    }
    if (input.redirectUris.length > 10) {
      throw new McpOAuthError('invalid_redirect_uri', 'At most 10 redirect URIs are allowed')
    }
    const redirectUris = [
      ...new Set(input.redirectUris.map((entry) => validateRedirectUri(String(entry)))),
    ]
    for (const uri of redirectUris) validateRedirectUri(uri)

    const authMethod = (
      typeof input.tokenEndpointAuthMethod === 'string' ? input.tokenEndpointAuthMethod : 'none'
    ) as McpClientAuthMethod
    if (!ALLOWED_AUTH_METHODS.includes(authMethod)) {
      throw new McpOAuthError('invalid_client_metadata', 'Unsupported token_endpoint_auth_method')
    }
    const requestedGrants = Array.isArray(input.grantTypes)
      ? input.grantTypes.filter(
          (entry): entry is string => entry === 'authorization_code' || entry === 'refresh_token',
        )
      : ['authorization_code', 'refresh_token']
    const grantTypes = [...new Set(['authorization_code', ...requestedGrants])]
    const clientName =
      typeof input.clientName === 'string' && input.clientName.trim()
        ? input.clientName.trim().slice(0, 120)
        : 'MCP client'
    const clientId = randomToken('mcpcl', 12)
    const clientSecret = authMethod === 'none' ? undefined : randomToken('mcpcs', 24)
    const now = Date.now()
    this.pruneExpired(now)
    this.db
      .insert(mcpOauthClients)
      .values({
        clientId,
        clientName,
        clientSecretHash: clientSecret ? this.hash(clientSecret) : null,
        tokenEndpointAuthMethod: authMethod,
        redirectUris,
        grantTypes,
        createdAt: now,
      })
      .run()
    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
      scope: DEFAULT_MCP_SCOPE,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    }
  }

  getClient(clientId: string): McpOAuthClient | null {
    const row = this.db
      .select()
      .from(mcpOauthClients)
      .where(eq(mcpOauthClients.clientId, clientId))
      .get()
    return row ? mapClient(row) : null
  }

  authenticateClient(
    clientId: string | undefined,
    clientSecret: string | undefined,
  ): McpOAuthClient {
    if (!clientId) throw new McpOAuthError('invalid_client', 'client_id is required', 401)
    const client = this.getClient(clientId)
    if (!client) throw new McpOAuthError('invalid_client', 'Unknown client', 401)
    if (client.tokenEndpointAuthMethod !== 'none') {
      if (!clientSecret || !client.clientSecretHash) {
        throw new McpOAuthError('invalid_client', 'Client authentication required', 401)
      }
      const provided = this.hash(clientSecret)
      if (!safeEqualHex(provided, client.clientSecretHash)) {
        throw new McpOAuthError('invalid_client', 'Invalid client credentials', 401)
      }
    }
    return client
  }

  validateAuthorizationRequest(params: URLSearchParams): AuthorizationRequestValidation {
    const clientId = params.get('client_id') ?? ''
    const redirectUri = params.get('redirect_uri') ?? ''
    const state = params.get('state') ?? undefined
    const client = clientId ? this.getClient(clientId) : null
    if (!client) {
      return {
        ok: false,
        error: 'invalid_client',
        errorDescription: 'Unknown or missing client_id',
        redirectable: false,
      }
    }
    let normalizedRedirect: string
    try {
      normalizedRedirect = validateRedirectUri(redirectUri)
    } catch (error) {
      return {
        ok: false,
        error: 'invalid_request',
        errorDescription: error instanceof Error ? error.message : 'Invalid redirect_uri',
        redirectable: false,
      }
    }
    if (!client.redirectUris.includes(normalizedRedirect)) {
      return {
        ok: false,
        client,
        redirectUri: normalizedRedirect,
        state,
        error: 'invalid_request',
        errorDescription: 'redirect_uri is not registered for this client',
        redirectable: false,
      }
    }
    if (state !== undefined && state.length > 512) {
      return {
        ok: false,
        client,
        redirectUri: normalizedRedirect,
        error: 'invalid_request',
        errorDescription: 'state is too long',
        redirectable: true,
      }
    }
    if (params.get('response_type') !== 'code') {
      return {
        ok: false,
        client,
        redirectUri: normalizedRedirect,
        state,
        error: 'unsupported_response_type',
        errorDescription: 'Only response_type=code is supported',
        redirectable: true,
      }
    }
    const codeChallenge = params.get('code_challenge') ?? ''
    const method = params.get('code_challenge_method') ?? ''
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeChallenge) || method !== 'S256') {
      return {
        ok: false,
        client,
        redirectUri: normalizedRedirect,
        state,
        error: 'invalid_request',
        errorDescription: 'PKCE with code_challenge_method=S256 is required',
        redirectable: true,
      }
    }
    return {
      ok: true,
      client,
      redirectUri: normalizedRedirect,
      scope: normalizeScope(params.get('scope') ?? undefined),
      state,
      codeChallenge,
    }
  }

  createAuthorizationCode(input: {
    clientId: string
    userId: string
    redirectUri: string
    scope: string
    codeChallenge: string
  }): string {
    const now = Date.now()
    this.pruneExpired(now)
    const code = randomToken('mcpac', 32)
    this.db
      .insert(mcpOauthCodes)
      .values({
        codeHash: this.hash(code),
        clientId: input.clientId,
        userId: input.userId,
        redirectUri: input.redirectUri,
        scope: input.scope,
        codeChallenge: input.codeChallenge,
        codeChallengeMethod: 'S256',
        expiresAt: now + MCP_CODE_TTL_MS,
        createdAt: now,
      })
      .run()
    return code
  }

  exchangeAuthorizationCode(input: {
    code: string
    clientId: string
    redirectUri: string
    codeVerifier: string
  }): { userId: string; scope: string } {
    const now = Date.now()
    const row = this.db
      .select()
      .from(mcpOauthCodes)
      .where(eq(mcpOauthCodes.codeHash, this.hash(input.code)))
      .get()
    if (
      !row ||
      row.usedAt !== null ||
      row.expiresAt <= now ||
      row.clientId !== input.clientId ||
      row.redirectUri !== input.redirectUri
    ) {
      throw new McpOAuthError('invalid_grant', 'Authorization code is invalid or expired')
    }
    if (!input.codeVerifier || pkceChallenge(input.codeVerifier) !== row.codeChallenge) {
      throw new McpOAuthError('invalid_grant', 'PKCE verification failed')
    }
    this.db
      .update(mcpOauthCodes)
      .set({ usedAt: now })
      .where(eq(mcpOauthCodes.codeHash, row.codeHash))
      .run()
    return { userId: row.userId, scope: row.scope }
  }

  issueTokens(input: { clientId: string; userId: string; scope: string }): OAuthTokenResponse {
    const now = Date.now()
    this.pruneExpired(now)
    const accessToken = randomToken('mcp_at', 32)
    const refreshToken = randomToken('mcp_rt', 32)
    this.db
      .insert(mcpOauthTokens)
      .values({
        id: randomUUID(),
        clientId: input.clientId,
        userId: input.userId,
        accessTokenHash: this.hash(accessToken),
        refreshTokenHash: this.hash(refreshToken),
        scope: input.scope,
        accessExpiresAt: now + MCP_ACCESS_TTL_SECONDS * 1000,
        refreshExpiresAt: now + MCP_REFRESH_TTL_MS,
        createdAt: now,
      })
      .run()
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: MCP_ACCESS_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: input.scope,
    }
  }

  refreshTokens(input: { refreshToken: string; clientId: string }): OAuthTokenResponse {
    const now = Date.now()
    const row = this.db
      .select()
      .from(mcpOauthTokens)
      .where(
        and(
          eq(mcpOauthTokens.refreshTokenHash, this.hash(input.refreshToken)),
          isNull(mcpOauthTokens.revokedAt),
        ),
      )
      .get()
    if (
      !row ||
      row.clientId !== input.clientId ||
      !row.refreshExpiresAt ||
      row.refreshExpiresAt <= now
    ) {
      throw new McpOAuthError('invalid_grant', 'Refresh token is invalid or expired')
    }
    const accessToken = randomToken('mcp_at', 32)
    const refreshToken = randomToken('mcp_rt', 32)
    this.db
      .update(mcpOauthTokens)
      .set({
        accessTokenHash: this.hash(accessToken),
        refreshTokenHash: this.hash(refreshToken),
        accessExpiresAt: now + MCP_ACCESS_TTL_SECONDS * 1000,
        refreshExpiresAt: now + MCP_REFRESH_TTL_MS,
        lastUsedAt: now,
      })
      .where(eq(mcpOauthTokens.id, row.id))
      .run()
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: MCP_ACCESS_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: row.scope,
    }
  }

  revokeToken(token: string, clientId?: string): boolean {
    const hash = this.hash(token)
    const row = this.db
      .select()
      .from(mcpOauthTokens)
      .where(
        or(eq(mcpOauthTokens.accessTokenHash, hash), eq(mcpOauthTokens.refreshTokenHash, hash)),
      )
      .get()
    if (!row) return false
    if (clientId && row.clientId !== clientId) return false
    if (row.revokedAt) return true
    this.db
      .update(mcpOauthTokens)
      .set({ revokedAt: Date.now() })
      .where(eq(mcpOauthTokens.id, row.id))
      .run()
    return true
  }
}
