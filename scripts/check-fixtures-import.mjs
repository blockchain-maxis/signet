import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Where production code lives. `packages/spec/src` and `packages/visualiser/src`
// are here because their tests read the recordings (#974) while the code beside
// those tests ships in both apps.
const PRODUCTION_DIRS = [
  'apps/web/app',
  'apps/web/components',
  'apps/web/lib',
  'apps/indexer/src',
  'apps/verifier/src',
  'packages/sdk/src',
  'packages/types/src',
  'packages/db/src',
  'packages/spec/src',
  'packages/visualiser/src',
];

const FORBIDDEN_IMPORT_PATTERNS = [/@signet\/fixtures/, /packages\/fixtures/, /\.\.\/.*fixtures/];

let failed = false;
let scanned = 0;

function scanDir(dirPath, listed = false) {
  let entries = [];
  try {
    entries = readdirSync(dirPath);
  } catch {
    // A listed directory that is gone would otherwise drop out of the check
    // without a word, and the check would keep passing.
    if (listed) {
      console.error(`[check-fixtures-import] ${dirPath} cannot be read; update PRODUCTION_DIRS.`);
      failed = true;
    }
    return;
  }

  for (const entry of entries) {
    const fullPath = join(dirPath, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      if (entry !== 'node_modules' && entry !== '.next' && entry !== 'dist') {
        scanDir(fullPath);
      }
    } else if (
      (fullPath.endsWith('.ts') ||
        fullPath.endsWith('.tsx') ||
        fullPath.endsWith('.js') ||
        fullPath.endsWith('.mjs')) &&
      !fullPath.includes('.test.') &&
      !fullPath.includes('.spec.') &&
      !fullPath.includes('/e2e/')
    ) {
      scanned++;
      const content = readFileSync(fullPath, 'utf8');
      for (const pattern of FORBIDDEN_IMPORT_PATTERNS) {
        if (pattern.test(content)) {
          console.error(
            `[check-fixtures-import] Production file ${fullPath} imports from fixtures: ${pattern}`,
          );
          failed = true;
        }
      }
    }
  }
}

for (const dir of PRODUCTION_DIRS) {
  scanDir(dir, true);
}

if (failed) {
  console.error(
    '[check-fixtures-import] FAILED: @signet/fixtures must not be imported in production code.',
  );
  process.exit(1);
} else {
  console.log(`✓ No production code imports @signet/fixtures (${scanned} files checked)`);
}
