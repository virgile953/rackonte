import type { Hono } from 'hono'
import { requireAuth } from '../../auth/middleware.ts'
import { getPublicOidcProviders } from '../../auth/oidc.ts'
import type { AppEnv } from '../../auth/types.ts'
import { ApiError } from '../../http/errors.ts'
import type { AppDependencies } from '../../http/types.ts'

export function registerAuthenticationRoutes(app: Hono<AppEnv>, deps: AppDependencies): void {
  const { auth } = deps

  // Better Auth owns its routes (sign-in, session, 2FA, admin user management).
  app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw))

  app.get('/api/v1/auth/providers', (c) => {
    return c.json({ providers: getPublicOidcProviders(deps.config.oidc) })
  })

  app.get('/api/v1/auth/me', requireAuth(), (c) => {
    const session = c.get('session')
    if (!session) throw new ApiError(401, 'unauthorized', 'Authentication required')
    return c.json({
      user: {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name,
        role: session.user.role,
        twoFactorEnabled: session.user.twoFactorEnabled ?? false,
      },
      session: {
        id: session.session.id,
        createdAt: new Date(session.session.createdAt).getTime(),
        expiresAt: new Date(session.session.expiresAt).getTime(),
      },
    })
  })

  app.post('/api/v1/auth/logout', requireAuth(), async (c) => {
    const session = c.get('session')
    await auth.api.signOut({ headers: c.req.raw.headers })
    if (session) {
      deps.services.bus.emit('auth.session.changed', {
        userId: session.user.id,
        sessionId: session.session.id,
      })
      deps.services.audit.log(
        { type: 'user', id: session.user.id, ip: c.get('clientIp') },
        'auth.logout',
        { type: 'session', id: session.session.id },
      )
    }
    return c.json({ ok: true })
  })
}
