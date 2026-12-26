/**
 * Injectable bundle source for `/upgrade/[bundle_hash]` (#1197).
 *
 * Reads the **full v2 repro bundle** named `<bundleHash>.json` so the page
 * can re-hash it before mapping it to the `upgrade-report.json` view.
 */

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface UpgradeReportSource {
  loadRawBundle(bundleHash: string): Promise<string | null>;
}

export function createFsReportSource(
  dir: string | undefined = process.env.SIGNET_UPGRADE_REPORTS_DIR,
): UpgradeReportSource {
  return {
    async loadRawBundle(bundleHash: string): Promise<string | null> {
      if (!dir || !dir.trim()) return null;
      const baseDir = resolve(dir);
      const filePath = join(baseDir, `${bundleHash.toLowerCase()}.json`);
      try {
        return await readFile(filePath, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
  };
}
