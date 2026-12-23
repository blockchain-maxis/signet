/**
 * The response rules of the draft Contract Verification Registry API, written
 * for these tests from the field tables of stellar-protocol#1944 as of commit
 * a1268b48b7cb6daf36fea0a6238bdd5b4ed3b66a.
 *
 * It covers only the fields Signet can send, so a field missing here fails.
 *
 * It is not a copy of the draft's own schema files: stellar-protocol states no
 * licence that would allow vendoring them. Replace this with the originals if
 * that changes.
 */

const HASH = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const TIME = { type: 'string', format: 'date-time' };
const URI = { type: 'string', format: 'uri' };

const only = (status: string, required: string[], forbidden: string[]) => ({
  if: { properties: { status: { const: status } } },
  then: { required, properties: Object.fromEntries(forbidden.map((key) => [key, false])) },
});

export const statusSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schema_version', 'wasm_hash', 'updated_at', 'source_code_verifications'],
  properties: {
    schema_version: { const: '1.0' },
    wasm_hash: HASH,
    updated_at: TIME,
    source_code_verifications: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['verifier', 'status'],
        properties: {
          verifier: {
            type: 'object',
            additionalProperties: false,
            required: ['name'],
            properties: { name: { type: 'string', minLength: 1 }, url: URI },
          },
          status: { enum: ['verified', 'mismatched', 'unverified'] },
          out_of_band: { type: 'boolean' },
          bldimg: {
            type: 'string',
            pattern: '^[^\\s@/]*[.:][^\\s@/]*/[^\\s@]+@sha256:[0-9a-f]{64}$',
          },
          source_repo: { type: 'string', pattern: '^(https?://\\S+|github:[^/\\s]+/[^/\\s]+)$' },
          source_rev: { type: 'string', pattern: '^[0-9a-f]{40}$' },
          rebuilt_hash: HASH,
          processed_at: TIME,
          results_urls: { type: 'array', items: URI },
        },
        allOf: [
          only('verified', ['processed_at'], ['rebuilt_hash']),
          only('mismatched', ['processed_at', 'rebuilt_hash'], []),
          only('unverified', [], ['processed_at', 'rebuilt_hash']),
        ],
      },
    },
  },
};

export const errorSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schema_version', 'error', 'message'],
  properties: {
    schema_version: { const: '1.0' },
    error: { enum: ['400_invalid_wasm_hash', '400_other'] },
    message: { type: 'string', minLength: 1 },
  },
};
