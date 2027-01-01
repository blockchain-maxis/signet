'use client';
import { motion } from 'framer-motion';
import { SectionLabel } from '../components/section-label';
import { easeSignet } from '../lib/tokens';

/**
 * Real contracts with a signed result on the attestation registry. Each row
 * opens the live verdict page, so nothing here is a mockup.
 */
const RESULTS = [
  {
    name: 'Blend lending pool',
    network: 'Mainnet',
    address: 'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD',
    finding: 'GitHub signed this build. The source is in Blend’s own repository.',
  },
  {
    name: 'Reflector price feed',
    network: 'Mainnet',
    address: 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN',
    finding: 'GitHub signed this build. The source is in Reflector’s own repository.',
  },
  {
    name: 'Signet’s handle registry',
    network: 'Testnet',
    address: 'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
    finding: 'Ours, and it does not say where its code came from. Signet reports that too.',
  },
] as const;

const STEPS = [
  {
    title: 'Read the live code',
    body: 'Signet reads the contract’s code from Stellar and takes its fingerprint.',
  },
  {
    title: 'Find the source',
    body: 'Some contracts name their public repository inside the code. Signet asks GitHub whether that repository produced this exact build, and checks the signature on the answer.',
  },
  {
    title: 'Sign the result',
    body: 'The result is signed on Stellar. Anyone can open that transaction or read the result without using this site.',
  },
] as const;

const reveal = {
  initial: { opacity: 0, y: 16 },
  whileInView: { opacity: 1, y: 0 },
  viewport: { once: true, amount: 0.2 },
  transition: { duration: 0.8, ease: easeSignet },
} as const;

export function Results() {
  return (
    <section className="relative px-8 py-28 md:px-14">
      <motion.div {...reveal}>
        <SectionLabel>Signed results</SectionLabel>
        <h2
          className="mt-6 max-w-[820px] text-balance text-[40px] font-bold leading-[1.02] tracking-[-0.025em] text-[#f5f4ee] md:text-[64px]"
          style={{ fontFamily: 'var(--font-display)' }}
        >
          Three contracts, checked.
        </h2>
      </motion.div>

      <ul className="mt-14 border-b border-[#1f1d19]">
        {RESULTS.map((r) => (
          <motion.li key={r.address} {...reveal} className="border-t border-[#1f1d19]">
            <a
              href={`/verify/${r.address}`}
              className="group grid gap-3 py-8 transition-colors hover:bg-[#100f0c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b] md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)_auto] md:items-baseline md:gap-10"
            >
              <span>
                <span
                  className="block text-[22px] font-medium tracking-[-0.015em] text-[#f5f4ee] md:text-[26px]"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  {r.name}
                </span>
                <span
                  className="mt-2 block text-[12px] text-[#8a8779]"
                  style={{ fontFamily: 'var(--font-mono)' }}
                >
                  {r.network} · {r.address.slice(0, 6)}…{r.address.slice(-6)}
                </span>
              </span>
              <span
                className="max-w-[460px] text-[15px] leading-[1.65] text-[#b8b5a8]"
                style={{ fontFamily: 'var(--font-body)' }}
              >
                {r.finding}
              </span>
              <span className="text-[14px] text-[#f5f4ee] underline decoration-[#8b1a1a] underline-offset-8 transition-colors group-hover:decoration-[#f5f4ee]">
                See the result
              </span>
            </a>
          </motion.li>
        ))}
      </ul>

      <motion.div
        {...reveal}
        className="mt-28 grid gap-12 md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] md:gap-16"
      >
        <div>
          <h2
            className="text-balance text-[32px] font-bold leading-[1.05] tracking-[-0.02em] text-[#f5f4ee] md:text-[44px]"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            How a check works.
          </h2>
          <p
            className="mt-6 max-w-[400px] text-[15px] leading-[1.65] text-[#8a8779]"
            style={{ fontFamily: 'var(--font-body)' }}
          >
            Knowing where code came from does not make it safe. Today there is one verifier and the
            Signet team runs it. It checks GitHub’s signature and does not rebuild the code itself.
          </p>
        </div>
        <ol>
          {STEPS.map((s) => (
            <li
              key={s.title}
              className="border-t border-[#1f1d19] py-7 first:border-t-0 first:pt-0"
            >
              <h3
                className="text-[20px] font-medium tracking-[-0.01em] text-[#f5f4ee]"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                {s.title}
              </h3>
              <p
                className="mt-2 max-w-[560px] text-[15px] leading-[1.65] text-[#b8b5a8]"
                style={{ fontFamily: 'var(--font-body)' }}
              >
                {s.body}
              </p>
            </li>
          ))}
        </ol>
      </motion.div>
    </section>
  );
}
