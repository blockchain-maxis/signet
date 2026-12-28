import { expect, test } from '@playwright/test';
import { VERDICT_CONTRACT } from './fixtures/verdict';

const UNKNOWN_CONTRACT = 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE';
const WASM_HASH = 'ab'.repeat(32);
/** Every headline `verdict-model.ts` can give a contract somebody could have checked. */
const VERDICT_HEADLINE =
  /No verifier has checked|Signed checks disagree|matched the live code|does not match the live code|rebuilt to match|Built by a GitHub workflow|reached no verdict|Could not be rebuilt/;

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
    await page.goto(`/verify/${WASM_HASH}`);
    const headline = 'Signet cannot check this yet';
    await expect(page.getByRole('heading', { level: 1 })).toHaveText([headline]);
    await expect(page.getByTestId('verdict-announcer')).toHaveText(headline);
    await expect(page.getByTestId('verdict-announcer')).toHaveAttribute('aria-live', 'polite');
  });
});

test.describe('verdict page states (#1167)', () => {
  test('an unknown contract is unavailable or not found, never a verdict', async ({ page }) => {
    const response = await page.goto(`/verify/${UNKNOWN_CONTRACT}`);
    const h1 = page.getByRole('heading', { level: 1 });
    await expect(h1).toHaveText(
      /^(Verification data unavailable|No contract with this ID exists on )/,
    );
    expect(await page.locator('body').innerText()).not.toMatch(VERDICT_HEADLINE);
    // Neither may be a 200: a crawler would index it as an answer.
    expect([404, 500]).toContain(response?.status());
  });

  test('the 404 links back to the paste form', async ({ page }) => {
    await page.goto('/verify/nope');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'This is not a contract ID or a WASM hash',
    );
    await expect(page.getByRole('link', { name: 'Check another contract' })).toHaveAttribute(
      'href',
      '/verify',
    );
  });

  test('the unavailable state says it is not a verdict, and Retry reloads the page', async ({
    page,
  }) => {
    test.skip(
      !!process.env.DATABASE_URL || !!process.env.E2E_BASE_URL || !!process.env.SIGNET_TESTNET_E2E,
      'needs the hermetic server, whose RPC is a closed port',
    );
    await page.goto(`/verify/${UNKNOWN_CONTRACT}`);
    await expect(page.getByTestId('verify-unavailable')).toContainText(
      "Signet couldn't reach the verification data just now. This is not a verdict.",
    );
    await expect(page.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d\d-\d\dT/);

    const reload = page.waitForRequest(
      (r) => r.isNavigationRequest() && r.url().endsWith(`/verify/${UNKNOWN_CONTRACT}`),
    );
    await page.getByRole('button', { name: 'Retry' }).click();
    await reload;
    await expect(page.getByTestId('verify-unavailable')).toBeVisible();
  });
});

test.describe('a contract the network does not have @db', () => {
  test.skip(!process.env.DATABASE_URL, 'needs the mock RPC');

  test('is a real 404 that names the network', async ({ page }) => {
    const response = await page.goto(`/verify/${UNKNOWN_CONTRACT}`);
    expect(response?.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      /^No contract with this ID exists on (Testnet|Mainnet)$/,
    );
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
