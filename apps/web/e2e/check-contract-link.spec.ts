import { expect, test } from '@playwright/test';

/** Phone-sized: the nav's other middle links are hidden here (#1122). */
test.use({ viewport: { width: 390, height: 844 } });

test('/handles shows the "Check a contract" link on a phone, on one line', async ({ page }) => {
  await page.goto('/handles');

  const nav = page.getByRole('navigation').first();
  const link = nav.getByRole('link', { name: 'Check a contract' });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', '/verify');

  // Room for it must not come from pushing "Claim yours" off the screen.
  await expect(nav.getByRole('link', { name: 'Claim yours' })).toBeInViewport({ ratio: 1 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test('the not-found page points at the contract checker', async ({ page }) => {
  const response = await page.goto('/p/this-handle-does-not-exist');
  expect(response?.status()).toBe(404);

  const link = page.getByRole('link', { name: 'Check it here' });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', '/verify');
});
