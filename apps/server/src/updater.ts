import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { Lifecycle, request } from './services/server-updates/lifecycle.ts'
import { startMaintenanceServer } from './services/server-updates/maintenance.ts'
import {
  coordinatorPolicySummary,
  nativeAdapter,
  prepareCoordinatorRelease,
  prepareRequest,
} from './services/server-updates/native.ts'

function envValue(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback
}

const explicitMode = process.env.RACKONTE_UPDATER?.trim().toLowerCase()
if (
  process.env.DEMO_MODE === 'true' ||
  ['disabled', 'manual', 'false', 'off'].includes(explicitMode ?? '')
) {
  throw Error('Updater disabled')
}
process.umask(0o077)

const root = envValue('RACKONTE_ROOT', '/opt/rackonte')
const state = envValue('RACKONTE_UPDATER_STATE_DIR', '/var/lib/rackonte-updater')
const socket = envValue('RACKONTE_UPDATER_SOCKET', '/run/rackonte-updater/control.sock')
const databasePath = envValue('RACKONTE_DATABASE_PATH', '/var/lib/rackonte/monitoring.sqlite')
const inbox = envValue('RACKONTE_UPDATER_INBOX', '/etc/rackonte/updater')
const healthUrl = envValue('RACKONTE_HEALTH_URL', 'http://127.0.0.1:3000').replace(/\/+$/, '')
const appService = envValue('RACKONTE_SERVICE', 'rackonte.service')
const provisionerService = envValue('RACKONTE_PROVISIONER_SERVICE', 'rackonte-provisioner.service')
const systemctl = envValue('RACKONTE_SYSTEMCTL', '/usr/bin/systemctl')
mkdirSync(state, { recursive: true, mode: 0o700 })
mkdirSync(dirname(socket), { recursive: true, mode: 0o750 })

async function systemctlAction(action: 'start' | 'stop', unit: string): Promise<void> {
  const child = Bun.spawn([systemctl, action, unit], {
    timeout: 60_000,
    stdout: 'ignore',
    stderr: 'ignore',
  })
  if ((await child.exited) !== 0) throw Error(`Service control failed for ${unit}`)
}

async function serviceActive(unit: string): Promise<boolean> {
  const child = Bun.spawn([systemctl, 'is-active', '--quiet', unit], {
    timeout: 15_000,
    stdout: 'ignore',
    stderr: 'ignore',
  })
  return (await child.exited) === 0
}

const health = new URL(healthUrl)
const maintenanceHost = health.hostname.replace(/^\[|\]$/g, '')
const maintenancePort = Number(health.port || (health.protocol === 'https:' ? 443 : 80))

let maintenance: ReturnType<typeof startMaintenanceServer> | null = null
function stopMaintenance(): void {
  if (!maintenance) return
  try {
    maintenance.stop(true)
  } catch {}
  maintenance = null
}

function startMaintenance(): void {
  if (maintenance) return
  try {
    maintenance = startMaintenanceServer({
      hostname: maintenanceHost,
      port: maintenancePort,
      progress: () => manager.progress(),
      onError(error) {
        console.error(
          JSON.stringify({
            msg: 'rackonte.maintenance.error',
            error: error instanceof Error ? error.message : String(error),
          }),
        )
      },
    })
  } catch (error) {
    console.error(
      JSON.stringify({
        msg: 'rackonte.maintenance.bind_failed',
        host: maintenanceHost,
        port: maintenancePort,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
  }
}

let provisionerWasActive = false
async function control(action: 'start' | 'stop'): Promise<void> {
  if (action === 'stop') {
    if (await serviceActive(provisionerService)) {
      provisionerWasActive = true
      await systemctlAction('stop', provisionerService)
    }
    await systemctlAction('stop', appService)
    startMaintenance()
    return
  }
  stopMaintenance()
  await systemctlAction('start', appService)
}

const manager = new Lifecycle(
  `${state}/history.db`,
  nativeAdapter(root, state, databasePath, inbox, control, async (version) => {
    const read = async (route: string) => {
      const response = await fetch(`${healthUrl}/api/v1/${route}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      })
      if (!response.ok) throw Error()
      return (await response.json()) as {
        version: string
        status: string
        protocolVersion: number
        database?: { reachable: boolean }
      }
    }
    for (let i = 0; i < 120; i++) {
      try {
        const [health, ready] = await Promise.all([read('health'), read('ready')])
        if (
          health.version === version &&
          health.protocolVersion === 1 &&
          ready.status === 'ready' &&
          ready.database?.reachable
        ) {
          if (provisionerWasActive) {
            await systemctlAction('start', provisionerService)
            provisionerWasActive = false
          }
          return
        }
      } catch {}
      await Bun.sleep(1000)
    }
    throw Error('Readiness failed')
  }),
)
const order = request.extend({ actor: z.string().min(1).max(128) })
const server = Bun.serve({
  unix: socket,
  maxRequestBodySize: 4096,
  async fetch(req) {
    if (req.method === 'GET')
      return Response.json({ ...manager.status(), coordinator: coordinatorPolicySummary(inbox) })
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    let body: unknown
    try {
      body = await req.json()
    } catch {
      return Response.json({ error: 'Invalid request body' }, { status: 400 })
    }
    try {
      if (body && typeof body === 'object' && 'operation' in body && body.operation === 'prepare') {
        const parsed = prepareRequest.parse(body)
        const plan = await prepareCoordinatorRelease({
          root,
          state,
          source: databasePath,
          inbox,
          request: parsed,
        })
        return Response.json({ accepted: true, plan })
      }
      manager.submit(order.parse(body))
      return Response.json({ accepted: true })
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : 'Update request rejected' },
        { status: 409 },
      )
    }
  },
})
chmodSync(socket, 0o660)
const timer = setInterval(() => void manager.tick(), 2000)
function shutdown(): void {
  clearInterval(timer)
  stopMaintenance()
  server.stop(true)
  manager.close()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
