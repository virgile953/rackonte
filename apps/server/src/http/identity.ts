import type { AppEnv } from '../auth/types.ts'

/** Audit actor for a request: the signed-in user id, or `system` for machine callers. */
export function actorOf(c: { get: (key: 'session') => AppEnv['Variables']['session'] }): string {
  return c.get('session')?.user.id ?? 'system'
}

/**
 * Normalize the architecture aliases accepted by the download endpoint.
 * Unknown values return null so callers can reject them instead of silently
 * serving the amd64 artifact.
 */
export function normalizedArch(input: string | null | undefined): 'amd64' | 'arm64' | null {
  if (!input) return null
  const value = input.trim().toLowerCase()
  if (value === 'amd64' || value === 'x86_64' || value === 'x64') return 'amd64'
  if (value === 'arm64' || value === 'aarch64') return 'arm64'
  return null
}

export function downloadArch(input: string | null | undefined): 'amd64' | 'arm64' | null {
  if (input === null || input === undefined || input.trim() === '') return 'amd64'
  return normalizedArch(input)
}
