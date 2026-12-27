import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { paths } from './openapi.ts';

const ROUTES_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../app/api/v1');

/** Routes whose public path is not the folder path with `[x]` written as `{x}`. */
const RENAMED: Record<string, string> = {
  '/badge/[file]': '/badge/{handle}.svg',
  '/badge/contract/[file]': '/badge/contract/{address}.svg',
};

function toOpenApiPath(folder: string): string {
  return RENAMED[folder] ?? folder.replace(/\[([^\]]+)\]/g, '{$1}');
}

/** The OpenAPI path of every `route.ts` under `app/api/v1`. */
function routePaths(): string[] {
  return readdirSync(ROUTES_DIR, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.split(sep).at(-1) === 'route.ts')
    .map((file) => `/${dirname(file).split(sep).join('/')}`)
    .map(toOpenApiPath)
    .sort();
}

/** Routes with no OpenAPI entry, and entries with no route. */
function compare(routes: readonly string[], documented: readonly string[]) {
  return {
    undocumented: routes.filter((path) => !documented.includes(path)),
    withoutRoute: documented.filter((path) => !routes.includes(path)),
  };
}

test('every v1 route is in the OpenAPI document', () => {
  const routes = routePaths();
  assert.ok(routes.length > 0, `no routes found in ${ROUTES_DIR}`);
  assert.deepEqual(compare(routes, Object.keys(paths)).undocumented, []);
});

test('every OpenAPI path has a v1 route', () => {
  assert.deepEqual(compare(routePaths(), Object.keys(paths)).withoutRoute, []);
});

test('removing any one path from the document is reported', () => {
  const routes = routePaths();
  for (const removed of Object.keys(paths)) {
    const rest = Object.keys(paths).filter((path) => path !== removed);
    assert.deepEqual(compare(routes, rest).undocumented, [removed]);
  }
});
