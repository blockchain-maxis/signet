// Copies the bundle schema into the package, which cannot import from outside itself.
import { copyFileSync } from 'node:fs';

copyFileSync(
  new URL('../../../sandbox/protocol/schema/v1/bundle.json', import.meta.url),
  new URL('../src/bundle-schema.json', import.meta.url),
);
