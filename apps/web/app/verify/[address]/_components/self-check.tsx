import { CopyCommand } from '@/app/(dashboard)/components/copy-command';
import type { SelfCheckStep } from '@/lib/verify/self-check';

const MONO = { fontFamily: 'var(--font-mono)' } as const;

/** The collapsible "Check this yourself" block (#1170). */
export function SelfCheck({ steps }: { steps: SelfCheckStep[] }) {
  if (steps.length === 0) return null;

  return (
    <details className="border border-[#26231d] p-6" data-testid="self-check">
      <summary className="cursor-pointer py-3 text-sm text-[#f5f2ed] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b]">
        Check this yourself
      </summary>
      <ol className="mt-4 list-inside list-decimal space-y-6 text-sm text-[#c8c2b9]">
        {steps.map((step) => (
          <li key={step.title}>
            {step.title}
            {step.commands.map((command) => (
              <div key={command} className="mt-2 flex items-start gap-3">
                <code
                  className="min-w-0 flex-1 break-all bg-[#0e0d0b] px-3 py-2 text-xs text-[#f5f2ed]"
                  style={MONO}
                >
                  {command}
                </code>
                <CopyCommand command={command} className="min-h-11 min-w-11 justify-center" />
              </div>
            ))}
            {step.facts.length > 0 && (
              <dl className="mt-2 space-y-1 text-xs" style={MONO}>
                {step.facts.map((fact) => (
                  <div key={fact.label}>
                    <dt className="text-[#a69f95]">{fact.label}</dt>
                    <dd className="break-all text-[#f5f2ed]">{fact.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {step.link && (
              <a
                href={step.link.href}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-flex min-h-11 items-center text-[#e05a4b] hover:text-[#f0806f]"
              >
                {step.link.label} ↗
              </a>
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}
