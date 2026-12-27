/** Reads the bundle `check_upgrade` is given: a local file or an `https://` URL, and nothing else. */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { open, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { get } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/** `signet sandbox export`'s own limit. */
export const MAX_BUNDLE_BYTES = 25 * 1024 * 1024;

const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;

/** Why a bundle was not read, in words for the agent. */
export class BundleRefused extends Error {
  override name = 'BundleRefused';
}

const TOO_LARGE = 'The bundle is over 25 MB, the most Signet exports.';

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
// Inside the public IPv6 range: Teredo and 6to4 carry an IPv4 address, and documentation.
blocked.addSubnet('2001::', 32, 'ipv6');
blocked.addSubnet('2001:db8::', 32, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');

/** Whether an IP address is on the public internet. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !blocked.check(address, 'ipv4');
    case 6:
      return publicV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
    default:
      return false;
  }
}

const PRIVATE_HOST = 'The URL points at a private or local address, which Signet does not read.';

/**
 * Resolves a host, and refuses it when any answer is not public. The connection
 * uses this answer, so a name cannot pass the check and then resolve elsewhere.
 */
export function publicLookup(resolve: typeof dnsLookup = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, found) => {
      const addresses = found as LookupAddress[];
      if (err) return callback(err, '', 0);
      if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) {
        return callback(new BundleRefused(PRIVATE_HOST), '', 0);
      }
      if (options.all) {
        return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
      }
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

function checkedUrl(raw: string | URL, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new BundleRefused('This is not a valid URL.');
  }
  if (url.protocol !== 'https:') {
    throw new BundleRefused('Only https:// URLs and local file paths are read.');
  }
  // An address written in the URL is never looked up, so it is checked here.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) throw new BundleRefused(PRIVATE_HOST);
  return url;
}

function request(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    get(
      url,
      {
        lookup: publicLookup(),
        signal,
        headers: { 'user-agent': 'signet-mcp', accept: 'application/json' },
      },
      resolve,
    ).on('error', reject);
  });
}

async function readBody(res: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BUNDLE_BYTES) {
      res.destroy();
      throw new BundleRefused(TOO_LARGE);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchBundle(raw: string, signal?: AbortSignal): Promise<string> {
  let url = checkedUrl(raw);
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await request(url, either);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      url = checkedUrl(res.headers.location, url);
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw new BundleRefused(`The bundle's server answered with status ${status}.`);
    }
    return readBody(res);
  }
  throw new BundleRefused('The URL redirects too many times.');
}

async function readBundleFile(path: string): Promise<string> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new BundleRefused('There is no readable file at this path.');
  }
  if (!info.isFile()) throw new BundleRefused('This path is not a file.');
  if (info.size > MAX_BUNDLE_BYTES) throw new BundleRefused(TOO_LARGE);
  const file = await open(path).catch(() => {
    throw new BundleRefused('There is no readable file at this path.');
  });
  try {
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

/** The bundle's text, or a `BundleRefused` that says why it was not read. */
export function loadBundle(source: string, signal?: AbortSignal): Promise<string> {
  // `file:` and `data:` count as URLs; `C:\bundle.json` does not.
  return /^[a-z][a-z0-9+.-]+:/i.test(source) ? fetchBundle(source, signal) : readBundleFile(source);
}
