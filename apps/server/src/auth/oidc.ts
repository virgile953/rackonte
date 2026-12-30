import type { OidcConfig } from '../config.ts'

export type AppUserRole = 'admin' | 'viewer'

export interface PublicOidcProvider {
  id: string
  name: string
}

export function getPublicOidcProviders(oidc: OidcConfig): PublicOidcProvider[] {
  if (!oidc.enabled) return []
  return [{ id: oidc.providerId, name: oidc.displayName }]
}

export function extractOidcGroups(profile: Record<string, unknown>, groupsClaim: string): string[] {
  const raw = profile[groupsClaim]
  if (Array.isArray(raw)) {
    return raw
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter(Boolean)
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[,\s]+/)
      .map((value) => value.trim())
      .filter(Boolean)
  }
  return []
}

/** Map IdP groups to a local role. Returns undefined when group mapping is disabled. */
export function resolveOidcRole(
  profile: Record<string, unknown>,
  oidc: OidcConfig,
): AppUserRole | undefined {
  if (oidc.adminGroups.length === 0) return undefined
  const adminGroups = new Set(oidc.adminGroups.map((group) => group.toLowerCase()))
  const groups = extractOidcGroups(profile, oidc.groupsClaim).map((group) => group.toLowerCase())
  return groups.some((group) => adminGroups.has(group)) ? 'admin' : 'viewer'
}

export interface PendingOidcRoleStore {
  set: (email: string, role: AppUserRole) => void
  take: (email: string) => AppUserRole | undefined
}

/**
 * Better Auth's admin plugin keeps `user.role` as an input-filtered field, so an
 * OIDC profile cannot set it directly. Keep the role resolved from the verified
 * profile briefly until the corresponding user create/session create hook runs.
 */
export function createPendingOidcRoleStore(ttlMs = 60_000): PendingOidcRoleStore {
  const entries = new Map<string, { role: AppUserRole; expiresAt: number }>()
  const prune = () => {
    const now = Date.now()
    for (const [email, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(email)
    }
  }
  return {
    set(email: string, role: AppUserRole) {
      prune()
      entries.set(email.trim().toLowerCase(), { role, expiresAt: Date.now() + ttlMs })
    },
    take(email: string) {
      const key = email.trim().toLowerCase()
      const entry = entries.get(key)
      entries.delete(key)
      if (!entry || entry.expiresAt <= Date.now()) return undefined
      return entry.role
    },
  }
}
