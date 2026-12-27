import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, get as httpGet, type RequestListener, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { gzipSync } from 'node:zlib';

import {
  archiveSource,
  extractArchive,
  isPublicAddress,
  obtainSource,
  SOURCE_SLUGS,
  type ExtractLimits,
  type ObtainConfig,
} from './archive.ts';

let work: string;
const servers: { close(): unknown }[] = [];

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'archive-test-'));
});
afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  await rm(work, { recursive: true, force: true });
});

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

interface Entry {
  name: string;
  body?: string | Buffer;
  type?: string;
  link?: string;
  mode?: number;
}

/** One tar entry, written by hand so that it can say anything. */
function entry({ name, body = '', type = '0', link = '', mode = 0o644 }: Entry): Buffer {
  const data = Buffer.from(body);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(mode.toString(8).padStart(7, '0'), 100);
  header.write(data.length.toString(8).padStart(11, '0'), 124);
  header.write(' '.repeat(8), 148);
  header.write(type, 156);
  header.write(link, 157, 100);
  header.write('ustar\0' + '00', 257);
  const sum = header.reduce((a, b) => a + b, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
const tar = (...entries: Entry[]) => Buffer.concat([...entries.map(entry), Buffer.alloc(1024)]);
const pax = (key: string, value: string): Entry => {
  const rest = ` ${key}=${value}\n`;
  let length = rest.length + 1;
  while (String(length).length + rest.length !== length) length++;
  return { name: 'pax', type: 'x', body: `${length}${rest}` };
};

let counter = 0;
async function extract(bytes: Uint8Array, limits?: Partial<ExtractLimits>) {
  const id = counter++;
  const file = join(work, `in-${id}`);
  const dest = join(work, `out-${id}`);
  await writeFile(file, bytes);
  return { dest, result: extractArchive(file, dest, limits) };
}

async function refused(bytes: Uint8Array, message: RegExp, limits?: Partial<ExtractLimits>) {
  const { dest, result } = await extract(bytes, limits);
  await assert.rejects(result, { slug: SOURCE_SLUGS.unsafeOrUnsupported, message });
  assert.equal(existsSync(dest), false, 'nothing is left behind');
}

const TOP: Entry = { name: 'x/', type: '5' };

test('hostile paths and layouts are refused', async () => {
  await refused(tar({ name: '../evil', body: 'x' }), /"\.\."/);
  await refused(tar(TOP, { name: 'x/../../evil', body: 'x' }), /"\.\."/);
  await refused(tar({ name: '/etc/x', body: 'x' }), /absolute path/);
  await refused(tar(TOP, { name: 'x/..\\evil', body: 'x' }), /backslash/);
  await refused(tar(TOP, pax('path', '/etc/x'), { name: 'x/a' }), /absolute path/);
  await refused(
    tar(TOP, { name: '././@LongLink', type: 'L', body: '../evil\0' }, { name: 'x/a' }),
    /"\.\."/,
  );
  await refused(tar(TOP, { name: 'y/', type: '5' }), /exactly one top-level/);
  await refused(tar({ name: 'a.txt', body: 'x' }), /exactly one top-level/);
  await refused(tar(), /empty/);
  assert.equal(existsSync(join(work, 'evil')), false);
});

test('links that leave the top-level directory are refused', async () => {
  const link = (name: string, target: string): Entry => ({ name, type: '2', link: target });
  await refused(tar(TOP, link('x/root', '/')), /absolute/);
  await refused(tar(TOP, link('x/up', '..')), /outside/);
  await refused(tar(TOP, link('x/a/up', '../../etc')), /outside/);
  // Lexically inside, but `d/l` leads two levels up, so `..` after it escapes.
  await refused(tar(TOP, link('x/d/e/l', '../..'), link('x/m', 'd/e/l/../y')), /after a name/);
  await refused(tar(link('x', '/etc'), { name: 'x/passwd', body: 'x' }), /top-level/);
  await refused(
    tar(TOP, link('x/l', 'd'), { name: 'x/l/f', body: 'x' }),
    /through a file or a link/,
  );
  await refused(tar(TOP, link('x/l', 'd'), { name: 'x/l', body: 'x' }), /twice/);
  await refused(tar(TOP, { name: 'x/h', type: '1', link: '/etc/passwd' }), /absolute/);
  await refused(tar(TOP, { name: 'x/h', type: '1', link: '../secret' }), /"\.\."/);
  await refused(
    tar(TOP, link('x/l', 'd'), { name: 'x/h', type: '1', link: 'x/l' }),
    /earlier file/,
  );
});

test('devices, FIFOs, zips and damaged archives are refused', async () => {
  for (const type of ['3', '4', '6', '7', 'S']) {
    await refused(tar(TOP, { name: 'x/dev', type }), /entry of type/);
  }
  await refused(Buffer.from('PK\x03\x04 a zip'), /zip/);
  await refused(Buffer.alloc(1024, 'not a tar '), /octal|not a tar/);
  const whole = tar(TOP, { name: 'x/a', body: 'y'.repeat(2000) });
  await refused(whole.subarray(0, 1500), /truncated/);
  await refused(gzipSync(whole).subarray(0, 60), /gzip/);
});

test('a 600 MB bomb is refused by the ratio, and by size alone', async () => {
  // The file's header claims 600 MiB; its zeros are 60 copies of one gzip member.
  const member = gzipSync(Buffer.alloc(10 * 1024 * 1024), { level: 9 });
  const header = Buffer.from(entry({ name: 'x/zeros' }));
  header.write((600 * 1024 * 1024).toString(8).padStart(11, '0'), 124);
  header.write(' '.repeat(8), 148);
  const sum = header.reduce((a, b) => a + b, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  const bomb = Buffer.concat([
    gzipSync(Buffer.concat([entry(TOP), header])),
    ...Array.from({ length: 60 }, () => member),
  ]);
  assert.ok(bomb.length < 1024 * 1024);
  await refused(bomb, new RegExp(`over ${bomb.length * 10} bytes`));
  await refused(bomb, /over 524288000 bytes/, { maxRatio: Infinity });
});

test('many small files cannot add up past the limit', async () => {
  const files = Array.from({ length: 5 }, (_, i) => ({ name: `x/${i}`, body: 'y'.repeat(300) }));
  await refused(tar(TOP, ...files), /over 1200 bytes/, { maxUnpackedBytes: 1200 });
});

test('60k empty files are refused, and implied directories count too', async () => {
  await refused(tar(TOP, { name: 'x/a/b/c/d' }), /over 4 entries/, { maxEntries: 4 });
  const files = Array.from({ length: 60_000 }, (_, i) => entry({ name: `x/${i}` }));
  await refused(gzipSync(Buffer.concat([entry(TOP), ...files])), /over 50000 entries/);
});

test('a git archive extracts and returns its top-level directory', async () => {
  const repo = join(work, 'repo');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'core.autocrlf=false', ...args],
      { cwd: repo },
    );
  const deep = `src/${'long-directory-name/'.repeat(8)}`;
  await mkdir(join(repo, deep), { recursive: true });
  git('init', '-q');
  await writeFile(join(repo, 'Cargo.toml'), '[package]\n');
  await writeFile(join(repo, deep, 'lib.rs'), '#![no_std]\n');
  git('add', '.');
  git('commit', '-q', '-m', 'x');

  for (const format of ['tar.gz', 'tar']) {
    const bytes = git('archive', `--format=${format}`, '--prefix=x/', 'HEAD');
    const { dest, result } = await extract(bytes);
    const dir = await result;
    assert.equal(dir, join(dest, 'x'));
    assert.deepEqual((await readdir(dir)).sort(), ['Cargo.toml', 'src']);
    assert.equal(await readFile(join(dir, 'Cargo.toml'), 'utf8'), '[package]\n');
    assert.equal(await readFile(join(dir, deep, 'lib.rs'), 'utf8'), '#![no_std]\n');
  }
});

test(
  'modes and inside links are kept, in a 0700 directory',
  { skip: process.platform === 'win32' && 'POSIX modes and symlinks' },
  async () => {
    const { dest, result } = await extract(
      tar(
        { name: './', type: '5' },
        { name: 'x/a/run.sh', body: 'hi', mode: 0o755 },
        { name: 'x/a/up', type: '2', link: '../lib.rs' },
        { name: 'x/lib.rs', body: 'lib' },
        { name: 'x/hard', type: '1', link: 'x/lib.rs' },
      ),
    );
    const dir = await result;
    const mode = async (path: string) => (await stat(path)).mode & 0o777;
    assert.equal(await mode(dest), 0o700);
    // Open inside it: the build image's own user has to write target/.
    assert.equal(await mode(dir), 0o777);
    assert.equal(await mode(join(dir, 'a/run.sh')), 0o777);
    assert.equal(await mode(join(dir, 'lib.rs')), 0o666);
    assert.equal(await readlink(join(dir, 'a/up')), '../lib.rs');
    assert.equal(await readFile(join(dir, 'a/up'), 'utf8'), 'lib');
    assert.equal(await readFile(join(dir, 'hard'), 'utf8'), 'lib');
  },
);

// ── Obtaining. Every request goes to a server on this machine. ──

const ARCHIVE = gzipSync(tar(TOP, { name: 'x/a', body: 'hello' }));
const URI = 'https://source.example/a.tar.gz';

async function listen<T extends Server | ReturnType<typeof createTcpServer>>(server: T) {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

/** A config whose `get` sends each https URL to a local http server. */
async function serve(handler: RequestListener): Promise<ObtainConfig & { asked: string[] }> {
  const port = await listen(createServer(handler));
  const asked: string[] = [];
  return {
    asked,
    archiveDir: join(work, 'archives'),
    get: (url, { signal }, onResponse) => {
      asked.push(url.href);
      return httpGet(
        { host: '127.0.0.1', port, path: url.pathname, signal, agent: false },
        onResponse,
      );
    },
  };
}
const noNetwork = (): ObtainConfig => ({
  archiveDir: join(work, 'archives'),
  resolve: () => assert.fail('a DNS lookup'),
  get: () => assert.fail('a request'),
});
const stored = async () =>
  existsSync(join(work, 'archives')) ? readdir(join(work, 'archives')) : [];

test('a stored archive is used without any network call', async () => {
  const config = noNetwork();
  await mkdir(config.archiveDir);
  for (const [bytes, extension] of [
    [ARCHIVE, 'tar.gz'],
    [tar(TOP), 'tar'],
  ] as const) {
    const path = join(config.archiveDir, `${sha256(bytes)}.${extension}`);
    await writeFile(path, bytes);
    assert.equal(await obtainSource({ sha256: sha256(bytes), uri: URI }, config), path);
  }
});

test('a damaged stored archive is not used', async () => {
  const config = noNetwork();
  await mkdir(config.archiveDir);
  await writeFile(join(config.archiveDir, `${sha256(ARCHIVE)}.tar.gz`), 'damaged');
  await assert.rejects(obtainSource({ sha256: sha256(ARCHIVE) }, config), {
    slug: SOURCE_SLUGS.unavailable,
  });
});

test('no URI, and any scheme but https, is source unavailable', async () => {
  const uris = [undefined, 'http://a.example/x', 'ipfs://bafy', 'file:///etc/passwd', 'nonsense'];
  for (const uri of uris) {
    await assert.rejects(obtainSource({ sha256: sha256(ARCHIVE), uri }, noNetwork()), {
      slug: SOURCE_SLUGS.unavailable,
    });
  }
});

test('a download is stored under its hash and used again', async () => {
  const config = await serve((_req, res) => res.end(ARCHIVE));
  const want = { sha256: sha256(ARCHIVE), uri: URI };
  const path = await obtainSource(want, config);
  assert.equal(basename(path), `${want.sha256}.tar.gz`);
  assert.equal(await obtainSource(want, config), path);
  assert.equal(config.asked.length, 1);
  assert.deepEqual(await stored(), [basename(path)]);
});

test('a wrong sha256 is source hash differs, and nothing is stored', async () => {
  const config = await serve((_req, res) => res.end('other bytes'));
  await assert.rejects(obtainSource({ sha256: sha256(ARCHIVE), uri: URI }, config), {
    slug: SOURCE_SLUGS.hashDiffers,
  });
  assert.deepEqual(await stored(), []);
});

test('a zip with the right hash is unsupported, and is not stored', async () => {
  const zip = Buffer.from('PK\x03\x04 a zip');
  const config = await serve((_req, res) => res.end(zip));
  await assert.rejects(obtainSource({ sha256: sha256(zip), uri: URI }, config), {
    slug: SOURCE_SLUGS.unsafeOrUnsupported,
  });
  assert.deepEqual(await stored(), []);
});

test('the size limit, the timeout and an error status stop a download', async () => {
  const cases: [RequestListener, Partial<ObtainConfig>, RegExp][] = [
    // Never ends: only a limit enforced while streaming can stop it.
    [
      (_q, res) => void setInterval(() => res.write(Buffer.alloc(4096)), 1).unref(),
      { maxArchiveBytes: 10_000 },
      /over 10000 bytes/,
    ],
    [(_q, res) => void res.write('a'), { timeoutMs: 200 }, /did not download/],
    [(_q, res) => void res.writeHead(404).end(), {}, /answered 404/],
  ];
  for (const [handler, over, message] of cases) {
    const config = { ...(await serve(handler)), ...over };
    await assert.rejects(obtainSource({ sha256: sha256(ARCHIVE), uri: URI }, config), {
      slug: SOURCE_SLUGS.unavailable,
      message,
    });
    assert.deepEqual(await stored(), []);
  }
});

test('three redirects are followed, a fourth is not, and none may leave https', async () => {
  const config = await serve((req, res) => {
    const left = Number(req.url!.slice(1));
    if (left === 0) res.end(ARCHIVE);
    else res.writeHead(302, { location: `/${left - 1}` }).end();
  });
  const want = { sha256: sha256(ARCHIVE) };
  await assert.rejects(obtainSource({ ...want, uri: 'https://a.example/4' }, config), /redirects/);
  await obtainSource({ ...want, uri: 'https://a.example/3' }, config);

  for (const location of ['http://a.example/', 'https://127.0.0.1/', 'https://[::1]/']) {
    const bad = await serve((_req, res) => res.writeHead(302, { location }).end());
    await assert.rejects(obtainSource({ sha256: '0'.repeat(64), uri: URI }, bad), {
      slug: SOURCE_SLUGS.unavailable,
    });
    assert.equal(bad.asked.length, 1);
  }
});

test('a host that resolves to 127.0.0.1 is refused before connecting', async () => {
  let connections = 0;
  const port = await listen(createTcpServer((socket) => (connections++, socket.destroy())));
  // The real `https.get`, with only DNS replaced.
  const config: ObtainConfig = {
    archiveDir: join(work, 'archives'),
    resolve: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
  };
  for (const host of ['rebind.example', '127.0.0.1', '2130706433', '[::ffff:127.0.0.1]']) {
    await assert.rejects(
      obtainSource({ sha256: sha256(ARCHIVE), uri: `https://${host}:${port}/` }, config),
      { slug: SOURCE_SLUGS.unavailable, message: /non-public address/ },
    );
  }
  assert.equal(connections, 0);
});

test('only public addresses pass', () => {
  for (const address of ['93.184.216.34', '172.32.0.1', '2606:4700::1111']) {
    assert.equal(isPublicAddress(address), true, address);
  }
  for (const address of [
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.31.255.255',
    '192.168.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:10.0.0.1',
    'fc00::1',
    'fe80::1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    '2001::1',
    'ff02::1',
    'localhost',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('archiveSource gives each job its own directory and always removes it', async () => {
  const workDir = join(work, 'jobs');
  const config = await serve((req, res) => res.end(req.url === '/bad' ? tar() : ARCHIVE));
  const fetchSource = archiveSource({ ...config, workDir });

  const meta = { sourceSha256: sha256(ARCHIVE), sourceUri: URI };
  const [one, two] = await Promise.all([fetchSource(meta), fetchSource(meta)]);
  assert.notEqual(one.dir, two.dir);
  assert.equal(await readFile(join(one.dir, 'a'), 'utf8'), 'hello');
  await one.cleanup();
  await two.cleanup();
  assert.deepEqual(await readdir(workDir), []);

  await assert.rejects(
    fetchSource({ sourceSha256: sha256(tar()), sourceUri: 'https://a.example/bad' }),
    { slug: SOURCE_SLUGS.unsafeOrUnsupported },
  );
  assert.deepEqual(await readdir(workDir), []);
});
