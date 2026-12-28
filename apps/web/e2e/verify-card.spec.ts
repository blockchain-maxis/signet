import { expect, test } from '@playwright/test';

/**
 * The `/verify/{address}` social card and metadata (#1171).
 *
 * Hermetic: there is no registry or database here, so the card is the
 * generic one. That is the case worth pinning: a crawler must get a PNG, never
 * an error or a guessed verdict.
 */

const CONTRACT = 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE';
/** The page itself needs the network to have a contract, but not a hash (#1167). */
const WASM_HASH = 'ab'.repeat(32);

test.describe('verify social card', () => {
  test('the card route returns a PNG for a valid contract ID', async ({ request }) => {
    const res = await request.get(`/verify/${CONTRACT}/opengraph-image`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('image/png');
  });

  test('the page points og:image at a PNG and declares its canonical URL', async ({
    page,
    request,
  }) => {
    const res = await page.goto(`/verify/${WASM_HASH}`);
    expect(res?.status()).toBe(200);

    const ogImage = await page.locator('meta[property="og:image"]').first().getAttribute('content');
    expect(ogImage).toBeTruthy();
    // og:image is absolute on the configured app URL; fetch its path from this server.
    const imageUrl = new URL(ogImage!, page.url());
    const image = await request.get(imageUrl.pathname + imageUrl.search);
    expect(image.status()).toBe(200);
    expect(image.headers()['content-type']).toContain('image/png');

    const canonical = await page.locator('link[rel="canonical"]').getAttribute('href');
    expect(canonical).toBeTruthy();
    expect(new URL(canonical!, page.url()).pathname).toBe(`/verify/${WASM_HASH}`);

    const ogTitle = await page.locator('meta[property="og:title"]').getAttribute('content');
    expect(ogTitle).toContain('source check');
  });
});
