import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapEvidenceRow, parseFootprintIds, renderEvidenceTableHtml } from './evidence.ts';

test('renders yes, no, and could-not-check rows plus factory flag and unsigned report', () => {
  const rows = [
    mapEvidenceRow({
      address: 'C_YES',
      deployedByApplicant: 'yes',
      verification: {
        attestations: [{ signed: true, method: 'Sep58Rebuild', result: 'Verified' }],
      },
      activity: { invocations30d: 12, distinctCallers30d: 4, countedSince: '2026-11-22' },
      flags: [],
    }),
    mapEvidenceRow({
      address: 'C_NO',
      deployedByApplicant: 'no',
      verification: {
        attestations: [{ signed: false, method: 'Sep58Rebuild', result: 'Verified' }],
      },
      activity: { invocations30d: null, distinctCallers30d: null, countedSince: null },
      flags: ['factory_created'],
      flagTexts: { factory_created: 'Created by a factory contract.' },
    }),
    mapEvidenceRow({
      address: 'C_UNK<script>',
      deployedByApplicant: 'unknown',
      verification: { attestations: [] },
      activity: { invocations30d: null, distinctCallers30d: null, countedSince: null },
      flags: [],
    }),
  ];

  assert.equal(rows[0]!.deployedLabel, 'yes');
  assert.equal(rows[1]!.deployedLabel, 'no');
  assert.equal(rows[1]!.codeLabel, 'not verified');
  assert.equal(rows[1]!.unsignedReportLabel, 'reported, unsigned');
  assert.equal(rows[2]!.deployedLabel, 'could not check');

  const html = renderEvidenceTableHtml(rows);
  assert.match(html, /Created by a factory contract\./);
  assert.match(html, /reported, unsigned/);
  assert.match(html, /&lt;script&gt;/);
  assert.equal(html.includes('<script>'), false);
  assert.equal(/score|approved|passed/i.test(html), false);
});

test('more than 20 IDs returns validation error', () => {
  const ids = Array.from({ length: 21 }, (_, i) => `C${i}`).join('\n');
  const res = parseFootprintIds(ids);
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.message, /20/);
});
