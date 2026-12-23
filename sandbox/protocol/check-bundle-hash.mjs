#!/usr/bin/env node
// Recomputes the bundleHash of every repro bundle vector (#1194) in Node, as
// the /upgrade/{bundle_hash} page will, and fails on any mismatch. It does
// not share code with the Go implementation (cli/internal/bundle), so the two
// agreeing on every vector is the evidence that the canonical form in
// schema/v1/bundle.json and docs/SANDBOX.md is fully specified.
//
//   node sandbox/protocol/check-bundle-hash.mjs [bundle.json ...]
//
// With no arguments it checks sandbox/protocol/testdata/bundle-hash/. A
// version 1 bundle's hash is defined by Go's encoding/json, so v1 files are
// listed as skipped here; the Go tests check them.
//
// Exported functions: canonicalBundle(text) and bundleHash(text).

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Parses JSON text into a tree that keeps each number's literal text. */
function parse(text) {
  let pos = 0;
  const fail = (what) => {
    throw new Error(`invalid JSON at ${pos}: ${what}`);
  };
  const space = () => {
    while (pos < text.length && ' \t\n\r'.includes(text[pos])) pos++;
  };
  const hex4 = () => {
    const h = text.slice(pos, pos + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(h)) fail('bad \\u escape');
    pos += 4;
    return parseInt(h, 16);
  };
  const string = () => {
    pos++; // opening quote
    let out = '';
    for (;;) {
      if (pos >= text.length) fail('unterminated string');
      const c = text[pos];
      if (c === '"') {
        pos++;
        return out;
      }
      if (c.charCodeAt(0) < 0x20) fail('control character in string');
      if (c !== '\\') {
        const cp = text.codePointAt(pos);
        if (cp >= 0xd800 && cp <= 0xdfff) fail('unpaired surrogate');
        const ch = String.fromCodePoint(cp);
        out += ch;
        pos += ch.length;
        continue;
      }
      pos++;
      const e = text[pos++];
      const simple = {
        '"': '"',
        '\\': '\\',
        '/': '/',
        b: '\b',
        f: '\f',
        n: '\n',
        r: '\r',
        t: '\t',
      };
      if (e in simple) {
        out += simple[e];
      } else if (e === 'u') {
        let unit = hex4();
        if (unit >= 0xd800 && unit <= 0xdfff) {
          if (unit >= 0xdc00 || text.slice(pos, pos + 2) !== '\\u') fail('unpaired surrogate');
          pos += 2;
          const low = hex4();
          if (low < 0xdc00 || low > 0xdfff) fail('unpaired surrogate');
          unit = 0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00);
        }
        out += String.fromCodePoint(unit);
      } else {
        fail(`bad escape \\${e}`);
      }
    }
  };
  const value = (depth) => {
    if (depth > 512) fail('nested too deeply');
    space();
    const c = text[pos];
    if (c === '{') {
      pos++;
      const members = [];
      const seen = new Set();
      space();
      if (text[pos] === '}') {
        pos++;
        return { kind: 'object', members };
      }
      for (;;) {
        space();
        if (text[pos] !== '"') fail('expected an object key');
        const key = string();
        if (seen.has(key)) fail(`duplicate key ${JSON.stringify(key)}`);
        seen.add(key);
        space();
        if (text[pos++] !== ':') fail("expected ':'");
        members.push([key, value(depth + 1)]);
        space();
        if (text[pos] === ',') {
          pos++;
          continue;
        }
        if (text[pos] === '}') {
          pos++;
          return { kind: 'object', members };
        }
        fail("expected ',' or '}'");
      }
    }
    if (c === '[') {
      pos++;
      const items = [];
      space();
      if (text[pos] === ']') {
        pos++;
        return { kind: 'array', items };
      }
      for (;;) {
        items.push(value(depth + 1));
        space();
        if (text[pos] === ',') {
          pos++;
          continue;
        }
        if (text[pos] === ']') {
          pos++;
          return { kind: 'array', items };
        }
        fail("expected ',' or ']'");
      }
    }
    if (c === '"') return { kind: 'string', text: string() };
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(pos));
    if (number && number[0] !== '-') {
      pos += number[0].length;
      return { kind: 'literal', text: number[0] };
    }
    for (const word of ['true', 'false', 'null']) {
      if (text.startsWith(word, pos)) {
        pos += word.length;
        return { kind: 'literal', text: word };
      }
    }
    fail(`unexpected ${c === undefined ? 'end of input' : JSON.stringify(c)}`);
  };
  const root = value(0);
  space();
  if (pos !== text.length) fail('trailing data');
  return root;
}

/** Compares two strings by code point, not by UTF-16 code unit. */
function byCodePoint(a, b) {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

function writeString(s) {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

function write(node, top) {
  switch (node.kind) {
    case 'object': {
      const members = node.members
        .filter(([key]) => !(top && key === 'bundleHash'))
        .sort(([a], [b]) => byCodePoint(a, b));
      return `{${members.map(([key, v]) => `${writeString(key)}:${write(v, false)}`).join(',')}}`;
    }
    case 'array':
      return `[${node.items.map((item) => write(item, false)).join(',')}]`;
    case 'string':
      return writeString(node.text);
    default:
      return node.text;
  }
}

/** A version 2 bundle's canonical form (a string), without its bundleHash. */
export function canonicalBundle(text) {
  const root = parse(text);
  if (root.kind !== 'object') throw new Error('invalid bundle: not a JSON object');
  return write(root, true);
}

/** A version 2 bundle's bundleHash: sha256 of its canonical form as UTF-8. */
export function bundleHash(text) {
  return createHash('sha256').update(canonicalBundle(text), 'utf8').digest('hex');
}

function check(paths) {
  let failed = 0;
  let checked = 0;
  for (const path of paths) {
    const bytes = readFileSync(path);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const doc = JSON.parse(text);
    if (doc.version === 1) {
      console.log(`skip ${path}: version 1 hashes are defined by Go's encoding/json`);
      continue;
    }
    checked++;
    const got = bundleHash(text);
    if (got === doc.bundleHash) {
      console.log(`ok   ${path}`);
    } else {
      failed++;
      console.error(`FAIL ${path}: bundleHash ${doc.bundleHash}, computed ${got}`);
    }
  }
  if (checked === 0) {
    console.error('no version 2 bundles checked');
    return 1;
  }
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const dir = join(here, 'testdata', 'bundle-hash');
  const paths =
    args.length > 0
      ? args
      : readdirSync(dir)
          .filter((f) => f.endsWith('.json'))
          .sort()
          .map((f) => join(dir, f));
  process.exitCode = check(paths);
}
