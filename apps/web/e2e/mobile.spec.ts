import { expect, test, type Page } from '@playwright/test';
import { CONTRACT_B, FIXTURE_HANDLE } from './fixtures/contracts';
import { VERDICT_CONTRACT } from './fixtures/verdict';

/** The verdict, evidence and upgrade pages on a phone (#1199). */

test.use({ viewport: { width: 390, height: 844 } });

const UPGRADE_REPORT = '/upgrade/d82c50c30f2d31433972dcc3969021fa30df34ac6572fbbf48e5c069d35e36e7';

/** The body does not scroll sideways, and every visible link and button is a 44px target. */
async function expectFitsAPhone(page: Page): Promise<void> {
  await page.waitForLoadState('load');
  const { scrollWidth, innerWidth, small } = await page.evaluate(() => ({
    scrollWidth: document.scrollingElement!.scrollWidth,
    innerWidth: window.innerWidth,
    small: [...document.querySelectorAll('a, button')].flatMap((el) => {
      const { width, height } = el.getBoundingClientRect();
      // Not rendered, or visually hidden.
      if (width <= 1 || height <= 1 || !el.checkVisibility()) return [];
      // Layout rounds to fractions of a pixel.
      return width >= 43.5 && height >= 43.5
        ? []
        : [`${el.textContent?.trim()} (${Math.round(width)}x${Math.round(height)})`];
    }),
  }));
  expect(scrollWidth, 'the page scrolls sideways').toBeLessThanOrEqual(innerWidth);
  expect(small, 'targets under 44x44').toEqual([]);
}

test('/verify fits a phone', async ({ page }) => {
  await page.goto('/verify');
  await expectFitsAPhone(page);
});

test('the upgrade report fits a phone, and its table scrolls with the call in view', async ({
  page,
}) => {
  await page.goto(UPGRADE_REPORT);
  await expectFitsAPhone(page);

  const table = page.getByRole('region', { name: /Replayed calls/ });
  const call = table.getByRole('cell').first();
  const before = await call.boundingBox();
  const scrolled = await table.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
    return el.scrollLeft;
  });
  expect(scrolled).toBeGreaterThan(0);
  expect((await call.boundingBox())!.x).toBeCloseTo(before!.x, 0);
});

test.describe('with the fixture database @db', () => {
  test.skip(!process.env.DATABASE_URL, 'needs the fixture database and the mock registry');

  test('a signed verdict fits a phone, one labelled card per signature', async ({ page }) => {
    await page.goto(`/verify/${VERDICT_CONTRACT}`);
    const card = page.getByTestId('signature-row').first();
    for (const label of ['Verifier', 'Method', 'Result', 'Source', 'Build image', 'Signed']) {
      await expect(card.getByText(label, { exact: true })).toBeVisible();
    }
    const [method, result] = await Promise.all(
      [1, 2].map((n) => card.getByRole('cell').nth(n).boundingBox()),
    );
    expect(result!.y, 'the fields are stacked').toBeGreaterThanOrEqual(method!.y + method!.height);

    await page.getByText('Check this yourself').click();
    await expectFitsAPhone(page);
  });

  test('evidence results fit a phone', async ({ page }) => {
    const contracts = encodeURIComponent(`${VERDICT_CONTRACT} ${CONTRACT_B}`);
    await page.goto(`/evidence?handle=${FIXTURE_HANDLE}&contracts=${contracts}`);
    await expect(page.getByTestId('evidence-row')).toHaveCount(2);
    await expectFitsAPhone(page);
  });
});
