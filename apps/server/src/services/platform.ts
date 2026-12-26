import type { AgentPlatform } from '@monitoring/shared'
import { PLATFORM_WINDOWS_CAPABILITY } from '@monitoring/shared'

const WINDOWS_OS_PATTERN = /\bwindows\b|\bwin32\b|\bwin64\b|\bwindows server\b|microsoft windows/i
const NON_LINUX_OS_PATTERN = /\bdarwin\b|\bmacos\b|\bfreebsd\b|\bopenbsd\b|\bnetbsd\b|\bsolaris\b/i

/** Normalize a canonical platform value; unknown values return null. */
export function normalizePlatform(value: unknown): AgentPlatform | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (normalized === 'linux' || normalized === 'windows') return normalized
  return null
}

export function looksLikeWindowsOs(os: string | null | undefined): boolean {
  return typeof os === 'string' && WINDOWS_OS_PATTERN.test(os)
}

export function looksLikeNonLinuxOs(os: string | null | undefined): boolean {
  return typeof os === 'string' && NON_LINUX_OS_PATTERN.test(os)
}

/**
 * Resolve canonical machine platform. Explicit agent-reported values always
 * win; legacy rows are derived from the informational capability or OS string
 * so existing Linux machines keep working without a rewrite.
 */
export function resolvePlatform(input: {
  platform?: string | null
  os?: string | null
  capabilities?: readonly string[] | null
}): AgentPlatform {
  const explicit = normalizePlatform(input.platform)
  if (explicit) return explicit
  if (
    Array.isArray(input.capabilities) &&
    input.capabilities.includes(PLATFORM_WINDOWS_CAPABILITY)
  ) {
    return 'windows'
  }
  if (looksLikeWindowsOs(input.os)) return 'windows'
  return 'linux'
}

/** Derive platform for an enrollment request that has no capabilities yet. */
export function platformFromEnrollment(input: {
  platform?: string | null
  os?: string | null
}): AgentPlatform {
  const explicit = normalizePlatform(input.platform)
  if (explicit) return explicit
  if (looksLikeWindowsOs(input.os)) return 'windows'
  return 'linux'
}

/**
 * Normalize architecture values stored on machines. Linux agents send
 * `x86_64`/`aarch64`; legacy aliases and Windows values collapse to the same
 * canonical names without silently inventing an architecture for unknown input.
 */
export function normalizeMachineArchitecture(
  value: string | null | undefined,
  platform?: string | null,
): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const normalized = trimmed.toLowerCase()
  if (platform === 'windows') {
    if (normalized === 'x64' || normalized === 'amd64' || normalized === 'x86_64') return 'x86_64'
    if (normalized === 'arm64' || normalized === 'aarch64') return 'aarch64'
  }
  // Legacy announcement mapping preserved for Linux/backwards compatibility.
  if (trimmed === 'x64') return 'x86_64'
  if (trimmed === 'arm64') return 'aarch64'
  return trimmed
}
