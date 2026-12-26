import {
  CONTRACT_META_SECTION,
  readCustomSections,
  readMetaEntries,
} from '@signet/spec';

/** Maximum allowed length of a metadata key. */
export const MAX_META_KEY_LEN = 128;

/** Maximum allowed length of a metadata value. */
export const MAX_META_VALUE_LEN = 1024;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * SEP-58 `bldimg`: must include a registry host (first path segment contains a
 * dot, a port, or is `localhost`) and be pinned by a lowercase sha256 digest.
 */
export const BLDIMG_RE =
  /^(?:localhost|(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z0-9-]+|[A-Za-z0-9-]+:[0-9]{1,5})(?::[0-9]{1,5})?\/[a-z0-9._-]+(?:\/[a-z0-9._-]+)*@sha256:[0-9a-f]{64}$/;

/** SEP-58 `bldopt`: long option flag with optional `=<value>`. */
const BLDOPT_RE = /^--[A-Za-z][A-Za-z0-9_-]*(=.+)?$/;

/** SEP-58 `source_sha256`: lowercase 64-character hex SHA-256 digest. */
const SHA256_RE = /^[0-9a-f]{64}$/;

/** SEP-58 `source_uri`: allowed non-empty URI schemes. */
const SOURCE_URI_RE = /^(?:https?|ipfs|git\+https):\/\/\S+$/;

/** SEP-55 `source_repo`: `github:<owner>/<repo>`. */
const GITHUB_REPO_RE = /^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

/** SEP-55 `home_domain`: simple hostname check. */
const HOME_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

export interface Sep58Meta {
  bldimg?: string;
  bldopt: string[];
  bldarg: string[];
  sourceSha256?: string;
  sourceUri?: string;
}

export interface Sep55SourceRepo {
  host: 'github';
  owner: string;
  repo: string;
}

export interface Sep55Meta {
  sourceRepo?: Sep55SourceRepo;
  homeDomain?: string;
}

export interface ToolchainMeta {
  rsver?: string;
  rssdkver?: string;
  cliver?: string;
}

export interface BuildMeta {
  sep58: Sep58Meta;
  sep55: Sep55Meta;
  toolchain: ToolchainMeta;
  entries: Array<[string, string]>;
  problems: string[];
}

function emptyBuildMeta(problems: string[] = []): BuildMeta {
  return {
    sep58: { bldopt: [], bldarg: [] },
    sep55: {},
    toolchain: {},
    entries: [],
    problems,
  };
}

/**
 * Read and validate SEP-46 `contractmetav0` entries from raw wasm bytes,
 * preserving on-wasm order and collecting any validation problems instead of
 * throwing.
 */
export function readBuildMeta(bytes: Uint8Array): BuildMeta {
  const problems: string[] = [];

  let sections: Map<string, Uint8Array[]>;
  try {
    sections = readCustomSections(bytes);
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    return emptyBuildMeta([`invalid wasm: ${msg}`]);
  }

  const metaSections = sections.get(CONTRACT_META_SECTION);
  if (metaSections === undefined) {
    return emptyBuildMeta();
  }

  // The SDK writes one section and `stellar contract build` appends another
  // with `cliver` and every `--meta`. SEP-46 reads them as one stream.
  const decoded = readMetaEntries(Buffer.concat(metaSections));
  if ('warning' in decoded) {
    return emptyBuildMeta([decoded.warning]);
  }

  const sep58: Sep58Meta = { bldopt: [], bldarg: [] };
  const sep55: Sep55Meta = {};
  const toolchain: ToolchainMeta = {};
  const entries: Array<[string, string]> = [];

  for (const [key, value] of decoded.value) {
    if (key.length > MAX_META_KEY_LEN) {
      problems.push(`meta key exceeds max length of ${MAX_META_KEY_LEN}`);
      continue;
    }
    if (value.length > MAX_META_VALUE_LEN) {
      problems.push(`${key}: value exceeds max length of ${MAX_META_VALUE_LEN}`);
      continue;
    }
    if (CONTROL_CHAR_RE.test(key) || CONTROL_CHAR_RE.test(value)) {
      problems.push(`${key}: contains control characters`);
      continue;
    }

    entries.push([key, value]);

    switch (key) {
      case 'bldimg':
        if (BLDIMG_RE.test(value)) {
          sep58.bldimg = value;
        } else {
          problems.push(`bldimg: invalid image reference "${value}" (must include registry host and @sha256:<64 hex>)`);
        }
        break;
      case 'bldopt':
        if (BLDOPT_RE.test(value)) {
          sep58.bldopt.push(value);
        } else {
          problems.push(`bldopt: invalid option "${value}"`);
        }
        break;
      case 'bldarg':
        if (value.length > 0) {
          sep58.bldarg.push(value);
        } else {
          problems.push('bldarg: value must not be empty');
        }
        break;
      case 'source_sha256':
        if (SHA256_RE.test(value)) {
          sep58.sourceSha256 = value;
        } else {
          problems.push(`source_sha256: invalid digest "${value}" (must be 64 lowercase hex chars)`);
        }
        break;
      case 'source_uri':
        if (SOURCE_URI_RE.test(value)) {
          sep58.sourceUri = value;
        } else {
          problems.push(`source_uri: invalid URI "${value}"`);
        }
        break;
      case 'source_repo': {
        const match = GITHUB_REPO_RE.exec(value);
        if (match) {
          sep55.sourceRepo = { host: 'github', owner: match[1]!, repo: match[2]! };
        } else {
          problems.push(`source_repo: unsupported repository "${value}" (only github:<owner>/<repo> is supported)`);
        }
        break;
      }
      case 'home_domain':
        if (HOME_DOMAIN_RE.test(value)) {
          sep55.homeDomain = value;
        } else {
          problems.push(`home_domain: invalid domain "${value}"`);
        }
        break;
      case 'rsver':
        toolchain.rsver = value;
        break;
      case 'rssdkver':
        toolchain.rssdkver = value;
        break;
      case 'cliver':
        toolchain.cliver = value;
        break;
      default:
        break;
    }
  }

  return { sep58, sep55, toolchain, entries, problems };
}
