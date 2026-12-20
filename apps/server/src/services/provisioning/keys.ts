import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import type { Dirent, Stats } from 'node:fs'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { AppDatabase } from '@monitoring/database'
import { provisioningJobs, provisioningKeys } from '@monitoring/database'
import { and, eq, inArray } from 'drizzle-orm'
import type { AppConfig } from '../../config.ts'
import { ProvisionError } from '../../modules/provisioning/errors.ts'
import type { Step } from '../../modules/provisioning/lifecycle.ts'
import { isValidCredentialRef } from '../../modules/provisioning/validation.ts'
import {
  evaluateDemonstrationExecution,
  evaluateManagementEnabled,
} from '../../security/permissions.ts'
import type { ProvisioningWorkerContext } from './worker/context.ts'
import type { ProvisioningJobRow } from './worker/job-store.ts'

const SSH_KEYGEN = existsSync('/usr/bin/ssh-keygen') ? '/usr/bin/ssh-keygen' : 'ssh-keygen'
const MAX_PRIVATE_KEY_BYTES = 65_536
const PUBLIC_KEY_TYPES =
  /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com)$/

export type ProvisioningKeySource = 'external' | 'generated' | 'uploaded'

export interface ParsedPublicKey {
  publicKey: string
  fingerprint: string
  keyType: string
}

export function isValidKeyName(name: string): boolean {
  return isValidCredentialRef(name) && !name.endsWith('.pub')
}

export function initialKeySteps(): Step[] {
  return [
    { key: 'validate', label: 'Validate SSH key', status: 'pending', detail: null, at: null },
    { key: 'store', label: 'Store SSH key file', status: 'pending', detail: null, at: null },
  ]
}

export function parsePublicKey(line: string): ParsedPublicKey | null {
  const trimmed = line.trim().split(/\r?\n/)[0]?.trim() ?? ''
  if (!trimmed) return null
  const [keyType, encoded] = trimmed.split(/\s+/)
  if (!keyType || !encoded || !PUBLIC_KEY_TYPES.test(keyType)) return null
  let blob: Buffer
  try {
    blob = Buffer.from(encoded, 'base64')
  } catch {
    return null
  }
  if (!blob.length) return null
  const fingerprint = `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`
  return { publicKey: trimmed, fingerprint, keyType }
}

function ensureKeyDirectory(config: AppConfig): void {
  mkdirSync(config.provisioningKeyDir, { recursive: true, mode: 0o700 })
}

function keyFilePath(config: AppConfig, name: string): string {
  if (!isValidKeyName(name)) throw new ProvisionError('invalid_key_name', 'Invalid SSH key name')
  const directory = path.resolve(config.provisioningKeyDir)
  const target = path.resolve(directory, name)
  if (path.dirname(target) !== directory) {
    throw new ProvisionError('invalid_key_name', 'Invalid SSH key name')
  }
  return target
}

function derivePublicKey(privatePath: string): ParsedPublicKey | null {
  const result = spawnSync(SSH_KEYGEN, ['-y', '-f', privatePath], {
    encoding: 'utf8',
    timeout: 10_000,
  })
  if (result.status !== 0) return null
  return parsePublicKey(result.stdout)
}

function generateKey(config: AppConfig, name: string): ParsedPublicKey {
  ensureKeyDirectory(config)
  const target = keyFilePath(config, name)
  if (existsSync(target) || existsSync(`${target}.pub`)) {
    throw new ProvisionError('key_exists', 'An SSH key with this name already exists')
  }
  const temporary = path.join(
    path.dirname(target),
    `.${name}.${randomUUID().replaceAll('-', '')}.tmp`,
  )
  try {
    const result = spawnSync(
      SSH_KEYGEN,
      ['-q', '-t', 'ed25519', '-N', '', '-C', `rackonte ${name}`, '-f', temporary],
      { encoding: 'utf8', timeout: 10_000 },
    )
    if (result.status !== 0) {
      throw new ProvisionError('key_generation_failed', 'Could not generate an SSH key')
    }
    const publicKey = parsePublicKey(readFileSync(`${temporary}.pub`, 'utf8'))
    if (!publicKey) {
      throw new ProvisionError('key_generation_failed', 'Generated SSH public key is invalid')
    }
    if (existsSync(target) || existsSync(`${target}.pub`)) {
      throw new ProvisionError('key_exists', 'An SSH key with this name already exists')
    }
    renameSync(temporary, target)
    try {
      renameSync(`${temporary}.pub`, `${target}.pub`)
      chmodSync(target, 0o600)
      chmodSync(`${target}.pub`, 0o644)
    } catch (error) {
      rmSync(target, { force: true })
      rmSync(`${target}.pub`, { force: true })
      throw error
    }
    return publicKey
  } finally {
    rmSync(temporary, { force: true })
    rmSync(`${temporary}.pub`, { force: true })
  }
}

function storeUploadedKey(config: AppConfig, name: string, inboxFile: string): ParsedPublicKey {
  ensureKeyDirectory(config)
  if (
    path.basename(inboxFile) !== inboxFile ||
    !isValidCredentialRef(inboxFile) ||
    !inboxFile.endsWith('.upload')
  ) {
    throw new ProvisionError('invalid_upload', 'Invalid SSH key upload reference')
  }
  const inboxDir = path.resolve(config.provisioningKeyInboxDir)
  const source = path.resolve(inboxDir, inboxFile)
  if (path.dirname(source) !== inboxDir) {
    throw new ProvisionError('invalid_upload', 'Invalid SSH key upload reference')
  }
  if (!existsSync(source) || !statSync(source).isFile()) {
    throw new ProvisionError(
      'key_upload_missing',
      'Uploaded SSH key file is missing; request a new upload',
    )
  }
  if (statSync(source).size > MAX_PRIVATE_KEY_BYTES) {
    throw new ProvisionError('key_too_large', 'Uploaded SSH private key is too large')
  }
  const target = keyFilePath(config, name)
  if (existsSync(target) || existsSync(`${target}.pub`)) {
    throw new ProvisionError('key_exists', 'An SSH key with this name already exists')
  }
  const temporary = path.join(
    path.dirname(target),
    `.${name}.${randomUUID().replaceAll('-', '')}.tmp`,
  )
  try {
    writeFileSync(temporary, readFileSync(source), { mode: 0o600, flag: 'wx' })
    chmodSync(temporary, 0o600)
    const publicKey = derivePublicKey(temporary)
    if (!publicKey) {
      throw new ProvisionError(
        'invalid_private_key',
        'Uploaded file is not a valid unencrypted SSH private key',
      )
    }
    if (existsSync(target) || existsSync(`${target}.pub`)) {
      throw new ProvisionError('key_exists', 'An SSH key with this name already exists')
    }
    renameSync(temporary, target)
    try {
      writeFileSync(`${target}.pub`, `${publicKey.publicKey}\n`, {
        mode: 0o644,
        flag: 'wx',
      })
      chmodSync(target, 0o600)
      chmodSync(`${target}.pub`, 0o644)
    } catch (error) {
      rmSync(target, { force: true })
      rmSync(`${target}.pub`, { force: true })
      throw error
    }
    return publicKey
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function saveProvisioningKey(
  db: AppDatabase,
  config: AppConfig,
  input: {
    name: string
    metadata: ParsedPublicKey
    source: ProvisioningKeySource
    createdBy: string | null
  },
): void {
  const target = keyFilePath(config, input.name)
  const modified = existsSync(target) ? Math.floor(statSync(target).mtimeMs) : null
  const now = Date.now()
  db.insert(provisioningKeys)
    .values({
      name: input.name,
      publicKey: input.metadata.publicKey,
      fingerprint: input.metadata.fingerprint,
      keyType: input.metadata.keyType,
      source: input.source,
      fileModifiedAt: modified,
      createdAt: now,
      createdBy: input.createdBy,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: provisioningKeys.name,
      set: {
        publicKey: input.metadata.publicKey,
        fingerprint: input.metadata.fingerprint,
        keyType: input.metadata.keyType,
        source: input.source,
        fileModifiedAt: modified,
        updatedAt: now,
      },
    })
    .run()
}

/**
 * Reconciles the provisioner-owned key directory into database metadata. The
 * server process only reads this metadata; private key contents never leave
 * the provisioner.
 */
export function syncProvisioningKeys(db: AppDatabase, config: AppConfig): void {
  ensureKeyDirectory(config)
  const directory = path.resolve(config.provisioningKeyDir)
  let entries: Dirent[]
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return
  }
  const existingRows = db.select().from(provisioningKeys).all()
  const existing = new Map(existingRows.map((row) => [row.name, row]))
  const seen = new Set<string>()
  const now = Date.now()
  db.transaction((tx) => {
    for (const entry of entries) {
      if (!entry.isFile() || !isValidKeyName(entry.name)) continue
      const target = path.join(directory, entry.name)
      let stat: Stats
      try {
        stat = statSync(target)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      seen.add(entry.name)
      const modified = Math.floor(stat.mtimeMs)
      const previous = existing.get(entry.name)
      if (previous && previous.fileModifiedAt === modified) continue
      let metadata: ParsedPublicKey | null = null
      const publicPath = `${target}.pub`
      try {
        if (existsSync(publicPath) && statSync(publicPath).isFile()) {
          metadata = parsePublicKey(readFileSync(publicPath, 'utf8'))
        }
      } catch {
        metadata = null
      }
      if (!metadata) metadata = derivePublicKey(target)
      const source: ProvisioningKeySource =
        previous?.source === 'generated' || previous?.source === 'uploaded'
          ? previous.source
          : 'external'
      tx.insert(provisioningKeys)
        .values({
          name: entry.name,
          publicKey: metadata?.publicKey ?? null,
          fingerprint: metadata?.fingerprint ?? null,
          keyType: metadata?.keyType ?? null,
          source,
          fileModifiedAt: modified,
          createdAt: previous?.createdAt ?? now,
          createdBy: previous?.createdBy ?? null,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: provisioningKeys.name,
          set: {
            publicKey: metadata?.publicKey ?? null,
            fingerprint: metadata?.fingerprint ?? null,
            keyType: metadata?.keyType ?? null,
            source,
            fileModifiedAt: modified,
            updatedAt: now,
          },
        })
        .run()
    }
    const stale = existingRows.filter((row) => !seen.has(row.name))
    if (stale.length) {
      tx.delete(provisioningKeys)
        .where(
          inArray(
            provisioningKeys.name,
            stale.map((row) => row.name),
          ),
        )
        .run()
    }
  })
}

export function cleanupOrphanedUploads(db: AppDatabase, config: AppConfig): void {
  const active = db
    .select({ params: provisioningJobs.params })
    .from(provisioningJobs)
    .where(
      and(
        eq(provisioningJobs.type, 'key'),
        inArray(provisioningJobs.status, ['queued', 'running', 'retrying']),
      ),
    )
    .all()
  const referenced = new Set(
    active
      .map((row) => (row.params as { inboxFile?: unknown } | null)?.inboxFile)
      .filter((value): value is string => typeof value === 'string'),
  )
  let entries: string[]
  try {
    entries = readdirSync(config.provisioningKeyInboxDir)
  } catch {
    return
  }
  for (const name of entries) {
    if (!name.endsWith('.upload') || referenced.has(name)) continue
    try {
      unlinkSync(path.join(config.provisioningKeyInboxDir, name))
    } catch {}
  }
}

export async function runKeyJob(
  ctx: ProvisioningWorkerContext,
  row: ProvisioningJobRow,
): Promise<void> {
  const steps = (Array.isArray(row.steps) ? row.steps : []) as Step[]
  const params = (row.params ?? {}) as {
    name?: unknown
    source?: unknown
    inboxFile?: unknown
  }
  const name = typeof params.name === 'string' ? params.name : ''
  const inboxFile = typeof params.inboxFile === 'string' ? params.inboxFile : null
  try {
    ctx.store.ensureNotCancelled(row)
    for (const decision of [
      evaluateManagementEnabled(ctx.config),
      evaluateDemonstrationExecution(ctx.config, 'provisioning'),
    ]) {
      if (!decision.allowed) throw new ProvisionError(decision.code, decision.message)
    }
    ctx.store.setStep(row.id, steps, 'validate', 'running')
    if (!isValidKeyName(name)) {
      throw new ProvisionError('invalid_key_name', 'Invalid SSH key name')
    }
    if (row.action === 'key.upload') {
      if (!inboxFile) {
        throw new ProvisionError('invalid_upload', 'Missing SSH key upload reference')
      }
      if (!existsSync(path.join(ctx.config.provisioningKeyInboxDir, inboxFile))) {
        throw new ProvisionError(
          'key_upload_missing',
          'Uploaded SSH key file is missing; request a new upload',
        )
      }
    } else if (row.action !== 'key.generate') {
      throw new ProvisionError('unsupported_key_action', 'Unsupported SSH key action')
    }
    ctx.store.setStep(row.id, steps, 'validate', 'completed')
    ctx.store.setStep(row.id, steps, 'store', 'running')
    let metadata: ParsedPublicKey
    let source: ProvisioningKeySource
    if (row.action === 'key.generate') {
      source = 'generated'
      metadata = generateKey(ctx.config, name)
    } else {
      source = 'uploaded'
      metadata = storeUploadedKey(ctx.config, name, inboxFile as string)
    }
    saveProvisioningKey(ctx.db, ctx.config, {
      name,
      metadata,
      source,
      createdBy: row.requestedBy ?? null,
    })
    ctx.store.setStep(
      row.id,
      steps,
      'store',
      'completed',
      `Stored ${metadata.fingerprint} with mode 0600`,
    )
    ctx.store.succeed(row.id, steps)
    try {
      syncProvisioningKeys(ctx.db, ctx.config)
    } catch (error) {
      ctx.logger.warn('provisioning.key.sync_failed', { error: String(error) })
    }
  } catch (error) {
    const message =
      error instanceof ProvisionError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error)
    ctx.store.fail(
      row.id,
      steps,
      message,
      error instanceof ProvisionError ? error.detail : undefined,
    )
  } finally {
    if (inboxFile && row.action === 'key.upload') {
      try {
        if (
          path.basename(inboxFile) === inboxFile &&
          isValidCredentialRef(inboxFile) &&
          inboxFile.endsWith('.upload')
        ) {
          rmSync(path.join(ctx.config.provisioningKeyInboxDir, inboxFile), { force: true })
        }
      } catch {}
    }
  }
}
