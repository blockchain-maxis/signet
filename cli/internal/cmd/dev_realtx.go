package cmd

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"

	"github.com/blockchain-maxis/signet/cli/internal/dev"
	"github.com/blockchain-maxis/signet/cli/internal/devconfig"
	"github.com/blockchain-maxis/signet/cli/internal/realtx"
	"github.com/blockchain-maxis/signet/cli/internal/rpc"
	"github.com/blockchain-maxis/signet/cli/internal/simulator"
)

// recentTransactions is [replay] recent_transactions: off when the file
// does not set it (signet dev init writes 20).
func recentTransactions(f *devconfig.File) int {
	if f == nil || f.Replay.RecentTransactions == nil {
		return 0
	}
	return *f.Replay.RecentTransactions
}

// collectReal finds the contract's newest limit real transactions (#635)
// and keeps them as replays (#636) that every cycle runs after the saved
// calls, and prefetches what they read. Not finding them is a warning: the
// saved calls still run. So is a failed prefetch: each replay then fetches
// what it reads. It returns what was found, nil when collection was off or
// failed.
func (s *devSession) collectReal(ctx context.Context, client *rpc.Client, network, contract string, limit int, includeFailed bool, scan uint32, progress func(string)) *realtx.Report {
	s.prefetchedKeys = 0
	if limit == 0 {
		return nil
	}
	protocol := s.manifest.Protocol
	decode := func(ctx context.Context, envelope, meta string) (realtx.Decoded, error) {
		var out simulator.TxDecodeResult
		s.mu.Lock()
		_, err := callSimulator(ctx, s.sim, simulator.TypeTxDecode, simulator.TxDecodeParams{LedgerProtocol: &protocol, TransactionXDR: envelope, ResultMetaXDR: meta}, &out)
		s.mu.Unlock()
		var d realtx.Decoded
		if err == nil {
			err = json.Unmarshal(out.Transaction, &d)
		}
		return d, err
	}
	report, err := realtx.Collect(ctx, client, realtx.Options{
		Contract: contract, Limit: limit, ScanLedgers: scan, Decode: decode, Cache: s.cache,
		IncludeFailed: includeFailed,
	})
	if err != nil {
		progress("warning: no real transactions to replay: " + err.Error())
		return nil
	}
	progress(report.Summary())
	for _, l := range append(report.NotRetrievable, report.Skipped...) {
		progress(fmt.Sprintf("  %s: %s", shorten(l.Hash, 4, 4), l.Reason))
	}
	s.real = make([]dev.Replay, len(report.Transactions))
	for i, t := range report.Transactions {
		s.real[i] = dev.Replay{Name: t.Label(), Params: t.Params(), Real: &dev.RealTx{Tx: t, Link: realtx.Link(network, t.Hash)}}
	}
	if n, err := s.prefetchReal(ctx, report.Transactions); err != nil {
		progress("warning: replays will fetch their own ledger entries: " + err.Error())
	} else {
		s.prefetchedKeys = n
	}
	return &report
}

// prefetchReal fetches the footprints of txs in one pass, so that every
// replay reads the ledger as it was then, and returns how many keys that was.
func (s *devSession) prefetchReal(ctx context.Context, txs []realtx.Tx) (int, error) {
	keys := map[string]struct{}{}
	for _, t := range txs {
		if t.Decoded.TransactionDataXDR == "" {
			return 0, fmt.Errorf("transaction %s has no SorobanTransactionData", shorten(t.Hash, 4, 4))
		}
		var resources simulator.TxResourcesResult
		s.mu.Lock()
		_, err := callSimulator(ctx, s.sim, simulator.TypeTxResources, simulator.TxResourcesParams{
			TransactionDataXDR: t.Decoded.TransactionDataXDR,
		}, &resources)
		s.mu.Unlock()
		if err != nil {
			return 0, fmt.Errorf("reading the footprint of transaction %s: %w", shorten(t.Hash, 4, 4), err)
		}
		for _, key := range slices.Concat(resources.ReadOnly, resources.ReadWrite) {
			keys[key] = struct{}{}
		}
	}
	if len(keys) == 0 {
		return 0, nil
	}
	if err := s.fetcher.Prefetch(slices.Sorted(maps.Keys(keys))); err != nil {
		return 0, fmt.Errorf("prefetching footprints: %w", err)
	}
	return len(keys), nil
}

// replays are what a cycle runs: the saved calls, then the real
// transactions.
func (s *devSession) replays(f *devconfig.File) []dev.Replay {
	return append(devReplays(f), s.real...)
}
