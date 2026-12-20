import { expect, test } from '@playwright/test'

test('shows server update progress while the maintenance listener is active', async ({ page }) => {
  await page.addInitScript(() =>
    sessionStorage.setItem('rackonte-server-request', 'update-e2e-request'),
  )
  let stage = 'backup'
  await page.route('**/api/v1/software-updates/overview', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      headers: { 'x-rackonte-maintenance': '1', 'retry-after': '2' },
      body: JSON.stringify({
        error: {
          code: 'server_updating',
          message: 'Rackonte is updating the server. Retry shortly.',
        },
      }),
    }),
  )
  await page.route('**/api/v1/update-progress', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'x-rackonte-maintenance': '1', 'cache-control': 'no-store' },
      body: JSON.stringify({
        active: true,
        stage,
        previous: '0.3.1',
        target: '0.4.0',
        at: Date.now() - 5000,
        updatedAt: Date.now(),
        serverTime: Date.now(),
      }),
    }),
  )

  await page.goto('/settings/software-updates')
  const progress = page.getByRole('progressbar', { name: 'Server update progress' })
  await expect(progress).toHaveAttribute('aria-valuenow', '35')
  await expect(page.getByText('Backing up data', { exact: true })).toBeVisible()
  await expect(
    page.getByText(/Reconnecting to Rackonte while the server update restarts/),
  ).toBeVisible()

  stage = 'activating'
  await expect(progress).toHaveAttribute('aria-valuenow', '60')
  await expect(page.getByText('Activating new release', { exact: true })).toBeVisible()
})
