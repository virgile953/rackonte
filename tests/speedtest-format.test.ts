import { describe, expect, test } from 'bun:test'
import {
  errorLabel,
  gaugeValue,
  niceGaugeMax,
  phaseColor,
  phaseLabel,
  serverLabel,
  sourceUnavailableReason,
  statusVariant,
} from '../apps/web/src/features/speedtests/format.ts'

describe('speedtest presentation helpers', () => {
  test('picks a stable gauge ceiling above the measured value', () => {
    expect(niceGaugeMax(0)).toBe(10)
    expect(niceGaugeMax(50)).toBe(100)
    expect(niceGaugeMax(900)).toBe(1000)
    expect(niceGaugeMax(1000)).toBe(2500)
    expect(niceGaugeMax(80_000)).toBe(100_000)
  })

  test('labels phases and statuses for operators', () => {
    expect(phaseLabel('selecting')).toBe('Finding server')
    expect(phaseLabel('cancel_requested')).toBe('Cancelling')
    expect(phaseLabel('download')).toBe('download')
    expect(statusVariant('completed')).toBe('success')
    expect(statusVariant('running')).toBe('warning')
    expect(statusVariant('failed')).toBe('destructive')
    expect(statusVariant('cancelled')).toBe('outline')
    expect(errorLabel('SERVER_BUSY')).not.toBe('SERVER_BUSY')
    expect(errorLabel('CUSTOM_CODE')).toBe('CUSTOM_CODE')
    expect(errorLabel(null)).toBeNull()
    expect(phaseColor('upload')).toBe('var(--chart-4)')
  })

  test('reads live throughput from the current phase', () => {
    const points = [{ at: 1, mbps: 42 }]
    expect(gaugeValue(null)).toBe(0)
    expect(
      gaugeValue({ phase: 'upload', status: 'running', uploadMbps: 12, downloadMbps: 90, points }),
    ).toBe(12)
    expect(
      gaugeValue({
        phase: 'download',
        status: 'running',
        uploadMbps: null,
        downloadMbps: null,
        points,
      }),
    ).toBe(42)
    expect(
      gaugeValue({
        phase: 'complete',
        status: 'completed',
        uploadMbps: 5,
        downloadMbps: 80,
        points,
      }),
    ).toBe(80)
  })

  test('names the server or fallback provider', () => {
    expect(serverLabel(null)).toBe('Automatic selection')
    expect(
      serverLabel({
        serverName: 'Paris',
        serverId: 'srv-1',
        provider: 'external-iperf3',
        targetKind: 'server',
      }),
    ).toBe('Paris')
    expect(
      serverLabel({
        serverName: null,
        serverId: null,
        provider: 'internal-http',
        targetKind: 'server',
      }),
    ).toBe('Internal HTTP')
    expect(
      serverLabel({
        serverName: null,
        serverId: null,
        provider: 'external-iperf3',
        targetKind: 'custom',
      }),
    ).toBe('Custom server')
  })

  test('explains why a machine cannot run a speedtest', () => {
    expect(
      sourceUnavailableReason({ disabled: true, status: 'online', capabilities: ['speedtest'] }),
    ).toBe('monitoring disabled')
    expect(
      sourceUnavailableReason({ disabled: false, status: 'offline', capabilities: ['speedtest'] }),
    ).toBe('offline')
    expect(sourceUnavailableReason({ disabled: false, status: 'online', capabilities: [] })).toBe(
      'no speedtest capability',
    )
    expect(
      sourceUnavailableReason({ disabled: false, status: 'online', capabilities: ['speedtest'] }),
    ).toBe('agent does not accept commands')
    expect(
      sourceUnavailableReason({
        disabled: false,
        status: 'degraded',
        capabilities: ['speedtest', 'commands'],
      }),
    ).toBeNull()
    expect(
      sourceUnavailableReason({
        disabled: false,
        status: 'online',
        capabilities: ['speedtest', 'commands'],
        platform: 'windows',
        managementEnabled: false,
      }),
    ).toBe('per-machine remote management is disabled')
    expect(
      sourceUnavailableReason({
        disabled: false,
        status: 'online',
        capabilities: ['speedtest', 'commands'],
        platform: 'windows',
        managementEnabled: true,
      }),
    ).toBeNull()
    expect(
      sourceUnavailableReason({
        disabled: false,
        status: 'online',
        capabilities: ['speedtest', 'commands'],
        platform: 'linux',
        managementEnabled: false,
      }),
    ).toBeNull()
    expect(
      sourceUnavailableReason(
        {
          disabled: false,
          status: 'online',
          capabilities: ['speedtest', 'commands'],
        },
        { remoteOperationsAllowed: false },
      ),
    ).toBe('remote operations are disabled on this server')
    expect(
      sourceUnavailableReason(
        {
          disabled: false,
          status: 'online',
          capabilities: ['speedtest', 'commands'],
        },
        { speedtestsEnabled: false },
      ),
    ).toBe('speedtests are disabled on this server')
  })
})
