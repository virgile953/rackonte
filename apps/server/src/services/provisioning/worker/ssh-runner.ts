import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import type { AppConfig } from '../../../config.ts'
import { ProvisionError } from '../../../modules/provisioning/errors.ts'
import { runSsh, type SshResult } from '../../../modules/provisioning/ssh.ts'

export type SshRunner = {
  run: (command: string, stdin?: Buffer, timeoutMs?: number) => Promise<SshResult>
}

export function createSshRunner(
  config: AppConfig,
  job: { id: string; hostKeyFingerprint: string | null },
  target: {
    host: string
    port: number
    username: string
    credentialRef: string
  },
): SshRunner {
  const keyDirectory = path.resolve(config.provisioningKeyDir)
  const keyPath = path.resolve(keyDirectory, target.credentialRef)
  const knownHostsPath = path.join(config.provisioningKnownHostsDir, `${job.id}.known_hosts`)
  return {
    run: async (command, stdin, timeoutMs = 45_000) => {
      if (
        path.dirname(keyPath) !== keyDirectory ||
        !existsSync(keyPath) ||
        !statSync(keyPath).isFile()
      ) {
        throw new ProvisionError(
          'credential_missing',
          'The referenced SSH key is not present in the provisioning key directory',
        )
      }
      return runSsh(
        {
          host: target.host,
          port: target.port,
          username: target.username,
          keyPath,
          knownHostsPath,
          fingerprint: job.hostKeyFingerprint ?? '',
        },
        command,
        stdin,
        timeoutMs,
      )
    },
  }
}
