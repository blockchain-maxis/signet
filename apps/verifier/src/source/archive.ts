/**
 * @file apps/verifier/src/source/archive.ts
 *
 * Gets a SEP-58 source archive and unpacks it (#1149). The archive and its URI
 * both come from whoever deployed the contract, so both are hostile input.
 *
 * `obtainSource` looks in `<archiveDir>/<sha256>.tar.gz` and `.tar` first, the
 * names stellar-cli uses (stellar/stellar-cli#2709), then downloads an `https:`
 * URI. The address is checked inside the connection's own DNS lookup, so the
 * address checked is the address connected to and DNS rebinding gains nothing.
 *
 * `extractArchive` reads the tar itself, twice: the first pass applies every
 * rule and writes nothing, so a refused archive costs no disk. Why a write
 * cannot leave the destination:
 *   - the destination is created here, so nothing in it predates the archive;
 *   - a path with `..`, a leading `/` or a backslash is refused;
 *   - no entry may sit below anything but a directory this archive created, and
 *     a path is never written twice;
 *   - symlinks are created last, after every file is written. A target may only
 *     climb with leading `..`, and must stay inside the top-level directory.
 *
 * zip is refused: SEP-58 allows it, but `git archive` and stellar-cli, the
 * producers it describes, both write `.tar.gz`.
 */

import { createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, open, rename, rm, stat, symlink } from 'node:fs/promises';
import type { IncomingMessage, RequestOptions } from 'node:http';
import { get as httpsGet } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

/** The Q-07 slugs (`@signet/types`). All of them mean `Unreproducible`. */
export const SOURCE_SLUGS = {
  unavailable: 'source_unavailable',
  hashDiffers: 'sep58_source_hash_mismatch',
  unsafeOrUnsupported: 'archive_unsafe_or_unsupported',
} as const;

export type SourceSlug = (typeof SOURCE_SLUGS)[keyof typeof SOURCE_SLUGS];

/** Why a source could not be used. Any other error is the verifier's own. */
export class SourceError extends Error {
  override readonly name = 'SourceError';
  constructor(
    readonly slug: SourceSlug,
    message: string,
  ) {
    super(message);
  }
}

const unavailable = (message: string) => new SourceError(SOURCE_SLUGS.unavailable, message);
const unsafe = (message: string) => new SourceError(SOURCE_SLUGS.unsafeOrUnsupported, message);

// ── Obtaining ───────────────────────────────────────────────────────────

export const DEFAULT_MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 3;

type Resolve = (hostname: string) => Promise<LookupAddress[]>;
type Get = (
  url: URL,
  options: RequestOptions,
  onResponse: (response: IncomingMessage) => void,
) => { on(event: 'error', listener: (error: Error) => void): unknown };

export interface ObtainConfig {
  /** `VERIFIER_ARCHIVE_DIR`. */
  archiveDir: string;
  /** `VERIFIER_MAX_ARCHIVE_BYTES`. */
  maxArchiveBytes?: number;
  /** Covers the whole download, redirects included. */
  timeoutMs?: number;
  /** DNS, replaced in tests. */
  resolve?: Resolve;
  /** `https.get`, replaced in tests. */
  get?: Get;
}

const BLOCKED_V4 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3], // multicast, reserved, broadcast
] as const) {
  BLOCKED_V4.addSubnet(net, prefix, 'ipv4');
}

// IPv6 is an allowlist: only global unicast, which leaves out loopback, ULA,
// link-local, multicast, IPv4-mapped and NAT64. Then the ranges inside it that
// embed an IPv4 address or are not routed.
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const BLOCKED_V6 = new BlockList();
BLOCKED_V6.addSubnet('2001::', 23, 'ipv6'); // Teredo and other special use
BLOCKED_V6.addSubnet('2001:db8::', 32, 'ipv6');
BLOCKED_V6.addSubnet('2002::', 16, 'ipv6'); // 6to4
BLOCKED_V6.addSubnet('3fff::', 20, 'ipv6');

/** Whether `address` is on the public internet. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !BLOCKED_V4.check(address, 'ipv4');
    case 6:
      return GLOBAL_V6.check(address, 'ipv6') && !BLOCKED_V6.check(address, 'ipv6');
    default:
      return false;
  }
}

const systemResolve: Resolve = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true }, (error, addresses) =>
      error ? reject(error) : resolve(addresses),
    );
  });

/** A `lookup` for the socket that fails unless every address is public. */
function publicLookup(resolve: Resolve): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) => {
        const first = addresses[0];
        const blocked = addresses.find(({ address }) => !isPublicAddress(address));
        if (!first) callback(new Error(`${hostname} has no address`), '');
        else if (blocked) {
          callback(new Error(`${hostname} resolves to a non-public address`), '');
        } else if (options.all) callback(null, addresses);
        else callback(null, first.address, first.family);
      },
      (error: NodeJS.ErrnoException) => callback(error, ''),
    );
  };
}

function httpsUrl(raw: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw unavailable('the source URI is not a valid URL');
  }
  if (url.protocol !== 'https:') {
    throw unavailable(`the source URI scheme is not supported: ${url.protocol}`);
  }
  // A literal address never reaches the socket's lookup, so check it here.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) {
    throw unavailable('the source URI names a non-public address');
  }
  return url;
}

/** Downloads `uri` to `file` and returns the sha256 of its bytes. */
async function download(uri: string, file: string, config: ObtainConfig): Promise<string> {
  const maxBytes = config.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const signal = AbortSignal.timeout(config.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
  const lookup = publicLookup(config.resolve ?? systemResolve);
  const get: Get = config.get ?? httpsGet;

  let url = httpsUrl(uri);
  for (let redirects = 0; ; redirects++) {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      // `agent: false`: no pooled connection made without this lookup.
      get(url, { lookup, signal, agent: false }, resolve).on('error', reject);
    });
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if ([301, 302, 303, 307, 308].includes(status) && location) {
      response.destroy();
      if (redirects === MAX_REDIRECTS) throw unavailable(`more than ${MAX_REDIRECTS} redirects`);
      url = httpsUrl(location, url);
      continue;
    }
    if (status !== 200) {
      response.destroy();
      throw unavailable(`the source host answered ${status}`);
    }

    const hash = createHash('sha256');
    let bytes = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          done(unavailable(`the source archive is over ${maxBytes} bytes`));
          return;
        }
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(response, meter, createWriteStream(file, { flags: 'wx', mode: 0o600 }), {
      signal,
    });
    return hash.digest('hex');
  }
}

async function sha256File(file: string): Promise<string | undefined> {
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return hash.digest('hex');
}

/** The first bytes of `file`, enough to tell the formats apart. */
async function formatOf(file: string): Promise<'gzip' | 'zip' | 'other'> {
  const handle = await open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(2), 0, 2, 0);
    if (bytesRead < 2) return 'other';
    if (buffer[0] === 0x1f && buffer[1] === 0x8b) return 'gzip';
    return buffer.toString('latin1') === 'PK' ? 'zip' : 'other';
  } finally {
    await handle.close();
  }
}

/**
 * The path of the archive whose sha256 is `sha256`, from the archive directory
 * or downloaded into it. Only an archive with that hash is ever kept there.
 */
export async function obtainSource(
  { sha256, uri }: { sha256: string; uri?: string },
  config: ObtainConfig,
): Promise<string> {
  // It becomes a file name.
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('source_sha256 is not a sha256');

  for (const extension of ['tar.gz', 'tar']) {
    const cached = join(config.archiveDir, `${sha256}.${extension}`);
    // A damaged file in our own store is not the deployer's doing: skip it.
    if ((await sha256File(cached)) === sha256) return cached;
  }
  if (!uri) throw unavailable('the archive is not stored here and the wasm names no source_uri');

  await mkdir(config.archiveDir, { recursive: true });
  const partial = join(config.archiveDir, `.partial-${randomBytes(8).toString('hex')}`);
  try {
    let actual: string;
    try {
      actual = await download(uri, partial, config);
    } catch (error) {
      if (error instanceof SourceError) throw error;
      throw unavailable(
        `the source did not download: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (actual !== sha256) {
      throw new SourceError(
        SOURCE_SLUGS.hashDiffers,
        `source_sha256 is ${sha256}, the source URI served ${actual}`,
      );
    }
    const format = await formatOf(partial);
    if (format === 'zip') throw unsafe('zip archives are not supported');
    const kept = join(config.archiveDir, `${sha256}.${format === 'gzip' ? 'tar.gz' : 'tar'}`);
    await rename(partial, kept);
    return kept;
  } finally {
    await rm(partial, { force: true });
  }
}

// ── Extracting ──────────────────────────────────────────────────────────

export interface ExtractLimits {
  /** Largest total of file contents and long-name records. */
  maxUnpackedBytes: number;
  /** Largest ratio of that total to the archive's own size. */
  maxRatio: number;
  /** Most files, links and directories, implied directories included. */
  maxEntries: number;
}

export const EXTRACT_LIMITS: ExtractLimits = {
  maxUnpackedBytes: 500 * 1024 * 1024,
  maxRatio: 10,
  maxEntries: 50_000,
};

const BLOCK = 512;
const MAX_PATH_BYTES = 4096;
const MAX_LONG_RECORD_BYTES = 64 * 1024;

const utf8 = new TextDecoder('utf-8', { fatal: true });
function text(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw unsafe('a name in the archive is not UTF-8');
  }
}

/** Reads exact byte counts from a stream of chunks. */
class ByteReader {
  readonly #chunks: AsyncIterator<Buffer>;
  #rest: Buffer = Buffer.alloc(0);

  constructor(chunks: AsyncIterable<Buffer>) {
    this.#chunks = chunks[Symbol.asyncIterator]();
  }

  /** Up to `size` bytes, or an empty buffer at the end. */
  async some(size: number): Promise<Buffer> {
    while (this.#rest.length === 0) {
      const next = await this.#chunks.next();
      if (next.done) return this.#rest;
      this.#rest = next.value;
    }
    const out = this.#rest.subarray(0, size);
    this.#rest = this.#rest.subarray(out.length);
    return out;
  }

  async *exactly(size: number): AsyncGenerator<Buffer> {
    for (let left = size; left > 0;) {
      const chunk = await this.some(left);
      if (chunk.length === 0) throw unsafe('the archive is truncated');
      left -= chunk.length;
      yield chunk;
    }
  }

  async read(size: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of this.exactly(size)) parts.push(part);
    return Buffer.concat(parts);
  }
}

function field(header: Buffer, start: number, length: number): Buffer {
  const bytes = header.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return end === -1 ? bytes : bytes.subarray(0, end);
}

function octal(header: Buffer, start: number, length: number): number {
  const digits = field(header, start, length).toString('latin1').trim();
  // Base-256 numbers are only for values far over every limit here.
  if (!/^[0-7]*$/.test(digits)) throw unsafe('a tar header field is not octal');
  return digits === '' ? 0 : parseInt(digits, 8);
}

function checkHeaderSum(header: Buffer): void {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  if (sum !== octal(header, 148, 8)) throw unsafe('not a tar archive, or a damaged one');
}

/** `<length> <key>=<value>\n` records. */
function paxRecords(data: Buffer): Map<string, Buffer> {
  const records = new Map<string, Buffer>();
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(0x20, at);
    const digits = space === -1 ? '' : data.toString('latin1', at, space);
    const end = at + Number(digits);
    const equals = data.indexOf(0x3d, space);
    if (
      !/^[1-9][0-9]{0,6}$/.test(digits) ||
      end > data.length ||
      equals === -1 ||
      equals >= end ||
      data[end - 1] !== 0x0a
    ) {
      throw unsafe('a pax header is malformed');
    }
    records.set(data.toString('latin1', space + 1, equals), data.subarray(equals + 1, end - 1));
    at = end;
  }
  return records;
}

/** Splits an archive path, refusing any that is not plainly relative. */
function components(path: string): string[] {
  if (Buffer.byteLength(path) > MAX_PATH_BYTES) throw unsafe('a path in the archive is too long');
  if (path.startsWith('/')) throw unsafe('the archive holds an absolute path');
  if (path.includes('\\') || path.includes('\0')) {
    throw unsafe('a path in the archive holds a backslash or NUL');
  }
  const parts = path.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.includes('..')) throw unsafe('a path in the archive holds ".."');
  return parts;
}

/** Refuses a symlink that could resolve outside the top-level directory. */
function checkSymlinkTarget(path: string, target: string): void {
  if (target === '' || target.startsWith('/') || /[\\\0]/.test(target)) {
    throw unsafe('a symlink in the archive has an absolute or invalid target');
  }
  const parts = target.split('/').filter((part) => part !== '' && part !== '.');
  const climbs = parts.findIndex((part) => part !== '..');
  const up = climbs === -1 ? parts.length : climbs;
  // `..` after a name could climb from wherever another symlink leads.
  if (parts.indexOf('..', up) !== -1) throw unsafe('a symlink target holds ".." after a name');
  // The link's own depth below the top-level directory is all it may climb.
  if (up > path.split('/').length - 2) {
    throw unsafe('a symlink in the archive points outside its top-level directory');
  }
}

/**
 * Reads the whole tar under every rule and returns its top-level directory's
 * name. Writes the entries below `dest`, or nothing when it is null.
 */
async function unpack(
  reader: ByteReader,
  dest: string | null,
  maxBytes: number,
  maxEntries: number,
): Promise<string> {
  const kinds = new Map<string, 'dir' | 'file' | 'symlink'>();
  const symlinks: [path: string, target: string][] = [];
  let top: string | undefined;
  let unpacked = 0;
  let headers = 0;
  let longPath: Buffer | undefined;
  let longLink: Buffer | undefined;
  let pax = new Map<string, Buffer>();

  const spend = (size: number) => {
    unpacked += size;
    if (unpacked > maxBytes) throw unsafe(`the archive unpacks to over ${maxBytes} bytes`);
  };
  const add = (path: string, kind: 'dir' | 'file' | 'symlink') => {
    if (kinds.size >= maxEntries) throw unsafe(`the archive has over ${maxEntries} entries`);
    kinds.set(path, kind);
  };
  // Modes are set by chmod, past the umask. They are open because the build
  // image runs as its own user and has to write target/; the 0700 directory
  // around them keeps other users of this host out.
  const makeDir = async (path: string) => {
    add(path, 'dir');
    if (dest === null) return;
    await mkdir(join(dest, path));
    await chmod(join(dest, path), 0o777);
  };
  const makeParents = async (parts: string[]) => {
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      const kind = kinds.get(parent);
      if (kind === undefined) await makeDir(parent);
      else if (kind !== 'dir') throw unsafe('an archive path runs through a file or a link');
    }
  };

  for (;;) {
    const header = await reader.read(BLOCK);
    if (header.every((byte) => byte === 0)) break;
    checkHeaderSum(header);
    // Bounds long-name records that never lead to an entry.
    if (++headers > maxEntries * 3) throw unsafe('the archive has too many headers');

    const type = String.fromCharCode(header[156]!);
    let size = octal(header, 124, 12);

    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      if (size > MAX_LONG_RECORD_BYTES) throw unsafe('a tar extension record is too long');
      spend(size);
      const data = await reader.read(size);
      await reader.read((BLOCK - (size % BLOCK)) % BLOCK);
      if (type === 'L') longPath = field(data, 0, size);
      else if (type === 'K') longLink = field(data, 0, size);
      else if (type === 'x') pax = paxRecords(data);
      // `git archive` writes a global header with only the commit id.
      else if (['path', 'linkpath', 'size'].some((key) => paxRecords(data).has(key))) {
        throw unsafe('a global pax header renames entries');
      }
      continue;
    }

    if ([...pax.keys()].some((key) => key.startsWith('GNU.sparse'))) {
      throw unsafe('sparse files are not supported');
    }
    const paxSize = pax.get('size')?.toString('latin1');
    if (paxSize !== undefined) {
      if (!/^[0-9]{1,15}$/.test(paxSize)) throw unsafe('a pax size is malformed');
      size = Number(paxSize);
    }
    const isUstar = header.toString('latin1', 257, 263) === 'ustar\0';
    const prefix = isUstar ? text(field(header, 345, 155)) : '';
    const name = text(field(header, 0, 100));
    const path = pax.get('path') ?? longPath;
    const linkPath = text(pax.get('linkpath') ?? longLink ?? field(header, 157, 100));
    const rawPath = path ? text(path) : prefix ? `${prefix}/${name}` : name;
    pax = new Map();
    longPath = longLink = undefined;

    const isFile = type === '0' || type === '\0';
    const isDir = type === '5' || (isFile && rawPath.endsWith('/'));
    if (!isFile && !isDir && type !== '1' && type !== '2') {
      throw unsafe(`the archive holds an entry of type "${type}", not a file, directory or link`);
    }
    if (size !== 0 && (!isFile || isDir)) throw unsafe('a tar entry has unexpected contents');

    const parts = components(rawPath);
    if (parts.length === 0) {
      if (isDir) continue; // `./`
      throw unsafe('an archive entry has no name');
    }
    top ??= parts[0]!;
    if (parts[0] !== top || (parts.length === 1 && !isDir)) {
      throw unsafe('the archive does not hold exactly one top-level directory');
    }
    await makeParents(parts);
    const at = parts.join('/');
    const existing = kinds.get(at);
    if (isDir) {
      if (existing === undefined) await makeDir(at);
      else if (existing !== 'dir') throw unsafe('an archive path appears twice');
      continue;
    }
    if (existing !== undefined) throw unsafe('an archive path appears twice');

    if (type === '2') {
      checkSymlinkTarget(at, linkPath);
      add(at, 'symlink');
      symlinks.push([at, linkPath]);
    } else if (type === '1') {
      const target = components(linkPath).join('/');
      if (kinds.get(target) !== 'file') {
        throw unsafe('a hardlink in the archive does not point to an earlier file in it');
      }
      add(at, 'file');
      if (dest !== null) await link(join(dest, target), join(dest, at));
    } else {
      spend(size);
      add(at, 'file');
      const mode = octal(header, 100, 8) & 0o111 ? 0o777 : 0o666;
      const file = dest === null ? null : await open(join(dest, at), 'wx');
      try {
        for await (const chunk of reader.exactly(size)) await file?.writeFile(chunk);
        await file?.chmod(mode);
      } finally {
        await file?.close();
      }
      await reader.read((BLOCK - (size % BLOCK)) % BLOCK);
    }
  }

  if (top === undefined) throw unsafe('the archive is empty');
  if (dest !== null) {
    for (const [path, target] of symlinks) await symlink(target, join(dest, path));
  }
  return top;
}

/** Runs `use` over the tar inside `file`. */
async function withTar<T>(
  file: string,
  gzipped: boolean,
  use: (reader: ByteReader) => Promise<T>,
): Promise<T> {
  const raw = createReadStream(file);
  const gunzip = gzipped ? createGunzip() : null;
  if (gunzip) {
    raw.on('error', (error) => gunzip.destroy(error));
    raw.pipe(gunzip);
  }
  try {
    return await use(new ByteReader(gunzip ?? raw));
  } catch (error) {
    if (String((error as NodeJS.ErrnoException).code).startsWith('Z_')) {
      throw unsafe('the gzip stream is damaged');
    }
    throw error;
  } finally {
    gunzip?.destroy();
    raw.destroy();
  }
}

/**
 * Unpacks a `.tar` or `.tar.gz` into `destDir`, which must not exist yet, and
 * returns its one top-level directory. On failure `destDir` is removed.
 */
export async function extractArchive(
  file: string,
  destDir: string,
  limits: Partial<ExtractLimits> = {},
): Promise<string> {
  const { maxUnpackedBytes, maxRatio, maxEntries } = { ...EXTRACT_LIMITS, ...limits };
  const format = await formatOf(file);
  if (format === 'zip') throw unsafe('zip archives are not supported');
  const maxBytes = Math.min(maxUnpackedBytes, (await stat(file)).size * maxRatio);

  const pass = (dest: string | null) =>
    withTar(file, format === 'gzip', (reader) => unpack(reader, dest, maxBytes, maxEntries));

  await pass(null);
  await mkdir(destDir, { mode: 0o700 });
  try {
    return join(destDir, await pass(destDir));
  } catch (error) {
    await rm(destDir, { recursive: true, force: true });
    const { code } = error as NodeJS.ErrnoException;
    // EEXIST: names that differ only in case, on a filesystem that ignores it.
    if (code === 'ENAMETOOLONG' || code === 'EEXIST') {
      throw unsafe('the archive holds a path this filesystem cannot store');
    }
    throw error;
  }
}

// ── Together ────────────────────────────────────────────────────────────

export interface SourceConfig extends ObtainConfig {
  /** `VERIFIER_WORK_DIR`. Each job gets its own directory in it. */
  workDir: string;
  limits?: Partial<ExtractLimits>;
}

/**
 * The `fetchSource` hook of `rebuildSep58` (#1150). `cleanup` removes the job's
 * directory; a failure here has already removed it.
 */
export function archiveSource(config: SourceConfig) {
  return async (meta: {
    sourceSha256?: string;
    sourceUri?: string;
  }): Promise<{ dir: string; cleanup: () => Promise<void> }> => {
    const archive = await obtainSource(
      { sha256: meta.sourceSha256 ?? '', uri: meta.sourceUri },
      config,
    );
    await mkdir(config.workDir, { recursive: true });
    const job = await mkdtemp(join(config.workDir, 'source-'));
    const cleanup = () => rm(job, { recursive: true, force: true });
    try {
      return { dir: await extractArchive(archive, join(job, 'src'), config.limits), cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  };
}
