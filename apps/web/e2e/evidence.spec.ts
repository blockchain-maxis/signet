import { test, expect } from '@playwright/test';

// Hermetic: the form and its validation need no database or RPC (#1173).

test('/evidence renders the form with labelled fields', async ({ page }) => {
  await page.goto('/evidence');
  await expect(page.getByRole('heading', { level: 1, name: 'Evidence' })).toBeVisible();
  await expect(page.getByLabel('Applicant handle')).toBeVisible();
  await expect(page.getByLabel('Claimed contract IDs')).toBeVisible();
  await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
});

test('submitting an invalid contract ID names it in the error', async ({ page }) => {
  await page.goto('/evidence');
  await page.getByLabel('Applicant handle').fill('aquawolf');
  await page.getByLabel('Claimed contract IDs').fill('CNOTACONTRACT');
  await page.getByRole('button', { name: 'Show evidence' }).click();
  await expect(page).toHaveURL(/\/evidence\?handle=aquawolf&contracts=CNOTACONTRACT/);
  await expect(page.getByTestId('evidence-message')).toContainText(
    'This is not a contract ID: CNOTACONTRACT',
  );
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
});
