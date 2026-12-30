import type { AppDatabase } from '@monitoring/database'
import * as schema from '@monitoring/database'
import { PRODUCT } from '@monitoring/shared'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { admin } from 'better-auth/plugins/admin'
import { genericOAuth } from 'better-auth/plugins/generic-oauth'
import { twoFactor } from 'better-auth/plugins/two-factor'
import { and, eq } from 'drizzle-orm'
import type { AppConfig } from '../config.ts'
import type { Logger } from '../logger.ts'
import { getSettings } from '../settings.ts'
import { createPendingOidcRoleStore, resolveOidcRole } from './oidc.ts'

export function createAuth(config: AppConfig, db: AppDatabase, logger: Logger) {
  const authentication = getSettings(db).authentication
  const sessionExpiryDays = Math.min(Math.max(authentication.sessionExpiryDays, 1), 365)
  const expiresIn = sessionExpiryDays * 24 * 60 * 60
  const updateAge = Math.min(24 * 60 * 60, Math.floor(expiresIn / 2))
  const oidc = config.oidc
  const pendingOidcRoles = createPendingOidcRoleStore()
  const oidcPlugins = oidc.enabled
    ? [
        genericOAuth({
          config: [
            {
              providerId: oidc.providerId,
              name: oidc.displayName,
              discoveryUrl: oidc.discoveryUrl,
              clientId: oidc.clientId!,
              clientSecret: oidc.clientSecret!,
              scopes: oidc.scopes,
              disableSignUp: !oidc.allowSignup,
              disableImplicitSignUp: !oidc.allowSignup,
              requireIdTokenVerification: true,
              mapProfileToUser: (profile: Record<string, unknown>) => {
                const email = typeof profile.email === 'string' ? profile.email : undefined
                const role = resolveOidcRole(profile, oidc)
                if (email && role) pendingOidcRoles.set(email, role)
                return {}
              },
            },
          ],
        }),
      ]
    : []
  return betterAuth({
    appName: PRODUCT.name,
    database: drizzleAdapter(db, {
      provider: 'sqlite',
      schema,
    }),
    baseURL: config.appUrl,
    basePath: '/api/auth',
    secret: config.authSecret,
    trustedOrigins: config.trustedOrigins,
    account: oidc.enabled
      ? {
          accountLinking: {
            enabled: true,
            trustedProviders: [oidc.providerId],
          },
        }
      : undefined,
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      autoSignIn: true,
    },
    session: {
      expiresIn,
      updateAge,
      // Read the session row on every request so sign-out, revocation, role
      // changes and bans take effect immediately instead of after a cached
      // cookie window.
      cookieCache: { enabled: false },
    },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 120,
      customRules: {
        '/sign-in/email': { window: 60, max: 10 },
        '/two-factor/verify-totp': { window: 60, max: 10 },
        '/two-factor/verify-backup-code': { window: 60, max: 10 },
      },
    },
    plugins: [
      twoFactor({ issuer: 'Infrastructure Monitoring' }),
      admin({ defaultRole: 'viewer', adminRoles: ['admin'] }),
      ...oidcPlugins,
    ],
    advanced: {
      useSecureCookies: config.isProduction,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.isProduction,
      },
      cookiePrefix: 'monitoring',
      ipAddress: { ipAddressHeaders: ['x-forwarded-for', 'x-real-ip'] },
    },
    databaseHooks: {
      session: {
        create: {
          after: async (newSession) => {
            logger.info('auth.session.created', {
              userId: newSession.userId,
              sessionId: newSession.id,
            })
            if (!oidc.enabled) return
            const dbUser = db
              .select({ id: schema.user.id, email: schema.user.email, role: schema.user.role })
              .from(schema.user)
              .where(eq(schema.user.id, newSession.userId))
              .get()
            if (!dbUser) return
            const linked = db
              .select({ id: schema.account.id })
              .from(schema.account)
              .where(
                and(
                  eq(schema.account.userId, dbUser.id),
                  eq(schema.account.providerId, oidc.providerId),
                ),
              )
              .get()
            if (!linked) return
            const role = pendingOidcRoles.take(dbUser.email)
            if (!role || role === dbUser.role) return
            db.update(schema.user)
              .set({ role, updatedAt: new Date() })
              .where(eq(schema.user.id, dbUser.id))
              .run()
            logger.info('auth.user.role_updated', { userId: dbUser.id, role })
          },
        },
      },
      user: {
        create: {
          before: async (newUser) => {
            if (!oidc.enabled) return
            const role = pendingOidcRoles.take(newUser.email)
            if (!role) return
            return { data: { role } }
          },
          after: async (newUser) => {
            logger.info('auth.user.created', { userId: newUser.id })
          },
        },
      },
    },
    onAPIError: {
      onError: (error) => {
        logger.warn('auth.api.error', {
          message: error instanceof Error ? error.message : String(error),
        })
      },
    },
  })
}

export type Auth = ReturnType<typeof createAuth>
