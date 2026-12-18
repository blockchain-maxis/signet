import { expect, test } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DiffView, headline, type DiffCycle, type DiffOutcome } from './DiffView.tsx';
// Real reload cycles over the #529 fixture contracts, recorded by
// cli/internal/dev's TestRecordUICycleFixtures.
import returnChange from '../fixtures/cycles/counter_v2_return.json';
import authChange from '../fixtures/cycles/auth_signer_changed.json';
import signatureChange from '../fixtures/cycles/counter_v2_auth.json';
import layoutFinding from '../fixtures/cycles/profile_v2_field.json';
import realTxCycle from '../fixtures/cycles/real_tx_fidelity.json';
import { CycleTable, type Cycle } from '../App.tsx';

const view = (c: unknown) => render(<DiffView cycle={c as DiffCycle} />);

test('a return change: per-item summaries, and the value side by side at its path', () => {
  view(returnChange);
  const list = screen.getByRole('listbox', { name: 'Calls in this cycle' });
  expect(within(list).getByRole('option', { name: /get/ })).toHaveTextContent('1 breaking, 3 cost');
  const detail = screen.getByRole('region', { name: 'Differences in get' });
  const ret = within(detail).getByRole('region', { name: 'Return value' });
  expect(ret).toHaveTextContent('Deployed (A)u32 0');
  expect(ret).toHaveTextContent('Build (B)i128 "0"');
  expect(ret).toHaveTextContent('breaking');
  // Severities carry a glyph and a word, not colour alone.
  expect(within(ret).getByText('breaking').parentElement).toHaveTextContent('✕breaking');
  expect(within(detail).getByRole('region', { name: 'Resources' })).toHaveTextContent('instructions');
  expect(screen.getByRole('region', { name: 'Spec findings' })).toHaveTextContent('breaking');
});

test('arrow keys move between calls, and the detail follows', async () => {
  view(returnChange);
  const options = screen.getAllByRole('option');
  options[0]!.focus();
  await userEvent.keyboard('{ArrowDown}');
  expect(options[1]).toHaveFocus();
  expect(options[1]).toHaveAttribute('aria-selected', 'true');
  const detail = screen.getByRole('region', { name: 'Differences in increment' });
  expect(within(detail).getByRole('table', { name: 'Storage writes' })).toHaveTextContent('/value/storage/count');
  await userEvent.keyboard('{ArrowUp}');
  expect(options[0]).toHaveFocus();
});

test('an auth change names the signers and is marked client-breaking', () => {
  view(authChange);
  const auth = screen.getByRole('region', { name: 'Auth' });
  expect(auth).toHaveTextContent('client-breaking');
  expect(auth).toHaveTextContent('+ signer GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN');
  expect(auth).toHaveTextContent('− signer GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7');
});

test("a build that takes a new argument refuses the saved call: the outcome changes", async () => {
  view(signatureChange);
  await userEvent.click(screen.getByRole('option', { name: /increment/ }));
  const outcome = screen.getByRole('region', { name: 'Outcome' });
  expect(outcome).toHaveTextContent('Deployed (A)ok');
  expect(outcome).toHaveTextContent('Build (B)call error Refused');
});

test('layout findings show their evidence, static and replay', () => {
  view(layoutFinding);
  const layout = screen.getByRole('region', { name: 'Layout findings' });
  expect(layout).toHaveTextContent('static: the specs say so');
  expect(layout).toHaveTextContent('replay: a call failed reading it');
  expect(layout).toHaveTextContent('age: field missing from Profile');
});

test('real transactions show real-tx badge, ledger, and link; low-fidelity is listed apart with reason, and its diffs do not count in the summary', async () => {
  view(realTxCycle);

  // Summary counts only saved_call (1 behavioural) and tx_high_fidelity (1 breaking).
  // tx_low_fidelity (5 breaking, 2 behavioural) must NOT be counted in summary.
  const summary = screen.getByLabelText('Cycle summary');
  expect(summary).toHaveTextContent('✕breaking 1');
  expect(summary).toHaveTextContent('!behavioural 1');

  // Listbox has low-fidelity section
  const list = screen.getByRole('listbox', { name: 'Calls in this cycle' });
  expect(list).toHaveTextContent('low-fidelity (not counted)');

  // High-fidelity option shows real tx badge
  const highOption = within(list).getByRole('option', { name: /tx_high_fidelity/ });
  expect(highOption).toHaveTextContent('real tx');

  // Low-fidelity option shows real tx badge and fidelity reason
  const lowOption = within(list).getByRole('option', { name: /tx_low_fidelity/ });
  expect(lowOption).toHaveTextContent('real tx');
  expect(lowOption).toHaveTextContent('low-fidelity (state changed since ledger 123450)');

  // Select high-fidelity real tx: detail shows badge, ledger, and link
  await userEvent.click(highOption);
  const detail = screen.getByRole('region', { name: 'Differences in tx_high_fidelity' });
  const realSec = within(detail).getByRole('region', { name: 'Real transaction' });
  expect(realSec).toHaveTextContent('real tx');
  expect(realSec).toHaveTextContent('ledger 123456');
  const link = within(realSec).getByRole('link', { name: /0123…def/ });
  expect(link).toHaveAttribute('href', (realTxCycle.outcomes[1] as any).real.link);
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');

  // Select low-fidelity real tx: detail shows badge, ledger, link, and reason
  await userEvent.click(lowOption);
  const lowDetail = screen.getByRole('region', { name: 'Differences in tx_low_fidelity' });
  const lowRealSec = within(lowDetail).getByRole('region', { name: 'Real transaction' });
  expect(lowRealSec).toHaveTextContent('real tx');
  expect(lowRealSec).toHaveTextContent('ledger 123450');
  expect(lowRealSec).toHaveTextContent('the deployed code fails here now');
});

test('CycleTable: real-tx row shows badge, ledger and link; low-fidelity row is listed apart with reason', () => {
  render(<CycleTable cycle={{ state: 'ok', value: realTxCycle as unknown as Cycle }} />);

  // Table has "low-fidelity (not counted)" subheader
  expect(screen.getByText('low-fidelity (not counted)')).toBeInTheDocument();

  // High-fidelity row has "real tx" badge, ledger, and link
  const highRow = screen.getByRole('row', { name: /tx_high_fidelity/ });
  expect(within(highRow).getByText('real tx')).toBeInTheDocument();
  expect(within(highRow).getByText('ledger 123456')).toBeInTheDocument();
  const highLink = within(highRow).getByRole('link');
  expect(highLink).toHaveAttribute('href', (realTxCycle.outcomes[1] as any).real.link);
  expect(highLink).toHaveAttribute('rel', 'noopener noreferrer');

  // Low-fidelity row has "real tx" badge, ledger, link, and reason
  const lowRow = screen.getByRole('row', { name: /tx_low_fidelity/ });
  expect(within(lowRow).getByText('real tx')).toBeInTheDocument();
  expect(within(lowRow).getByText('ledger 123450')).toBeInTheDocument();
  expect(within(lowRow).getByText(/low-fidelity \(state changed since ledger 123450\)/)).toBeInTheDocument();
});

// ── Summary sentence, filter and folding (#1212) ──────────────────────────────

type Kind = 'breaking' | 'behavioural' | 'cost' | 'unchanged' | 'low' | 'uncompared';

/** A call of the given kind, with just what the list and the sentence read. */
function call(name: string, kind: Kind): DiffOutcome {
  const summary = { breaking: 0, behavioural: 0, cost: 0, ignored: 0 };
  if (kind === 'breaking' || kind === 'low') summary.breaking = 1;
  else if (kind === 'behavioural') summary.behavioural = 1;
  else if (kind === 'cost') summary.cost = 1;
  else if (kind === 'unchanged') summary.ignored = 1;
  return {
    name,
    diff: kind === 'uncompared' ? null : { summary },
    ...(kind === 'low' && {
      real: { hash: name, ledger: 1, function: 'f', fidelity: { high: false, reason: 'state moved' } },
    }),
  };
}

const cycleOf = (outcomes: DiffOutcome[], id = 1): DiffCycle => ({ id, deployed: 'a', local: 'b', outcomes });
const many = (kind: Kind, n: number) => Array.from({ length: n }, (_, i) => call(`${kind}_${i}`, kind));
const names = () => screen.queryAllByRole('option').map((o) => o.querySelector('.font-mono')!.textContent);
const radio = (name: string) => within(screen.getByRole('radiogroup', { name: 'Show calls' })).getByRole('radio', { name });

const MIXED = [
  call('b1', 'breaking'),
  call('u1', 'unchanged'),
  call('h1', 'behavioural'),
  call('b2', 'breaking'),
  call('c1', 'cost'),
  call('b3', 'breaking'),
  call('l1', 'low'),
];

test('the sentence for the real_tx_fidelity fixture', () => {
  view(realTxCycle);
  expect(
    screen.getByText('1 of 2 replayed calls would get a different result; 1 emits different events; 1 low-fidelity, not counted.'),
  ).toBeInTheDocument();
});

test('the sentence counts each counted call once, by its worst class', () => {
  const both: DiffOutcome = { name: 'both', diff: { summary: { breaking: 2, behavioural: 3, cost: 1, ignored: 0 } } };
  expect(headline([...many('breaking', 6), both, ...many('behavioural', 2), ...many('unchanged', 41), ...many('low', 3)])).toBe(
    '7 of 50 replayed calls would get a different result; 2 emit different events; 41 unchanged; 3 low-fidelity, not counted.',
  );
  expect(headline([call('c', 'cost'), call('x', 'uncompared')])).toBe(
    '0 of 2 replayed calls would get a different result; 1 differs only in cost; 1 not compared.',
  );
  expect(headline([call('b', 'breaking')])).toBe('1 of 1 replayed call would get a different result.');
  expect(headline(many('low', 2))).toBe('No replayed call is counted; 2 low-fidelity, not counted.');
});

test('each filter shows only its own calls', async () => {
  view(cycleOf(MIXED));
  expect(radio('All')).toBeChecked();
  expect(names()).toEqual(['b1', 'u1', 'h1', 'b2', 'c1', 'b3', 'l1']);
  for (const [label, expected] of [
    ['Breaking', ['b1', 'b2', 'b3']],
    ['Behavioural', ['h1']],
    ['Cost', ['c1']],
    ['Unchanged', ['u1']],
    ['Low-fidelity', ['l1']],
    ['All', ['b1', 'u1', 'h1', 'b2', 'c1', 'b3', 'l1']],
  ] as const) {
    await userEvent.click(radio(label));
    expect(names(), label).toEqual(expected);
  }
});

test('the arrow keys, Home and End move only through the calls shown', async () => {
  view(cycleOf(MIXED));
  await userEvent.click(radio('Breaking'));
  const options = screen.getAllByRole('option');
  options[0]!.focus();
  for (const [key, name] of [
    ['{ArrowDown}', 'b2'],
    ['{ArrowDown}', 'b3'],
    ['{ArrowDown}', 'b3'],
    ['{Home}', 'b1'],
    ['{End}', 'b3'],
    ['{ArrowUp}', 'b2'],
  ] as const) {
    await userEvent.keyboard(key);
    expect(document.activeElement, key).toHaveTextContent(name);
    expect(screen.getByRole('region', { name: `Differences in ${name}` })).toBeInTheDocument();
  }
});

test('the filter and the selection survive a new cycle', async () => {
  const { rerender } = view(cycleOf(MIXED));
  await userEvent.click(radio('Breaking'));
  await userEvent.click(screen.getByRole('option', { name: /b2/ }));

  rerender(<DiffView cycle={cycleOf([call('new', 'breaking'), ...MIXED], 2)} />);

  expect(radio('Breaking')).toBeChecked();
  expect(names()).toEqual(['new', 'b1', 'b2', 'b3']);
  expect(screen.getByRole('option', { name: /b2/ })).toHaveAttribute('aria-selected', 'true');
});

test('a filter that hides the open call shows another and gives it back afterwards', async () => {
  view(cycleOf(MIXED));
  await userEvent.click(screen.getByRole('option', { name: /c1/ }));
  await userEvent.click(radio('Breaking'));
  expect(screen.getByRole('region', { name: 'Differences in b1' })).toBeInTheDocument();
  await userEvent.click(radio('All'));
  expect(screen.getByRole('region', { name: 'Differences in c1' })).toBeInTheDocument();
});

test('a filter with nothing to show says so, with no empty list', async () => {
  view(cycleOf([call('b1', 'breaking')]));
  await userEvent.click(radio('Cost'));
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  expect(screen.getByText('No cost calls in this cycle.')).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Differences' })).toHaveTextContent('No call to show.');
});

test('more than ten unchanged calls are folded away until asked for', async () => {
  view(cycleOf([call('u_first', 'unchanged'), call('b1', 'breaking'), ...many('unchanged', 10), call('l1', 'low')]));
  expect(names()).toEqual(['b1', 'l1']);
  const fold = screen.getByRole('button', { name: 'Show 11 unchanged' });
  expect(fold).toHaveAttribute('aria-expanded', 'false');

  // The keys skip the folded calls.
  screen.getAllByRole('option')[0]!.focus();
  await userEvent.keyboard('{ArrowDown}');
  expect(document.activeElement).toHaveTextContent('l1');

  await userEvent.click(fold);
  expect(screen.getByRole('button', { name: 'Hide 11 unchanged' })).toHaveAttribute('aria-expanded', 'true');
  // Unfolded calls come back in their own places.
  expect(names()!.slice(0, 3)).toEqual(['u_first', 'b1', 'unchanged_0']);
  expect(names()).toHaveLength(13);
});

test('ten unchanged calls are not folded, and the Unchanged filter never folds', async () => {
  const { unmount } = view(cycleOf(many('unchanged', 10)));
  expect(screen.getAllByRole('option')).toHaveLength(10);
  expect(screen.queryByRole('button', { name: /unchanged/ })).not.toBeInTheDocument();
  unmount();

  view(cycleOf(many('unchanged', 11)));
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  expect(screen.getByText('All 11 calls are unchanged.')).toBeInTheDocument();
  await userEvent.click(radio('Unchanged'));
  expect(screen.getAllByRole('option')).toHaveLength(11);
  expect(screen.queryByRole('button', { name: /unchanged/ })).not.toBeInTheDocument();
});

