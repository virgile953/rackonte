import type { Logger } from '../../logger.ts'
import { runCommand } from '../../modules/provisioning/ssh.ts'
import { isValidHost } from '../../modules/provisioning/validation.ts'

export interface TailscalePeer {
  value: string
  label: string
  hostName: string
  dnsName: string | null
  addresses: string[]
  online: boolean
  aliases: string[]
}

export interface TailscaleStatusSummary {
  enabled: boolean
  available: boolean
  refreshedAt: number | null
  error: string | null
  stale: boolean
  hostCount: number
}

interface ParsedTailscaleStatus {
  running: boolean
  backendState: string
  peers: TailscalePeer[]
}

type CommandRunner = (
  command: string[],
  timeoutMs: number,
) => Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>

export interface TailscaleDiscoveryOptions {
  enabled: boolean
  bin: string
  logger: Logger
  runner?: CommandRunner
  now?: () => number
  ttlMs?: number
  staleMs?: number
  timeoutMs?: number
}

function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '')
}

function isIpv4(value: string): boolean {
  const parts = value.split('.')
  return (
    parts.length === 4 &&
    parts.every(
      (part) =>
        /^\d{1,3}$/.test(part) && Number(part) <= 255 && (part === '0' || !part.startsWith('0')),
    )
  )
}

function readPeer(raw: unknown): TailscalePeer | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const rawHostName = typeof record.HostName === 'string' ? record.HostName.trim() : ''
  const hostName = normalizeHost(rawHostName)
  const rawDnsName = typeof record.DNSName === 'string' ? record.DNSName : ''
  const dnsName = normalizeHost(rawDnsName)
  const rawAddresses = Array.isArray(record.TailscaleIPs)
    ? record.TailscaleIPs.filter((item): item is string => typeof item === 'string')
    : []
  const addresses = rawAddresses.map(normalizeHost).filter(isIpv4)
  const aliases = new Set<string>()
  if (isValidHost(dnsName)) aliases.add(dnsName)
  if (isValidHost(hostName)) aliases.add(hostName)
  for (const address of addresses) aliases.add(address)
  const value = isAllowedCandidate(dnsName)
    ? dnsName
    : (addresses[0] ?? (isAllowedCandidate(hostName) ? hostName : ''))
  if (!value || aliases.size === 0) return null
  return {
    value,
    label: hostName || value,
    hostName: rawHostName || value,
    dnsName: isValidHost(dnsName) ? dnsName : null,
    addresses,
    online: record.Online === true,
    aliases: [...aliases],
  }
}

function isAllowedCandidate(value: string): boolean {
  return value.length > 0 && isValidHost(value)
}

export function parseTailscaleStatus(payload: string): ParsedTailscaleStatus {
  let data: unknown
  try {
    data = JSON.parse(payload)
  } catch {
    throw new Error('Tailscale status returned invalid JSON')
  }
  if (!data || typeof data !== 'object') {
    throw new Error('Tailscale status returned an unexpected response')
  }
  const record = data as Record<string, unknown>
  const backendState = typeof record.BackendState === 'string' ? record.BackendState : ''
  const running = backendState === 'Running'
  const rawPeers = record.Peer
  const peerRecords =
    rawPeers && typeof rawPeers === 'object' ? Object.values(rawPeers as object) : []
  const peers: TailscalePeer[] = []
  if (running) {
    const seen = new Set<string>()
    for (const item of peerRecords) {
      const peer = readPeer(item)
      if (!peer || seen.has(peer.value)) continue
      seen.add(peer.value)
      peers.push(peer)
    }
  }
  return { running, backendState, peers }
}

export class TailscaleDiscovery {
  readonly enabled: boolean
  private readonly bin: string
  private readonly logger: Logger
  private readonly runner: CommandRunner
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly staleMs: number
  private readonly timeoutMs: number
  private peers: TailscalePeer[] = []
  private refreshedAt: number | null = null
  private lastAttemptAt: number | null = null
  private lastError: string | null = null
  private lastLoggedError: string | null = null
  private inFlight: Promise<void> | null = null

  constructor(options: TailscaleDiscoveryOptions) {
    this.enabled = options.enabled
    this.bin = options.bin
    this.logger = options.logger
    this.runner = options.runner ?? ((command, timeoutMs) => runCommand(command, timeoutMs))
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? 10_000
    this.staleMs = options.staleMs ?? 120_000
    this.timeoutMs = options.timeoutMs ?? 5_000
  }

  async refresh(force = false): Promise<void> {
    if (!this.enabled) return
    if (this.inFlight) return this.inFlight
    const current = this.now()
    if (!force && this.lastAttemptAt !== null && current - this.lastAttemptAt < this.ttlMs) {
      return
    }
    this.lastAttemptAt = current
    this.inFlight = this.refreshOnce()
    try {
      await this.inFlight
    } finally {
      this.inFlight = null
    }
  }

  private async refreshOnce(): Promise<void> {
    try {
      const result = await this.runner([this.bin, 'status', '--json'], this.timeoutMs)
      if (result.timedOut) throw new Error('tailscale status timed out')
      if (result.code !== 0) {
        const detail = result.stderr.trim()
        throw new Error(detail || `tailscale status exited with code ${result.code}`)
      }
      const parsed = parseTailscaleStatus(result.stdout)
      if (!parsed.running) {
        this.peers = []
        this.refreshedAt = null
        throw new Error(`Tailscale backend is ${parsed.backendState || 'not running'}`)
      }
      this.peers = parsed.peers
      this.refreshedAt = this.now()
      this.lastError = null
      if (this.lastLoggedError) {
        this.logger.info('provisioning.tailscale.available', { peers: this.peers.length })
        this.lastLoggedError = null
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastError = message
      if (message !== this.lastLoggedError) {
        this.logger.warn('provisioning.tailscale.unavailable', { error: message })
        this.lastLoggedError = message
      }
    }
  }

  private isFresh(): boolean {
    return (
      this.enabled && this.refreshedAt !== null && this.now() - this.refreshedAt <= this.staleMs
    )
  }

  isAllowedHost(host: string): boolean {
    if (!this.isFresh()) return false
    const normalized = normalizeHost(host)
    if (!normalized) return false
    return this.peers.some((peer) => peer.aliases.includes(normalized))
  }

  listPeers(): TailscalePeer[] {
    if (!this.isFresh()) return []
    return this.peers.map((peer) => ({
      ...peer,
      addresses: [...peer.addresses],
      aliases: [...peer.aliases],
    }))
  }

  status(): TailscaleStatusSummary {
    const fresh = this.isFresh()
    return {
      enabled: this.enabled,
      available: fresh,
      refreshedAt: this.refreshedAt,
      error: this.lastError,
      stale: this.enabled && !fresh && this.refreshedAt !== null,
      hostCount: fresh ? this.peers.length : 0,
    }
  }
}
