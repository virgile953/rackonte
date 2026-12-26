import { expect, test } from '@playwright/test'
import { openDashboard } from './helpers'

test('settings pages render persisted configuration', async ({ page }) => {
  await openDashboard(page)
  await page.getByRole('navigation').getByRole('link', { name: 'General', exact: true }).click()
  await expect(page.getByRole('heading', { name: /General/i })).toBeVisible()
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Data retention', exact: true })
    .click()
  await expect(page.getByRole('heading', { name: /Retention/i })).toBeVisible()
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Provider quotas', exact: true })
    .click()
  await expect(page.getByRole('heading', { name: /Provider quotas/i })).toBeVisible()
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Agent deployments', exact: true })
    .click()
  await expect(page.getByRole('heading', { name: /Agent deployments/i })).toBeVisible()
})

test('mobile layout exposes navigation and closes it after route changes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openDashboard(page)
  const open = page.getByRole('button', { name: /open navigation/i })
  const close = page.getByRole('button', { name: 'Close sidebar' })
  const nav = page.getByRole('navigation')
  await expect(nav.getByRole('link', { name: 'Machines' })).toBeHidden()
  await open.click()
  await expect(close).toBeFocused()
  await expect(nav.getByRole('link', { name: 'Machines' })).toBeVisible()
  await nav.getByRole('link', { name: 'Machines' }).click()
  await expect(page).toHaveURL(/\/machines$/)
  await expect(close).toBeHidden()
  await expect(nav.getByRole('link', { name: 'Machines' })).toBeHidden()
  await page.goBack()
  await expect(page).toHaveURL(/\/$/)
  await open.click()
  await page.keyboard.press('Escape')
  await expect(close).toBeHidden()
  await expect(open).toBeFocused()
  await open.click()
  await page
    .getByRole('button', { name: 'Close navigation' })
    .click({ position: { x: 300, y: 400 } })
  await expect(close).toBeHidden()
})

test('chart smoothing settings persist in this browser', async ({ page }) => {
  await openDashboard(page)
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Chart smoothing', exact: true })
    .click()
  await expect(page.getByRole('heading', { name: 'Chart smoothing' })).toBeVisible()

  const storage = page.getByRole('switch', { name: 'Storage', exact: true })
  const speedtest = page.getByRole('switch', { name: 'Speedtest', exact: true })
  const fiveMinutes = page.getByRole('switch', { name: '5 minutes', exact: true })
  await expect(storage).not.toBeChecked()
  await expect(speedtest).not.toBeChecked()
  await expect(fiveMinutes).not.toBeChecked()
  await storage.click()
  await speedtest.click()
  await fiveMinutes.click()

  await page.getByLabel('Curve style').click()
  await page.getByRole('option', { name: 'Strong curve' }).click()

  await page.reload()
  await expect(page.getByRole('heading', { name: 'Chart smoothing' })).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Storage', exact: true })).toBeChecked()
  await expect(page.getByRole('switch', { name: 'Speedtest', exact: true })).toBeChecked()
  await expect(page.getByRole('switch', { name: '5 minutes', exact: true })).toBeChecked()
  await expect(page.getByLabel('Curve style')).toContainText('Strong curve')

  await page.getByRole('button', { name: 'Reset defaults' }).click()
  await expect(page.getByRole('switch', { name: 'Storage', exact: true })).not.toBeChecked()
  await expect(page.getByRole('switch', { name: 'Speedtest', exact: true })).not.toBeChecked()
  await expect(page.getByRole('switch', { name: '5 minutes', exact: true })).not.toBeChecked()
})

test('machine card sparklines show exact values on hover', async ({ page }) => {
  await openDashboard(page)
  const sparkline = page.locator('[aria-label="CPU sparkline"]').first()
  await expect(sparkline).toBeVisible()
  await sparkline.hover()
  await expect(page.locator('.monitoring-chart-tooltip')).toBeVisible()
  await expect(page.locator('.monitoring-chart-tooltip')).toContainText(/\d+\.\d{2}%/)
})

test('password change form validates the current password', async ({ page }) => {
  await openDashboard(page)
  await page
    .getByRole('navigation')
    .getByRole('link', { name: 'Authentication', exact: true })
    .click()
  await expect(page.getByLabel('Current password')).toBeVisible()
  await page.getByLabel('Current password').fill('definitely-not-the-current-password')
  await page.getByLabel('New password', { exact: true }).fill('correct-horse-battery-staple')
  await page.getByLabel('Confirm new password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Change password' }).click()
  await expect(page.getByRole('alert')).toContainText(/password/i)
})

test('backup settings render and expose environment defaults', async ({ page }) => {
  await openDashboard(page)
  await page.goto('/settings/backups')
  await expect(page.getByText('Backup and offsite storage settings', { exact: true })).toBeVisible()
  await expect(page.getByText('Using environment defaults')).toBeVisible()
  await expect(page.getByLabel('Backup schedule')).toHaveValue('24')
  await expect(page.getByLabel('Retention', { exact: true })).toHaveValue('14')
  await expect(page.getByLabel('Local backups to keep')).toHaveValue('3')
  await expect(page.getByLabel('Offsite uploads')).not.toBeChecked()
  await expect(page.getByRole('button', { name: 'Save backup settings' })).toBeDisabled()
})
