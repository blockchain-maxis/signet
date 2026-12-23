// A rebuild compiles a stranger's code, so it runs in two phases: fetch with network, then build
// without it. Neither gets the signing key, the environment or the container socket.

export interface SandboxSpec {
  image: string;
  sourceDir: string;
  /** Per-job volume used as CARGO_HOME. */
  cargoVolume: string;
  uid: number;
  gid: number;
}

function baseArgs({ sourceDir, cargoVolume, uid, gid }: SandboxSpec): string[] {
  for (const value of [sourceDir, cargoVolume]) {
    // A colon or comma would add mount options.
    if (!/^[\w./-]+$/.test(value) || value.includes('docker.sock')) {
      throw new Error(`Unsafe mount source: ${value}`);
    }
  }
  if (uid === 0 || gid === 0) throw new Error('The build must not run as root');
  return [
    'run',
    '--rm',
    `--user=${uid}:${gid}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--read-only',
    '--tmpfs=/tmp',
    '--pids-limit=512',
    '--memory=4g',
    '--cpus=2',
    `--volume=${sourceDir}:/source`,
    `--volume=${cargoVolume}:/cargo`,
    '--env=CARGO_HOME=/cargo',
    '--workdir=/source',
  ];
}

export function fetchArgs(spec: SandboxSpec): string[] {
  return [...baseArgs(spec), '--entrypoint=cargo', spec.image, 'fetch', '--locked'];
}

export function buildArgs(spec: SandboxSpec, command: string[]): string[] {
  return [
    ...baseArgs(spec),
    '--network=none',
    '--env=CARGO_NET_OFFLINE=true',
    spec.image,
    ...command,
  ];
}
