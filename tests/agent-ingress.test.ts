import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { hashToken } from '../packages/shared/src/crypto.ts'

const ROOT = path.resolve(import.meta.dir, '..')
const SECRET = 'agent-ingress-test-secret-0123456789'
const PEPPER = 'agent-ingress-test-pepper-0123456789'

async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = server.port
  server.stop(true)
  return port
}

function capture(child: ReturnType<typeof Bun.spawn>): () => string {
  const chunks: string[] = []
  void (async () => {
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      chunks.push(new TextDecoder().decode(chunk))
    }
  })()
  void (async () => {
    for await (const chunk of child.stderr as ReadableStream<Uint8Array>) {
      chunks.push(new TextDecoder().decode(chunk))
    }
  })()
  return () => chunks.join('')
}

test('agent ingress serves public installer/download routes without broadening app API access', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'monitoring-ingress-test-'))
  const dataDir = path.join(root, 'data')
  const backupsDir = path.join(dataDir, 'backups')
  const artifactsDir = path.join(root, 'artifacts')
  const staticDir = path.join(root, 'static')
  const databasePath = path.join(dataDir, 'monitoring.sqlite')
  for (const dir of [dataDir, backupsDir, artifactsDir, staticDir]) {
    mkdirSync(dir, { recursive: true })
  }
  const appPort = await freePort()
  let agentPort = await freePort()
  while (agentPort === appPort) agentPort = await freePort()
  const child = Bun.spawn([process.execPath, 'apps/server/src/index.ts'], {
    cwd: ROOT,
    env: {
      PATH: Bun.env.PATH ?? '',
      HOME: Bun.env.HOME ?? tmpdir(),
      NODE_ENV: 'development',
      APP_URL: `http://127.0.0.1:${appPort}`,
      AGENT_PUBLIC_URL: `http://127.0.0.1:${agentPort}`,
      APP_PORT: String(appPort),
      AGENT_PORT: String(agentPort),
      APP_BIND_HOST: '127.0.0.1',
      AGENT_BIND_HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      DATABASE_PATH: databasePath,
      BACKUP_DIR: backupsDir,
      AGENT_ARTIFACTS_DIR: artifactsDir,
      STATIC_DIR: staticDir,
      BETTER_AUTH_SECRET: SECRET,
      MACHINE_TOKEN_PEPPER: PEPPER,
      ENCRYPTION_KEY: SECRET,
      LOG_LEVEL: 'error',
      SIMULATOR_ENABLED: 'false',
      PROVISIONING_ENABLED: 'false',
      LATENCY_ENABLED: 'false',
      SPEEDTEST_ENABLED: 'false',
      DASHBOARD_PUBLIC: 'true',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const output = capture(child)
  try {
    const appBase = `http://127.0.0.1:${appPort}`
    const agentBase = `http://127.0.0.1:${agentPort}`
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Server exited early:\n${output()}`)
      try {
        if ((await fetch(`${agentBase}/health`)).ok) break
      } catch {
        // server still starting
      }
      await Bun.sleep(100)
    }
    expect((await fetch(`${agentBase}/health`)).status).toBe(200)

    const health = await fetch(`${agentBase}/api/v1/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ status: 'ok', role: 'agent-ingress' })

    const agentInstaller = await fetch(`${agentBase}/install.ps1`)
    const appInstaller = await fetch(`${appBase}/install.ps1`)
    expect(agentInstaller.status).toBe(200)
    expect(agentInstaller.headers.get('content-type')).toContain('text/plain')
    expect(agentInstaller.headers.get('x-content-type-options')).toBe('nosniff')
    const agentScript = await agentInstaller.text()
    expect(agentScript).toContain('#Requires -Version 5.1')
    expect(agentScript).toBe(await appInstaller.text())
    expect((await fetch(`${agentBase}/install.ps1?cache=1`)).status).toBe(200)

    // Exact GET routes only; other methods and app APIs stay unavailable.
    expect((await fetch(`${agentBase}/install.ps1`, { method: 'HEAD' })).status).toBe(404)
    expect((await fetch(`${agentBase}/install.ps1`, { method: 'POST' })).status).toBe(404)
    expect((await fetch(`${agentBase}/install.sh?token=invalid`, { method: 'POST' })).status).toBe(
      404,
    )
    for (const pathname of [
      '/api/v1/machines',
      '/api/v1/system/mode',
      '/api/v1/agents/install-info',
      '/api/v1/agents/download/',
    ]) {
      expect((await fetch(`${agentBase}${pathname}`)).status, pathname).toBe(404)
    }

    // Token-gated routes remain protected without credentials.
    for (const pathname of [
      '/api/v1/agents/download?platform=windows&arch=amd64',
      '/api/v1/agents/release-manifest?platform=windows&arch=amd64',
      '/install.sh',
    ]) {
      const unauthorized = await fetch(`${agentBase}${pathname}`)
      expect(unauthorized.status, pathname).toBe(401)
      const body = await unauthorized.text()
      expect(body).toContain('invalid_token')
      expect(body).not.toContain('monitoring-agent')
    }

    const token = 'enr_agent_ingress_test_token_0123456789'
    const db = new Database(databasePath)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      const now = Date.now()
      db.query(
        `INSERT INTO enrollment_tokens
            (id, token_hash, prefix, label, created_at, expires_at, auto_approve)
           VALUES (?, ?, ?, ?, ?, ?, 1)`,
      ).run(
        `ingress-${crypto.randomUUID()}`,
        hashToken(token, PEPPER),
        token.slice(0, 12),
        'agent-ingress test',
        now,
        now + 60 * 60 * 1000,
      )
    } finally {
      db.close()
    }
    const download = await fetch(
      `${agentBase}/api/v1/agents/download?platform=windows&arch=amd64`,
      { headers: { 'X-Rackonte-Enrollment-Token': token } },
    )
    expect(download.status).toBe(404)
    expect(((await download.json()) as { error: { code: string } }).error.code).toBe(
      'release_not_found',
    )
    const manifest = await fetch(
      `${agentBase}/api/v1/agents/release-manifest?platform=windows&arch=amd64`,
      { headers: { 'X-Rackonte-Enrollment-Token': token } },
    )
    expect(manifest.status).toBe(404)
    expect(((await manifest.json()) as { error: { code: string } }).error.code).toBe(
      'release_manifest_not_found',
    )
    const installScriptResponse = await fetch(
      `${agentBase}/install.sh?token=${encodeURIComponent(token)}`,
    )
    expect(installScriptResponse.status).toBe(200)
    expect(installScriptResponse.headers.get('content-type')).toContain('text/x-shellscript')
    const installScriptBody = await installScriptResponse.text()
    expect(installScriptBody).toContain(`http://127.0.0.1:${agentPort}`)
    expect(installScriptBody).toContain('RECOVER=0')
    const recoveryResponse = await fetch(
      `${agentBase}/install.sh?token=${encodeURIComponent(token)}&recover=1`,
    )
    expect(recoveryResponse.status).toBe(200)
    const recoveryBody = await recoveryResponse.text()
    expect(recoveryBody).toContain('RECOVER=1')
    expect(recoveryBody).toContain('--replace-identity')
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000)
      await child.exited
      clearTimeout(timeout)
    }
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)
