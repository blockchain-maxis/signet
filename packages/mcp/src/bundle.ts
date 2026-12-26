/** Checks a repro bundle is intact (#1194): its shape, its `bundleHash`, and its two builds. */
import { createHash } from 'node:crypto';
import { Ajv } from 'ajv';
import { bundleHash } from './canonical-bundle.mjs';
import schema from './bundle-schema.json' with { type: 'json' };
import { BundleRefused } from './load-bundle.ts';

export const EDITED = 'This bundle was edited after export: its content does not match its hash.';

export interface Side {
  outcome: 'ok' | 'error';
  return_value_xdr?: string;
  error?: string;
}

export interface Replay {
  name: string;
  source: 'saved' | 'real';
  group: string;
}

export interface Bundle {
  version: 1 | 2;
  network: { passphrase: string; protocol: number; name?: string };
  fork: { contract: string; ledger: number };
  configSettings: Record<string, unknown>[];
  entries: Record<string, unknown>[];
  absent?: string[];
  wasm: Record<'deployed' | 'local', { sha256: string; base64: string }>;
  calls: Record<string, unknown>[];
  overrides: Record<string, unknown>[];
  expected: { name: string; a: Side; b: Side }[];
  report?: { replays: Replay[]; result: 'passed' | 'failed' };
  bundleHash: string;
}

const validate = new Ajv({ strict: true }).compile<Bundle>(schema);

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Compares by code point, which is also how Go orders UTF-8 keys. */
function byCodePoint(a: string, b: string): number {
  const [x, y] = [[...a], [...b]];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** A string as Go's `encoding/json` writes it: HTML characters escaped, lone surrogates replaced. */
function goString(value: string): string {
  return JSON.stringify(value.replace(/\p{Surrogate}/gu, '\ufffd')).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function goJson(value: unknown): string {
  if (typeof value === 'string') return goString(value);
  if (Array.isArray(value)) return `[${value.map(goJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const members = Object.entries(value).filter(([, v]) => v !== undefined);
    members.sort(([a], [b]) => byCodePoint(a, b));
    return `{${members.map(([k, v]) => `${goString(k)}:${goJson(v)}`).join(',')}}`;
  }
  return Object.is(value, -0) ? '-0' : JSON.stringify(value);
}

/** Go's `omitempty`: these fields are not written when false or empty. */
function omitEmpty<T extends object>(item: T, keys: readonly string[]): T {
  return Object.fromEntries(
    Object.entries(item).filter(
      ([k, v]) =>
        !keys.includes(k) || !(v === false || v === '' || (Array.isArray(v) && v.length === 0)),
    ),
  ) as T;
}

/**
 * A version 1 `bundleHash`. That format is defined by the CLI's typed struct going
 * through `encoding/json` (`canonicalV1` in cli/internal/bundle), so this follows it.
 */
export function bundleHashV1(bundle: Bundle): string {
  const { bundleHash: _, ...rest } = bundle;
  const entry = (e: object) => omitEmpty(e, ['ext']);
  const side = (s: Side) => omitEmpty(s, ['return_value_xdr', 'error']);
  return sha256(
    goJson({
      ...omitEmpty(rest, ['absent']),
      configSettings: bundle.configSettings.map(entry),
      entries: bundle.entries.map(entry),
      calls: bundle.calls.map((c) =>
        omitEmpty(c, ['chain', 'expect', 'args_xdr', 'source_account', 'tx']),
      ),
      overrides: bundle.overrides.map((o) => omitEmpty(o, ['value', 'unset'])),
      expected: bundle.expected.map((e) => ({ ...e, a: side(e.a), b: side(e.b) })),
    }),
  );
}

/** The bundle in `text`, or a `BundleRefused` when it is not one or was changed. */
export function readBundle(text: string): Bundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's own message quotes the text, which may be any local file.
    throw new BundleRefused('This file is not JSON, so it is not a bundle.');
  }
  if (!validate(parsed)) {
    const at = validate.errors?.[0]?.instancePath;
    throw new BundleRefused(
      `This is not a bundle Signet can read${at && /^[\w/]{1,80}$/.test(at) ? ` (at ${at})` : ''}.`,
    );
  }
  let hash: string;
  try {
    hash = parsed.version === 1 ? bundleHashV1(parsed) : bundleHash(text);
  } catch {
    throw new BundleRefused(EDITED);
  }
  if (hash !== parsed.bundleHash) throw new BundleRefused(EDITED);
  // Signed checks are found by the local build's hash, so the hash has to be its own.
  for (const { sha256: stated, base64 } of Object.values(parsed.wasm)) {
    if (sha256(Buffer.from(base64, 'base64')) !== stated) {
      throw new BundleRefused('This bundle names a wasm hash that its own wasm does not have.');
    }
  }
  return parsed;
}
