import { test, expect } from '@playwright/test';
import { StrKey } from '@stellar/stellar-sdk';

test.use({ javaScriptEnabled: false });

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));

test('a valid contract ID lands on its verdict URL without JavaScript', async ({ page }) => {
  await page.goto('/verify');
  await page.locator('input[name="q"]').fill(CONTRACT);
  await page.getByRole('button', { name: 'Check' }).click();
  await expect(page).toHaveURL(new RegExp(`/verify/${CONTRACT}$`));
});

test('unreadable input shows the error next to the input', async ({ page }) => {
  await page.goto('/verify');
  await page.locator('input[name="q"]').fill('hello');
  await page.getByRole('button', { name: 'Check' }).click();
  await expect(page.locator('#verify-error')).toBeVisible();
  await expect(page.locator('input[name="q"]')).toHaveAttribute('aria-invalid', 'true');
});
