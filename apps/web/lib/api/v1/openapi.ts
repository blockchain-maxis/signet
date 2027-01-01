import specJsonSchema from '../../../../../packages/spec/schema/spec-json.v1.schema.json' with { type: 'json' };

/**
 * OpenAPI 3.1.0 specification and JSON Schema components for API v1.
 *
 * All schemas are pure TypeScript JSON Schema (Draft 2020-12) objects
 * to serve as the single source of truth for the OpenAPI document and
 * response validation in tests.
 */

export interface OpenApiSchema {
  type?: string | string[];
  $ref?: string;
  required?: string[];
  properties?: Record<string, OpenApiSchema>;
  items?: OpenApiSchema;
  enum?: unknown[];
  pattern?: string;
  format?: string;
  minimum?: number;
  maximum?: number;
  description?: string;
  additionalProperties?: boolean | OpenApiSchema;
  [key: string]: unknown;
}

export interface OpenApiResponse {
  description: string;
  headers?: Record<string, unknown>;
  content?: {
    'application/json'?: {
      schema: OpenApiSchema;
    };
    [mimeType: string]: unknown;
  };
}

export interface OpenApiOperation {
  operationId: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: Array<{
    name: string;
    in: 'query' | 'header' | 'path' | 'cookie';
    description?: string;
    required?: boolean;
    schema: OpenApiSchema;
  }>;
  responses: Record<string, OpenApiResponse>;
}

export interface OpenApiPathItem {
  summary?: string;
  description?: string;
  get?: OpenApiOperation;
  post?: OpenApiOperation;
  put?: OpenApiOperation;
  delete?: OpenApiOperation;
  options?: OpenApiOperation;
  head?: OpenApiOperation;
  patch?: OpenApiOperation;
  [key: string]: unknown;
}

export interface OpenApiDocument {
  openapi: string;
  info: {
    title: string;
    version: string;
    description: string;
    license?: {
      name: string;
      url?: string;
    };
  };
  servers: Array<{
    url: string;
    description?: string;
  }>;
  paths: Record<string, OpenApiPathItem>;
  security?: Array<Record<string, string[]>>;
  components: {
    schemas: Record<string, OpenApiSchema>;
  };
}

/** Bundle the canonical schema without copying its fields or requiring clients
 * to fetch an external schema URL. Rebase its local definition references to
 * the component location; the Draft 7 constructs used here also work in 2020-12.
 */
function specJsonComponent(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(specJsonComponent);
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(
    Object.entries(node).flatMap(([key, value]) => {
      if (key === '$id' || key === '$schema') return [];
      if (key === '$ref' && typeof value === 'string' && value.startsWith('#/')) {
        return [[key, `#/components/schemas/SpecJson${value.slice(1)}`]];
      }
      return [[key, specJsonComponent(value)]];
    }),
  );
}

/**
 * Standard schemas conforming to JSON Schema 2020-12 / OpenAPI 3.1.
 */
export const schemas: Record<string, OpenApiSchema> = {
  SpecJson: specJsonComponent(specJsonSchema) as OpenApiSchema,
  Error: {
    type: 'object',
    required: ['code', 'message'],
    properties: {
      code: {
        type: 'string',
        enum: ['bad_request', 'not_found', 'rate_limited', 'unavailable', 'internal'],
        description: 'Standardized Signet API error code.',
      },
      message: {
        type: 'string',
        description: 'Human-readable explanation of the error.',
      },
      details: {
        type: 'object',
        description: 'Optional structured context for the error.',
        additionalProperties: true,
      },
    },
    additionalProperties: false,
  },

  ErrorEnvelope: {
    type: 'object',
    required: ['error'],
    properties: {
      error: {
        $ref: '#/components/schemas/Error',
      },
    },
    additionalProperties: false,
  },

  PageMeta: {
    type: 'object',
    required: ['network', 'source', 'nextCursor', 'truncated', 'cap'],
    properties: {
      network: {
        type: 'string',
        description: "Network context ('testnet' or 'mainnet').",
      },
      source: {
        type: 'string',
        description: "Data layer that answered the query ('database', 'horizon', 'chain', etc.).",
      },
      nextCursor: {
        type: ['string', 'null'],
        description: 'Opaque cursor for fetching the next page, or null if on the last page.',
      },
      truncated: {
        type: 'boolean',
        description: 'True when a query cap bounded the results.',
      },
      cap: {
        type: ['integer', 'null'],
        description: 'The cap limit that caused truncation, or null if unconstrained.',
      },
      total: {
        type: ['integer', 'null'],
        description: 'Exact total count if known, or null.',
      },
    },
    additionalProperties: false,
  },

  Wallet: {
    type: 'object',
    required: ['address', 'primary', 'source', 'attestedAt'],
    properties: {
      address: {
        type: 'string',
        pattern: '^[GC][A-Z2-7]{55}$',
        description: 'Stellar account public key (G...) or contract ID (C...).',
      },
      primary: {
        type: 'boolean',
        description: 'Whether this is the primary wallet for the handle.',
      },
      source: {
        type: 'string',
        description: "Provenance of the wallet link (e.g. 'curated', 'cli_link', 'none').",
      },
      attestedAt: {
        type: ['string', 'null'],
        format: 'date-time',
        description: 'ISO-8601 UTC timestamp when the link was verified, or null.',
      },
      indexingPending: {
        type: 'boolean',
        description: 'True when the indexer has not yet finished scanning the wallet.',
      },
    },
    additionalProperties: false,
  },
  HandleWallet: {
    type: 'object',
    required: ['address', 'isPrimary', 'source', 'linkedAt', 'indexingPending', 'network'],
    properties: {
      address: {
        type: 'string',
        pattern: '^[GC][A-Z2-7]{55}$',
        description: 'Stellar account public key (G...) or contract ID (C...).',
      },
      isPrimary: {
        type: 'boolean',
        description: 'Whether this is the primary wallet for the handle.',
      },
      source: {
        type: 'string',
        description: "Provenance of the wallet link ('onchain', 'cli', 'curated', or 'unknown').",
      },
      linkedAt: {
        type: ['string', 'null'],
        format: 'date-time',
        description: 'ISO-8601 UTC timestamp when the link was attested, or null.',
      },
      indexingPending: {
        type: 'boolean',
        description: 'True when the indexer has not yet finished scanning the wallet.',
      },
      network: {
        type: 'string',
        description: 'Network context.',
      },
    },
    additionalProperties: false,
  },

  Contract: {
    type: 'object',
    required: ['address', 'network', 'handle'],
    properties: {
      address: {
        type: 'string',
        pattern: '^C[A-Z2-7]{55}$',
        description: 'Soroban contract ID (C...).',
      },
      network: {
        type: 'string',
        enum: ['testnet', 'mainnet'],
        description: 'Network the contract is deployed on.',
      },
      handle: {
        type: ['string', 'null'],
        description: 'Handle the contract is bound or attributed to.',
      },
      wasmHash: {
        type: ['string', 'null'],
        pattern: '^[a-f0-9]{64}$',
        description: 'Hex-encoded SHA-256 hash of the contract bytecode.',
      },
      name: {
        type: ['string', 'null'],
        description: 'Contract interface name or title.',
      },
      deployedAt: {
        type: ['string', 'null'],
        format: 'date-time',
        description: 'ISO-8601 UTC timestamp of deployment.',
      },
      deployer: {
        type: ['string', 'null'],
        pattern: '^[GC][A-Z2-7]{55}$',
        description: 'Stellar address of the deployer.',
      },
      attribution: {
        type: ['object', 'null'],
        properties: {
          method: {
            type: 'string',
            enum: ['indexer', 'deployer-check'],
          },
          wallet: {
            type: 'string',
          },
        },
        required: ['method', 'wallet'],
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },

  ContractInvocation: {
    type: 'object',
    required: ['txHash', 'ledger', 'createdAt', 'sourceAccount', 'function', 'successful'],
    properties: {
      txHash: {
        type: 'string',
        pattern: '^[a-f0-9]{64}$',
        description: 'Hex-encoded transaction hash.',
      },
      ledger: {
        type: 'integer',
        minimum: 1,
        description: 'Ledger sequence number.',
      },
      createdAt: {
        type: 'string',
        format: 'date-time',
        description: 'ISO-8601 UTC timestamp of the invocation.',
      },
      sourceAccount: {
        type: 'string',
        pattern: '^G[A-Z2-7]{55}$',
        description: 'Stellar address that invoked the contract.',
      },
      function: {
        type: ['string', 'null'],
        description: 'Contract function invoked, or null if invoked as a sub-call.',
      },
      successful: {
        type: 'boolean',
        description: 'Whether the invocation succeeded.',
      },
    },
    additionalProperties: false,
  },

  ContractWasmVersion: {
    type: 'object',
    required: ['wasmHash', 'observedAt', 'observedLedger'],
    properties: {
      wasmHash: {
        type: 'string',
        pattern: '^[a-f0-9]{64}$',
        description: 'Hex-encoded SHA-256 hash of the contract WASM bytecode.',
      },
      observedAt: {
        type: 'string',
        format: 'date-time',
        description: 'ISO-8601 UTC timestamp when the indexer observed this WASM hash.',
      },
      observedLedger: {
        type: 'integer',
        minimum: 1,
        description: 'Ledger sequence number when the indexer observed this WASM hash.',
      },
    },
    additionalProperties: false,
  },

  ProfileContract: {
    type: 'object',
    required: [
      'address',
      'deployer',
      'deployedAt',
      'deployTxHash',
      'network',
      'wasmHash',
      'contractType',
    ],
    properties: {
      address: {
        type: 'string',
        pattern: '^C[A-Z2-7]{55}$',
        description: 'Soroban contract ID (C...).',
      },
      deployer: {
        type: 'string',
        pattern: '^[GC][A-Z2-7]{55}$',
        description: "The handle's wallet that deployed it.",
      },
      deployedAt: { type: 'string', format: 'date-time', description: 'ISO-8601 UTC deploy time.' },
      deployTxHash: { type: 'string', description: 'Hash of the deploying transaction.' },
      network: { type: 'string', enum: ['testnet', 'mainnet', 'futurenet', 'local'] },
      wasmHash: {
        type: ['string', 'null'],
        pattern: '^[a-f0-9]{64}$',
        description: 'Indexed SHA-256 of the executable; null without the indexer.',
      },
      contractType: {
        type: ['string', 'null'],
        enum: ['wasm', 'stellar_asset', null],
        description: 'Executable type, once the indexer has checked it; null otherwise.',
      },
    },
    additionalProperties: false,
  },

  Operation: {
    type: 'object',
    required: ['id', 'type', 'createdAt', 'txHash', 'successful'],
    properties: {
      id: {
        type: 'string',
        description: 'Unique identifier for the operation.',
      },
      type: {
        type: 'string',
        description: "Operation type (e.g. 'invoke_host_function', 'payment').",
      },
      function: {
        type: ['string', 'null'],
        description: 'Contract function name if an invocation, otherwise null.',
      },
      contract: {
        type: ['string', 'null'],
        pattern: '^C[A-Z2-7]{55}$',
        description: 'Contract address if an invocation, otherwise null.',
      },
      sourceAccount: {
        type: 'string',
        pattern: '^[GC][A-Z2-7]{55}$',
        description: 'Account that initiated or authorized the transaction.',
      },
      createdAt: {
        type: 'string',
        format: 'date-time',
        description: 'ISO-8601 UTC timestamp.',
      },
      txHash: {
        type: 'string',
        description: 'Hex transaction hash.',
      },
      successful: {
        type: 'boolean',
        description: 'Whether the transaction succeeded on-chain.',
      },
    },
    additionalProperties: false,
  },

  Profile: {
    type: 'object',
    required: ['handle', 'primaryWallet', 'network', 'archived', 'counts', 'countsAreLowerBounds'],
    properties: {
      handle: {
        type: 'string',
        pattern: '^[a-z0-9_-]{1,64}$',
        description: 'Unique handle registered on Signet.',
      },
      displayName: {
        type: ['string', 'null'],
        description: 'Display name of the handle owner.',
      },
      bio: {
        type: ['string', 'null'],
        description: 'Public bio or description.',
      },
      avatarUrl: {
        type: ['string', 'null'],
        description: 'Avatar image URL.',
      },
      primaryWallet: {
        type: ['string', 'null'],
        pattern: '^[GC][A-Z2-7]{55}$',
        description:
          'Primary Stellar address bound to this handle, or null when the handle exists but no primary wallet is readable (e.g. an archived registry entry).',
      },
      wallets: {
        type: 'array',
        items: {
          $ref: '#/components/schemas/Wallet',
        },
        description: 'List of associated wallets.',
      },
      joinedAt: {
        type: ['string', 'null'],
        format: 'date-time',
        description: 'ISO-8601 UTC timestamp when the handle was registered.',
      },
      network: {
        type: 'string',
        enum: ['testnet', 'mainnet', 'futurenet', 'local'],
        description: 'Network context.',
      },
      archived: {
        type: 'boolean',
        description: 'Whether the profile is archived.',
      },
      counts: {
        type: 'object',
        required: ['contracts', 'wallets', 'invocations'],
        properties: {
          contracts: { type: 'integer', minimum: 0 },
          wallets: { type: 'integer', minimum: 0 },
          invocations: { type: 'integer', minimum: 0 },
        },
        additionalProperties: false,
      },
      countsAreLowerBounds: {
        type: 'boolean',
        description: 'True if counts are bounded by retention or indexing caps.',
      },
    },
    additionalProperties: false,
  },

  ProfileListItem: {
    type: 'object',
    required: ['handle', 'primaryWallet', 'joinedAt'],
    properties: {
      handle: {
        type: 'string',
        pattern: '^[a-z0-9_-]{1,32}$',
        description: 'A handle this deployment can serve.',
      },
      primaryWallet: {
        type: ['string', 'null'],
        pattern: '^[GC][A-Z2-7]{55}$',
        description:
          'The Stellar address the handle is bound to; null when the profile has wallets but none is the primary.',
      },
      joinedAt: {
        type: ['string', 'null'],
        format: 'date-time',
        description:
          'ISO-8601 UTC time the profile was first seen; null when the list came from the chain, which does not know.',
      },
    },
    additionalProperties: false,
  },

  VerifierAttestation: {
    type: 'object',
    description:
      'One verdict a verifier signed. It is current while supersededAt and revokedAt are null.',
    required: [
      'wasmHash',
      'method',
      'result',
      'reason',
      'sourceUri',
      'sourceSha256',
      'buildImage',
      'ledger',
      'tx',
      'createdAt',
      'supersededAt',
      'revokedAt',
      'revokeTx',
    ],
    properties: {
      wasmHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      method: {
        type: 'string',
        enum: ['Sep58Rebuild', 'Sep55Attestation', 'OutOfBand', 'UpgradeCheck'],
      },
      result: {
        type: 'string',
        enum: ['Verified', 'Mismatch', 'Unreproducible', 'Error', 'Passed', 'Failed'],
      },
      reason: {
        type: ['object', 'null'],
        description: 'Why the verdict is not Verified or Passed, otherwise null.',
        required: ['code', 'slug', 'text'],
        properties: {
          code: { type: 'integer' },
          slug: { type: 'string' },
          text: { type: 'string' },
        },
        additionalProperties: false,
      },
      sourceUri: { type: 'string' },
      sourceSha256: { type: ['string', 'null'] },
      buildImage: { type: ['string', 'null'] },
      ledger: { type: 'integer' },
      tx: {
        type: ['string', 'null'],
        description:
          'The transaction that carries the signature. Null for a record read back from contract state.',
      },
      createdAt: { type: 'string', format: 'date-time', description: 'When it was signed.' },
      supersededAt: {
        type: ['string', 'null'],
        format: 'date-time',
        description: 'When the verifier signed a newer verdict for the same code and method.',
      },
      revokedAt: {
        type: ['string', 'null'],
        format: 'date-time',
        description: 'When the verifier withdrew it.',
      },
      revokeTx: { type: ['string', 'null'], description: 'The transaction that withdrew it.' },
    },
    additionalProperties: false,
  },

  SuccessEnvelope: {
    type: 'object',
    required: ['data'],
    properties: {
      data: {
        type: 'object',
        description: 'Response payload.',
      },
      meta: {
        type: 'object',
        description: 'Optional metadata describing pagination or source layer.',
        additionalProperties: true,
      },
    },
    additionalProperties: false,
  },
};

function specPath(byAddress: boolean): OpenApiPathItem {
  const name = byAddress ? 'address' : 'wasmHash';
  const errorResponse: OpenApiResponse = {
    description:
      'A standard v1 error. Missing contracts and embedded specs have distinct details.reason.',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } },
  };
  return {
    get: {
      operationId: byAddress ? 'getContractSpec' : 'getSpecByHash',
      summary: byAddress
        ? 'Embedded contract specification'
        : 'Embedded specification by WASM hash',
      description: byAddress
        ? 'Public chain data, without an attribution gate or registry fallback. The address mapping is short-lived: public, max-age=300, s-maxage=3600. Missing contracts return no_contract; a contract without an embedded interface returns no_embedded_spec.'
        : 'Read an immutable embedded specification directly by its hash. Public caching for one year with immutable; a missing code entry returns no_wasm.',
      tags: ['Specifications'],
      parameters: [
        {
          name,
          in: 'path',
          required: true,
          schema: { type: 'string', pattern: byAddress ? '^C[A-Z2-7]{55}$' : '^[0-9a-fA-F]{64}$' },
        },
        { name: 'If-None-Match', in: 'header', schema: { type: 'string' } },
      ],
      responses: {
        '200': {
          description: 'The embedded specification. ETag is the quoted WASM hash.',
          headers: {
            ETag: { schema: { type: 'string' } },
            'Cache-Control': { schema: { type: 'string' } },
          },
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                additionalProperties: false,
                properties: {
                  data: {
                    type: 'object',
                    additionalProperties: false,
                    required: [
                      ...(byAddress ? ['address'] : []),
                      'network',
                      'wasmHash',
                      'spec',
                      'specSource',
                    ],
                    properties: {
                      ...(byAddress
                        ? { address: { type: 'string', pattern: '^C[A-Z2-7]{55}$' } }
                        : {}),
                      network: { type: 'string' },
                      wasmHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
                      spec: { $ref: '#/components/schemas/SpecJson' },
                      specSource: { type: 'string', const: 'embedded' },
                    },
                  },
                },
              },
            },
          },
        },
        '304': {
          description: 'If-None-Match matched. Empty body; ETag and Cache-Control retained.',
          headers: {
            ETag: { schema: { type: 'string' } },
            'Cache-Control': { schema: { type: 'string' } },
          },
        },
        '400': errorResponse,
        '404': errorResponse,
        '429': errorResponse,
        '500': errorResponse,
        '503': errorResponse,
      },
    },
  };
}

/**
 * Modular paths registry. Each endpoint issue (#627 to #646) registers or adds its path.
 */
export const paths: Record<string, OpenApiPathItem> = {
  '/contracts/{address}/spec': specPath(true),
  '/evidence': {
    get: {
      operationId: 'getEvidence',
      summary: 'Evidence for a grant applicant handle and claimed contracts',
      description:
        'Objective facts per claimed contract (deployer attribution, verification summary, 30-day activity, and closed-set flags) with no score, rank, or pass/fail judgement. Served no-store.',
      tags: ['Verification'],
      parameters: [
        {
          name: 'handle',
          in: 'query',
          required: true,
          schema: { type: 'string', pattern: '^[a-z0-9_-]{1,32}$' },
        },
        {
          name: 'contracts',
          in: 'query',
          required: true,
          description: 'Comma-separated list of 1 to 20 C… Soroban contract IDs.',
          schema: { type: 'string' },
        },
      ],
      responses: {
        '200': {
          description: 'Evidence facts for each requested contract.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                additionalProperties: false,
                properties: {
                  data: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['handle', 'network', 'generatedAt', 'wallets', 'contracts'],
                    properties: {
                      handle: { type: 'string' },
                      network: { type: 'string' },
                      generatedAt: { type: 'string', format: 'date-time' },
                      wallets: {
                        type: 'array',
                        items: {
                          type: 'object',
                          required: ['address', 'source'],
                          properties: {
                            address: { type: 'string' },
                            source: { type: 'string' },
                          },
                        },
                      },
                      contracts: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            address: { type: 'string', pattern: '^C[A-Z2-7]{55}$' },
                            deployedByApplicant: {
                              type: 'string',
                              enum: ['yes', 'no', 'unknown'],
                            },
                            attribution: {
                              type: ['object', 'null'],
                              required: ['wallet', 'method'],
                              properties: {
                                wallet: { type: 'string' },
                                method: { type: 'string' },
                              },
                            },
                            deployer: {
                              type: ['object', 'null'],
                              required: ['address', 'factoryCreated'],
                              properties: {
                                address: { type: ['string', 'null'] },
                                factoryCreated: { type: 'boolean' },
                              },
                            },
                            verification: {
                              type: ['object', 'null'],
                              required: ['status'],
                              properties: {
                                status: {
                                  type: 'string',
                                  enum: ['verified', 'mismatched', 'unverified'],
                                },
                                signedCount: { type: 'integer', minimum: 0 },
                              },
                            },
                            activity: {
                              type: 'object',
                              required: [
                                'invocations30d',
                                'distinctCallers30d',
                                'lastActivity',
                                'countedSince',
                                'totalIsFloor',
                                'source',
                              ],
                              properties: {
                                invocations30d: { type: ['integer', 'null'], minimum: 0 },
                                distinctCallers30d: { type: ['integer', 'null'], minimum: 0 },
                                lastActivity: { type: ['string', 'null'], format: 'date-time' },
                                countedSince: { type: ['string', 'null'], format: 'date-time' },
                                totalIsFloor: { type: 'boolean' },
                                source: { type: 'string', enum: ['db', 'none'] },
                                callers: {
                                  type: 'object',
                                  description:
                                    '30-day caller breakdown split between applicant wallets and other source accounts (#1188). Objective counts only.',
                                  required: [
                                    'applicantWallets',
                                    'others',
                                    'othersFundedByApplicant',
                                  ],
                                  properties: {
                                    applicantWallets: {
                                      type: 'object',
                                      description:
                                        'Invocations and distinct accounts over the last 30 days whose source account is bound to the applicant handle.',
                                      required: ['invocations', 'accounts'],
                                      properties: {
                                        invocations: { type: 'integer', minimum: 0 },
                                        accounts: { type: 'integer', minimum: 0 },
                                      },
                                    },
                                    others: {
                                      type: 'object',
                                      description:
                                        'Invocations and distinct accounts over the last 30 days from source accounts not bound to the applicant handle.',
                                      required: ['invocations', 'accounts'],
                                      properties: {
                                        invocations: { type: 'integer', minimum: 0 },
                                        accounts: { type: 'integer', minimum: 0 },
                                      },
                                    },
                                    othersFundedByApplicant: {
                                      type: ['integer', 'null'],
                                      minimum: 0,
                                      description:
                                        'Count among the top 25 other callers that were created by a create_account operation from one of the applicant wallets; null when unchecked or on Horizon failure.',
                                    },
                                  },
                                },
                              },
                            },
                            flags: {
                              type: 'array',
                              items: { type: 'string' },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        '400': {
          description: 'Invalid handle or contract ID list (or more than 20 contracts).',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '404': {
          description: 'Handle is not bound.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '503': {
          description: 'Handle lookup is unavailable.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
      },
    },
  },
  '/specs/{wasmHash}': specPath(false),
  '/verify/{wasmHash}': {
    get: {
      operationId: 'getVerification',
      summary: 'Who verified the code behind a WASM hash',
      description:
        "Signed verification records and upgrade checks for one WASM hash. Only signed records decide status, and a signed Mismatch wins over Verified. With no verification source configured the answer is unverified with the reason registry_not_configured. When an on-chain source cannot be read, a 503, never an 'unverified' that reads as checked. Not cached.",
      tags: ['Verification'],
      parameters: [
        {
          name: 'wasmHash',
          in: 'path',
          required: true,
          schema: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
        },
      ],
      responses: {
        '200': {
          description: 'The signed records and the status they add up to.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                additionalProperties: false,
                properties: {
                  data: {
                    type: 'object',
                    additionalProperties: false,
                    required: [
                      'wasmHash',
                      'schemaVersion',
                      'updatedAt',
                      'registry',
                      'status',
                      'attestations',
                      'upgradeChecks',
                      'queriedVerifiers',
                      'failedVerifiers',
                      'unverifiedReasons',
                    ],
                    properties: {
                      wasmHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
                      schemaVersion: { type: 'string', const: '1.0' },
                      updatedAt: { type: ['string', 'null'] },
                      registry: {
                        type: ['object', 'null'],
                        required: ['contractId', 'network'],
                        properties: {
                          contractId: { type: 'string' },
                          network: { type: 'string' },
                        },
                      },
                      status: { type: 'string', enum: ['verified', 'mismatched', 'unverified'] },
                      attestations: { type: 'array', items: { type: 'object' } },
                      upgradeChecks: { type: 'array', items: { type: 'object' } },
                      queriedVerifiers: { type: 'array', items: { type: 'object' } },
                      failedVerifiers: { type: 'array', items: { type: 'object' } },
                      unverifiedReasons: { type: 'array', items: { type: 'string' } },
                    },
                  },
                },
              },
            },
          },
        },
        '400': {
          description: 'Not a 64-character hexadecimal WASM hash.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '503': {
          description: 'The on-chain verification source could not be read.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
      },
    },
  },
  '/verifiers/{handle}/attestations': {
    get: {
      operationId: 'getVerifierAttestations',
      summary: 'Everything a verifier has signed',
      description:
        "A verifier's whole record on the attestation registry, newest first: one row per signed verdict, including the ones it replaced (supersededAt) or withdrew (revokedAt), and those of a suspended verifier. meta.verifier is read live from the registry and cached for 5 minutes. A handle that is not a registered verifier is a 404 with details.reason not_a_verifier. Without a database, or when a registry cannot be read, a 503, never an empty list.",
      tags: ['Verification'],
      parameters: [
        {
          name: 'handle',
          in: 'path',
          required: true,
          description: "The verifier's handle (case-insensitive).",
          schema: { type: 'string', pattern: '^[a-z0-9_-]{1,32}$' },
        },
        {
          name: 'cursor',
          in: 'query',
          required: false,
          description: 'Opaque pagination cursor from meta.nextCursor.',
          schema: { type: 'string' },
        },
        {
          name: 'limit',
          in: 'query',
          required: false,
          description: 'Number of attestations to return (default 25, max 100).',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        },
      ],
      responses: {
        '200': {
          description: 'One page of signed verdicts.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data', 'meta'],
                properties: {
                  data: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/VerifierAttestation' },
                  },
                  meta: {
                    type: 'object',
                    required: ['nextCursor', 'verifier'],
                    properties: {
                      nextCursor: {
                        type: ['string', 'null'],
                        description: 'Opaque cursor for the next page, or null.',
                      },
                      verifier: {
                        type: 'object',
                        required: ['address', 'handle', 'registeredLedger', 'suspended'],
                        properties: {
                          address: { type: 'string', pattern: '^[GC][A-Z2-7]{55}$' },
                          handle: { type: 'string' },
                          registeredLedger: { type: 'integer' },
                          suspended: {
                            type: 'boolean',
                            description: "Whether the registry's admin has suspended it.",
                          },
                        },
                        additionalProperties: false,
                      },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description: 'Invalid handle or pagination parameters.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '404': {
          description: 'Not a registered verifier.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '503': {
          description: 'No database or registry on this deployment, or one could not be read.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
      },
    },
  },
  '/badge/{handle}.svg': {
    get: {
      operationId: 'getBadge',
      summary: 'Verified by Signet badge',
      description:
        "A self-contained SVG badge for a README or portfolio. verified: the handle is bound on this deployment's network, with how many contracts its wallets deployed (N+ when the count is a lower bound); with ?contract=, only when that contract's attribution check passes. not-verified: the handle is bound but did not deploy ?contract=. not-found: no such handle. unavailable: Signet could not check (grey). Always 200 image/svg+xml so an embed never breaks; the state is in X-Signet-Badge-State. A verified badge means the handle is bound in the registry; it does not vouch for contract quality.",
      tags: ['Badges'],
      parameters: [
        {
          name: 'handle',
          in: 'path',
          required: true,
          description: 'Handle (case-insensitive). An invalid handle renders not-found.',
          schema: { type: 'string' },
        },
        {
          name: 'style',
          in: 'query',
          required: false,
          description: 'flat (colour by state, the default) or plain (one colour family).',
          schema: { type: 'string', enum: ['flat', 'plain'], default: 'flat' },
        },
        {
          name: 'contract',
          in: 'query',
          required: false,
          description:
            'A C... contract ID: the badge shows it as deployed only when the handle deployed it.',
          schema: { type: 'string' },
        },
      ],
      responses: {
        '200': {
          description: 'The badge, in every state.',
          headers: {
            'X-Signet-Badge-State': {
              description: 'The state the badge shows.',
              schema: {
                type: 'string',
                enum: ['verified', 'not-verified', 'not-found', 'unavailable'],
              },
            },
            'Cache-Control': {
              description: 'public, max-age=300; no-store for unavailable.',
              schema: { type: 'string' },
            },
            ETag: { description: 'Weak validator of the SVG.', schema: { type: 'string' } },
          },
          content: { 'image/svg+xml': { schema: { type: 'string' } } },
        },
        '304': { description: 'Not modified (If-None-Match matched the ETag).' },
      },
    },
  },
  '/badge/contract/{address}.svg': {
    get: {
      operationId: 'getContractBadge',
      summary: 'Contract source badge',
      description:
        "A self-contained SVG badge that says how a contract's live code was checked, from signed attestations only. source-rebuilt: a signed SEP-58 rebuild matched. build-attested: a signed SEP-55 GitHub build attestation matched. source-submitted: source submitted separately was rebuilt and matched. mismatch: a signed check found the code does not match its source; it wins over every other result. unverified: no signed match or mismatch, no such contract, or not a contract ID. unavailable: Signet could not check (grey). Apart from mismatch, the strongest method wins, in the order listed. Unsigned reports never change the badge. Always 200 image/svg+xml so an embed never breaks; the state is in X-Signet-Badge-State. Matching source shows where the code came from, not that it is safe.",
      tags: ['Badges'],
      parameters: [
        {
          name: 'address',
          in: 'path',
          required: true,
          description: 'A C... contract ID. Anything else renders unverified and is never echoed.',
          schema: { type: 'string' },
        },
        {
          name: 'style',
          in: 'query',
          required: false,
          description: 'flat (colour by state, the default) or plain (one colour family).',
          schema: { type: 'string', enum: ['flat', 'plain'], default: 'flat' },
        },
        {
          name: 'network',
          in: 'query',
          required: false,
          description:
            "The network the contract is on. Defaults to this deployment's network, the only one it can read: any other value renders unavailable.",
          schema: { type: 'string' },
        },
      ],
      responses: {
        '200': {
          description: 'The badge, in every state.',
          headers: {
            'X-Signet-Badge-State': {
              description: 'The state the badge shows.',
              schema: {
                type: 'string',
                enum: [
                  'source-rebuilt',
                  'build-attested',
                  'source-submitted',
                  'mismatch',
                  'unverified',
                  'unavailable',
                ],
              },
            },
            'Cache-Control': {
              description: 'public, max-age=300; no-store for unavailable.',
              schema: { type: 'string' },
            },
            ETag: { description: 'Weak validator of the SVG.', schema: { type: 'string' } },
          },
          content: { 'image/svg+xml': { schema: { type: 'string' } } },
        },
        '304': { description: 'Not modified (If-None-Match matched the ETag).' },
      },
    },
  },
  '/health': {
    get: {
      operationId: 'getHealth',
      summary: 'Deployment health and identity',
      description:
        'The operator probe\'s stable v1 form: per-dependency checks (including whether CLI pairing can work on this deployment), plus which network and API version this deployment serves. A degraded dependency still answers 200 with status "degraded".',
      tags: ['Health'],
      responses: {
        '200': {
          description: 'The health report. 200 even when degraded.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                properties: {
                  data: {
                    type: 'object',
                    required: ['status', 'apiVersion', 'network', 'networkPassphrase', 'checks'],
                    properties: {
                      status: { type: 'string', enum: ['ok', 'degraded'] },
                      apiVersion: { type: 'string', const: '1' },
                      network: {
                        type: 'string',
                        description: 'The Stellar network this deployment is configured for.',
                      },
                      networkPassphrase: { type: 'string' },
                      checks: {
                        type: 'object',
                        required: ['db', 'registry', 'nonceStore', 'rateLimitStore', 'pairing'],
                        properties: {
                          db: { type: 'string', enum: ['up', 'down', 'skipped'] },
                          registry: { type: 'string', enum: ['up', 'down', 'skipped'] },
                          attestationRegistry: { type: 'string', enum: ['up', 'down', 'skipped'] },
                          nonceStore: { type: 'string', enum: ['up', 'down', 'memory'] },
                          rateLimitStore: { type: 'string', enum: ['up', 'down', 'memory'] },
                          pairing: { type: 'string', enum: ['up', 'down', 'skipped'] },
                        },
                        additionalProperties: false,
                      },
                      indexer: {
                        type: 'object',
                        description:
                          'Freshness of the background indexer loop. Skipped when the deployment runs without a database.',
                        required: ['status', 'lastTickAt', 'lagSeconds'],
                        properties: {
                          status: {
                            type: 'string',
                            enum: ['up', 'down', 'skipped'],
                            description: 'Verdict for the indexer loop.',
                          },
                          lastTickAt: {
                            type: ['string', 'null'],
                            description:
                              "ISO-8601 timestamp of the indexer's last completed tick, or null if never recorded.",
                          },
                          lagSeconds: {
                            type: ['integer', 'null'],
                            description:
                              "Seconds since the indexer's last completed tick, or null if never recorded.",
                          },
                        },
                        additionalProperties: false,
                      },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
      },
    },
  },
  '/registry/stats': {
    get: {
      operationId: 'getRegistryStats',
      summary: 'Public registry and indexer counts',
      description:
        'Public counts for dashboards and ecosystem reports. Any count the deployment cannot compute is null, never 0.',
      tags: ['Registry'],
      responses: {
        '200': {
          description: 'The registry statistics.',
          headers: {
            'Cache-Control': {
              schema: { type: 'string' },
              description: 'public, s-maxage=300',
            },
          },
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                properties: {
                  data: {
                    type: 'object',
                    required: [
                      'network',
                      'registryContract',
                      'boundHandles',
                      'indexedWallets',
                      'indexedContracts',
                    ],
                    properties: {
                      network: {
                        type: 'string',
                        description: 'The Stellar network this deployment is configured for.',
                      },
                      registryContract: {
                        type: 'string',
                        description: 'Configured Identity Registry contract address.',
                      },
                      boundHandles: {
                        type: ['integer', 'null'],
                        description:
                          'Total handles currently bound in the registry, or null if unreadable.',
                      },
                      indexedWallets: {
                        type: ['integer', 'null'],
                        description:
                          'Total wallets indexed in the database, or null if unavailable.',
                      },
                      indexedContracts: {
                        type: ['integer', 'null'],
                        description:
                          'Total contracts indexed in the database, or null if unavailable.',
                      },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
      },
    },
  },
  '/openapi.json': {
    get: {
      operationId: 'getOpenApiDocument',
      summary: 'OpenAPI 3.1 specification for API v1',
      description: 'Returns the complete OpenAPI 3.1 document for Signet API v1.',
      responses: {
        '200': {
          description: 'The OpenAPI 3.1 JSON document.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: true,
              },
            },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/ErrorEnvelope',
              },
            },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/ErrorEnvelope',
              },
            },
          },
        },
      },
    },
  },
  '/lookup/{address}': {
    get: {
      operationId: 'lookupWallet',
      summary: 'Which handle a wallet is attributed to',
      description:
        "The reverse of resolve. The deployment's Wallet record answers first, whatever the source (a wallet linked from the terminal or curated is found, not only the on-chain primary binding); without one, the Identity Registry's lookup. An address linked to nothing is a 200 with handle null, not a 404: the address is valid, it is just not linked. When neither layer could be asked, a 503, never a null that reads as 'not linked'.",
      tags: ['Registry'],
      parameters: [
        {
          name: 'address',
          in: 'path',
          required: true,
          description: 'Stellar account address (G...). A C... contract ID is a 400.',
          schema: { type: 'string', pattern: '^G[A-Z2-7]{55}$' },
        },
      ],
      responses: {
        '200': {
          description: 'The handle the wallet is attributed to, or null.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data', 'meta'],
                properties: {
                  data: {
                    type: 'object',
                    required: ['address', 'handle', 'source', 'isPrimary', 'network'],
                    properties: {
                      address: { type: 'string', pattern: '^G[A-Z2-7]{55}$' },
                      handle: {
                        type: ['string', 'null'],
                        description: 'The handle, lowercase; null when the wallet is not linked.',
                      },
                      source: {
                        type: ['string', 'null'],
                        description:
                          "How the wallet was linked: 'onchain', 'cli' or 'curated' (an open set); null when not linked.",
                      },
                      isPrimary: {
                        type: 'boolean',
                        description: "Whether it is the handle's primary (on-chain bound) wallet.",
                      },
                      network: { type: 'string', description: 'Network name.' },
                    },
                    additionalProperties: false,
                  },
                  meta: {
                    type: 'object',
                    required: ['source'],
                    properties: {
                      source: {
                        type: 'string',
                        enum: ['database', 'chain'],
                        description: 'Which layer answered.',
                      },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description:
            'Not a G... account address (a C... contract ID points to the contract endpoints).',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '503': {
          description: 'Neither the database nor the registry could be asked.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
      },
    },
  },
  '/resolve/{handle}': {
    get: {
      operationId: 'resolveHandle',
      summary: 'Resolve handle against Identity Registry',
      description:
        'Direct registry read with no database: which wallet does the Identity Registry say owns this handle? Returns 404 when unbound, 503 unavailable when unconfigured or simulation errors.',
      tags: ['Registry'],
      parameters: [
        {
          name: 'handle',
          in: 'path',
          required: true,
          description: 'Handle to resolve (case-insensitive).',
          schema: { type: 'string', pattern: '^[a-z0-9_-]{1,32}$' },
        },
      ],
      responses: {
        '200': {
          description: 'The bound wallet information.',
          headers: {
            'Cache-Control': {
              schema: { type: 'string' },
              description: 'public, s-maxage=30',
            },
          },
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                properties: {
                  data: {
                    type: 'object',
                    required: ['handle', 'wallet', 'network', 'registryContract'],
                    properties: {
                      handle: {
                        type: 'string',
                        description: 'Resolved handle in canonical lowercase.',
                      },
                      wallet: {
                        type: 'string',
                        description:
                          'Stellar address (G… or C…) bound to the handle, or empty if archived.',
                      },
                      network: {
                        type: 'string',
                        description: 'The Stellar network this deployment is configured for.',
                      },
                      registryContract: {
                        type: 'string',
                        description: 'Configured Identity Registry contract address.',
                      },
                      archived: {
                        type: 'boolean',
                        description: 'Whether the handle entry is currently archived on chain.',
                      },
                      restorePreamble: {
                        type: 'object',
                        description: 'Restore preamble details from RPC simulation when archived.',
                        additionalProperties: true,
                      },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description: 'Malformed handle.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '404': {
          description: 'Handle is not bound in the registry.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '503': {
          description: 'Registry unavailable or unconfigured.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
      },
    },
  },
  '/profiles': {
    get: {
      operationId: 'listProfiles',
      summary: 'The handle directory',
      description:
        'The handles this deployment can serve, in handle order, with a keyset cursor on the handle. Only a handle with a wallet bound to it is listed: a profile whose wallets were all released is left out. meta.source is database, or chain when there is no database and the registry event stream answered; that stream only reaches back as far as the RPC keeps events, so the list is then truncated and has no total. A deployment that can answer from neither returns an empty list with source none and truncated true, never a list that reads as "no handles".',
      tags: ['Profiles'],
      parameters: [
        {
          name: 'cursor',
          in: 'query',
          required: false,
          description: 'Opaque pagination cursor from meta.nextCursor.',
          schema: { type: 'string' },
        },
        {
          name: 'limit',
          in: 'query',
          required: false,
          description: 'Number of handles to return (default 25, max 100).',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        },
      ],
      responses: {
        '200': {
          description: 'A page of handles.',
          headers: {
            'Cache-Control': {
              schema: { type: 'string' },
              description:
                'public, max-age=30, stale-while-revalidate=60; no-store when a fallback layer, or none, answered.',
            },
          },
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data', 'meta'],
                properties: {
                  data: { type: 'array', items: { $ref: '#/components/schemas/ProfileListItem' } },
                  meta: {
                    type: 'object',
                    required: ['nextCursor', 'total', 'truncated', 'source'],
                    properties: {
                      nextCursor: { type: ['string', 'null'] },
                      total: {
                        type: ['integer', 'null'],
                        description: 'Handles in the whole list; null when it is partial.',
                      },
                      truncated: {
                        type: 'boolean',
                        description:
                          'True when the list may be incomplete (read from the chain, or no layer answered).',
                      },
                      source: { type: 'string', enum: ['database', 'chain', 'none'] },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description: 'Invalid cursor or limit.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
      },
    },
  },
  '/profiles/{handle}': {
    get: {
      operationId: 'getProfile',
      summary: 'Profile for a handle',
      description:
        'Whether the handle exists on this deployment, the wallet it is bound to, and aggregate activity counts. Operations are served by their own paginated endpoint; no reputation score is exposed. `countsAreLowerBounds` is true when a retention window or read cap bounded the counts.',
      tags: ['Profiles'],
      parameters: [
        {
          name: 'handle',
          in: 'path',
          required: true,
          description: 'Handle to look up (case-insensitive).',
          schema: { type: 'string', pattern: '^[a-z0-9_-]{1,32}$' },
        },
      ],
      responses: {
        '200': {
          description: 'The profile.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data', 'meta'],
                properties: {
                  data: { $ref: '#/components/schemas/Profile' },
                  meta: {
                    type: 'object',
                    required: ['network', 'source'],
                    properties: {
                      network: { type: 'string' },
                      source: {
                        type: 'string',
                        description: "Layer that answered ('database' or 'chain').",
                      },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description: 'Invalid handle.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '404': {
          description: 'No profile for this handle.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
      },
    },
  },
  '/profiles/{handle}/contracts': {
    get: {
      operationId: 'getProfileContracts',
      summary: 'Contracts a handle deployed',
      description:
        "The contracts any of the handle's wallets deployed on this deployment's network, newest first (address breaks a tie), with the same attribution as the profile page. Keyset-paginated: a page boundary never repeats or skips a contract. Without an indexer the deployment walks the bound wallet's Horizon history, capped; when neither is available it cannot enumerate contracts and says so with source 'none' and truncated true, never an empty answer that reads as 'no contracts'.",
      tags: ['Profiles'],
      parameters: [
        {
          name: 'handle',
          in: 'path',
          required: true,
          description: 'Handle to look up (case-insensitive).',
          schema: { type: 'string', pattern: '^[a-z0-9_-]{1,32}$' },
        },
        {
          name: 'cursor',
          in: 'query',
          required: false,
          description: 'Opaque pagination cursor from meta.nextCursor.',
          schema: { type: 'string' },
        },
        {
          name: 'limit',
          in: 'query',
          required: false,
          description: 'Number of contracts to return (default 25, max 100).',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        },
      ],
      responses: {
        '200': {
          description: 'A page of contracts.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data', 'meta'],
                properties: {
                  data: { type: 'array', items: { $ref: '#/components/schemas/ProfileContract' } },
                  meta: {
                    type: 'object',
                    required: ['nextCursor', 'total', 'truncated', 'cap', 'source'],
                    properties: {
                      nextCursor: { type: ['string', 'null'] },
                      total: {
                        type: ['integer', 'null'],
                        description: 'Contracts in the whole list; null when it is partial.',
                      },
                      truncated: {
                        type: 'boolean',
                        description:
                          'True when the list may be incomplete (capped, or no layer answered).',
                      },
                      cap: { type: ['integer', 'null'] },
                      source: { type: 'string', enum: ['database', 'horizon', 'none'] },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description: 'Invalid handle, cursor or limit.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '404': {
          description: 'No profile for this handle.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
      },
    },
  },
  '/profiles/{handle}/contracts/{address}': {
    get: {
      operationId: 'getProfileContract',
      summary: 'Whether a handle deployed a contract',
      description:
        "200 with the contract when one of the handle's wallets deployed it on this deployment's network, by the contract page's attribution: the indexer's records (method 'indexer'), or, with no database, a check of the wallets' Horizon history for the deploy (method 'deployer-check'). Otherwise 404. A contract another handle deployed and one that does not exist give the same 404 body, byte for byte, so the endpoint cannot be used to learn who deployed what.",
      tags: ['Profiles'],
      parameters: [
        {
          name: 'handle',
          in: 'path',
          required: true,
          description: 'Handle to look up (case-insensitive).',
          schema: { type: 'string', pattern: '^[a-z0-9_-]{1,32}$' },
        },
        {
          name: 'address',
          in: 'path',
          required: true,
          description: 'Soroban contract ID (C...).',
          schema: { type: 'string', pattern: '^C[A-Z2-7]{55}$' },
        },
      ],
      responses: {
        '200': {
          description: 'The handle deployed this contract.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                properties: {
                  data: {
                    allOf: [
                      { $ref: '#/components/schemas/Contract' },
                      {
                        type: 'object',
                        required: ['handle', 'deployer', 'deployedAt', 'wasmHash', 'attribution'],
                      },
                    ],
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description: 'Invalid handle or contract ID.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '404': {
          description: 'No contract with this address is attributed to this handle.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '503': {
          description: 'Attribution is unavailable (neither the database nor Horizon answered).',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
      },
    },
  },
  '/profiles/{handle}/contracts/{address}/invocations': {
    get: {
      operationId: 'getContractInvocations',
      summary: 'Invocations of a contract attributed to a handle',
      description:
        "Cursor-paginated calls to a contract deployed by the handle's wallets, newest first, with capture-window metadata.",
      tags: ['Profiles'],
      parameters: [
        {
          name: 'handle',
          in: 'path',
          required: true,
          description: 'Handle to look up (case-insensitive).',
          schema: { type: 'string', pattern: '^[a-z0-9_-]{1,32}$' },
        },
        {
          name: 'address',
          in: 'path',
          required: true,
          description: 'Soroban contract ID (C...).',
          schema: { type: 'string', pattern: '^C[A-Z2-7]{55}$' },
        },
        {
          name: 'cursor',
          in: 'query',
          required: false,
          description: 'Opaque pagination cursor from meta.nextCursor.',
          schema: { type: 'string' },
        },
        {
          name: 'limit',
          in: 'query',
          required: false,
          description: 'Number of invocations to return (default 25, max 100).',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        },
        {
          name: 'mine',
          in: 'query',
          required: false,
          description: "Restrict results to invocations called from the handle's own wallets.",
          schema: { type: 'boolean' },
        },
      ],
      responses: {
        '200': {
          description: 'Paginated list of contract invocations.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data', 'meta'],
                properties: {
                  data: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/ContractInvocation' },
                  },
                  meta: {
                    type: 'object',
                    required: ['source', 'countedSince', 'totalIsFloor'],
                    properties: {
                      nextCursor: { type: ['string', 'null'] },
                      total: { type: ['integer', 'null'] },
                      source: { type: 'string', enum: ['database', 'none'] },
                      countedSince: { type: ['string', 'null'], format: 'date-time' },
                      totalIsFloor: { type: 'boolean' },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description: 'Invalid handle, contract ID, or pagination parameters.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '404': {
          description: 'No contract with this address is attributed to this handle.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '503': {
          description: 'Attribution is unavailable (neither the database nor Horizon answered).',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
      },
    },
  },
  '/profiles/{handle}/contracts/{address}/versions': {
    get: {
      operationId: 'getContractVersions',
      summary: 'WASM upgrade history of a contract attributed to a handle',
      description:
        "WASM hashes observed for a contract deployed by the handle's wallets, newest first, with detection window metadata.",
      tags: ['Profiles'],
      parameters: [
        {
          name: 'handle',
          in: 'path',
          required: true,
          description: 'Handle to look up (case-insensitive).',
          schema: { type: 'string', pattern: '^[a-z0-9_-]{1,32}$' },
        },
        {
          name: 'address',
          in: 'path',
          required: true,
          description: 'Soroban contract ID (C...).',
          schema: { type: 'string', pattern: '^C[A-Z2-7]{55}$' },
        },
      ],
      responses: {
        '200': {
          description: 'WASM version history of the contract.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data', 'meta'],
                properties: {
                  data: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/ContractWasmVersion' },
                  },
                  meta: {
                    type: 'object',
                    required: ['source'],
                    properties: {
                      source: { type: 'string', enum: ['database', 'none'] },
                      detectionStartsAt: { type: ['string', 'null'], format: 'date-time' },
                      windowSentence: { type: ['string', 'null'] },
                      headerNote: { type: ['string', 'null'] },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description: 'Invalid handle or contract ID.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '404': {
          description: 'No contract with this address is attributed to this handle.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
        '503': {
          description: 'Attribution is unavailable (neither the database nor Horizon answered).',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
          },
        },
      },
    },
  },
  '/profiles/{handle}/operations': {
    get: {
      operationId: 'getProfileOperations',
      summary: 'Operations for a profile',
      description:
        'Cursor-paginated operations for a profile with completeness metadata. When database is available, exact total is reported; when fallback answered, total is null and cursor stops at cap.',
      tags: ['Profiles'],
      parameters: [
        {
          name: 'handle',
          in: 'path',
          required: true,
          description: 'Handle to look up (case-insensitive).',
          schema: { type: 'string', pattern: '^[a-z0-9_-]{1,32}$' },
        },
        {
          name: 'cursor',
          in: 'query',
          required: false,
          description: 'Opaque pagination cursor from meta.nextCursor.',
          schema: { type: 'string' },
        },
        {
          name: 'limit',
          in: 'query',
          required: false,
          description: 'Number of operations to return (default 25, max 100).',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        },
      ],
      responses: {
        '200': {
          description: 'Paginated list of operations.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data', 'meta'],
                properties: {
                  data: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/Operation' },
                  },
                  meta: {
                    type: 'object',
                    required: ['nextCursor', 'total', 'truncated', 'cap', 'source'],
                    properties: {
                      nextCursor: {
                        type: ['string', 'null'],
                        description: 'Opaque cursor for the next page, or null.',
                      },
                      total: {
                        type: ['integer', 'null'],
                        description: 'Exact total count when database answered, otherwise null.',
                      },
                      truncated: {
                        type: 'boolean',
                        description: 'Whether records were capped.',
                      },
                      cap: {
                        type: ['integer', 'null'],
                        description: 'Cap applied to the read, or null.',
                      },
                      source: {
                        type: 'string',
                        description: "Layer that answered ('database' or 'horizon').",
                      },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description: 'Invalid handle or pagination parameters.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '404': {
          description: 'No profile for this handle.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
      },
    },
  },
  '/profiles/{handle}/wallets': {
    get: {
      operationId: 'getHandleWallets',
      summary: 'Wallets linked to a handle',
      description:
        'All wallets attributed to a handle with provenance source and indexing status. Primary wallet is returned first.',
      tags: ['Profiles'],
      parameters: [
        {
          name: 'handle',
          in: 'path',
          required: true,
          description: 'Handle to look up (case-insensitive).',
          schema: { type: 'string', pattern: '^[a-z0-9_-]{1,32}$' },
        },
      ],
      responses: {
        '200': {
          description: 'List of linked wallets.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data', 'meta'],
                properties: {
                  data: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/HandleWallet' },
                  },
                  meta: {
                    type: 'object',
                    required: ['source'],
                    properties: {
                      source: {
                        type: 'string',
                        description: "Layer that answered ('db' or 'chain').",
                      },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        '400': {
          description: 'Invalid handle.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '404': {
          description: 'No profile for this handle.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '429': {
          description: 'Rate limit exceeded.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
        '500': {
          description: 'Internal server error.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorEnvelope' },
            },
          },
        },
      },
    },
  },
};

/**
 * Register or update an OpenAPI path item.
 */
export function registerPath(path: string, item: OpenApiPathItem): void {
  paths[path] = {
    ...paths[path],
    ...item,
  };
}

/**
 * Builds the complete OpenAPI 3.1.0 specification document.
 */
export function getOpenApiDocument(): OpenApiDocument {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Signet API',
      version: '1.0.0',
      description: 'Signet public, read-only API (v1).',
      license: {
        name: 'Apache-2.0',
        url: 'https://www.apache.org/licenses/LICENSE-2.0.html',
      },
    },
    servers: [
      {
        url: '/api/v1',
        description: 'Current deployment',
      },
    ],
    security: [],
    paths,
    components: {
      schemas,
    },
  };
}

export const generateOpenApiSpec = getOpenApiDocument;
