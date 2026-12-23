import { useRef, useState } from 'react';

/** A difference's class (#569). */
export type DiffClass = 'breaking' | 'behavioural' | 'cost' | 'ignored';

interface Tagged {
  readonly type?: string;
  readonly value?: unknown;
}

export interface CycleDiff {
  readonly summary: Record<DiffClass, number>;
  readonly outcome?: { a: string; b: string; class: DiffClass } | null;
  readonly return_value?: {
    path: string;
    a: Tagged | null;
    b: Tagged | null;
    class: DiffClass;
  } | null;
  readonly events?: Record<
    'added' | 'removed' | 'changed',
    {
      index: number;
      topics?: unknown[];
      path?: string;
      a?: unknown;
      b?: unknown;
      event?: unknown;
      class: DiffClass;
    }[]
  >;
  readonly storage?: Record<
    'added' | 'removed' | 'changed' | 'ttl',
    { key: string; path?: string; a?: unknown; b?: unknown; entry?: unknown; class: DiffClass }[]
  >;
  readonly auth?: {
    client_breaking: boolean;
    added: { signer: string; class: DiffClass }[];
    removed: { signer: string; class: DiffClass }[];
    changed: { signer: string; path?: string; a?: unknown; b?: unknown; class: DiffClass }[];
  };
  readonly resources?: {
    metric: string;
    a: number;
    b: number;
    delta: number;
    percent: number | null;
    class: DiffClass;
  }[];
}

export interface RealOutcome {
  readonly hash: string;
  readonly ledger: number;
  readonly function: string;
  readonly link?: string;
  readonly fidelity: {
    readonly high: boolean;
    readonly reason?: string;
  };
}

export interface DiffOutcome {
  readonly name: string;
  readonly diff?: CycleDiff | null;
  readonly verdict?: { expect: string; pass: boolean; reason?: string };
  readonly real?: RealOutcome;
}

export interface DiffCycle {
  readonly id: number;
  readonly deployed: string;
  readonly local: string;
  readonly outcomes: readonly DiffOutcome[];
  readonly spec?: {
    compatible: boolean;
    summary: { breaking: number; compatible: number; info: number };
    changes: {
      kind: string;
      path: string;
      class: string;
      reason: string;
      rule?: string;
      storage_note?: string;
    }[];
  } | null;
  readonly layout?: {
    compatible: boolean;
    checked: number;
    findings: {
      key: string;
      decoded_key?: unknown;
      udt: string;
      reason: string;
      evidence: 'static' | 'replay' | string;
    }[];
  } | null;
}

const CLASSES: readonly DiffClass[] = ['breaking', 'behavioural', 'cost', 'ignored'];

/** A class in text and a glyph as well as colour, so it reads without hue. */
const CLASS_MARK: Record<string, { glyph: string; label: string; tone: string }> = {
  breaking: { glyph: '✕', label: 'breaking', tone: 'border-bad text-bad' },
  behavioural: { glyph: '!', label: 'behavioural', tone: 'border-accent text-accent' },
  cost: { glyph: '~', label: 'cost', tone: 'border-line text-ink' },
  ignored: { glyph: '·', label: 'ignored', tone: 'border-line text-faint' },
  compatible: { glyph: '✓', label: 'compatible', tone: 'border-line text-ok' },
  info: { glyph: 'i', label: 'info', tone: 'border-line text-muted' },
};

export function ClassBadge({ value }: { value: string }) {
  const m = CLASS_MARK[value] ?? { glyph: '?', label: value, tone: 'border-line text-muted' };
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1 font-mono text-xs ${m.tone}`}
    >
      <span aria-hidden="true">{m.glyph}</span>
      {m.label}
    </span>
  );
}

const show = (v: unknown) => (v === undefined || v === null ? 'nothing' : JSON.stringify(v));
const tagged = (v: Tagged | null) => (v ? `${v.type ?? ''} ${show(v.value)}`.trim() : 'nothing');

function copyToClipboard(text: string) {
  if (typeof window === 'undefined') return Promise.resolve();
  const { clipboard } = navigator;
  if (clipboard?.writeText) return clipboard.writeText(text);
  return new Promise<void>((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'absolute';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) resolve();
      else reject(new Error('copy failed'));
    } catch (err) {
      document.body.removeChild(ta);
      reject(err);
    }
  });
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const handle = async () => {
    await copyToClipboard(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <button
      type="button"
      onClick={handle}
      className="inline-flex items-center gap-1 rounded border border-line px-1 py-0.5 font-mono text-[10px] text-muted hover:text-accent active:translate-y-px"
      aria-label="Copy to clipboard"
    >
      {copied ? (
        <span className="text-ok">copied ✓</span>
      ) : (
        <>
          <span className="text-faint">copy</span>
          <svg
            className="h-3 w-3"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
        </>
      )}
    </button>
  );
}

/** What an item amounts to, worst class first: `2 breaking, 4 cost`, or `same`. */
export function summaryText(diff: CycleDiff | null | undefined): string {
  if (!diff) return 'not compared';
  const parts = CLASSES.filter((c) => c !== 'ignored' && diff.summary[c]).map(
    (c) => `${diff.summary[c]} ${c}`,
  );
  return parts.length ? parts.join(', ') : 'same';
}

function worst(diff: CycleDiff | null | undefined): DiffClass | null {
  return diff ? (CLASSES.find((c) => c !== 'ignored' && diff.summary[c] > 0) ?? null) : null;
}

const isLowFidelity = (o: DiffOutcome) => Boolean(o.real && !o.real.fidelity.high);

/**
 * The one group a counted call belongs to: its worst class, `unchanged` when nothing outside the
 * tolerances differs, or `uncompared`. The sentence above the list and the filter both count these,
 * so their numbers agree.
 */
function bucketOf(o: DiffOutcome): DiffClass | 'unchanged' | 'uncompared' {
  return o.diff ? (worst(o.diff) ?? 'unchanged') : 'uncompared';
}

/** What the replayed calls mean for users, in one sentence. */
export function headline(outcomes: readonly DiffOutcome[]): string {
  const counted = outcomes.filter((o) => !isLowFidelity(o));
  const low = outcomes.length - counted.length;
  const n = (bucket: ReturnType<typeof bucketOf>) =>
    counted.filter((o) => bucketOf(o) === bucket).length;
  const [breaking, behavioural, cost, unchanged, uncompared] = [
    n('breaking'),
    n('behavioural'),
    n('cost'),
    n('unchanged'),
    n('uncompared'),
  ];
  const parts = [
    counted.length === 0
      ? 'No replayed call is counted'
      : `${breaking} of ${counted.length} replayed ${counted.length === 1 ? 'call' : 'calls'} would get a different result`,
    behavioural > 0 && `${behavioural} ${behavioural === 1 ? 'emits' : 'emit'} different events`,
    cost > 0 && `${cost} ${cost === 1 ? 'differs' : 'differ'} only in cost`,
    unchanged > 0 && `${unchanged} unchanged`,
    uncompared > 0 && `${uncompared} not compared`,
    low > 0 && `${low} low-fidelity, not counted`,
  ];
  return `${parts.filter(Boolean).join('; ')}.`;
}

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'breaking', label: 'Breaking' },
  { value: 'behavioural', label: 'Behavioural' },
  { value: 'cost', label: 'Cost' },
  { value: 'unchanged', label: 'Unchanged' },
  { value: 'low-fidelity', label: 'Low-fidelity' },
] as const;

type Filter = (typeof FILTERS)[number]['value'];

/** More unchanged calls than this are folded away in the unfiltered list. */
const UNCHANGED_SHOWN = 10;

function Side({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-faint">{label}</div>
      <div className="break-all font-mono text-ink">{children}</div>
    </div>
  );
}

const short = (s: string, head = 4, tail = 3) =>
  s.length > head + tail + 1 ? `${s.slice(0, head)}…${tail > 0 ? s.slice(-tail) : ''}` : s;

function Detail({ outcome }: { outcome: DiffOutcome }) {
  const d = outcome.diff;
  if (!d) return <p className="text-sm text-muted">This call was not compared.</p>;
  const events = d.events
    ? [
        ...d.events.added.map((e) => ({ ...e, how: 'added' })),
        ...d.events.removed.map((e) => ({ ...e, how: 'removed' })),
        ...d.events.changed.map((e) => ({ ...e, how: 'changed' })),
      ]
    : [];
  const writes = d.storage
    ? [
        ...d.storage.added.map((w) => ({ ...w, how: 'added' })),
        ...d.storage.removed.map((w) => ({ ...w, how: 'removed' })),
        ...d.storage.changed.map((w) => ({ ...w, how: 'changed' })),
        ...d.storage.ttl.map((w) => ({ ...w, how: 'TTL' })),
      ]
    : [];
  const maxResource = Math.max(1, ...(d.resources ?? []).flatMap((r) => [r.a, r.b]));
  return (
    <div className="grid gap-4 text-xs">
      {outcome.real && (
        <section
          aria-label="Real transaction"
          className="rounded border border-line bg-raised/30 p-2.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center rounded border border-line px-1 font-mono text-xs text-muted">
              real tx
            </span>
            <span className="font-mono text-faint">ledger {outcome.real.ledger}</span>
            {outcome.real.link ? (
              <a
                href={outcome.real.link}
                target="_blank"
                rel="noopener noreferrer"
                className="font-mono text-accent underline hover:text-ink"
              >
                {short(outcome.real.hash)}
              </a>
            ) : (
              <span className="font-mono text-muted">{short(outcome.real.hash)}</span>
            )}
          </div>
          {outcome.real.fidelity.reason && (
            <p className="mt-1 text-xs text-muted">{outcome.real.fidelity.reason}</p>
          )}
        </section>
      )}
      {d.outcome && (
        <section aria-label="Outcome">
          <h4 className="flex items-center gap-2 text-muted">
            Outcome <ClassBadge value={d.outcome.class} />
          </h4>
          <div className="mt-1 grid grid-cols-2 gap-3">
            <Side label="Deployed (A)">{d.outcome.a}</Side>
            <Side label="Build (B)">{d.outcome.b}</Side>
          </div>
        </section>
      )}
      {d.return_value && (
        <section aria-label="Return value">
          <h4 className="flex items-center gap-2 text-muted">
            Return value <ClassBadge value={d.return_value.class} />
            <span className="font-mono text-faint">
              at <mark className="bg-raised px-1 text-ink">{d.return_value.path || '/'}</mark>
            </span>
          </h4>
          <div className="mt-1 grid grid-cols-2 gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="self-end">
                <CopyButton text={show(d.return_value.a)} />
              </div>
              <Side label="Deployed (A)">{tagged(d.return_value.a)}</Side>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <div className="self-end">
                <CopyButton text={show(d.return_value.b)} />
              </div>
              <Side label="Build (B)">{tagged(d.return_value.b)}</Side>
            </div>
          </div>
        </section>
      )}
      {events.length > 0 && (
        <section aria-label="Events">
          <h4 className="text-muted">Events</h4>
          <ul className="mt-1 grid gap-1">
            {events.map((e, i) => (
              <li key={i} className="flex flex-wrap items-center gap-2">
                <ClassBadge value={e.class} />
                <span className="font-mono">
                  #{e.index} {e.how}
                  {e.path ? ` at ${e.path}` : ''}
                </span>
                {e.how === 'changed' && (
                  <span className="font-mono text-muted">
                    {show(e.a)} → {show(e.b)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {writes.length > 0 && (
        <section aria-label="Storage writes">
          <table className="w-full border-collapse text-left">
            <caption className="text-left text-muted">Storage writes</caption>
            <thead className="text-faint">
              <tr className="border-b border-line">
                <th scope="col" className="py-1 pr-3 font-medium">
                  Key
                </th>
                <th scope="col" className="py-1 pr-3 font-medium">
                  Deployed (A) after
                </th>
                <th scope="col" className="py-1 pr-3 font-medium">
                  Build (B) after
                </th>
                <th scope="col" className="py-1 font-medium">
                  Class
                </th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {writes.map((w, i) => (
                <tr key={i} className="border-b border-line align-top">
                  <td className="break-all py-1 pr-3">
                    {w.key}
                    {w.path ? ` ${w.path}` : ''}{' '}
                    <span className="font-sans text-faint">({w.how})</span>
                  </td>
                  <td className="break-all py-1 pr-3">
                    {w.how === 'added' ? 'nothing' : show(w.a ?? w.entry)}
                  </td>
                  <td className="break-all py-1 pr-3">
                    {w.how === 'removed' ? 'nothing' : show(w.b ?? w.entry)}
                  </td>
                  <td className="py-1">
                    <ClassBadge value={w.class} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {d.auth &&
        (d.auth.added.length > 0 || d.auth.removed.length > 0 || d.auth.changed.length > 0) && (
          <section aria-label="Auth">
            <h4 className="flex items-center gap-2 text-muted">
              Auth{' '}
              {d.auth.client_breaking && (
                <span className="rounded border border-bad px-1 text-bad">
                  client-breaking: wallets must sign differently
                </span>
              )}
            </h4>
            <ul className="mt-1 grid gap-1 font-mono">
              {d.auth.added.map((a) => (
                <li key={`+${a.signer}`}>
                  <span className="text-bad">+ signer</span> {a.signer}{' '}
                  <span className="font-sans text-faint">(the build asks for it)</span>
                </li>
              ))}
              {d.auth.removed.map((a) => (
                <li key={`-${a.signer}`}>
                  <span className="text-bad">− signer</span> {a.signer}{' '}
                  <span className="font-sans text-faint">(the build no longer asks for it)</span>
                </li>
              ))}
              {d.auth.changed.map((a) => (
                <li key={`~${a.signer}`}>
                  <span className="text-bad">~ signer</span> {a.signer} at {a.path}: {show(a.a)} →{' '}
                  {show(a.b)}
                </li>
              ))}
            </ul>
          </section>
        )}
      {(d.resources?.length ?? 0) > 0 && (
        <section aria-label="Resources">
          <h4 className="text-muted">Resources</h4>
          <ul className="mt-1 grid gap-2">
            {d.resources!.map((r) => (
              <li key={r.metric} className="grid gap-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-ink">{r.metric}</span>
                  <span className="font-mono text-muted">
                    {r.a.toLocaleString('en-US')} → {r.b.toLocaleString('en-US')} (
                    {r.delta >= 0 ? '+' : ''}
                    {r.percent === null ? r.delta.toLocaleString('en-US') : `${r.percent}%`})
                  </span>
                  <ClassBadge value={r.class} />
                  {r.class === 'ignored' && (
                    <span className="text-faint">within the tolerance</span>
                  )}
                </div>
                {(['a', 'b'] as const).map((side) => (
                  <div key={side} className="flex items-center gap-2" aria-hidden="true">
                    <span className="w-3 font-mono text-faint">{side.toUpperCase()}</span>
                    <span
                      className="block h-1.5 rounded bg-raised"
                      style={{ width: `${Math.max(1, (r[side] / maxResource) * 100)}%` }}
                    >
                      <span
                        className={`block h-full rounded ${side === 'b' ? 'bg-accent' : 'bg-faint'}`}
                      />
                    </span>
                  </div>
                ))}
              </li>
            ))}
          </ul>
        </section>
      )}
      {outcome.verdict && (
        <p className={outcome.verdict.pass ? 'text-ok' : 'text-bad'}>
          expect {outcome.verdict.expect}:{' '}
          {outcome.verdict.pass
            ? 'held'
            : `failed${outcome.verdict.reason ? `, ${outcome.verdict.reason}` : ''}`}
        </p>
      )}
    </div>
  );
}

/**
 * The A/B diff view (#584): a sentence saying what the cycle's calls mean for users, the calls,
 * each summarised by class, and the selected one side by side; the spec and layout findings next to
 * them. The list can be filtered by class, and many unchanged calls are folded away (#1212). Up and
 * Down move between the calls shown.
 */
export function DiffView({ cycle }: { cycle: DiffCycle }) {
  // The filter, the fold and the selection are kept across cycles.
  const [filter, setFilter] = useState<Filter>('all');
  const [showUnchanged, setShowUnchanged] = useState(false);

  const counted = cycle.outcomes.filter((o) => !isLowFidelity(o));
  const lowFidelity = cycle.outcomes.filter(isLowFidelity);
  const unchanged = counted.filter((o) => bucketOf(o) === 'unchanged').length;
  const folds = filter === 'all' && unchanged > UNCHANGED_SHOWN;
  const shownCounted = counted.filter((o) => {
    if (filter === 'all') return !(folds && !showUnchanged && bucketOf(o) === 'unchanged');
    return bucketOf(o) === filter;
  });
  const shownLow = filter === 'all' || filter === 'low-fidelity' ? lowFidelity : [];
  const visible = [...shownCounted, ...shownLow];

  // The selection is by name, so a new cycle keeps the call that was open, and a filter that hides
  // it does not forget it.
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const items = useRef<(HTMLLIElement | null)[]>([]);
  const selected = Math.max(
    0,
    visible.findIndex((o) => o.name === selectedName),
  );
  const setSelected = (i: number) => setSelectedName(visible[i]?.name ?? null);
  const outcome = visible[selected];

  const totals = Object.fromEntries(
    CLASSES.map((c) => [c, counted.reduce((n, o) => n + (o.diff?.summary[c] ?? 0), 0)]),
  ) as Record<DiffClass, number>;

  function onKey(e: React.KeyboardEvent) {
    const next =
      e.key === 'ArrowDown'
        ? selected + 1
        : e.key === 'ArrowUp'
          ? selected - 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? visible.length - 1
              : null;
    if (next === null) return;
    e.preventDefault();
    const clamped = Math.max(0, Math.min(visible.length - 1, next));
    setSelected(clamped);
    items.current[clamped]?.focus();
  }

  const option = (o: DiffOutcome, i: number) => {
    const w = worst(o.diff);
    return (
      <li
        key={o.name}
        ref={(el) => {
          items.current[i] = el;
        }}
        role="option"
        aria-selected={i === selected}
        tabIndex={i === selected ? 0 : -1}
        onClick={() => setSelected(i)}
        className={`cursor-pointer rounded border px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${i === selected ? 'border-accent bg-raised' : 'border-line hover:bg-raised'}`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-ink">{o.name}</span>
            {o.real && (
              <span className="inline-flex items-center rounded border border-line px-1 font-mono text-[10px] text-muted">
                real tx
              </span>
            )}
          </div>
          {w && <ClassBadge value={w} />}
        </div>
        {isLowFidelity(o) && o.real?.fidelity.reason && (
          <div className="text-muted">{o.real.fidelity.reason}</div>
        )}
        <div className="text-faint">{summaryText(o.diff)}</div>
      </li>
    );
  };

  const nothingShown =
    folds && unchanged === counted.length
      ? `All ${unchanged} calls are unchanged.`
      : `No ${FILTERS.find((f) => f.value === filter)!.label.toLowerCase()} calls in this cycle.`;

  return (
    <div className="mt-3 grid gap-4">
      <p className="text-sm text-ink">{headline(cycle.outcomes)}</p>
      <p
        className="flex flex-wrap items-center gap-2 text-xs text-muted"
        aria-label="Cycle summary"
      >
        {CLASSES.map((c) => (
          <span key={c} className="flex items-center gap-1">
            <ClassBadge value={c} /> {totals[c]}
          </span>
        ))}
      </p>
      <div
        role="radiogroup"
        aria-label="Show calls"
        className="flex flex-wrap items-center gap-3 text-xs"
      >
        <span className="text-muted">show</span>
        {FILTERS.map((f) => (
          <label key={f.value} className="flex items-center gap-1.5">
            <input
              type="radio"
              name="diff-filter"
              value={f.value}
              checked={filter === f.value}
              onChange={() => setFilter(f.value)}
            />
            {f.label}
          </label>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-[16rem_1fr]">
        <div className="grid content-start gap-2">
          {folds && (
            <button
              type="button"
              aria-expanded={showUnchanged}
              onClick={() => setShowUnchanged((open) => !open)}
              className="justify-self-start rounded border border-line px-2 py-0.5 text-xs text-muted hover:text-ink active:translate-y-px"
            >
              {showUnchanged ? 'Hide' : 'Show'} {unchanged} unchanged
            </button>
          )}
          {visible.length > 0 ? (
            <ul
              role="listbox"
              aria-label="Calls in this cycle"
              onKeyDown={onKey}
              className="grid content-start gap-1"
            >
              {shownCounted.map((o, i) => option(o, i))}
              {shownLow.length > 0 && (
                <>
                  <li role="presentation" className="mt-2 text-xs font-medium text-muted">
                    low-fidelity (not counted)
                  </li>
                  {shownLow.map((o, j) => option(o, shownCounted.length + j))}
                </>
              )}
            </ul>
          ) : (
            <p className="text-xs text-muted">
              {cycle.outcomes.length === 0 ? 'This cycle replayed no calls.' : nothingShown}
            </p>
          )}
        </div>
        <section
          aria-label={outcome ? `Differences in ${outcome.name}` : 'Differences'}
          className="min-w-0 rounded border border-line p-3"
        >
          {outcome ? (
            <Detail outcome={outcome} />
          ) : (
            <p className="text-sm text-muted">No call to show.</p>
          )}
        </section>
      </div>

      {cycle.spec && cycle.spec.changes.length > 0 && (
        <section aria-label="Spec findings" className="rounded border border-line p-3 text-xs">
          <h3 className="text-sm font-semibold">Interface changes</h3>
          <ul className="mt-2 grid gap-2">
            {cycle.spec.changes.map((c, i) => (
              <li key={i} className="grid gap-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <ClassBadge value={c.class} />
                  <span className="font-mono text-ink">{c.path}</span>
                  <span className="text-faint">{c.kind}</span>
                </div>
                <p className="text-muted">
                  {c.reason}
                  {c.rule ? ` (${c.rule})` : ''}
                </p>
                {c.storage_note && <p className="text-muted">{c.storage_note}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {cycle.layout && cycle.layout.findings.length > 0 && (
        <section aria-label="Layout findings" className="rounded border border-line p-3 text-xs">
          <h3 className="text-sm font-semibold">Stored values the build cannot read</h3>
          <ul className="mt-2 grid gap-2">
            {cycle.layout.findings.map((f, i) => (
              <li key={i} className="grid gap-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <ClassBadge value="breaking" />
                  <span className="rounded border border-line px-1 text-muted">
                    {f.evidence === 'replay'
                      ? 'replay: a call failed reading it'
                      : 'static: the specs say so'}
                  </span>
                  <span className="font-mono text-ink">
                    {f.udt} at {show(f.decoded_key ?? f.key)}
                  </span>
                </div>
                <p className="text-muted">{f.reason}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
