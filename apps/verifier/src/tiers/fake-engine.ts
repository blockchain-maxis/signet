/**
 * A fake container engine for the tier tests (#1150, #1153). It logs every
 * argv, the environment variable names it was given and, for a build, the
 * files at the top of the mounted source, to log.ndjson. It follows
 * config.json; both files sit next to the script. A build writes
 * config.outputs under the mounted source.
 */

import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const FAKE_ENGINE = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dir = path.dirname(process.argv[1]);
const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const args = process.argv.slice(2);
const mountArg = args.includes('-v') ? args[args.indexOf('-v') + 1] : undefined;
const mounted = mountArg ? fs.readdirSync(mountArg.slice(0, mountArg.lastIndexOf(':/source'))).sort() : undefined;
fs.appendFileSync(path.join(dir, 'log.ndjson'), JSON.stringify({ args, env: Object.keys(process.env).sort(), mounted }) + '\\n');
const exit = (code, err) => { if (err) process.stderr.write(err); process.exit(code); };
if (args[0] === 'info') exit(cfg.info ?? 0, 'Cannot connect to the Docker daemon');
if (args[0] === 'buildx') {
  if (cfg.buildx) exit(cfg.buildx, 'manifest inspect failed');
  process.stdout.write(JSON.stringify({ mediaType: cfg.manifestMediaType ?? 'application/vnd.docker.distribution.manifest.v2+json' }) + '\\n');
  exit(0);
}
if (args[0] === 'pull') exit(cfg.pull ?? 0, 'manifest unknown');
if (args[0] === 'kill') exit(0);
if (args[0] === 'run' && args.includes('--entrypoint')) {
  process.stdout.write(cfg.toolchain ?? '1.84.0-x86_64-unknown-linux-gnu (default)\\n');
  exit(cfg.toolchain === '' ? 1 : 0);
}
if (args[0] === 'run') {
  if (cfg.build === 'hang') { setInterval(() => {}, 1000); return; }
  if (cfg.build === 'fail') exit(101, 'error[E0425]: cannot find value');
  const mount = args[args.indexOf('-v') + 1];
  const src = mount.slice(0, mount.lastIndexOf(':/source'));
  for (const [rel, body] of Object.entries(cfg.outputs ?? {})) {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), body);
  }
  exit(0);
}
exit(2, 'unexpected ' + args.join(' '));
`;

export interface EngineCall {
  args: string[];
  env: string[];
  mounted?: string[];
}

/** Writes the fake engine as `<dir>/docker`. Put `dir` first on PATH. */
export async function installFakeEngine(dir: string): Promise<void> {
  await writeFile(join(dir, 'docker'), FAKE_ENGINE);
  await chmod(join(dir, 'docker'), 0o755);
  await configureFakeEngine(dir, {});
}

export async function configureFakeEngine(
  dir: string,
  cfg: Record<string, unknown>,
): Promise<void> {
  await writeFile(join(dir, 'config.json'), JSON.stringify(cfg));
}

export async function fakeEngineLog(dir: string): Promise<EngineCall[]> {
  try {
    const text = await readFile(join(dir, 'log.ndjson'), 'utf8');
    return text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as EngineCall);
  } catch {
    return [];
  }
}
