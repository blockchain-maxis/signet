import type {
  Evidence,
  Handle,
  ProfileResponse,
  Provenance,
  RegistryCount,
  RegistryEntry,
  V1Data,
  V1Meta,
  V1Schemas,
  Verification,
} from './types.ts';
import {
  ApiError,
  NetworkError,
  NotFoundError,
  RateLimitedError,
  UnauthorizedError,
  UnavailableError,
  ValidationError,
} from './errors.ts';

export interface SignetClientOptions {
  /**
   * Base URL of a Signet deployment, e.g. `http://localhost:3000` for a local
   * dev server. Required: there is no hosted public deployment yet, so a
   * default would silently point at a host that doesn't serve the API.
   */
  baseUrl: string;
  /** Optional fetch implementation (for tests / non-browser runtimes). */
  fetch?: typeof fetch;
  /**
   * Per-attempt timeout in milliseconds (default 10000). An attempt that takes
   * longer is aborted via `AbortController`; once retries are exhausted the
   * call rejects with `NetworkError` rather than hanging on a stalled socket.
   */
  timeoutMs?: number;
  /**
   * How many times to retry a failed request (default 2, so up to 3 attempts).
   * Retries cover 5xx responses and network/timeout failures, with exponential
   * backoff (200ms, 400ms, 800ms …, capped at 5s), and a 429 whose
   * `Retry-After` is 5 seconds or less, after that wait. A 404 and any other
   * 4xx are answers, not glitches, so they are never retried. Set to 0 to
   * disable.
   */
  maxRetries?: number;
  /**
   * A Signet API key (`sgk_…`), sent as `Authorization: Bearer`, for the
   * higher keyed rate limit. Keep it server-side: anyone who can read it can
   * spend its budget.
   */
  apiKey?: string;
}

/** Per-attempt timeout, in milliseconds. */
const DEFAULT_TIMEOUT_MS = 10_000;
/** Retries after the initial attempt. */
const DEFAULT_MAX_RETRIES = 2;
/** Ceiling on a single backoff delay, in milliseconds. */
const MAX_BACKOFF_MS = 5_000;
/** The longest `Retry-After` the client waits out by itself, in seconds. */
const MAX_AUTO_RETRY_AFTER_S = 5;
/** The most contracts `GET /api/v1/evidence` takes in one request. */
const MAX_EVIDENCE_CONTRACTS = 20;

/** An `AbortController`-aborted fetch, across browsers and Node 17+. */
function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/** `Retry-After` in seconds: delta-seconds or an HTTP date; null when absent or unreadable. */
function retryAfterSeconds(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

/** A v1 success body: `{ data, meta? }`. */
export interface V1Envelope<T, M = Record<string, unknown>> {
  data: T;
  meta?: M;
}

interface V1ErrorBody {
  error?: { code?: string; message?: string; details?: { parameter?: string } };
}

export interface RequestOptions {
  /** Query parameters; undefined and null values are left out. */
  query?: Record<string, string | number | boolean | undefined | null>;
  /** Optional caller `AbortSignal` to cancel the request. */
  signal?: AbortSignal;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/**
 * Public SDK client for the Signet API.
 *
 * Talks to the versioned REST API under `/api/v1` (see `docs/API_V1.md`),
 * whose responses are `{ data, meta? }` and whose errors are
 * `{ error: { code, message } }`, mapped to the typed errors in `./errors.ts`.
 *
 * Every request is bounded by `timeoutMs` and retried up to `maxRetries` times
 * on 5xx / network failures — see `SignetClientOptions` for the defaults.
 */
export class SignetClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly apiKey: string | undefined;

  constructor(options: SignetClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    // Bound: a browser's fetch called as a method of another object throws
    // "Illegal invocation".
    this.fetchImpl = options.fetch ?? globalThis.fetch?.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.apiKey = options.apiKey;
    if (!this.fetchImpl) {
      throw new Error('[signet] no fetch implementation available; pass options.fetch');
    }
  }

  /** Exponential backoff between attempts: 200ms, 400ms, 800ms …, capped. */
  private backoff(attempt: number, signal?: AbortSignal): Promise<void> {
    return sleep(Math.min(200 * 2 ** attempt, MAX_BACKOFF_MS), signal);
  }

  /**
   * GETs a path under the deployment and returns the response, retrying
   * transient failures; the error that surfaces is the final attempt's.
   * `NetworkError` when the request never reached the server (including a
   * timeout); otherwise the typed error for the status (see `toError`).
   */
  private async send<T>(path: string, label: string, options?: RequestOptions): Promise<T> {
    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      throw callerSignal.reason;
    }

    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    for (let attempt = 0; ; attempt++) {
      if (callerSignal?.aborted) {
        throw callerSignal.reason;
      }
      const retriesLeft = attempt < this.maxRetries;
      const controller = new AbortController();
      const onCallerAbort = () => {
        controller.abort(callerSignal!.reason);
      };
      if (callerSignal) {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }

      // The timer covers reading the body too, not just the response headers —
      // a server that streams one byte an hour is as stalled as a dead socket.
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        let res: Response;
        try {
          res = await this.fetchImpl(url, { headers, signal: controller.signal });
        } catch (cause) {
          if (callerSignal?.aborted) {
            throw callerSignal.reason;
          }
          if (retriesLeft) {
            await this.backoff(attempt, callerSignal);
            continue;
          }
          throw new NetworkError(
            isAbortError(cause)
              ? `request to ${label} timed out after ${this.timeoutMs}ms`
              : `request to ${label} failed`,
            { cause },
          );
        }

        if (!res.ok) {
          const err = await this.toError(res, label);
          if (callerSignal?.aborted) {
            throw callerSignal.reason;
          }
          if (err instanceof RateLimitedError) {
            const wait = err.retryAfterSeconds;
            if (retriesLeft && wait !== null && wait <= MAX_AUTO_RETRY_AFTER_S) {
              clearTimeout(timer);
              await sleep(wait * 1000, callerSignal);
              continue;
            }
          } else if (res.status >= 500 && retriesLeft) {
            await this.backoff(attempt, callerSignal);
            continue;
          }
          throw err;
        }
        try {
          return (await res.json()) as T;
        } catch (cause) {
          if (callerSignal?.aborted) {
            throw callerSignal.reason;
          }
          if (retriesLeft) {
            await this.backoff(attempt, callerSignal);
            continue;
          }
          throw new NetworkError(
            isAbortError(cause)
              ? `request to ${label} timed out after ${this.timeoutMs}ms`
              : `request to ${label} failed`,
            { cause },
          );
        }
      } finally {
        clearTimeout(timer);
        if (callerSignal) {
          callerSignal.removeEventListener('abort', onCallerAbort);
        }
      }
    }
  }

  /** The typed error for a non-OK response, from its status and v1 error envelope. */
  private async toError(res: Response, label: string): Promise<Error> {
    let body: V1ErrorBody = {};
    try {
      body = ((await res.json()) as V1ErrorBody) ?? {};
    } catch {
      // Not JSON (a proxy's error page): the status alone decides.
    }
    const code = body.error?.code;
    const message = body.error?.message ?? `${label} failed with status ${res.status}`;
    switch (res.status) {
      case 400:
        return new ValidationError(message, { code, parameter: body.error?.details?.parameter });
      case 401:
        return new UnauthorizedError(message, { code });
      case 404:
        return new NotFoundError(message, { code });
      case 429:
        return new RateLimitedError(message, {
          code,
          retryAfterSeconds: retryAfterSeconds(res.headers?.get('retry-after') ?? null),
        });
      case 503:
        return new UnavailableError(message, { code });
      default:
        return new ApiError(message, res.status, { code });
    }
  }

  /**
   * GETs a v1 endpoint (`path` is relative to `/api/v1`) and returns its
   * `{ data, meta }` envelope. Throws the typed error for anything else.
   */
  async request<T, M = Record<string, unknown>>(
    path: string,
    options: RequestOptions = {},
  ): Promise<V1Envelope<T, M>> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    const qs = params.toString() ? `?${params}` : '';
    return this.send<V1Envelope<T, M>>(`/api/v1${path}${qs}`, path, options);
  }

  /** As `request`, but a 404 is the answer `null`; every other error still throws. */
  private async dataOrNull<T>(path: string, options?: RequestOptions): Promise<T | null> {
    try {
      return (await this.request<T>(path, options)).data;
    } catch (err) {
      if (err instanceof NotFoundError) return null;
      throw err;
    }
  }

  /**
   * A developer's profile (`GET /api/v1/profiles/{handle}`), or `null` when
   * there is no such handle. Other failures (network down, server error)
   * throw the corresponding typed error.
   */
  async getProfile(handle: Handle, options?: RequestOptions): Promise<ProfileResponse | null> {
    return this.dataOrNull<ProfileResponse>(`/profiles/${encodeURIComponent(handle)}`, options);
  }

  /**
   * One page of the handle directory, in handle order (`GET /api/v1/profiles`).
   * Pass `meta.nextCursor` back as `cursor` for the next page. `meta.source`
   * says which layer answered, and `meta.truncated` that the list may be
   * partial: it always is when it was read from the chain.
   */
  async listProfiles(
    options: PageOptions = {},
  ): Promise<Page<V1Schemas['ProfileListItem'], V1Meta<'listProfiles'>>> {
    return this.page('/profiles', options);
  }

  /**
   * Every handle the deployment can serve, with its primary wallet, following
   * `nextCursor` page by page. As with `iterateContracts`, `truncated` is true
   * once the iteration is done when the deployment's list was partial.
   */
  iterateProfiles(
    options: { pageSize?: number; signal?: AbortSignal } = {},
  ): PageIterator<V1Schemas['ProfileListItem']> {
    return new PageIterator((cursor) =>
      this.listProfiles({ cursor, limit: options.pageSize, signal: options.signal }),
    );
  }

  /**
   * Every handle the deployment can serve, in one array.
   *
   * @deprecated Use `iterateProfiles()`, or `listProfiles()` for one page.
   * This walks the whole directory before it returns and cannot say when the
   * list was partial. It reads `GET /api/v1/profiles` and no longer the
   * internal tRPC route. It will be removed in 1.0.
   */
  async listHandles(options?: RequestOptions): Promise<Handle[]> {
    const handles: Handle[] = [];
    for await (const profile of this.iterateProfiles({ pageSize: 100, signal: options?.signal })) {
      handles.push(profile.handle);
    }
    return handles;
  }

  /**
   * Resolve a handle to its on-chain bound wallet (`GET /api/v1/resolve/{handle}`),
   * or null if the handle is not bound.
   */
  async resolveHandle(handle: Handle, options?: RequestOptions): Promise<RegistryEntry | null> {
    const data = await this.dataOrNull<V1Data<'resolveHandle'>>(
      `/resolve/${encodeURIComponent(handle)}`,
      options,
    );
    return data ? { handle: data.handle, wallet: data.wallet } : null;
  }

  /**
   * Reverse lookup (`GET /api/v1/lookup/{address}`): the handle a `G…` wallet is
   * attributed to, whether bound on chain or linked from the CLI, or null when
   * it is not linked.
   */
  async lookupWallet(wallet: string, options?: RequestOptions): Promise<RegistryEntry | null> {
    const { data } = await this.request<V1Data<'lookupWallet'>>(
      `/lookup/${encodeURIComponent(wallet)}`,
      options,
    );
    return data.handle ? { handle: data.handle, wallet: data.address } : null;
  }

  /**
   * The registry's own binding counter (`boundHandles` of
   * `GET /api/v1/registry/stats`) — an upper bound, not a live total: a binding
   * that lapses from on-chain storage unaccessed is never subtracted. Resolve a
   * specific handle to prove a binding is live. When the registry could not be
   * read the count is 0.
   */
  async countRegistryEntries(options?: RequestOptions): Promise<RegistryCount> {
    const { data } = await this.request<V1Data<'getRegistryStats'>>('/registry/stats', options);
    return { count: data.boundHandles ?? 0 };
  }

  /** Every wallet linked to a handle, primary first (`GET /api/v1/profiles/{handle}/wallets`); null for an unknown handle. */
  async getWallets(handle: Handle, options?: RequestOptions): Promise<V1Data<'getHandleWallets'> | null> {
    return this.dataOrNull(`/profiles/${encodeURIComponent(handle)}/wallets`, options);
  }

  /**
   * One page of the contracts a handle's wallets deployed, newest first
   * (`GET /api/v1/profiles/{handle}/contracts`). Pass `meta.nextCursor` back as
   * `cursor` for the next page; `meta.truncated` says the list may be partial.
   */
  async listContracts(
    handle: Handle,
    options: PageOptions = {},
  ): Promise<Page<V1Schemas['ProfileContract'], V1Meta<'getProfileContracts'>>> {
    return this.page(`/profiles/${encodeURIComponent(handle)}/contracts`, options);
  }

  /**
   * The contract when one of the handle's wallets deployed it
   * (`GET /api/v1/profiles/{handle}/contracts/{address}`), else null: the same
   * rule as the contract page. A contract another handle deployed and one that
   * does not exist are both null.
   */
  async getContract(
    handle: Handle,
    address: string,
    options?: RequestOptions,
  ): Promise<V1Data<'getProfileContract'> | null> {
    return this.dataOrNull(
      `/profiles/${encodeURIComponent(handle)}/contracts/${encodeURIComponent(address)}`,
      options,
    );
  }

  /**
   * Whether a handle deployed a contract: the grant-portal call. `attribution`
   * says how it was established (the indexer, or a deployer check over Horizon)
   * and which of the handle's wallets deployed it. A lookup the deployment
   * could not make still throws (`UnavailableError`), so "could not check" is
   * never reported as "not verified".
   */
  async verifyDeployment(
    handle: Handle,
    address: string,
    options?: RequestOptions,
  ): Promise<{ verified: boolean; attribution?: V1Data<'getProfileContract'>['attribution'] }> {
    const contract = await this.getContract(handle, address, options);
    return contract ? { verified: true, attribution: contract.attribution } : { verified: false };
  }

  /**
   * As `dataOrNull`, but only the API's own `not_found` is the answer `null`. A
   * deployment that does not serve the route sends a 404 page with no code; that
   * throws, because it says nothing about what was asked.
   */
  private async answerOrNull<T>(path: string, options?: RequestOptions): Promise<T | null> {
    try {
      return (await this.request<T>(path, options)).data;
    } catch (err) {
      if (err instanceof NotFoundError && err.code === 'not_found') return null;
      throw err;
    }
  }

  /**
   * Who deployed a contract, the handle behind that wallet, and what is known
   * about the code it runs now (`GET /api/v1/contracts/{address}/provenance`);
   * null when no such contract exists. "Could not check" throws
   * (`UnavailableError`), and so does a deployment that does not serve this
   * route yet (`NotFoundError` with no `code`).
   */
  async getProvenance(
    address: string,
    options: RequestOptions & { network?: string } = {},
  ): Promise<Provenance | null> {
    const { network, ...rest } = options;
    return this.answerOrNull(`/contracts/${encodeURIComponent(address)}/provenance`, {
      ...rest,
      query: { ...rest.query, network },
    });
  }

  /**
   * Who verified the code behind a WASM hash (`GET /api/v1/verify/{wasmHash}`).
   * Never null: a hash nobody attested is `status: 'unverified'` with the
   * reasons. Only `signed` items count toward `status`. When the on-chain
   * source could not be read this throws `UnavailableError`, so "could not
   * check" is never reported as "unverified".
   */
  async getVerification(wasmHash: string, options?: RequestOptions): Promise<Verification> {
    return (await this.request<Verification>(`/verify/${encodeURIComponent(wasmHash)}`, options)).data;
  }

  /**
   * The facts about up to 20 contracts a handle claims (`GET /api/v1/evidence`):
   * whether it deployed them, how their code was verified, and 30-day activity.
   * Null when the handle is not bound. More than 20 contracts reject with a
   * `ValidationError` before any request.
   */
  async getEvidence(
    handle: Handle,
    contracts: readonly string[],
    options: RequestOptions = {},
  ): Promise<Evidence | null> {
    if (contracts.length > MAX_EVIDENCE_CONTRACTS) {
      throw new ValidationError(
        `getEvidence takes at most ${MAX_EVIDENCE_CONTRACTS} contracts, got ${contracts.length}`,
        { parameter: 'contracts' },
      );
    }
    return this.answerOrNull('/evidence', {
      ...options,
      query: { ...options.query, handle, contracts: contracts.join(',') },
    });
  }

  /** A deployed contract's embedded interface (`GET /api/v1/contracts/{address}/spec`); null when there is none. */
  async getContractSpec(address: string, options?: RequestOptions): Promise<V1Data<'getContractSpec'> | null> {
    return this.dataOrNull(`/contracts/${encodeURIComponent(address)}/spec`, options);
  }

  /** The interface of a WASM by its SHA-256 (`GET /api/v1/specs/{wasmHash}`); null when unknown. */
  async getSpecByHash(wasmHash: string, options?: RequestOptions): Promise<V1Data<'getSpecByHash'> | null> {
    return this.dataOrNull(`/specs/${encodeURIComponent(wasmHash)}`, options);
  }

  /**
   * One page of a handle's operations, newest first
   * (`GET /api/v1/profiles/{handle}/operations`).
   */
  async listOperations(
    handle: Handle,
    options: PageOptions = {},
  ): Promise<Page<V1Schemas['Operation'], V1Meta<'getProfileOperations'>>> {
    return this.page(`/profiles/${encodeURIComponent(handle)}/operations`, options);
  }

  /**
   * One page of everything a verifier has signed, newest first
   * (`GET /api/v1/verifiers/{handle}/attestations`). Verdicts it replaced or
   * withdrew are included, marked by `supersededAt` and `revokedAt`.
   * `meta.verifier` says who it is and whether it is suspended. A handle that
   * is not a verifier rejects with `not_found`.
   */
  async listVerifierAttestations(
    handle: Handle,
    options: PageOptions = {},
  ): Promise<Page<V1Schemas['VerifierAttestation'], V1Meta<'getVerifierAttestations'>>> {
    return this.page(`/verifiers/${encodeURIComponent(handle)}/attestations`, options);
  }

  /**
   * The whole reverse lookup (`GET /api/v1/lookup/{address}`): the handle,
   * how the wallet was linked (`source`) and whether it is primary. `handle`
   * is null for a wallet linked to nothing.
   */
  async lookupAddress(address: string, options?: RequestOptions): Promise<V1Data<'lookupWallet'>> {
    return (await this.request<V1Data<'lookupWallet'>>(`/lookup/${encodeURIComponent(address)}`, options))
      .data;
  }

  /** The registry and index counts (`GET /api/v1/registry/stats`); a count is null when its layer was unreadable. */
  async getRegistryStats(options?: RequestOptions): Promise<V1Data<'getRegistryStats'>> {
    return (await this.request<V1Data<'getRegistryStats'>>('/registry/stats', options)).data;
  }

  /** The deployment's health (`GET /api/v1/health`). */
  async getHealth(options?: RequestOptions): Promise<V1Data<'getHealth'>> {
    return (await this.request<V1Data<'getHealth'>>('/health', options)).data;
  }

  /**
   * Every contract a handle deployed, following `nextCursor` page by page.
   * When the deployment's list is partial (capped, or no layer could
   * enumerate), the iteration ends early by design: `truncated` is then true
   * once it is done, and the iterator's final result is `{ truncated }`.
   */
  iterateContracts(
    handle: Handle,
    options: { pageSize?: number; signal?: AbortSignal } = {},
  ): PageIterator<V1Schemas['ProfileContract']> {
    return new PageIterator((cursor) =>
      this.listContracts(handle, { cursor, limit: options.pageSize, signal: options.signal }),
    );
  }

  /** Every operation of a handle, as `iterateContracts` does for contracts. */
  iterateOperations(
    handle: Handle,
    options: { pageSize?: number; signal?: AbortSignal } = {},
  ): PageIterator<V1Schemas['Operation']> {
    return new PageIterator((cursor) =>
      this.listOperations(handle, { cursor, limit: options.pageSize, signal: options.signal }),
    );
  }

  /** Everything a verifier has signed, as `iterateContracts` does for contracts. */
  iterateVerifierAttestations(
    handle: Handle,
    options: { pageSize?: number; signal?: AbortSignal } = {},
  ): PageIterator<V1Schemas['VerifierAttestation']> {
    return new PageIterator((cursor) =>
      this.listVerifierAttestations(handle, {
        cursor,
        limit: options.pageSize,
        signal: options.signal,
      }),
    );
  }

  /**
   * One page of invocations of a contract deployed by a handle
   * (`GET /api/v1/profiles/{handle}/contracts/{address}/invocations`).
   * Pass `meta.nextCursor` back as `cursor` for the next page.
   */
  async listContractInvocations(
    handle: Handle,
    address: string,
    options: PageOptions & { mine?: boolean } = {},
  ): Promise<Page<V1Schemas['ContractInvocation'], V1Meta<'getContractInvocations'>>> {
    const res = await this.request<
      V1Schemas['ContractInvocation'][],
      V1Meta<'getContractInvocations'>
    >(
      `/profiles/${encodeURIComponent(handle)}/contracts/${encodeURIComponent(address)}/invocations`,
      {
        query: {
          limit: options.limit,
          cursor: options.cursor,
          mine: options.mine ? true : undefined,
        },
      },
    );
    return { data: res.data, meta: res.meta as V1Meta<'getContractInvocations'> };
  }

  /**
   * Every invocation of a contract deployed by a handle, following `nextCursor` page by page.
   */
  iterateContractInvocations(
    handle: Handle,
    address: string,
    options: { pageSize?: number; mine?: boolean } = {},
  ): PageIterator<V1Schemas['ContractInvocation']> {
    return new PageIterator((cursor) =>
      this.listContractInvocations(handle, address, {
        cursor,
        limit: options.pageSize,
        mine: options.mine,
      }),
    );
  }

  /**
   * WASM version history of a contract deployed by a handle
   * (`GET /api/v1/profiles/{handle}/contracts/{address}/versions`).
   * Null when the contract is not attributed to the handle.
   */
  async getContractVersions(
    handle: Handle,
    address: string,
  ): Promise<{ data: V1Schemas['ContractWasmVersion'][]; meta: V1Meta<'getContractVersions'> } | null> {
    try {
      const res = await this.request<
        V1Schemas['ContractWasmVersion'][],
        V1Meta<'getContractVersions'>
      >(
        `/profiles/${encodeURIComponent(handle)}/contracts/${encodeURIComponent(address)}/versions`,
      );
      return { data: res.data, meta: res.meta as V1Meta<'getContractVersions'> };
    } catch (err) {
      if (err instanceof NotFoundError) return null;
      throw err;
    }
  }

  private async page<T, M>(path: string, options: PageOptions): Promise<Page<T, M>> {
    const res = await this.request<T[], M>(path, {
      query: { limit: options.limit, cursor: options.cursor },
      signal: options.signal,
    });
    return { data: res.data, meta: res.meta as M };
  }
}

export interface PageOptions {
  /** Page size; the server's default (25) and maximum (100) apply. */
  limit?: number;
  /** `meta.nextCursor` from the previous page. */
  cursor?: string | null;
  /** Optional caller `AbortSignal` to cancel the request. */
  signal?: AbortSignal;
}

/** One page of a list endpoint. */
export interface Page<T, M> {
  data: T[];
  meta: M;
}

/** What an iteration ends with. */
export interface IterationEnd {
  /** True when the deployment's list was partial, so the iteration stopped early. */
  truncated: boolean;
}

interface PageMetaLike {
  nextCursor?: string | null;
  truncated?: boolean;
}

/**
 * An `AsyncIterable` over a cursor-paginated list. `for await` yields every
 * item; `truncated` is null until the iteration is done, then whether the
 * list was partial.
 */
export class PageIterator<T> implements AsyncIterableIterator<T> {
  /** Null until the iteration is done; then whether the list was partial. */
  truncated: boolean | null = null;
  private readonly items: AsyncGenerator<T, IterationEnd>;

  constructor(fetchPage: (cursor: string | null) => Promise<Page<T, PageMetaLike>>) {
    this.items = this.walk(fetchPage);
  }

  private async *walk(
    fetchPage: (cursor: string | null) => Promise<Page<T, PageMetaLike>>,
  ): AsyncGenerator<T, IterationEnd> {
    let cursor: string | null = null;
    let truncated = false;
    do {
      const page = await fetchPage(cursor);
      yield* page.data;
      truncated = truncated || Boolean(page.meta.truncated);
      cursor = page.meta.nextCursor ?? null;
    } while (cursor);
    this.truncated = truncated;
    return { truncated };
  }

  next(): Promise<IteratorResult<T, IterationEnd>> {
    return this.items.next();
  }

  return(): Promise<IteratorResult<T, IterationEnd>> {
    return this.items.return({ truncated: this.truncated ?? false });
  }

  [Symbol.asyncIterator](): this {
    return this;
  }
}
