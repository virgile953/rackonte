import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// Previous released baseline (server 0.3.6 / agent 0.8.0). Older legacy
// agent-go revisions predate the protocol v1 shutdown envelope and additive
// Windows fields; explicit --baseline-revision still selects any revision.
export const DEFAULT_BASELINE_REVISION = '6fdb18e'

export interface AcquireBaselineOptions {
  root: string
  tool: string
  requiredPaths: string[]
  envWorktree?: string
  envRevision?: string
  defaultRevision?: string
  needsNodeModules?: boolean
}

export interface AcquiredBaseline {
  path: string
  revision: string
  source: 'explicit' | 'worktree'
  cleanup: () => Promise<void>
}

function flag(args: string[], name: string): string | undefined {
  const inline = args.find((argument) => argument.startsWith(`--${name}=`))
  if (inline) return inline.slice(name.length + 3)
  const index = args.indexOf(`--${name}`)
  if (index >= 0) {
    const value = args[index + 1]
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for --${name}`)
    }
    return value
  }
  return undefined
}

async function run(
  command: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}

async function gitRevision(root: string): Promise<string> {
  const result = await run(['git', 'rev-parse', '--short', 'HEAD'], root)
  return result.code === 0 ? result.stdout.trim() : 'unknown'
}

function validatePaths(root: string, requiredPaths: string[]): void {
  for (const required of requiredPaths) {
    if (!existsSync(path.join(root, required))) {
      throw new Error(`Baseline worktree ${root} is missing required path: ${required}`)
    }
  }
}

/**
 * Resolve a historical baseline either from an explicit worktree path/override
 * or by creating an isolated temporary Git worktree from a local revision.
 * Explicit worktrees are never modified or removed.
 */
export async function acquireBaseline(options: AcquireBaselineOptions): Promise<AcquiredBaseline> {
  const args = Bun.argv.slice(2)
  const explicitWorktree =
    flag(args, 'baseline') ?? (options.envWorktree ? Bun.env[options.envWorktree] : undefined)
  const revision =
    flag(args, 'baseline-revision') ??
    (options.envRevision ? Bun.env[options.envRevision] : undefined) ??
    options.defaultRevision ??
    DEFAULT_BASELINE_REVISION

  if (explicitWorktree) {
    const resolved = path.resolve(explicitWorktree)
    if (!existsSync(resolved)) {
      throw new Error(
        `Baseline worktree not found: ${resolved}. Pass --baseline <path> to an existing checkout or omit it to create a temporary worktree at ${revision}.`,
      )
    }
    validatePaths(resolved, options.requiredPaths)
    if (options.needsNodeModules && !existsSync(path.join(resolved, 'node_modules'))) {
      throw new Error(
        `Baseline worktree ${resolved} has no node_modules. Install dependencies first:\n  cd ${resolved} && bun install --frozen-lockfile`,
      )
    }
    return {
      path: resolved,
      revision: await gitRevision(resolved),
      source: 'explicit',
      cleanup: async () => {},
    }
  }

  const resolvedRevision = await run(
    ['git', 'rev-parse', '--verify', `${revision}^{commit}`],
    options.root,
  )
  if (resolvedRevision.code !== 0) {
    throw new Error(
      `Baseline revision "${revision}" is not available in local Git history. Pass --baseline-revision <rev>, --baseline <worktree>, or set ${options.envRevision ?? 'the baseline revision environment variable'} to a locally available revision.`,
    )
  }
  const commit = resolvedRevision.stdout.trim()
  const tempDir = await mkdtemp(path.join(tmpdir(), 'monitoring-baseline-'))
  let created = false
  try {
    const added = await run(['git', 'worktree', 'add', '--detach', tempDir, commit], options.root)
    if (added.code !== 0) {
      throw new Error(`Failed to create temporary baseline worktree at ${commit}:\n${added.stderr}`)
    }
    created = true
    validatePaths(tempDir, options.requiredPaths)
    if (options.needsNodeModules && !existsSync(path.join(tempDir, 'node_modules'))) {
      const installed = await run(['bun', 'install', '--frozen-lockfile'], tempDir)
      if (installed.code !== 0) {
        throw new Error(
          `Failed to install baseline dependencies in ${tempDir}:\n${(installed.stderr || installed.stdout).slice(-2000)}`,
        )
      }
    }
  } catch (error) {
    if (created) {
      await run(['git', 'worktree', 'remove', '--force', tempDir], options.root).catch(() => {})
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    throw error
  }

  let cleaned = false
  return {
    path: tempDir,
    revision: commit.slice(0, 7),
    source: 'worktree',
    cleanup: async () => {
      if (cleaned) return
      cleaned = true
      await run(['git', 'worktree', 'remove', '--force', tempDir], options.root).catch(() => {})
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
      await run(['git', 'worktree', 'prune'], options.root).catch(() => {})
    },
  }
}

export function baselineUsage(tool: string): string {
  return `Usage: ${tool} [--baseline-revision <rev>] [--baseline <worktree>]`
}
