import { test, expect } from '@playwright/test';
import { expectNoSeriousA11yViolations } from './a11y';
import {
  CONTRACT_A,
  CONTRACT_B,
  CONTRACT_C,
  CONFIGURED_NETWORK,
  DEPLOY_TX_A,
  FIXTURE_HANDLE,
  FIXTURE_OPERATION_COUNT,
  MALFORMED_ADDRESS,
  OTHER_HANDLE,
  PROFILE_OPERATIONS_HANDLE,
  REVOKED_CONTRACT,
  REVOKED_HANDLE,
  REVOKED_ONCHAIN_WALLET,
  WASM_HASH_1,
  WASM_HASH_2,
  seedProfileOperationsFixture,
} from './fixtures/contracts';
import { CALLEE_SAC } from './fixtures/docs-failures';

/**
 * The contract page, end to end, against real rows (#463).
 *
 * The default e2e run is hermetic (no database), so every contract page 404s
 * there and the happy path cannot be tested. This spec is tagged `@db`: the
 * `e2e-linked` CI job runs it (`--grep @db`) against Postgres, the `e2e` job
 * skips it (`--grep-invert @db`), so each spec runs in exactly one lane.
 *
 * The fixture (`e2e/fixtures/contracts.ts`) is loaded by Playwright's
 * `globalSetup` when `DATABASE_URL` is set. Locally:
 *
 *   pnpm db:up && pnpm db:migrate
 *   DATABASE_URL=… pnpm --filter @signet/web test:e2e
 *
 * Without a database the whole file is skipped, not failed, like
 * `claim-link-profile.spec.ts`.
 *
 * Cases that depend on issues that have not landed are `test.fixme` with the
 * issue named, so the intent is on record and they turn on by removing the
 * marker.
 */

const HAS_DB = Boolean(process.env.DATABASE_URL);

const TABS = ['', '/functions', '/types', '/diagram', '/run', '/activity'] as const;
const base = (handle: string, address: string) => `/p/${handle}/contract/${address}`;

test.describe('contract page @db', () => {
  test.skip(
    !HAS_DB,
    'needs DATABASE_URL: without a database every contract page 404s, so there is no happy path to test',
  );

  test('an attributed contract returns 200 on all six tabs', async ({ request }) => {
    for (const tab of TABS) {
      const res = await request.get(`${base(FIXTURE_HANDLE, CONTRACT_A)}${tab}`);
      expect(res.status(), `tab "${tab || 'overview'}"`).toBe(200);
    }
  });

  test('the second wallet of the same profile is attributed too', async ({ request }) => {
    const res = await request.get(base(FIXTURE_HANDLE, CONTRACT_B));
    expect(res.status()).toBe(200);
  });

  test('the identity strip shows the handle and the full address', async ({ page }) => {
    await page.goto(base(FIXTURE_HANDLE, CONTRACT_A));
    await expect(
      page.getByRole('link', { name: `@${FIXTURE_HANDLE}`, exact: true }),
    ).toHaveAttribute('href', `/p/${FIXTURE_HANDLE}`);
    await expect(
      page.getByRole('heading', { level: 1 }).locator(`[title="${CONTRACT_A}"]`),
    ).toBeVisible();
  });

  test('the header shows address, network, WASM hash, deploy tx, date and deployer on every tab (#448)', async ({
    page,
  }) => {
    for (const tab of TABS) {
      await page.goto(`${base(FIXTURE_HANDLE, CONTRACT_A)}${tab}`);
      const header = page.getByTestId('contract-header');
      await expect(header, `tab "${tab || 'overview'}"`).toContainText(CONTRACT_A);
      await expect(header.getByTestId('contract-network')).toHaveText(CONFIGURED_NETWORK);
      await expect(header.getByTestId('contract-wasm-hash')).toBeVisible();
      await expect(header.getByRole('link', { name: DEPLOY_TX_A })).toHaveAttribute(
        'href',
        new RegExp(`/tx/${DEPLOY_TX_A}$`),
      );
      // Scoped to <time>: the upgrade note (#454) also mentions this date.
      await expect(header.locator('time', { hasText: '1 Mar 2026' })).toBeVisible();
      await expect(header).toContainText(`linked to @${FIXTURE_HANDLE}`);
    }
    // The first explorer link is the contract's own.
    await expect(
      page
        .getByTestId('contract-header')
        .getByRole('link', { name: /Stellar Expert/ })
        .first(),
    ).toHaveAttribute('href', new RegExp(`/contract/${CONTRACT_A}$`));
  });

  test('the header links to the verdict page for its address (#1169)', async ({ page }) => {
    await page.goto(base(FIXTURE_HANDLE, CONTRACT_A));
    await expect(
      page
        .getByTestId('contract-header')
        .getByRole('link', { name: 'See who verified this code →' }),
    ).toHaveAttribute('href', `/verify/${CONTRACT_A}`);
  });

  test('each profile contract row has two sibling links and no nested anchors (#1169)', async ({
    page,
  }) => {
    await page.goto(`/p/${FIXTURE_HANDLE}`);
    const rows = page.getByTestId('profile-contract-row');
    await expect(rows.first()).toBeVisible();
    for (const row of await rows.all()) {
      const links = row.getByRole('link');
      await expect(links).toHaveCount(2);
      const contract = await links.nth(0).getAttribute('href');
      const address = contract?.split('/contract/')[1];
      expect(contract).toBe(`/p/${FIXTURE_HANDLE}/contract/${address}`);
      await expect(links.nth(1)).toHaveAttribute('href', `/verify/${address}`);
    }
    await expect(page.locator('a a')).toHaveCount(0);
  });

  test('the header says where the WASM hash came from, and never leaves it blank (#448)', async ({
    page,
  }) => {
    await page.goto(base(FIXTURE_HANDLE, CONTRACT_A));
    // Whether the live read succeeds depends on the runner's network; either
    // way the field is labelled.
    await expect(page.getByTestId('contract-wasm-source')).toHaveText(
      /current, read from ledger|as of |as last indexed|unavailable \(RPC unreachable\)/,
    );
  });

  test('the Overview summarises the interface and links each part to its tab (#449)', async ({
    page,
  }) => {
    await page.goto(base(FIXTURE_HANDLE, CONTRACT_A));
    const root = base(FIXTURE_HANDLE, CONTRACT_A);

    // Fixture spec: 2 functions (1 documented), 1 type, 1 error case.
    await expect(page.getByRole('link', { name: '2 functions' })).toHaveAttribute(
      'href',
      `${root}/functions`,
    );
    await expect(page.getByRole('link', { name: '1 type', exact: true })).toHaveAttribute(
      'href',
      `${root}/types`,
    );
    await expect(page.getByRole('link', { name: '1 error case' })).toHaveAttribute(
      'href',
      `${root}/types`,
    );
    await expect(page.getByText('1 of 2 functions documented')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open run locally' })).toHaveAttribute(
      'href',
      `${root}/run`,
    );
    await expect(page.getByRole('link', { name: 'Open activity' })).toHaveAttribute(
      'href',
      `${root}/activity`,
    );

    // The seeded snapshot has non-zero counts but no `countedSince`, so it is
    // "not measured", not usage; and nothing on the tab is placeholder prose.
    await expect(page.getByTestId('overview-activity-unmeasured')).toBeVisible();
    await expect(page.locator('main')).not.toContainText('No description available');
  });

  test('the Overview shows WASM upgrade history in order and header notes upgrade count (#454)', async ({
    page,
  }) => {
    await page.goto(base(FIXTURE_HANDLE, CONTRACT_A));

    // Header notes the upgrade
    const header = page.getByTestId('contract-header');
    await expect(header.getByTestId('contract-wasm-upgrades')).toHaveText(
      'upgraded 1 time since 1 Mar 2026',
    );

    // Overview Upgrades section lists rows newest first
    const upgrades = page.getByTestId('overview-upgrades');
    await expect(upgrades).toBeVisible();

    const rows = upgrades.getByTestId('upgrade-row');
    await expect(rows).toHaveCount(2);

    // Newest version first (WASM_HASH_2, observed 5 Mar 2026)
    await expect(rows.nth(0)).toContainText('change observed by the indexer');
    await expect(rows.nth(0)).toContainText('5 Mar 2026');
    await expect(rows.nth(0)).toContainText('ledger 1,000,500');
    await expect(
      rows.nth(0).getByRole('button', { name: new RegExp(`Copy WASM hash ${WASM_HASH_2}`) }),
    ).toBeVisible();

    // Oldest version last (WASM_HASH_1, observed 1 Mar 2026)
    await expect(rows.nth(1)).toContainText('first seen by the indexer');
    await expect(rows.nth(1)).toContainText('1 Mar 2026');
    await expect(rows.nth(1)).toContainText('ledger 999,000');
    await expect(
      rows.nth(1).getByRole('button', { name: new RegExp(`Copy WASM hash ${WASM_HASH_1}`) }),
    ).toBeVisible();

    // Window sentence
    await expect(upgrades.getByTestId('upgrades-window-sentence')).toHaveText(
      "Changes before 1 Mar 2026 are not recorded. Dates are when Signet's indexer noticed each hash, not when the upgrade transaction ran.",
    );

    await expectNoSeriousA11yViolations(page, 'Overview tab upgrades');
  });

  test('the Functions tab lists one section per function, with the signature and only real prose (#466)', async ({
    page,
  }) => {
    await page.goto(`${base(FIXTURE_HANDLE, CONTRACT_A)}/functions`);
    const slot = page.getByTestId('slot-functions');
    await expect(slot.getByRole('heading', { level: 2, name: 'Functions' })).toBeVisible();

    // Fixture spec: `claim` (documented) and `resolve` (no doc comment).
    const sections = slot.getByTestId('function-section');
    await expect(sections).toHaveCount(2);
    await expect(sections.nth(0)).toHaveAttribute('id', 'fn-claim');
    await expect(sections.nth(0).getByTestId('function-signature')).toHaveText('claim() -> ()');
    await expect(sections.nth(0)).toContainText('Claims a handle for a wallet.');
    await expect(sections.nth(1)).toHaveAttribute('id', 'fn-resolve');
    await expect(sections.nth(1).getByTestId('function-signature')).toHaveText(
      'resolve() -> Address',
    );

    // The undocumented function renders its signature and nothing standing in for prose.
    await expect(sections.nth(1).locator('p')).toHaveCount(1);
    await expect(slot.locator('p:empty')).toHaveCount(0);
    await expect(page.locator('main')).not.toContainText('No description');
    // Partial documentation gets no note.
    await expect(page.getByTestId('no-doc-comments-note')).toHaveCount(0);

    await expectNoSeriousA11yViolations(page, 'Functions tab');
  });

  test('the provenance strip states the WASM, toolchain and how to re-derive it, on the Overview and Functions (#471)', async ({
    page,
  }) => {
    for (const tab of ['', '/functions']) {
      await page.goto(`${base(FIXTURE_HANDLE, CONTRACT_A)}${tab}`);
      const strip = page.getByTestId('contract-provenance');
      await expect(strip.getByTestId('provenance-wasm-hash')).toHaveText('22'.repeat(32));
      await expect(strip.getByRole('button', { name: /Copy WASM hash/ })).toBeVisible();
      await expect(strip.getByTestId('provenance-built')).toHaveText(
        'Built with Rust 1.91.1 · soroban-sdk 26.1.0',
      );
      await expect(strip.getByTestId('provenance-protocol')).toHaveText('Targets protocol 23');
      await expect(strip.getByTestId('provenance-reader')).toContainText(
        'Read with @stellar/stellar-sdk',
      );
      await expect(strip.getByRole('link', { name: /Stellar Expert/ })).toHaveAttribute(
        'href',
        new RegExp(`/contract/${CONTRACT_A}$`),
      );

      // Collapsed until opened, then the exact commands.
      const commands = strip.getByTestId('provenance-commands');
      await expect(commands).toBeHidden();
      await strip.getByText('Re-derive this').click();
      await expect(commands).toContainText(
        `stellar contract fetch --id ${CONTRACT_A} --network ${CONFIGURED_NETWORK}`,
      );
      await expect(commands).toContainText('stellar contract info interface --wasm contract.wasm');
    }
    await expect(page.locator('main')).not.toContainText(/unknown/i);
  });

  test('the Types tab keeps an unused type in a collapsed, counted group, never hidden (#467)', async ({
    page,
  }) => {
    await page.goto(`${base(FIXTURE_HANDLE, CONTRACT_A)}/types`);
    const slot = page.getByTestId('slot-types');
    await expect(slot.getByRole('heading', { level: 2, name: 'Types' })).toBeVisible();

    // Fixture spec: one struct, `Binding`, that neither function references.
    const unused = slot.getByTestId('unused-types');
    await expect(unused).toHaveCount(1);
    await expect(unused.locator('summary')).toHaveText('Defined but not used by any function (1)');
    await expect(unused).not.toHaveAttribute('open', '');
    await expect(unused.locator('section#type-Binding')).toHaveCount(1);
    await expect(slot.getByTestId('used-types')).toHaveCount(0);
    await expect(slot.locator('p:empty')).toHaveCount(0);
    await expect(page.locator('main')).not.toContainText('No description');

    // Opening the group reveals the type.
    await unused.locator('summary').click();
    await expect(unused.getByRole('heading', { level: 3, name: /Binding/ })).toBeVisible();

    await expectNoSeriousA11yViolations(page, 'Types tab');
  });

  test('Diagram tab renders its slot with the outline as text (#450, #499)', async ({ page }) => {
    const root = base(FIXTURE_HANDLE, CONTRACT_A);
    await page.goto(`${root}/diagram`);
    const slot = page.getByTestId('slot-diagram');
    await expect(slot.getByRole('heading', { level: 2, name: 'Diagram' })).toBeVisible();
    // Every state (drawn, too simple, too large) offers the outline.
    await expect(slot.locator('summary', { hasText: 'Diagram as text' })).toBeVisible();

    await expectNoSeriousA11yViolations(page, 'Diagram tab');
  });

  test('the Types tab lists the error enum as a table with the on-chain note (#468)', async ({
    page,
  }) => {
    await page.goto(`${base(FIXTURE_HANDLE, CONTRACT_A)}/types`);
    const list = page.getByTestId('error-list');
    await expect(list.getByText('Errors', { exact: true })).toBeVisible();
    await expect(list.getByTestId('error-on-chain-note')).toContainText('Error(Contract, #n)');

    // Fixture spec: one enum, RegistryError, with one case.
    await expect(list.getByTestId('error-table')).toHaveCount(1);
    await expect(list.getByRole('heading', { level: 3, name: 'RegistryError' })).toBeVisible();
    const rows = list.getByTestId('error-row');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute('id', 'error-RegistryError-HandleTaken');
    await expect(rows.first()).toContainText('1');
    await expect(rows.first()).toContainText('HandleTaken');

    // One enum cannot collide with itself, so no shared-number note.
    await expect(list.getByTestId('error-shared-code-note')).toHaveCount(0);

    await expectNoSeriousA11yViolations(page, 'Types tab errors');
  });

  test('the Run locally command contains the contract address', async ({ page }) => {
    await page.goto(`${base(FIXTURE_HANDLE, CONTRACT_A)}/run`);
    await expect(
      page.locator('code', { hasText: `signet dev ${CONTRACT_A}` }).first(),
    ).toBeVisible();
  });

  test('a contract owned by a different profile is a 404 on all six tabs', async ({ request }) => {
    for (const tab of TABS) {
      const res = await request.get(`${base(OTHER_HANDLE, CONTRACT_A)}${tab}`);
      expect(res.status(), `tab "${tab || 'overview'}"`).toBe(404);
    }
  });

  test('a matching owner on the wrong network is a 404 on all six tabs', async ({ request }) => {
    // CONTRACT_C is deployed by this profile's wallet, but on the network the
    // server is not configured for.
    for (const tab of TABS) {
      const res = await request.get(`${base(FIXTURE_HANDLE, CONTRACT_C)}${tab}`);
      expect(res.status(), `tab "${tab || 'overview'}"`).toBe(404);
    }
  });

  test('a malformed address is a 404', async ({ request }) => {
    for (const address of [
      MALFORMED_ADDRESS,
      CONTRACT_A.slice(0, -1) + (CONTRACT_A.endsWith('A') ? 'B' : 'A'),
    ]) {
      const res = await request.get(base(FIXTURE_HANDLE, address));
      expect(res.status(), address).toBe(404);
    }
  });

  test.fixme('the legacy /profile/… route redirects to the new route (#447)', async () => {
    // Turn on with #447: GET /profile/{handle}/contract/{address} redirects to
    // /p/{handle}/contract/{address}. Today `profile` is passed through by the
    // middleware and no such route exists.
  });

  test('the profile page reports the real operation total and pages to the end of the indexed record (#899)', async ({
    page,
  }) => {
    // Its own profile, seeded here: the 130 rows belong to this test alone and
    // never sit on the contract-page fixture's wallets (#460's tab checks read
    // those), so they cannot change what any other tab renders.
    await seedProfileOperationsFixture();
    await page.goto(`/p/${PROFILE_OPERATIONS_HANDLE}`);

    // The heading is the database's count, not the size of the first page, and
    // the record is complete — nothing is described as partial.
    await expect(page.getByText(`· ${FIXTURE_OPERATION_COUNT} indexed`)).toBeVisible();
    await expect(page.getByText(/partial record/i)).toHaveCount(0);
    await expect(page.getByText(/indexer read only/i)).toHaveCount(0);

    const rows = page.getByTestId('operation-row');
    await expect(rows).toHaveCount(25);
    for (let shown = 25; shown < FIXTURE_OPERATION_COUNT; shown += 25) {
      await page.getByRole('button', { name: /Load more/ }).click();
      await expect(rows).toHaveCount(Math.min(FIXTURE_OPERATION_COUNT, shown + 25));
    }

    // Every indexed operation is listed and the button is gone.
    await expect(rows).toHaveCount(FIXTURE_OPERATION_COUNT);
    await expect(page.getByRole('button', { name: /Load more/ })).toHaveCount(0);
  });

  test('a released handle whose Profile row survives is a 404 on the profile and its contract (#895)', async ({
    request,
  }) => {
    // What the attestation worker leaves after `released`/`revoked`: it deletes
    // the on-chain primary wallet row and nothing else. The Profile row, the
    // CLI-linked deploy wallet and that wallet's contract all stay.
    const { prisma } = await import('@signet/db');
    try {
      await prisma.wallet.deleteMany({ where: { pubkey: REVOKED_ONCHAIN_WALLET } });
    } finally {
      await prisma.$disconnect();
    }

    const profile = await request.get(`/p/${REVOKED_HANDLE}`);
    expect(profile.status()).toBe(404);
    const contract = await request.get(base(REVOKED_HANDLE, REVOKED_CONTRACT));
    expect(contract.status()).toBe(404);
  });

  test('the profile page lists both attributed contracts, linked, and not the other-network one', async ({
    page,
  }) => {
    await page.goto(`/p/${FIXTURE_HANDLE}`);
    await expect(page.locator(`a[href="${base(FIXTURE_HANDLE, CONTRACT_A)}"]`)).toBeVisible();
    await expect(page.locator(`a[href="${base(FIXTURE_HANDLE, CONTRACT_B)}"]`)).toBeVisible();
    await expect(page.locator(`a[href="${base(FIXTURE_HANDLE, CONTRACT_C)}"]`)).toHaveCount(0);
    await expect(page.getByText('· 2 indexed')).toBeVisible();

    // The link resolves to the contract page.
    await page.locator(`a[href="${base(FIXTURE_HANDLE, CONTRACT_A)}"]`).click();
    await expect(page).toHaveURL(new RegExp(`${base(FIXTURE_HANDLE, CONTRACT_A)}$`));
  });

  test.fixme('the Activity list pages through the API route (#453)', async () => {
    // Turn on with the Activity tab (#453): page through the contract's
    // invocations (fixture: 4 rows) with offset/limit and assert hasMore flips.
  });

  test('the contract page serves an OG image and head metadata', async ({ request, page }) => {
    // 1. OG image endpoint returns image/png for attributed fixture
    const res = await request.get(`${base(FIXTURE_HANDLE, CONTRACT_A)}/opengraph-image`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('image/png');

    // 2. Unattributed pair returns the generic card and the images differ
    const unattributedRes = await request.get(`${base(OTHER_HANDLE, CONTRACT_A)}/opengraph-image`);
    expect(unattributedRes.status()).toBe(200);
    expect(unattributedRes.headers()['content-type']).toContain('image/png');
    const bodyAttributed = await res.body();
    const bodyUnattributed = await unattributedRes.body();
    expect(bodyAttributed.equals(bodyUnattributed)).toBe(false);

    // 3. Page carries canonical and og:image tags
    await page.goto(base(FIXTURE_HANDLE, CONTRACT_A));
    const canonical = page.locator('link[rel="canonical"]');
    await expect(canonical).toHaveAttribute(
      'href',
      new RegExp(`${base(FIXTURE_HANDLE, CONTRACT_A)}$`),
    );
    const ogImage = page.locator('meta[property="og:image"]');
    await expect(ogImage).toHaveAttribute('content', /opengraph-image/);
  });

  test('at 360×740 no tab overflows horizontally, active tab is scrolled into view, and touch targets are >= 44×44 (#460)', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 360, height: 740 });

    const root = base(FIXTURE_HANDLE, CONTRACT_A);
    const tabEntries = [
      { segment: '', label: 'Overview' },
      { segment: '/functions', label: 'Functions' },
      { segment: '/types', label: 'Types' },
      { segment: '/diagram', label: 'Diagram' },
      { segment: '/run', label: 'Run locally' },
      { segment: '/activity', label: 'Activity' },
    ] as const;

    for (const tab of tabEntries) {
      await page.goto(`${root}${tab.segment}`);

      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(
        scrollWidth,
        `tab "${tab.label}" must not overflow horizontally at 360×740`,
      ).toBeLessThanOrEqual(innerWidth);

      const nav = page.getByRole('navigation', { name: 'Contract sections' });
      const activeTab = nav.getByRole('link', { name: tab.label });
      await expect(activeTab).toHaveAttribute('aria-current', 'page');

      // Active tab is scrolled into the horizontal viewport on first load without scrolling the page.
      await expect
        .poll(
          async () => {
            const box = await activeTab.boundingBox();
            if (!box) return false;
            return box.x >= 0 && box.x + box.width <= 360;
          },
          { message: `active tab "${tab.label}" should be horizontally in view on load at 360px` },
        )
        .toBe(true);

      // Every tab link has at least a 44×44 px touch target.
      const tabLinks = nav.getByRole('link');
      const tabCount = await tabLinks.count();
      expect(tabCount).toBe(6);
      for (let i = 0; i < tabCount; i++) {
        const box = await tabLinks.nth(i).boundingBox();
        expect(box, `tab link ${i} bounding box`).not.toBeNull();
        expect(Math.round(box!.width), `tab link ${i} width`).toBeGreaterThanOrEqual(44);
        expect(Math.round(box!.height), `tab link ${i} height`).toBeGreaterThanOrEqual(44);
      }

      // Every visible copy button on the tab has at least a 44×44 px touch target.
      const copyButtons = page.locator('button[aria-label^="Copy "]:visible');
      const copyCount = await copyButtons.count();
      expect(copyCount).toBeGreaterThan(0);
      for (let i = 0; i < copyCount; i++) {
        const box = await copyButtons.nth(i).boundingBox();
        expect(box, `copy button ${i} on ${tab.label}`).not.toBeNull();
        expect(
          Math.round(box!.width),
          `copy button ${i} width on ${tab.label}`,
        ).toBeGreaterThanOrEqual(44);
        expect(
          Math.round(box!.height),
          `copy button ${i} height on ${tab.label}`,
        ).toBeGreaterThanOrEqual(44);
      }
    }

    // Header fields stack into one column below md, and addresses/hashes are truncated visually
    // with the full value available on title and accessible name.
    const header = page.getByTestId('contract-header');
    const firstDt = header.locator('dt').first();
    const firstDd = header.locator('dd').first();
    const dtBox = await firstDt.boundingBox();
    const ddBox = await firstDd.boundingBox();
    expect(dtBox).not.toBeNull();
    expect(ddBox).not.toBeNull();
    expect(ddBox!.y).toBeGreaterThanOrEqual(dtBox!.y + dtBox!.height - 1);

    const addressCopyBtn = header.getByRole('button', { name: new RegExp(CONTRACT_A) });
    await expect(addressCopyBtn).toHaveAttribute('title', CONTRACT_A);
    const visibleAddressText = await addressCopyBtn.evaluate((el) =>
      (el as HTMLElement).innerText.trim(),
    );
    expect(visibleAddressText).toContain('...');

    const wasmCopyBtn = header.getByRole('button', {
      name: new RegExp(`Copy WASM hash ${WASM_HASH_2}`),
    });
    await expect(wasmCopyBtn).toHaveAttribute('title', WASM_HASH_2);
    const visibleWasmText = await wasmCopyBtn.evaluate((el) =>
      (el as HTMLElement).innerText.trim(),
    );
    expect(visibleWasmText).toContain('...');

    const deployTxLink = header.getByRole('link', { name: DEPLOY_TX_A });
    await expect(deployTxLink).toHaveAttribute('title', DEPLOY_TX_A);
    const deployTxCopyBtn = header.getByRole('button', {
      name: new RegExp(`Copy deploy transaction hash ${DEPLOY_TX_A}`),
    });
    await expect(deployTxCopyBtn).toHaveAttribute('title', DEPLOY_TX_A);
  });

  test('the diagram draws the contracts it calls: a SAC by its asset, linked to Stellar Expert (#543)', async ({
    page,
  }) => {
    const expert = `https://stellar.expert/explorer/testnet/contract/${CALLEE_SAC}`;
    // Stellar Expert is not ours to load in CI: answer for it.
    await page.route('https://stellar.expert/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<title>Stellar Expert</title>',
      }),
    );
    await page.goto(`${base(FIXTURE_HANDLE, CONTRACT_A)}/diagram`);

    const callee = page.locator(`[data-node-id="callee:${CALLEE_SAC}"]`);
    await expect(callee).toHaveCount(1);
    await expect(callee.locator('text')).toHaveText(
      /USDC \(asset contract, issuer G…[A-Z2-7]{4}\)/,
    );
    await expect(callee).toHaveAttribute('href', expert);

    // The fixture's two `claim`s each paid it: one edge, counted twice, from claim.
    const edge = page
      .locator(`[data-edge-from="fn:claim"][data-edge-to="callee:${CALLEE_SAC}"]`)
      .first();
    await expect(edge).toHaveAttribute('data-edge-kind', 'call-auth-tree');
    await expect(edge).toHaveAttribute('data-call-count', '2');
    await expect(page.locator('.diagram-call-provenance')).toContainText(
      'Calls observed in 4 transactions',
    );

    await callee.click();
    await expect(page).toHaveURL(expert);
  });
});
