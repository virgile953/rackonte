import { sql } from 'drizzle-orm'
import { index, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { json, ms, nowSql } from './_columns.ts'
import { user } from './auth.ts'

export const mcpOauthClients = sqliteTable('mcp_oauth_clients', {
  clientId: text('client_id').primaryKey(),
  clientName: text('client_name').notNull().default('MCP client'),
  clientSecretHash: text('client_secret_hash'),
  tokenEndpointAuthMethod: text('token_endpoint_auth_method').notNull().default('none'),
  redirectUris: json<string[]>('redirect_uris').notNull().default(sql`'[]'`),
  grantTypes: json<string[]>('grant_types')
    .notNull()
    .default(sql`'["authorization_code","refresh_token"]'`),
  createdAt: ms('created_at').notNull().default(nowSql),
})

export const mcpOauthCodes = sqliteTable(
  'mcp_oauth_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    clientId: text('client_id')
      .notNull()
      .references(() => mcpOauthClients.clientId, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    redirectUri: text('redirect_uri').notNull(),
    scope: text('scope').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    codeChallengeMethod: text('code_challenge_method').notNull().default('S256'),
    expiresAt: ms('expires_at').notNull(),
    usedAt: ms('used_at'),
    createdAt: ms('created_at').notNull().default(nowSql),
  },
  (t) => [index('mcp_oauth_codes_expiry_idx').on(t.expiresAt)],
)

export const mcpOauthTokens = sqliteTable(
  'mcp_oauth_tokens',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id')
      .notNull()
      .references(() => mcpOauthClients.clientId, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessTokenHash: text('access_token_hash').notNull(),
    refreshTokenHash: text('refresh_token_hash'),
    scope: text('scope').notNull(),
    accessExpiresAt: ms('access_expires_at').notNull(),
    refreshExpiresAt: ms('refresh_expires_at'),
    createdAt: ms('created_at').notNull().default(nowSql),
    lastUsedAt: ms('last_used_at'),
    revokedAt: ms('revoked_at'),
  },
  (t) => [
    uniqueIndex('mcp_oauth_tokens_access_unique').on(t.accessTokenHash),
    uniqueIndex('mcp_oauth_tokens_refresh_unique').on(t.refreshTokenHash),
    index('mcp_oauth_tokens_user_idx').on(t.userId),
  ],
)
