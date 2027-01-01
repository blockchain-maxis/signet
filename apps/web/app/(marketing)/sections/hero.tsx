'use client';
import { useRef } from 'react';
import { motion, useScroll, useTransform } from 'framer-motion';
import { Seal } from '../components/seal';
import { SignetMonogram } from '../components/signet-monogram';
import { ConnectWallet } from '../components/connect-wallet';
import { STELLAR_NETWORK_NAME } from '@/lib/network';

export function Hero() {
  const containerRef = useRef<HTMLDivElement>(null);
  const { scrollY } = useScroll();

  const sealScrollRotate = useTransform(scrollY, [0, 1000], [0, 40]);
  const sealScale = useTransform(scrollY, [0, 600], [1, 0.94]);
  const sealOpacity = useTransform(scrollY, [0, 600], [1, 0.5]);
  const heroFade = useTransform(scrollY, [0, 500], [1, 0.3]);

  return (
    <div ref={containerRef} className="relative min-h-screen overflow-hidden">
      {/* Vignette — hero only */}
      <div
        className="pointer-events-none fixed inset-0 z-20"
        style={{
          background:
            'radial-gradient(ellipse 80% 70% at 50% 45%, transparent 0%, transparent 40%, #0a0908 100%)',
        }}
      />

      {/* Nav */}
      <nav className="relative z-40 flex items-center justify-between px-8 py-7 md:px-14 md:py-9">
        <a href="/" className="group flex items-center gap-3">
          <SignetMonogram className="h-6 w-6 text-[#f5f4ee]" />
          <span className="text-[15px] font-medium tracking-tight">Signet</span>
        </a>
        <div
          className="hidden gap-9 text-[11px] uppercase tracking-[0.22em] text-[#8a8779] md:flex"
          style={{ fontFamily: 'var(--font-mono)' }}
        >
          <a
            href="/verify"
            className="transition-colors hover:text-[#f5f4ee] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8b1a1a] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0908]"
          >
            Check a contract
          </a>
          <a
            href="/how-it-works"
            className="transition-colors hover:text-[#f5f4ee] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8b1a1a] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0908]"
          >
            How it works
          </a>
          <a
            href="/handles"
            className="transition-colors hover:text-[#f5f4ee] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8b1a1a] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0908]"
          >
            Handles
          </a>
        </div>
        <ConnectWallet
          variant="nav"
          className="text-[11px] uppercase tracking-[0.22em] text-[#f5f4ee] disabled:opacity-50"
        />
      </nav>

      {/* Hero */}
      <motion.section
        style={{ opacity: heroFade }}
        className="relative z-10 mx-auto grid max-w-[1480px] grid-cols-1 items-center gap-12 px-8 pb-32 pt-8 md:min-h-[calc(100vh-220px)] md:grid-cols-[1.15fr_1fr] md:gap-10 md:px-14 md:pb-16 md:pt-4 lg:gap-20"
      >
        {/* LEFT — copy */}
        <div className="relative">
          <motion.div
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
            className="flex items-center gap-3 text-[11px] uppercase tracking-[0.26em] text-[#8a8779]"
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            <span className="relative inline-flex h-1.5 w-1.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#8b1a1a] opacity-70" />
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-[#8b1a1a]" />
            </span>
            Stellar
            <span className="text-[var(--text-faint)]">/</span>
            Soroban
            <span className="text-[var(--text-faint)]">/</span>
            <span className="text-[var(--text-muted)]">{STELLAR_NETWORK_NAME}</span>
          </motion.div>

          <h1
            style={{
              fontFamily: 'var(--font-display)',
              fontWeight: 700,
              lineHeight: '0.96',
              letterSpacing: '-0.025em',
            }}
            className="mt-8 text-[48px] text-[#f5f4ee] md:text-[64px] lg:text-[72px]"
          >
            <span className="block overflow-hidden">
              <motion.span
                initial={{ y: '125%' }}
                animate={{ y: '0%' }}
                transition={{ duration: 1, delay: 0.1, ease: [0.16, 1, 0.3, 1] }}
                className="block"
              >
                See who built
              </motion.span>
            </span>
            <span className="block overflow-hidden">
              <motion.span
                initial={{ y: '125%' }}
                animate={{ y: '0%' }}
                transition={{ duration: 1, delay: 0.22, ease: [0.16, 1, 0.3, 1] }}
                className="block"
              >
                the contract
              </motion.span>
            </span>
            <span className="-mb-[0.2em] block overflow-hidden pb-[0.2em] pt-2 md:pt-4">
              <motion.span
                initial={{ y: '125%' }}
                animate={{ y: '0%' }}
                transition={{ duration: 1, delay: 0.42, ease: [0.16, 1, 0.3, 1] }}
                className="block text-[#b8b5a8]"
              >
                you&apos;re trusting.
              </motion.span>
            </span>
          </h1>

          <motion.p
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.8, delay: 0.8, ease: [0.16, 1, 0.3, 1] }}
            className="mt-12 max-w-[460px] text-[15px] leading-[1.65] tracking-[-0.005em] text-[#8a8779]"
            style={{ fontFamily: 'var(--font-body)' }}
          >
            Paste a contract address. Signet shows which code it was built from and who signed that
            check, with a link to the signature on Stellar. If nobody has checked it, Signet says
            so.
          </motion.p>

          {/* A plain GET form, so the check works before the page's scripts have loaded. */}
          <motion.form
            method="GET"
            action="/verify"
            noValidate
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.8, delay: 0.9, ease: [0.16, 1, 0.3, 1] }}
            className="mt-10 max-w-[560px]"
          >
            <label
              htmlFor="hero-verify-input"
              className="block text-[12px] text-[#b8b5a8]"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Contract address, code hash or explorer link
            </label>
            <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:gap-0">
              <input
                id="hero-verify-input"
                name="q"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="C…"
                className="min-h-[52px] min-w-0 flex-1 border border-[#3d3a33] bg-[#141210] px-4 text-[14px] text-[#f5f4ee] transition-colors placeholder:text-[#8a8779] hover:border-[#8a8779] focus-visible:border-[#f5f4ee] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0908]"
                style={{ fontFamily: 'var(--font-mono)' }}
              />
              <button
                type="submit"
                className="min-h-[52px] bg-[#f5f4ee] px-7 text-[14px] font-medium text-[#0a0908] transition duration-200 hover:bg-[#c2410c] hover:text-[#f5f4ee] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0908] active:translate-y-px"
              >
                Check contract
              </button>
            </div>
          </motion.form>

          <motion.div
            id="claim"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.8, delay: 1, ease: [0.16, 1, 0.3, 1] }}
            className="mt-8 flex flex-wrap items-center gap-x-7 gap-y-1 scroll-mt-24"
          >
            <ConnectWallet
              variant="cta"
              className="group inline-flex min-h-11 items-center gap-2.5 text-[12px] uppercase tracking-[0.18em] text-[#f5f4ee] underline decoration-[#8b1a1a] underline-offset-8 transition-colors hover:decoration-[#f5f4ee] disabled:opacity-60"
            />
            <a
              href="/handles"
              className="group inline-flex items-center gap-2.5 px-1 py-4 text-[12px] uppercase tracking-[0.18em] text-[#b8b5a8] transition-colors hover:text-[#f5f4ee]"
              style={{ fontFamily: 'var(--font-mono)' }}
            >
              <span className="border-b border-[#3d3a33] pb-1 transition-colors group-hover:border-[#f5f4ee]">
                Browse the registry
              </span>
              <span className="text-[var(--text-muted)]">↗</span>
            </a>
          </motion.div>

          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 1, delay: 1.4 }}
            className="mt-16 flex items-center gap-5 text-[10px] uppercase tracking-[0.24em] text-[var(--text-muted)]"
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            <span className="h-px w-10 bg-[#3d3a33]" />
            <span>Every signed check is a transaction you can open</span>
          </motion.div>
        </div>

        {/* RIGHT — the seal */}
        <motion.div
          style={{ scale: sealScale, opacity: sealOpacity }}
          className="relative mx-auto flex aspect-square w-full max-w-[340px] items-center justify-center md:max-w-[560px] md:justify-self-end"
        >
          <Seal scrollRotate={sealScrollRotate} />
        </motion.div>
      </motion.section>
    </div>
  );
}
