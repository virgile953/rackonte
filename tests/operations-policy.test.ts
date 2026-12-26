import { describe, expect, test } from 'bun:test'
import { OperationsError } from '../apps/server/src/services/operations/errors.ts'
import {
  ACTIVE_STATUSES,
  type AvailabilityContext,
  actionAvailability,
  type MachineRow,
  managementUpdate,
  parseManagementCapabilities,
  validateManagementInput,
} from '../apps/server/src/services/operations/policy.ts'
import {
  actionDto,
  authorizationDto,
  jobDto,
  managementDto,
  wolDto,
} from '../apps/server/src/services/operations/views.ts'
import { ACTION_MAP } from '../packages/provisioning/src/index.ts'

function machine(overrides: Partial<MachineRow> = {}): MachineRow {
  return {
    id: 'machine-1',
    status: 'online',
    managementEnabled: true,
    sshHost: '10.0.0.10',
    sshPort: 22,
    sshUsername: 'monitor',
    sshCredentialRef: 'cred-1',
    sshHostKeyFingerprint: 'SHA256:abc',
    sshLastCheckedAt: 1,
    sshLastSuccessAt: 2,
    passwordlessSudo: true,
    managementCapabilities: { hostname: 'host' },
    managementNetwork: 'lan',
    capabilities: ['commands'],
    ...overrides,
  } as MachineRow
}

function context(overrides: Partial<AvailabilityContext> = {}): AvailabilityContext {
  return {
    provisioningEnabled: true,
    provisioningHostsAllowed: true,
    hostKeyApproved: true,
    authorized: () => true,
    ...overrides,
  }
}

describe('operations management policy', () => {
  test('validates management fields without accepting partial invalid updates', () => {
    const invalid: Array<[Record<string, unknown>, string]> = [
      [{ port: 0 }, 'invalid_port'],
      [{ port: 70_000 }, 'invalid_port'],
      [{ port: 1.5 }, 'invalid_port'],
      [{ host: '-bad' }, 'invalid_host'],
      [{ host: 'a'.repeat(254) }, 'invalid_host'],
      [{ username: '1root' }, 'invalid_username'],
      [{ username: 'root;rm' }, 'invalid_username'],
      [{ credentialRef: 'bad ref' }, 'invalid_credential'],
      [{ network: 'wan' }, 'invalid_network'],
    ]
    for (const [input, code] of invalid) {
      try {
        validateManagementInput(input)
        throw new Error(`expected ${code}`)
      } catch (error) {
        expect(error).toBeInstanceOf(OperationsError)
        expect((error as OperationsError).code).toBe(code)
      }
    }
    expect(() =>
      validateManagementInput({
        host: 'host.example',
        port: 2222,
        username: 'monitor_1',
        credentialRef: 'cred.prod-1',
        network: 'tailscale',
      }),
    ).not.toThrow()
    expect(() => validateManagementInput({})).not.toThrow()
  })

  test('merges management updates and only resets trust when the host changes', () => {
    const unchanged = managementUpdate(machine(), { port: 2222 }, 100)
    expect(unchanged.sshPort).toBe(2222)
    expect(unchanged.sshHost).toBe('10.0.0.10')
    expect(unchanged.sshHostKeyFingerprint).toBeUndefined()

    const changed = managementUpdate(machine(), { host: '10.0.0.11' }, 100)
    expect(changed).toMatchObject({
      sshHost: '10.0.0.11',
      sshHostKeyFingerprint: null,
      hostKeyStatus: 'unknown',
      passwordlessSudo: null,
      managementCapabilities: {},
      sshLastCheckedAt: null,
      sshLastSuccessAt: null,
      updatedAt: 100,
    })

    const cleared = managementUpdate(machine({ managementEnabled: false }), { host: null }, 100)
    expect(cleared.sshHost).toBeNull()
    expect(cleared.sshHostKeyFingerprint).toBeNull()

    const defaultPort = managementUpdate(machine({ sshPort: null }), {}, 100)
    expect(defaultPort.sshPort).toBe(22)
  })

  test('refuses to enable incomplete remote management', () => {
    expect(() => managementUpdate(machine({ sshUsername: null }), {}, 100)).toThrow(
      'Host, username and credential reference',
    )
    expect(() =>
      managementUpdate(machine({ sshUsername: null }), { enabled: false }, 100),
    ).not.toThrow()
    expect(() =>
      managementUpdate(machine({ sshHostKeyFingerprint: null }), { host: '10.0.0.12' }, 100),
    ).not.toThrow()
  })

  test('parses capability output conservatively', () => {
    const capabilities = parseManagementCapabilities(
      [
        'hostname=node-1',
        'arch=x86_64',
        'os=linux',
        'version=12',
        'systemd=yes',
        'sudo=available',
        'agent=1.2.3',
        'docker=unavailable',
        'apt=available',
        'tailscale=absent',
        'ignored-line',
        'toolongkeynameishere=value',
      ].join('\n'),
    )
    expect(capabilities).toEqual({
      hostname: 'node-1',
      arch: 'x86_64',
      os: 'linux',
      version: '12',
      systemd: true,
      sudo: true,
      agent: '1.2.3',
      docker: false,
      apt: true,
      tailscale: false,
    })

    expect(parseManagementCapabilities('')).toEqual({
      hostname: null,
      arch: null,
      os: null,
      version: null,
      systemd: false,
      sudo: false,
      agent: false,
      docker: false,
      apt: false,
      tailscale: false,
    })
    expect(parseManagementCapabilities('agent=absent').agent).toBe(false)
  })
})

describe('operations availability policy', () => {
  const agentRefresh = ACTION_MAP.get('agent.refresh_inventory')!
  const serviceRestart = ACTION_MAP.get('service.restart')!
  const backupRun = ACTION_MAP.get('backup.run')!
  const managementTest = ACTION_MAP.get('management.test')!

  test('agent actions only depend on connection state and command support', () => {
    expect(actionAvailability(machine(), agentRefresh, context())).toBeNull()
    expect(actionAvailability(machine({ status: 'degraded' }), agentRefresh, context())).toBeNull()
    expect(actionAvailability(machine({ status: 'offline' }), agentRefresh, context())).toBe(
      'Agent is not connected',
    )
    expect(actionAvailability(machine({ capabilities: [] }), agentRefresh, context())).toBe(
      'Agent does not accept commands',
    )
    expect(
      actionAvailability(machine({ capabilities: ['unknown-feature'] }), agentRefresh, context()),
    ).toBe('Agent does not accept commands')
  })

  test('Windows agent actions require per-machine remote management; Linux stays capability-only', () => {
    expect(
      actionAvailability(
        machine({
          platform: 'windows',
          os: 'Windows 11 Pro',
          capabilities: ['commands'],
          managementEnabled: false,
        }),
        agentRefresh,
        context(),
      ),
    ).toBe('Remote management is not enabled')
    expect(
      actionAvailability(
        machine({
          platform: 'windows',
          os: 'Windows 11 Pro',
          capabilities: ['commands'],
          managementEnabled: true,
        }),
        agentRefresh,
        context(),
      ),
    ).toBeNull()
    expect(
      actionAvailability(
        machine({
          platform: 'linux',
          os: 'Ubuntu 24.04',
          capabilities: ['commands'],
          managementEnabled: false,
        }),
        agentRefresh,
        context(),
      ),
    ).toBeNull()
  })

  test('Windows rejects refresh_updates before queueing', () => {
    const refreshUpdates = ACTION_MAP.get('agent.refresh_updates')!
    expect(
      actionAvailability(
        machine({
          platform: 'windows',
          os: 'Windows 11 Pro',
          capabilities: ['commands'],
        }),
        refreshUpdates,
        context(),
      ),
    ).toBe('System update collection is not supported on Windows machines')
    expect(
      actionAvailability(
        machine({ platform: 'linux', os: 'Ubuntu 24.04', capabilities: ['commands'] }),
        refreshUpdates,
        context(),
      ),
    ).toBeNull()
  })

  test('ssh actions enforce operating mode and host trust in order', () => {
    expect(actionAvailability(machine(), managementTest, context())).toBeNull()
    expect(
      actionAvailability(machine(), managementTest, context({ managementEnabled: false })),
    ).toBe('Remote management is disabled: this installation is in monitoring-only mode')
    expect(
      actionAvailability(machine({ managementEnabled: false }), managementTest, context()),
    ).toBe('Remote management is not enabled')
    expect(actionAvailability(machine({ sshHost: null }), managementTest, context())).toBe(
      'SSH management is incomplete',
    )
    expect(actionAvailability(machine(), managementTest, context({ hostKeyApproved: false }))).toBe(
      'SSH host key is not approved',
    )
    expect(
      actionAvailability(machine(), managementTest, context({ provisioningHostsAllowed: false })),
    ).toBe('No SSH hosts are allowlisted')
  })

  test('allowlisted service and backup actions require explicit authorization', () => {
    expect(
      actionAvailability(
        machine(),
        serviceRestart,
        context({ authorized: (kind) => kind !== 'service' }),
      ),
    ).toBe('No service actions are authorized for this machine')
    expect(
      actionAvailability(
        machine(),
        backupRun,
        context({ authorized: (kind) => kind !== 'backup' }),
      ),
    ).toBe('No backup action is authorized for this machine')
    expect(
      actionAvailability(
        machine(),
        serviceRestart,
        context({ authorized: (kind) => kind === 'service' }),
      ),
    ).toBeNull()
  })

  test('sudo capability is enforced after authorization', () => {
    expect(
      actionAvailability(
        machine({ passwordlessSudo: false }),
        serviceRestart,
        context({ authorized: () => false }),
      ),
    ).toBe('No service actions are authorized for this machine')
    expect(
      actionAvailability(
        machine({ passwordlessSudo: false }),
        serviceRestart,
        context({ authorized: () => true }),
      ),
    ).toBe('Passwordless sudo is not available')
    expect(
      actionAvailability(
        machine({ passwordlessSudo: null }),
        serviceRestart,
        context({ authorized: () => true }),
      ),
    ).toBeNull()
  })

  test('active statuses match the job lifecycle', () => {
    expect([...ACTIVE_STATUSES]).toEqual(['queued', 'retrying', 'running'])
  })
})

describe('operations views', () => {
  const serviceRestart = ACTION_MAP.get('service.restart')!

  test('maps management capabilities and trust', () => {
    expect(managementDto(machine(), true)).toMatchObject({
      enabled: true,
      host: '10.0.0.10',
      port: 22,
      hostKeyApproved: true,
      passwordlessSudo: true,
      capabilities: { hostname: 'host' },
    })
    expect(managementDto(machine({ managementCapabilities: null }), false).capabilities).toEqual({})
    expect(managementDto(machine({ sshPort: null }), false).port).toBe(22)
  })

  test('maps actions with reason-derived availability', () => {
    expect(actionDto(serviceRestart, null)).toMatchObject({
      id: 'service.restart',
      available: true,
      reason: null,
      executor: 'ssh',
    })
    expect(actionDto(serviceRestart, 'not authorized')).toMatchObject({
      available: false,
      reason: 'not authorized',
    })
  })

  test('maps jobs without leaking internal parameters', () => {
    const dto = jobDto(
      {
        id: 'job-1',
        machineId: 'machine-1',
        type: 'operation',
        status: 'queued',
        steps: [{ key: 'queued', label: 'Queued', status: 'pending', detail: null, at: null }],
        host: null,
        port: null,
        username: null,
        credentialRef: null,
        hostKeyFingerprint: null,
        releaseId: null,
        previousReleaseId: null,
        action: 'agent.refresh_inventory',
        params: { refresh: true, _target: 'secret' },
        rolloutId: null,
        deferredUntil: null,
        output: null,
        error: null,
        requestedBy: 'admin',
        createdAt: 1,
        startedAt: null,
        finishedAt: null,
        attempt: 0,
        cancelRequested: false,
      } as Parameters<typeof jobDto>[0],
      'node-1',
    )
    expect(dto.machineName).toBe('node-1')
    expect(dto.actionName).toBe(agentName())
    expect(dto.params).toEqual({ refresh: true })
  })

  test('maps authorizations and wake targets', () => {
    expect(
      authorizationDto({
        id: 'auth-1',
        machineId: 'machine-1',
        kind: 'service',
        target: 'jellyfin.service',
        enabled: true,
        config: null,
        createdAt: 1,
        updatedAt: 2,
      }),
    ).toMatchObject({ kind: 'service', target: 'jellyfin.service', config: {} })
    expect(
      wolDto({
        machineId: 'machine-1',
        macAddress: 'aa:bb:cc:dd:ee:ff',
        broadcastAddress: '10.0.0.255',
        network: 'lan',
        relayMachineId: 'relay-1',
        verifyTimeoutSeconds: 120,
        enabled: true,
        updatedAt: 3,
      }),
    ).toMatchObject({ macAddress: 'aa:bb:cc:dd:ee:ff', verifyTimeoutSeconds: 120 })
  })
})

function agentName(): string {
  return ACTION_MAP.get('agent.refresh_inventory')?.name ?? 'agent.refresh_inventory'
}
