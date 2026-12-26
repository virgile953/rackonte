import type { MachineSummary, SpeedtestDTO, SpeedtestPhase } from '@monitoring/protocol'
import { SPEEDTEST_ERROR_LABELS, speedtestProviderLabel } from '@monitoring/protocol'
import { resolvePlatform } from '@/lib/platform'

export const ACTIVE_STATUSES = new Set(['queued', 'running', 'cancel_requested'])
export const LIVE_PHASES: SpeedtestPhase[] = ['selecting', 'latency', 'download', 'upload']

export function isActive(test: SpeedtestDTO | null): boolean {
  return Boolean(test && ACTIVE_STATUSES.has(test.status))
}

export function statusVariant(
  status: string,
): 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' {
  if (status === 'completed') return 'success'
  if (status === 'running' || status === 'queued') return 'warning'
  if (status === 'cancel_requested') return 'secondary'
  if (status === 'failed' || status === 'timed_out') return 'destructive'
  return 'outline'
}

export function niceGaugeMax(value: number): number {
  const steps = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 25_000, 50_000]
  const target = Math.max(10, value * 1.1)
  return steps.find((step) => step >= target) ?? 100_000
}

export function gaugeValue(
  test: Pick<SpeedtestDTO, 'phase' | 'status' | 'uploadMbps' | 'downloadMbps' | 'points'> | null,
): number {
  if (!test) return 0
  if (test.phase === 'upload') return test.uploadMbps ?? 0
  if (test.phase === 'download') return test.downloadMbps ?? test.points.at(-1)?.mbps ?? 0
  if (test.status === 'completed') return test.downloadMbps ?? test.points.at(-1)?.mbps ?? 0
  return test.points.at(-1)?.mbps ?? 0
}

export function phaseLabel(phase: SpeedtestPhase): string {
  if (phase === 'cancel_requested') return 'Cancelling'
  if (phase === 'selecting') return 'Finding server'
  return phase.replaceAll('_', ' ')
}

export function serverLabel(
  test: Pick<SpeedtestDTO, 'serverName' | 'serverId' | 'provider' | 'targetKind'> | null,
): string {
  if (!test) return 'Automatic selection'
  if (test.serverName) return test.serverName
  if (test.serverId) return speedtestProviderLabel(test.serverId)
  if (test.provider === 'internal-http' || test.provider === 'monitoring-server') {
    return 'Internal HTTP'
  }
  if (test.targetKind === 'custom') return 'Custom server'
  return speedtestProviderLabel(test.provider)
}

export interface SpeedtestSourcePolicy {
  remoteOperationsAllowed?: boolean
  speedtestsEnabled?: boolean
}

export function sourceUnavailableReason(
  machine: Pick<MachineSummary, 'disabled' | 'status' | 'capabilities'> &
    Partial<Pick<MachineSummary, 'platform' | 'os' | 'managementEnabled'>>,
  policy?: SpeedtestSourcePolicy,
): string | null {
  if (policy?.speedtestsEnabled === false) return 'speedtests are disabled on this server'
  if (policy?.remoteOperationsAllowed === false) {
    return 'remote operations are disabled on this server'
  }
  if (machine.disabled) return 'monitoring disabled'
  if (machine.status !== 'online' && machine.status !== 'degraded') return machine.status
  if (
    resolvePlatform({ platform: machine.platform, os: machine.os }) === 'windows' &&
    machine.managementEnabled === false
  ) {
    return 'per-machine remote management is disabled'
  }
  if (!machine.capabilities.includes('speedtest')) return 'no speedtest capability'
  if (!machine.capabilities.includes('commands')) return 'agent does not accept commands'
  return null
}

export function errorLabel(code: string | null): string | null {
  if (!code) return null
  return SPEEDTEST_ERROR_LABELS[code as keyof typeof SPEEDTEST_ERROR_LABELS] ?? code
}

export function phaseColor(phase: SpeedtestPhase): string {
  if (phase === 'upload') return 'var(--chart-4)'
  if (phase === 'latency') return 'var(--chart-3)'
  if (phase === 'selecting') return 'var(--chart-5)'
  return 'var(--chart-2)'
}
