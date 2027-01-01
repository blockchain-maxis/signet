import { test, expect } from '@playwright/test';

// End-to-end smoke coverage of the real rendered app. Run against a production
// build via `pnpm --filter @signet/web test:e2e` (see playwright.config.ts).

test('landing page renders the hero', { tag: '@remote' }, async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

test.describe('before any script runs', () => {
  test.use({ javaScriptEnabled: false });

  test('the landing page shows its headline and the contract check', { tag: '@remote' }, async ({ page }) => {
    await page.goto('/');
    const input = page.getByLabel(/contract address/i);
    for (const el of [page.getByRole('heading', { level: 1 }), input]) {
      await expect(el).toBeVisible();
      // `toBeVisible` ignores opacity, which is what used to hide these.
      const opacity = await el.evaluate((node) => {
        let value = 1;
        for (let n: Element | null = node; n; n = n.parentElement) value *= Number(getComputedStyle(n).opacity);
        return value;
      });
      expect(opacity).toBe(1);
    }
    await input.fill('not a contract');
    await page.getByRole('button', { name: 'Check contract' }).click();
    await expect(page).toHaveURL(/\/verify\?q=not\+a\+contract/);
  });
});

test('landing page contains #claim anchor for cross-site claim links', { tag: '@remote' }, async ({ page }) => {
  await page.goto('/');
  const claimSection = page.locator('#claim');
  await expect(claimSection).toBeAttached();
  await expect(
    claimSection.getByRole('button', { name: /connect wallet|claim your handle/i }),
  ).toBeVisible();
});

test('health endpoint reports ok or degraded', { tag: '@remote' }, async ({ request }) => {
  // The route handler lives at /api/health; a bare /health falls through
  // middleware to the marketing root and returns HTML.
  const res = await request.get('/api/health');
  expect(res.ok()).toBeTruthy();
  const body = await res.json();
  expect(['ok', 'degraded']).toContain(body.status);
});

test('unknown handle 404s', { tag: '@remote' }, async ({ page }) => {
  const res = await page.goto('/p/this-handle-does-not-exist');
  expect(res?.status()).toBe(404);
});

test('dashboard shows the sign-in wall when unauthenticated', { tag: '@remote' }, async ({ page }) => {
  await page.goto('/app');
  await expect(page.getByRole('button', { name: /sign in with wallet/i })).toBeVisible();
});

test('the handle directory says so, and lists nothing, when no registry is configured', async ({
  page,
}) => {
  // The e2e server runs without a registry contract id. There is no fallback
  // list of handles: the page must say why it is empty rather than invent any.
  await page.goto('/handles');
  await expect(page.getByRole('heading', { name: 'Handles' })).toBeVisible();
  await expect(page.getByText(/No Identity Registry is configured/i)).toBeVisible();
  await expect(page.locator('a[href^="/p/"]')).toHaveCount(0);

  // The count in the caption comes from the contract, so with no registry
  // configured it must not claim any recorded binding at all (the caption
  // says "recorded by", deliberately not "currently bound on" — the counter
  // is an upper bound that cannot self-correct after storage archival).
  await expect(page.getByText(/handles? recorded by the Identity Registry/i)).toHaveCount(0);
  await expect(page.getByText(/handles? currently bound on the Identity Registry/i)).toHaveCount(0);
});

test('/handles?q=zz renders search form and empty caption when no registry configured', async ({
  page,
}) => {
  await page.goto('/handles?q=zz');
  await expect(page.getByRole('heading', { name: 'Handles' })).toBeVisible();
  await expect(page.getByRole('searchbox', { name: /search handles/i })).toBeVisible();
  await expect(page.getByText(/No Identity Registry is configured/i)).toBeVisible();
  await expect(page.locator('a[href^="/p/"]')).toHaveCount(0);
});

test('closing CTA is a real connect-wallet button, not a dead link', { tag: '@remote' }, async ({ page }) => {
  await page.goto('/');
  // The closing section, anchored by its headline.
  const close = page.locator('section', { hasText: 'Create your record.' });
  // Regression guard: this CTA used to be a plain <a href="#"> with no handler.
  await expect(close.locator('a[href="#"]')).toHaveCount(0);
  // It now renders the shared ConnectWallet control, wired to connect + claim
  // exactly like the hero CTA (accessible name "Connect wallet" when signed out).
  await expect(close.getByRole('button', { name: /connect wallet/i })).toBeVisible();
});

test('how-it-works page renders', { tag: '@remote' }, async ({ page }) => {
  await page.goto('/how-it-works');
  await expect(page.getByRole('heading', { level: 1, name: /How Signet works/i })).toBeVisible();
});

test('landing page links to the real directory, not a demo profile', { tag: '@remote' }, async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('a[href^="/p/"]')).toHaveCount(0);
  await expect(page.locator('a[href="/handles"]').first()).toBeAttached();
});

test('sitemap.xml returns only static routes when there is no DB', async ({ request }) => {
  const res = await request.get('/sitemap.xml');
  expect(res.ok()).toBeTruthy();
  const text = await res.text();
  // Expect static routes (ignoring domain)
  expect(text).toContain('/handles</loc>');
  expect(text).toContain('/how-it-works</loc>');
  expect(text).toContain('/docs</loc>');
  // No profile or contract routes without DB and registry config
  expect(text).not.toContain('/p/');
});

test('the legacy contract route redirects to the contract view, or the profile if malformed', { tag: '@remote' }, async ({
  request,
}) => {
  const address = 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN';
  const res = await request.get(`/profile/Alice/contract/${address}`, { maxRedirects: 0 });
  expect(res.status()).toBe(308);
  expect(res.headers()['location']).toBe(`/p/alice/contract/${address}`);

  const malformed = await request.get('/profile/Alice/contract/not-an-address', {
    maxRedirects: 0,
  });
  expect(malformed.status()).toBe(308);
  expect(malformed.headers()['location']).toBe('/p/alice');
});

test('/how-it-works states the limits of contract attribution', { tag: '@remote' }, async ({ page }) => {
  // The limits are part of the claim: later edits must not quietly drop them (#668).
  await page.goto('/how-it-works');
  const body = page.locator('main, body').first();
  await expect(body).toContainText('not contracts created by a factory contract');
  await expect(body).toContainText('only the most recent 400 operations');
  await expect(body).toContainText('Upgrade history starts when indexing began');
  await expect(body).toContainText("Nothing executes on Signet's servers");
});

test('/docs explains terminal linking and mentions /link approval', { tag: '@remote' }, async ({ page }) => {
  await page.goto('/docs');
  const body = page.locator('main, body').first();
  await expect(body).toContainText('/link');
  await expect(body).toContainText('approve');
  await expect(page.locator('a[href="/link"]')).toBeAttached();
});

test('profile page canonical link, social metadata and case redirect', { tag: '@remote' }, async ({
  page,
  request,
}) => {
  const redirectRes = await request.get('/p/Alice', { maxRedirects: 0 });
  expect(redirectRes.status()).toBe(308);
  expect(redirectRes.headers()['location']).toBe('/p/alice');

  await page.goto('/p/this-handle-does-not-exist');
  const missingOgTitle = await page.locator('meta[property="og:title"]').getAttribute('content');
  expect(missingOgTitle).toContain('Profile not found');

  await page.goto('/handles');
  const handlesOgTitle = await page.locator('meta[property="og:title"]').getAttribute('content');
  expect(handlesOgTitle).toBe('Handles · Signet');
});

test('default OpenGraph image serves a PNG and the landing page og:image resolves to one', { tag: '@remote' }, async ({
  page,
  request,
}) => {
  const directRes = await request.get('/opengraph-image');
  expect(directRes.status()).toBe(200);
  expect(directRes.headers()['content-type']).toContain('image/png');

  await page.goto('/');
  const ogImage = page.locator('meta[property="og:image"]');
  await expect(ogImage).toHaveCount(1);
  const content = await ogImage.getAttribute('content');
  expect(content).toBeTruthy();

  const ogRes = await request.get(content!);
  expect(ogRes.status()).toBe(200);
  expect(ogRes.headers()['content-type']).toContain('image/png');
});
