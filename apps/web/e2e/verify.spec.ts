import { expect, test } from '@playwright/test';

// Skipped until the Signet Verify pages exist (#1163, #1117, #1197, #1173). Remove `.skip` then.
test.describe.skip('signet verify smoke', () => {
  test('the paste form rejects an invalid value', async ({ page }) => {
    await page.goto('/verify');
    await page.getByRole('textbox').fill('not-an-address');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert')).toBeVisible();
  });

  test('a malformed verdict URL is a 404', async ({ page }) => {
    const response = await page.goto('/verify/nope');
    expect(response?.status()).toBe(404);
  });
});
