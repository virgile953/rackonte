import type { AppConfig } from '../../config.ts'
import type { AgentCommandService } from '../agent-commands.ts'
import type { EnrollmentService } from '../enrollment.ts'
import { assertExternalExecutionAllowed } from '../execution.ts'
import type { MachineService } from '../machines.ts'
import { resolvePlatform } from '../platform.ts'

export class MachineDeletionError extends Error {
  constructor(
    readonly code:
      | 'agent_uninstall_unavailable'
      | 'agent_uninstall_failed'
      | 'management_disabled'
      | 'machine_management_disabled',
    message: string,
    readonly status: 403 | 422 = 422,
  ) {
    super(message)
    this.name = 'MachineDeletionError'
  }
}

export interface MachineDeletionResult {
  removed: true
  agentUninstalled: boolean
  localOnly: boolean
}

/**
 * Coordinates machine deletion across the host agent and the local database.
 * The default path asks the connected agent to remove itself and only purges
 * local state after the agent acknowledges the request. Explicit local-only
 * removal is available when an agent is offline, legacy, or locally restricted.
 */
export class MachineDeletionService {
  constructor(
    private readonly config: Pick<AppConfig, 'demoMode'> &
      Partial<Pick<AppConfig, 'managementEnabled' | 'operatingMode'>>,
    private readonly machines: MachineService,
    private readonly enrollment: EnrollmentService,
    private readonly commands: AgentCommandService,
  ) {}

  private globalManagementEnabled(): boolean {
    if (this.config.operatingMode === 'monitoring') return false
    return this.config.managementEnabled !== false
  }

  async deleteMachine(
    machineId: string,
    input: { requestedBy: string; force?: boolean },
  ): Promise<MachineDeletionResult> {
    const machine = this.machines.requireRow(machineId)
    const capabilities = machine.capabilities ?? []
    let agentUninstalled = false

    if (!input.force) {
      const platform = resolvePlatform({
        platform: machine.platform,
        os: machine.os,
        capabilities,
      })
      if (!capabilities.includes('commands') || !capabilities.includes('self-uninstall')) {
        throw new MachineDeletionError(
          'agent_uninstall_unavailable',
          'The connected agent does not support self-uninstall or has not reported the capability. Update the agent or use local-only removal, which leaves the agent installed on the host.',
        )
      }
      if (!this.globalManagementEnabled()) {
        throw new MachineDeletionError(
          'management_disabled',
          'Remote self-uninstall is disabled while remote management is in monitoring-only mode. Use local-only removal, which leaves the agent installed on the host.',
          403,
        )
      }
      if (platform === 'windows' && !machine.managementEnabled) {
        throw new MachineDeletionError(
          'machine_management_disabled',
          'Remote management is not enabled for this Windows machine. Enable per-machine remote management before remote self-uninstall, or use local-only removal, which leaves the agent installed on the host.',
        )
      }
      assertExternalExecutionAllowed(this.config, 'agent-command')
      const completion = await this.commands.execute({
        machineId,
        kind: 'self_uninstall',
        payload: { requestedBy: input.requestedBy },
        timeoutMs: 15_000,
      })
      if (!completion.ok) {
        throw new MachineDeletionError(
          'agent_uninstall_failed',
          completion.error ?? 'The agent could not uninstall itself',
        )
      }
      agentUninstalled = true
    }

    this.enrollment.revokeMachineCredentials(machineId)
    this.machines.remove(machineId)
    return {
      removed: true,
      agentUninstalled,
      localOnly: Boolean(input.force),
    }
  }
}
