import type { ProvisioningOptionsDTO } from '@monitoring/protocol'
import { expect, type Page, test } from '@playwright/test'
import { openDashboard } from './helpers'

interface KeyState {
  options: ProvisioningOptionsDTO
  generateRequests: unknown[]
  uploadRequests: unknown[]
}

const generatedPublicKey =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestGeneratedPublicKeyForE2EOnly deploy-generated'
const uploadedPublicKey =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestUploadedPublicKeyForE2EOnly deploy-uploaded'

function initialState(keyManagementEnabled = true): KeyState {
  return {
    options: {
      enabled: true,
      hosts: [],
      wildcards: [],
      credentials: [],
      keyManagementEnabled,
      keys: [],
    },
    generateRequests: [],
    uploadRequests: [],
  }
}

async function mockProvisioningKeyApi(page: Page, state: KeyState) {
  await page.route(
    /\/api\/v1\/provisioning\/(?:options|jobs|host-keys|keys\/generate|keys\/upload)(?:\?.*)?$/,
    async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const path = url.pathname.slice('/api/v1/provisioning'.length)
      if (path === '/options') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(state.options),
        })
        return
      }
      if (path === '/host-keys' || path === '/jobs') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([]),
        })
        return
      }
      const body = request.postDataJSON() as { name: string; privateKey?: string }
      if (path === '/keys/generate') {
        state.generateRequests.push(body)
        state.options.keys.push({
          name: body.name,
          publicKey: generatedPublicKey,
          fingerprint: 'SHA256:e2eGeneratedFingerprint000000000000000000000000000',
          keyType: 'ssh-ed25519',
          source: 'generated',
          createdAt: Date.now(),
          createdBy: 'admin',
        })
      } else {
        state.uploadRequests.push(body)
        state.options.keys.push({
          name: body.name,
          publicKey: uploadedPublicKey,
          fingerprint: 'SHA256:e2eUploadedFingerprint00000000000000000000000000000',
          keyType: 'ssh-ed25519',
          source: 'uploaded',
          createdAt: Date.now(),
          createdBy: 'admin',
        })
      }
      state.options.credentials = state.options.keys.map((key) => key.name)
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: crypto.randomUUID(),
          type: 'key',
          status: 'queued',
          action: path === '/keys/generate' ? 'key.generate' : 'key.upload',
          params: { name: body.name },
        }),
      })
    },
  )
}

async function openKeysPanel(page: Page) {
  await openDashboard(page)
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Agent deployments', exact: true })
    .click()
  await page.getByRole('tab', { name: 'SSH provisioning' }).click()
  await expect(page.getByText('SSH deployment keys')).toBeVisible()
}

test('generates and uploads provisioning SSH keys through the dashboard', async ({ page }) => {
  const state = initialState()
  await mockProvisioningKeyApi(page, state)
  await openKeysPanel(page)
  const keysCard = page.locator('[data-slot="card"]').filter({ hasText: 'SSH deployment keys' })
  await expect(keysCard.getByText('No SSH keys available', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Generate key', exact: true }).click()
  const generateDialog = page.getByRole('dialog')
  await expect(generateDialog.getByText('Generate SSH deployment key')).toBeVisible()
  await generateDialog.locator('#provisioning-key-name').fill('deploy-generated')
  await generateDialog.getByRole('button', { name: 'Generate key', exact: true }).click()
  await expect(keysCard.getByText('deploy-generated', { exact: true })).toBeVisible()
  await expect(keysCard.getByText(generatedPublicKey, { exact: true })).toBeVisible()
  expect(state.generateRequests).toEqual([{ name: 'deploy-generated' }])

  const privateKey =
    '-----BEGIN OPENSSH PRIVATE KEY-----\nE2E_TEST_PRIVATE_KEY_ONLY\n-----END OPENSSH PRIVATE KEY-----\n'
  await page.getByRole('button', { name: 'Upload key', exact: true }).click()
  const uploadDialog = page.getByRole('dialog')
  await expect(uploadDialog.getByText('Upload SSH private key')).toBeVisible()
  await uploadDialog.locator('#provisioning-key-name').fill('deploy-uploaded')
  await uploadDialog.locator('#provisioning-key-file').setInputFiles({
    name: 'deploy.key',
    mimeType: 'text/plain',
    buffer: Buffer.from(privateKey),
  })
  await uploadDialog.getByRole('button', { name: 'Upload key', exact: true }).click()
  await expect(keysCard.getByText('deploy-uploaded', { exact: true })).toBeVisible()
  await expect(keysCard.getByText(uploadedPublicKey, { exact: true })).toBeVisible()
  expect(state.uploadRequests).toEqual([{ name: 'deploy-uploaded', privateKey }])
})

test('refreshes and lists Tailscale-discovered hosts in the SSH provisioning form', async ({
  page,
}) => {
  let refreshRequests = 0
  let discovered = false
  const options = (): ProvisioningOptionsDTO => ({
    enabled: true,
    keyManagementEnabled: true,
    hosts: [
      {
        value: 'static.example.com',
        label: 'static.example.com',
        kind: 'hostname',
        source: 'allowlist',
      },
      ...(discovered
        ? [
            {
              value: 'omarchy.tail5fdf84.ts.net',
              label: 'omarchy — omarchy.tail5fdf84.ts.net',
              kind: 'tailscale' as const,
              source: 'tailscale' as const,
              online: true,
            },
          ]
        : []),
    ],
    wildcards: [],
    credentials: [],
    keys: [],
    tailscale: {
      enabled: true,
      available: true,
      refreshedAt: discovered ? Date.now() : null,
      error: null,
      stale: false,
      hostCount: discovered ? 1 : 0,
    },
  })
  await page.route(
    /\/api\/v1\/provisioning\/(?:options|jobs|host-keys)(?:\?.*)?$/,
    async (route) => {
      const url = new URL(route.request().url())
      if (url.pathname.endsWith('/options')) {
        if (url.searchParams.get('refresh') === '1') {
          refreshRequests += 1
          discovered = true
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(options()),
        })
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      })
    },
  )
  await openKeysPanel(page)
  const form = page
    .locator('[data-slot="card"]')
    .filter({ hasText: 'Provision a machine over SSH' })
  await expect(form.getByText('Tailscale discovery active · 0 peers')).toBeVisible()
  await form.getByRole('button', { name: 'Refresh hosts' }).click()
  await expect(form.getByText('Tailscale discovery active · 1 peer')).toBeVisible()
  expect(refreshRequests).toBe(1)
  await form.getByRole('combobox').first().click()
  await expect(
    page.getByRole('option', { name: 'omarchy — omarchy.tail5fdf84.ts.net' }),
  ).toBeVisible()
  await page.getByRole('option', { name: 'Other hostname or IP…' }).click()
  await expect(form.getByLabel('Custom SSH host')).toHaveAttribute(
    'placeholder',
    'host.example.com',
  )
})

test('disables key creation outside managed or provisioning mode', async ({ page }) => {
  const state = initialState(false)
  state.options.keys = [
    {
      name: 'operator-key',
      publicKey: generatedPublicKey,
      fingerprint: 'SHA256:e2eOperatorFingerprint00000000000000000000000000000',
      keyType: 'ssh-ed25519',
      source: 'external',
      createdAt: 1_700_000_000_000,
      createdBy: null,
    },
  ]
  state.options.credentials = ['operator-key']
  await mockProvisioningKeyApi(page, state)
  await openKeysPanel(page)
  const keysCard = page.locator('[data-slot="card"]').filter({ hasText: 'SSH deployment keys' })
  await expect(keysCard.getByText('operator-key', { exact: true })).toBeVisible()
  await expect(keysCard.getByRole('button', { name: 'Generate key', exact: true })).toBeDisabled()
  await expect(keysCard.getByRole('button', { name: 'Upload key', exact: true })).toBeDisabled()
  await expect(
    keysCard.getByText(/SSH key management requires managed or provisioning mode/),
  ).toBeVisible()
})
