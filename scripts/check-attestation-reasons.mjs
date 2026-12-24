#!/usr/bin/env node
// Attestation reason-code sync guard:
// Ensures packages/contracts/attestation-registry/reasons.json,
// packages/types/src/attestation-reasons.ts, and
// packages/contracts/attestation-registry/REASONS.md never drift apart, and
// enforces append-only stability via FROZEN_SLUGS.

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const jsonPath = resolve(root, 'packages/contracts/attestation-registry/reasons.json');
const tsPath = resolve(root, 'packages/types/src/attestation-reasons.ts');
const mdPath = resolve(root, 'packages/contracts/attestation-registry/REASONS.md');

const FROZEN_SLUGS = new Map([
  [101, 'source_unavailable'],
  [102, 'build_timed_out'],
  [103, 'internal_error'],
  [104, 'wasm_not_found'],
  [105, 'archive_unsafe_or_unsupported'],
  [201, 'sep58_metadata_missing'],
  [202, 'sep58_metadata_incomplete'],
  [203, 'build_image_not_allowed'],
  [204, 'build_arguments_not_allowed'],
  [205, 'rebuild_hash_mismatch'],
  [206, 'build_failed'],
  [207, 'sep58_source_hash_mismatch'],
  [301, 'sep55_attestation_not_found'],
  [302, 'sep55_repo_mismatch'],
  [303, 'sep55_attestation_invalid'],
  [401, 'oob_source_hash_mismatch'],
  [402, 'oob_rebuild_hash_mismatch'],
  [501, 'upgrade_call_failed'],
  [502, 'upgrade_interface_changed'],
]);

const METHOD_RANGES = {
  Sep58Rebuild: [200, 299],
  Sep55Attestation: [300, 399],
  OutOfBand: [400, 499],
  UpgradeCheck: [500, 599],
};

function fail(message) {
  console.error(`attestation-reasons check failed:\n${message}`);
  process.exit(1);
}

function parseTsEntries(source) {
  const match = source.match(
    /export const ATTESTATION_REASONS(?::[^=]+)?=\s*\[([\s\S]*?)\];/,
  );
  if (!match) {
    fail('could not find `export const ATTESTATION_REASONS = [...]` in attestation-reasons.ts');
  }
  const body = match[1];
  const entries = [];
  const objRe = /\{([\s\S]*?)\}/g;
  let m;
  while ((m = objRe.exec(body))) {
    const block = m[1];
    const codeMatch = block.match(/\bcode:\s*(\d+)/);
    const slugMatch = block.match(/\bslug:\s*'([^']+)'/);
    const methodsMatch = block.match(/\bmethods:\s*\[([^\]]*)\]/);
    const verdictsMatch = block.match(/\bverdicts:\s*\[([^\]]*)\]/);
    const textMatch = block.match(/\btext:\s*(?:'((?:\\'|[^'])*)'|"((?:\\"|[^"])*)")/);
    if (!codeMatch || !slugMatch || !methodsMatch || !verdictsMatch || !textMatch) {
      fail(`could not parse TS reason entry:\n${block}`);
    }
    const parseList = (raw) =>
      [...raw.matchAll(/'([^']+)'/g)].map((x) => x[1]);
    entries.push({
      code: Number(codeMatch[1]),
      slug: slugMatch[1],
      methods: parseList(methodsMatch[1]),
      verdicts: parseList(verdictsMatch[1]),
      text: (textMatch[1] ?? textMatch[2]).replace(/\\(['"])/g, '$1'),
    });
  }
  return entries;
}

function parseMdEntries(source) {
  const entries = [];
  const rowRe = /^\|\s*(\d+)\s*\|\s*`([^`]+)`\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|$/gm;
  let m;
  while ((m = rowRe.exec(source))) {
    entries.push({
      code: Number(m[1]),
      slug: m[2].trim(),
      methods: m[3].split(',').map((s) => s.trim()).filter(Boolean),
      verdicts: m[4].split(',').map((s) => s.trim()).filter(Boolean),
      text: m[5].trim(),
    });
  }
  return entries;
}

function validateEntries(entries) {
  const errors = [];
  const seenCodes = new Set();
  const seenSlugs = new Set();

  for (const r of entries) {
    if (!Number.isInteger(r.code) || r.code <= 0) {
      errors.push(`invalid code ${r.code} (0 is reserved for no reason)`);
    }
    if (seenCodes.has(r.code)) {
      errors.push(`duplicate code ${r.code}`);
    }
    seenCodes.add(r.code);

    if (!/^[a-z][a-z0-9_]*$/.test(r.slug)) {
      errors.push(`code ${r.code}: slug "${r.slug}" must be snake_case`);
    }
    if (seenSlugs.has(r.slug)) {
      errors.push(`duplicate slug "${r.slug}"`);
    }
    seenSlugs.add(r.slug);

    if (r.methods.length === 0) {
      errors.push(`code ${r.code}: must list at least one method`);
    } else if (r.methods.length === 1) {
      const range = METHOD_RANGES[r.methods[0]];
      if (!range) {
        errors.push(`code ${r.code}: unknown method "${r.methods[0]}"`);
      } else if (r.code < range[0] || r.code > range[1]) {
        errors.push(
          `code ${r.code} (${r.methods[0]}) is outside its range ${range[0]}..${range[1]}`,
        );
      }
    } else if (r.code < 100 || r.code > 199) {
      errors.push(`code ${r.code} applies to multiple methods so it must be in 100..199`);
    }

    const frozen = FROZEN_SLUGS.get(r.code);
    if (frozen !== undefined && frozen !== r.slug) {
      errors.push(`code ${r.code} is frozen as "${frozen}" but is now "${r.slug}"`);
    }
  }

  for (const [code, slug] of FROZEN_SLUGS.entries()) {
    if (!seenCodes.has(code)) {
      errors.push(`frozen code ${code} ("${slug}") was removed`);
    }
  }
  for (const code of seenCodes) {
    if (!FROZEN_SLUGS.has(code)) {
      errors.push(
        `new code ${code} is not listed in FROZEN_SLUGS in scripts/check-attestation-reasons.mjs`,
      );
    }
  }

  return errors;
}

function diffLists(label, expected, actual) {
  const errs = [];
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    const expMap = new Map(expected.map((e) => [e.code, e]));
    const actMap = new Map(actual.map((e) => [e.code, e]));
    for (const [code, exp] of expMap.entries()) {
      const act = actMap.get(code);
      if (!act) {
        errs.push(`${label}: missing code ${code} (${exp.slug})`);
      } else if (JSON.stringify(exp) !== JSON.stringify(act)) {
        errs.push(
          `${label}: code ${code} differs\n  expected: ${JSON.stringify(exp)}\n  actual:   ${JSON.stringify(act)}`,
        );
      }
    }
    for (const code of actMap.keys()) {
      if (!expMap.has(code)) {
        errs.push(`${label}: unexpected extra code ${code}`);
      }
    }
  }
  return errs;
}

const [jsonRaw, tsRaw, mdRaw] = await Promise.all([
  readFile(jsonPath, 'utf8'),
  readFile(tsPath, 'utf8'),
  readFile(mdPath, 'utf8'),
]);

const jsonEntries = JSON.parse(jsonRaw);
const tsEntries = parseTsEntries(tsRaw);
const mdEntries = parseMdEntries(mdRaw);

const errors = [
  ...validateEntries(jsonEntries),
  ...diffLists('attestation-reasons.ts', jsonEntries, tsEntries),
  ...diffLists('REASONS.md', jsonEntries, mdEntries),
];

if (errors.length > 0) {
  fail(errors.map((e) => `  - ${e}`).join('\n'));
}

console.log(
  `attestation-reasons check ok — ${jsonEntries.length} reason code(s) match JSON, TS, and REASONS.md`,
);
