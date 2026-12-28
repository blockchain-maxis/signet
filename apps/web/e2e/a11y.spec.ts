import { test, expect } from '@playwright/test';
import { Keypair } from '@stellar/stellar-sdk';
import { DECORATIVE_FOOTER_WORDMARK, expectNoSeriousA11yViolations } from './a11y';
import { apiSignIn } from './support';
import { CONTRACT_A, FIXTURE_HANDLE } from './fixtures/contracts';
import { VERDICT_CONTRACT } from './fixtures/verdict';
import { listOperations, loadApiDocument } from '../lib/docs/api-reference';

// Keep entrance animations at their visible resting state before axe scans.
test.use({ contextOptions: { reducedMotion: 'reduce' } });

/**
 * Automated accessibility checks (#659).
 *
 * The first block is hermetic and runs in the `e2e` job: the public pages,
 * which need no database. The `@db` block runs in `e2e-linked` and covers the
 * pages that only render against the fixture database — the profile, every
 * contract tab, and the `/link` approval page.
 *
 *   pnpm db:up && pnpm db:migrate
 *   DATABASE_URL=… pnpm --filter @signet/web test:e2e
 *
 * Findings we are not fixing in this pass are accepted by rule id in
 * `KNOWN_VIOLATIONS` (see `./a11y`), each naming the issue that removes it.
 * That list may shrink but must not grow without review.
 */
const HAS_DB = Boolean(process.env.DATABASE_URL);

const apiOperations = listOperations(loadApiDocument());

/** A real contract ID that no database knows: the verdict page's unavailable state. */
const UNKNOWN_CONTRACT = 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE';

/** The report in `e2e/fixtures/upgrade`. */
const UPGRADE_REPORT = '/upgrade/d82c50c30f2d31433972dcc3969021fa30df34ac6572fbbf48e5c069d35e36e7';

const PUBLIC_ROUTES = [
  { label: 'landing', path: '/' },
  { label: 'handles', path: '/handles' },
  { label: 'handles (page 2)', path: '/handles?page=2' },
  { label: 'how it works', path: '/how-it-works' },
  { label: 'docs', path: '/docs' },
  { label: 'docs: api overview', path: '/docs/api' },
  ...apiOperations.map((op) => ({
    label: `docs: api ${op.operationId}`,
    path: `/docs/api/${op.operationId}`,
  })),
  { label: 'not found', path: '/p/this-handle-does-not-exist' },
  { label: 'link: no code', path: '/link' },
  { label: 'link: signed out gate', path: '/link?code=x' },
  { label: 'dashboard (signed out)', path: '/app' },
  { label: 'verify', path: '/verify' },
  { label: 'verify: error', path: '/verify?q=hello' },
  { label: 'verify: unavailable', path: `/verify/${UNKNOWN_CONTRACT}` },
  { label: 'verify: not found', path: '/verify/nope' },
  { label: 'verify: no data', path: `/verify/${'ab'.repeat(32)}` },
  { label: 'evidence', path: '/evidence' },
  { label: 'evidence: error', path: '/evidence?handle=x&contracts=bad' },
];

test.describe('public route accessibility @remote', () => {
  for (const route of PUBLIC_ROUTES) {
    test(`${route.label} has no serious axe violations`, async ({ page }) => {
      test.setTimeout(90_000);
      await page.goto(route.path);
      if (route.path === '/') {
        // The marketing sections are lazy-loaded; some text starts at opacity
        // zero until scrolled into view. Axe ignores that text while hidden.
        await page.waitForLoadState('networkidle');
        const entrances = page.locator('section [style*="opacity"]');
        for (const entry of await entrances.all()) {
          const readable = await entry.evaluate((el) => {
            const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            for (let node = text.nextNode(); node; node = text.nextNode()) {
              if (
                node.textContent?.trim() &&
                !node.parentElement?.closest('[aria-hidden="true"]')
              ) {
                return true;
              }
            }
            return false;
          });
          if (readable) {
            await entry.scrollIntoViewIfNeeded();
            await expect
              .poll(() => entry.evaluate((el) => Number(getComputedStyle(el).opacity)))
              .toBeGreaterThanOrEqual(0.99);
          }
        }
        // The hero intentionally fades as it leaves the viewport. Return to
        // its resting position rather than measuring that transient fade.
        await page.evaluate(() => window.scrollTo(0, 0));
        await expect
          .poll(() =>
            page.getByRole('heading', { level: 1 }).evaluate((el) => {
              for (let node: Element | null = el; node; node = node.parentElement) {
                if (Number(getComputedStyle(node).opacity) < 0.99) return false;
              }
              return true;
            }),
          )
          .toBe(true);
        const wordmark = page.locator(DECORATIVE_FOOTER_WORDMARK);
        await expect(wordmark).toHaveCount(1);
        await expect(wordmark).toHaveText('SIGNET');
        const decoration = wordmark.locator('..');
        await expect(decoration).toHaveAttribute('aria-hidden', 'true');
        await expect(
          decoration.locator('a, button, input, select, textarea, [tabindex], [contenteditable]'),
        ).toHaveCount(0);
      }
      await expectNoSeriousA11yViolations(page, route.label);
    });
  }
});

const CONTRACT_TABS = [
  { label: 'Overview', segment: '' },
  { label: 'Functions', segment: '/functions' },
  { label: 'Types', segment: '/types' },
  { label: 'Diagram', segment: '/diagram' },
  { label: 'Run locally', segment: '/run' },
  { label: 'Activity', segment: '/activity' },
] as const;

test.describe('database-backed route accessibility @db', () => {
  test.skip(!HAS_DB, 'needs DATABASE_URL: these pages only exist with the fixture database');

  test('the profile page has no serious axe violations', async ({ page }) => {
    await page.goto(`/p/${FIXTURE_HANDLE}`);
    await expectNoSeriousA11yViolations(page, `profile ${FIXTURE_HANDLE}`);
  });

  test('signed-in dashboard pages and muted wallet badges have no serious axe violations', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const { prisma } = await import('@signet/db');
    // These are local-only test identities. No wallet extension, registry call
    // or chain submission is involved in the existing SEP-10 sign-in helper.
    const owner = Keypair.random();
    const profile = await prisma.profile.create({
      data: {
        handle: `contrast${Date.now().toString(36)}`.slice(0, 32),
        wallets: {
          create: [
            { pubkey: owner.publicKey(), source: 'curated', isPrimary: true },
            { pubkey: Keypair.random().publicKey(), source: 'legacy-import' },
          ],
        },
      },
    });
    try {
      await apiSignIn(page, owner);
      for (const path of ['/app', '/app/profile', '/app/wallets', '/app/settings']) {
        await page.goto(path);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        if (path === '/app/profile') {
          await expect(page.getByRole('textbox', { name: 'Display name' })).toBeVisible({
            timeout: 30_000,
          });
        }
        if (path === '/app/wallets') {
          await expect(page.getByText('○ curated', { exact: true })).toBeVisible();
          await expect(page.getByText('◌ unrecognised', { exact: true })).toBeVisible();
        }
        await expectNoSeriousA11yViolations(page, `signed-in ${path}`);
      }
    } finally {
      await prisma.wallet.deleteMany({ where: { profileId: profile.id } });
      await prisma.profile.delete({ where: { id: profile.id } });
      await prisma.$disconnect();
    }
  });

  test('every contract tab has no serious axe violations', async ({ page }) => {
    // Six page loads plus six axe runs; the default 30s is tight on a busy CI box.
    test.setTimeout(120_000);
    const base = `/p/${FIXTURE_HANDLE}/contract/${CONTRACT_A}`;
    for (const tab of CONTRACT_TABS) {
      await page.goto(`${base}${tab.segment}`);
      await expectNoSeriousA11yViolations(page, `contract ${tab.label}`);
    }
  });

  test('a signed verdict has no serious axe violations', async ({ page }) => {
    await page.goto(`/verify/${VERDICT_CONTRACT}`);
    await expect(page.getByTestId('signature-row')).toHaveCount(2);
    await page.getByText('Check this yourself').click();
    await expectNoSeriousA11yViolations(page, 'signed verdict');
  });

  test('an upgrade report has no serious axe violations', async ({ page }) => {
    await page.goto(UPGRADE_REPORT);
    await expect(page.getByRole('table')).toBeVisible();
    await expectNoSeriousA11yViolations(page, 'upgrade report');
  });

  test('the link approval page has no serious axe violations', async ({ page }) => {
    // /link only renders its approval form for a signed-in account that owns a
    // handle, so mint one: the fixture wallets are known only by their public
    // key, and a session needs the secret.
    const { prisma } = await import('@signet/db');
    const owner = Keypair.random();
    await prisma.profile.create({
      data: {
        handle: `a11y${Date.now().toString(36)}`.slice(0, 32),
        wallets: { create: { pubkey: owner.publicKey(), source: 'onchain', isPrimary: true } },
      },
    });

    const started = await page.request.post('/api/cli/pair/start', {
      data: { network: 'testnet', publicKey: Keypair.random().publicKey() },
    });
    expect(started.ok(), 'pair/start should mint a pairing').toBeTruthy();
    const { state, userCode } = (await started.json()) as { state: string; userCode: string };

    await apiSignIn(page, owner);
    await page.goto(`/link?code=${state}&user_code=${userCode}`);
    await expect(page.getByRole('button', { name: /approve/i })).toBeVisible();
    await expectNoSeriousA11yViolations(page, 'link approval');

    await prisma.$disconnect();
  });
});
