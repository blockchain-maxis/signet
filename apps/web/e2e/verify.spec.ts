import { expect, test } from '@playwright/test';
import { VERDICT_CONTRACT } from './fixtures/verdict';

const UNKNOWN_CONTRACT = 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE';

test.describe('signet verify smoke', () => {
  test('the paste form rejects an invalid value and puts focus back in the field', async ({
    page,
  }) => {
    await page.goto('/verify');
    await page.getByRole('textbox').fill('not-an-address');
    await page.keyboard.press('Enter');
    await expect(page.locator('#verify-error')).toBeVisible();
    const field = page.getByRole('textbox');
    await expect(field).toBeFocused();
    await expect(field).toHaveAccessibleDescription(/\S/);
  });

  test('a malformed verdict URL is a 404', async ({ page }) => {
    const response = await page.goto('/verify/nope');
    expect(response?.status()).toBe(404);
  });

  test('the headline is the only h1 and is announced once loaded', async ({ page }) => {
    await page.goto(`/verify/${UNKNOWN_CONTRACT}`);
    const headline = 'Signet cannot check this yet';
    await expect(page.getByRole('heading', { level: 1 })).toHaveText([headline]);
    await expect(page.getByTestId('verdict-announcer')).toHaveText(headline);
    await expect(page.getByTestId('verdict-announcer')).toHaveAttribute('aria-live', 'polite');
  });
});

test.describe('a signed verdict @db', () => {
  test.skip(!process.env.DATABASE_URL, 'needs the fixture database and the mock registry');

  test('each signature says who, how and with what result in words', async ({ page }) => {
    await page.goto(`/verify/${VERDICT_CONTRACT}`);
    const h1 = page.getByRole('heading', { level: 1 });
    await expect(h1).toHaveCount(1);
    await expect(page.getByTestId('verdict-announcer')).toHaveText((await h1.textContent())!);

    const [rebuilt, attested] = [0, 1].map((n) => page.getByTestId('signature-row').nth(n));
    await expect(rebuilt!).toContainText('@e2e-rebuilder');
    await expect(rebuilt!).toContainText('Rebuilt from source (SEP-58)');
    await expect(rebuilt!).toContainText('Rebuilt code matches');
    await expect(rebuilt!.getByRole('link', { name: /signing transaction/ })).toHaveAttribute(
      'href',
      /\/tx\/(9a){32}$/,
    );
    await expect(attested!).toContainText('Could not be reproduced');
    await expect(attested!).toContainText('Signing transaction not indexed');
  });
});
