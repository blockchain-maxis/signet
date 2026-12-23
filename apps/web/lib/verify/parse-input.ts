import { isContractAddress } from '../contract-address.ts';
import { C_ADDRESS, G_ADDRESS } from '../stellar-address.ts';

const WASM_HASH_RE = /^[0-9a-fA-F]{64}$/;

export type ParsedVerifyInput =
  | { kind: 'contract'; value: string }
  | { kind: 'wasm_hash'; value: string }
  | { kind: 'wallet'; value: string }
  | { kind: 'empty' }
  | { kind: 'invalid'; message: string };

/**
 * Strips leading/trailing whitespace and matching surrounding quotes.
 */
function cleanInput(raw: string): string {
  let s = raw.trim();
  while (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Parses what a user pastes on `/verify` into a tagged result.
 * Accepts:
 *   - a `C…` contract ID (valid StrKey checksum)
 *   - a 64-hex WASM hash (case-insensitive, normalized to lowercase)
 *   - an explorer URL containing a valid `C…` path segment
 *   - detects `G…` wallet addresses with a dedicated outcome
 */
export function parseVerifyInput(raw: string): ParsedVerifyInput {
  const s = cleanInput(raw);
  if (!s) return { kind: 'empty' };

  if (C_ADDRESS.test(s)) {
    if (isContractAddress(s)) {
      return { kind: 'contract', value: s };
    }
    return {
      kind: 'invalid',
      message: 'That contract ID has an invalid checksum. Check for typos and try again.',
    };
  }

  if (WASM_HASH_RE.test(s)) {
    return { kind: 'wasm_hash', value: s.toLowerCase() };
  }

  if (G_ADDRESS.test(s)) {
    return { kind: 'wallet', value: s };
  }

  // Try parsing as an HTTP(S) URL (e.g. Stellar Expert or Stellar Lab) with a C… path segment.
  if (/^https?:\/\//i.test(s)) {
    try {
      const url = new URL(s);
      for (const rawSeg of url.pathname.split('/')) {
        const seg = decodeURIComponent(rawSeg);
        if (C_ADDRESS.test(seg) && isContractAddress(seg)) {
          return { kind: 'contract', value: seg };
        }
      }
      return {
        kind: 'invalid',
        message: 'That link does not contain a valid Stellar contract ID (C…).',
      };
    } catch {
      return {
        kind: 'invalid',
        message:
          'Could not parse that link. Paste a contract ID (C…), a 64-hex WASM hash, or an explorer URL.',
      };
    }
  }

  return {
    kind: 'invalid',
    message: 'Enter a Stellar contract ID (C…), a 64-character WASM hash, or an explorer link.',
  };
}
