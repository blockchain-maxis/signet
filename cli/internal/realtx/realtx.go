// Package realtx finds a contract's recent real transactions and turns them
// into replays (#635, #636).
//
// A saved suite covers what the developer thought of; the contract's real
// traffic covers what its users do. RPC cannot search transactions by
// footprint, so three imperfect sources are combined, and every transaction
// says which found it:
//
//   - events: getEvents for the contract over the RPC's retention window,
//     then getTransaction for each one. Finds only transactions in which
//     the contract emitted an event.
//   - scan (opt-in, bounded): getTransactions over the last N ledgers,
//     keeping those whose host function calls the contract. Slow.
//   - indexer: transaction hashes a Signet deployment indexed for the
//     contract, fetched from RPC while still inside retention.
//
// The newest successful invocations are kept, deduplicated, and cached in
// the fork's txs bucket. A transaction found but no longer retrievable is
// reported as such, never dropped silently.
package realtx

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/blockchain-maxis/signet/cli/internal/rpc"
)

// Source is how a transaction was found.
type Source string

const (
	SourceEvents  Source = "events"
	SourceScan    Source = "scan"
	SourceIndexer Source = "indexer"
)

// RPC is the slice of the Stellar RPC client collection uses.
type RPC interface {
	GetHealth(ctx context.Context) (rpc.Health, error)
	GetEvents(ctx context.Context, req rpc.EventsRequest) (rpc.Events, error)
	GetTransactions(ctx context.Context, startLedger uint32, cursor string, limit int) (rpc.Transactions, error)
	GetTransaction(ctx context.Context, hash string) (rpc.Transaction, error)
}

// Decoded is the part of tx_decode's answer (#532) a replay needs.
type Decoded struct {
	SourceAccount      string `json:"source_account"`
	TransactionDataXDR string `json:"transaction_data_xdr,omitempty"`
	HostFunction       struct {
		Kind       *string `json:"kind"`
		Replayable bool    `json:"replayable"`
		Reason     string  `json:"reason,omitempty"`
		ContractID string  `json:"contract_id,omitempty"`
		Function   string  `json:"function,omitempty"`
		Args       []struct {
			XDR string `json:"xdr"`
		} `json:"args,omitempty"`
	} `json:"host_function"`
	Result *OnChain `json:"result,omitempty"`
}

// OnChain is what the transaction did on-chain, from its meta.
type OnChain struct {
	ReturnValue *XDRValue      `json:"return_value"`
	Events      []OnChainEvent `json:"events"`
}

// XDRValue is a decoded value with its XDR.
type XDRValue struct {
	XDR string `json:"xdr"`
}

// OnChainEvent is one event in the meta.
type OnChainEvent struct {
	Type       string  `json:"type"`
	ContractID *string `json:"contract_id"`
	EventXDR   string  `json:"event_xdr"`
}

// Decoder runs tx_decode on an envelope and its meta.
type Decoder func(ctx context.Context, envelopeXDR, resultMetaXDR string) (Decoded, error)

// Cache is where fetched transactions are kept: the fork's txs bucket.
type Cache interface {
	PutTx(hash string, raw []byte) error
	Tx(hash string) ([]byte, error)
}

// Options says what to collect.
type Options struct {
	Contract string
	// Limit keeps the newest Limit successful invocations (recent_transactions).
	Limit int
	// ScanLedgers turns on the ledger scan over the last N ledgers; 0 is off.
	ScanLedgers uint32
	// Indexed returns transaction hashes a Signet deployment indexed for the
	// contract; nil is off.
	Indexed func(ctx context.Context) ([]string, error)
	Decode  Decoder
	// Cache, when set, is read before and written after each getTransaction.
	Cache Cache
	// IncludeFailed keeps transactions that failed on-chain, whose replay
	// is checked to fail too.
	IncludeFailed bool
}

// Tx is one real transaction to replay.
type Tx struct {
	Hash    string
	Ledger  uint32
	Sources []Source
	Decoded Decoded
	// Failed is set on a transaction that failed on-chain.
	Failed bool
}

// Function is the contract function the transaction called.
func (t Tx) Function() string { return t.Decoded.HostFunction.Function }

// ArgsXDR are its arguments, exactly as it sent them.
func (t Tx) ArgsXDR() []string {
	out := make([]string, len(t.Decoded.HostFunction.Args))
	for i, a := range t.Decoded.HostFunction.Args {
		out[i] = a.XDR
	}
	return out
}

// Left is a transaction found but not replayed, and why.
type Left struct {
	Hash    string   `json:"hash"`
	Ledger  uint32   `json:"ledger,omitempty"`
	Sources []Source `json:"sources"`
	Reason  string   `json:"reason"`
}

// Report is what collection found.
type Report struct {
	// Transactions are the newest successful invocations, newest first.
	Transactions []Tx
	// NotRetrievable were found (by the indexer, mostly) but are gone from
	// the RPC: outside its retention window.
	NotRetrievable []Left
	// Skipped are retrievable but not replayed: failed on-chain, not an
	// InvokeContract, or calling the contract through another.
	Skipped []Left
	// PerSource counts the transactions each source found.
	PerSource map[Source]int
	// From and To are the ledgers the RPC still had: the window covered.
	From, To uint32
	// EventsFrom is the oldest ledger whose events were read. Events are read
	// newest first and only until there are enough to replay, so on a busy
	// contract it is above From; To+1 when none were read.
	EventsFrom uint32
	// EventsInPart is set when ledger EventsFrom alone held more events than
	// could be read, and only its first ones were.
	EventsInPart bool
}

// Summary is the report in one line: counts per source and the window.
func (r Report) Summary() string {
	var parts []string
	for _, s := range []Source{SourceEvents, SourceScan, SourceIndexer} {
		if n, ok := r.PerSource[s]; ok {
			parts = append(parts, fmt.Sprintf("%d by %s", n, s))
		}
	}
	line := fmt.Sprintf("%d real transaction%s to replay (ledgers %d–%d)", len(r.Transactions), plural(len(r.Transactions)), r.From, r.To)
	if len(parts) > 0 {
		line += ": found " + strings.Join(parts, ", ")
	}
	if _, ok := r.PerSource[SourceEvents]; ok && r.EventsFrom > r.From {
		line += "; " + r.eventsRead()
	}
	if n := len(r.NotRetrievable); n > 0 {
		line += fmt.Sprintf("; %d no longer retrievable", n)
	}
	if n := len(r.Skipped); n > 0 {
		line += fmt.Sprintf("; %d skipped", n)
	}
	return line
}

// eventsRead says how much of the window's events were read, when not all.
func (r Report) eventsRead() string {
	window := r.To - r.From + 1
	if r.EventsFrom > r.To {
		return fmt.Sprintf("events read for none of the window's %d ledgers", window)
	}
	line := fmt.Sprintf("events read for the newest %d of the window's %d ledgers (%d–%d)", r.To-r.EventsFrom+1, window, r.EventsFrom, r.To)
	if r.EventsInPart {
		line += fmt.Sprintf(", ledger %d only in part", r.EventsFrom)
	}
	return line
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

const (
	// eventPages bounds the getEvents pages one collection reads.
	eventPages = 50
	pageSize   = 200
	// firstSpan is how many of the newest ledgers the first search for
	// events covers. Each search after it covers twice as many, up to
	// maxSpan.
	firstSpan = 16
	// maxSpan keeps a search under the public RPC's real getEvents span
	// limit, found at about 10,700 ledgers, past which it answers with no
	// events rather than an error (docs/ENVIRONMENT.md,
	// INDEXER_EVENT_WINDOW_LEDGERS, which keeps the same margin).
	maxSpan = 8000
)

type candidate struct {
	ledger  uint32
	sources []Source
	tx      *rpc.Transaction
	decoded *Decoded
	// fetched is set when tx came from getTransaction, which caches what it
	// should and nothing else.
	fetched bool
}

// Collect finds the contract's recent real transactions.
func Collect(ctx context.Context, client RPC, opts Options) (Report, error) {
	health, err := client.GetHealth(ctx)
	if err != nil {
		return Report{}, err
	}
	report := Report{PerSource: map[Source]int{}, To: health.LatestLedger, From: health.OldestLedger}
	if health.LedgerRetentionWindow > 0 && health.LatestLedger >= health.LedgerRetentionWindow {
		report.From = max(report.From, health.LatestLedger-health.LedgerRetentionWindow+1)
	}

	found := map[string]*candidate{}
	add := func(hash string, ledger uint32, source Source) *candidate {
		c, ok := found[hash]
		if !ok {
			c = &candidate{ledger: ledger}
			found[hash] = c
		}
		if ledger > 0 {
			c.ledger = ledger
		}
		if !slices.Contains(c.sources, source) {
			c.sources = append(c.sources, source)
			report.PerSource[source]++
		}
		return c
	}

	// Source 1: the contract's events, newest first.
	//
	// getEvents pages forward only: it has a startLedger and an endLedger and
	// no order to read in. So the newest ledgers are searched first, in spans
	// that double, and the search stops once it has found enough
	// transactions to replay: any found further back would be older than all
	// of them. A span with more events than the pages left is searched again
	// at half the size, so what has been read is always every event of the
	// newest ledgers and never a stretch of older ones with a gap above it.
	// A search gets at most half the pages left, so that one too dense to
	// finish leaves pages for the narrower one; a single ledger too dense for
	// every page left is read in part, and the report says so.
	report.PerSource[SourceEvents] = 0
	report.EventsFrom = report.To + 1
	pages, span, replayable := eventPages, uint32(firstSpan), 0
	for report.EventsFrom > report.From && pages > 0 && (opts.Limit < 0 || replayable < opts.Limit) {
		hi := report.EventsFrom
		lo := report.From
		if hi-lo > span {
			lo = hi - span
		}
		budget := max(1, (pages+1)/2)
		if hi-lo == 1 {
			budget = pages
		}
		events, used, complete, err := readEvents(ctx, client, opts.Contract, &report, lo, hi, budget)
		pages -= used
		if err != nil {
			return Report{}, err
		}
		if !complete && hi-lo > 1 {
			span = max(1, (hi-lo)/2)
			continue
		}
		slices.SortStableFunc(events, func(a, b rpc.Event) int { return int(b.Ledger) - int(a.Ledger) })
		for _, e := range events {
			if opts.Limit >= 0 && replayable >= opts.Limit {
				break
			}
			if _, seen := found[e.TxHash]; seen {
				add(e.TxHash, e.Ledger, SourceEvents)
				continue
			}
			c := add(e.TxHash, e.Ledger, SourceEvents)
			if opts.Limit < 0 {
				continue
			}
			ok, err := willReplay(ctx, client, opts, e.TxHash, c)
			if err != nil {
				return Report{}, err
			}
			if ok {
				replayable++
			}
		}
		report.EventsFrom = max(lo, report.From)
		if !complete {
			report.EventsInPart = true
			break
		}
		span = min(span*2, maxSpan)
	}

	// Source 2: a bounded scan of the newest ledgers, for transactions that
	// emitted nothing.
	if opts.ScanLedgers > 0 {
		report.PerSource[SourceScan] = 0
		start := report.From
		if report.To >= opts.ScanLedgers && report.To-opts.ScanLedgers+1 > start {
			start = report.To - opts.ScanLedgers + 1
		}
		cursor := ""
		for {
			page, err := client.GetTransactions(ctx, start, cursor, pageSize)
			if err != nil {
				return Report{}, fmt.Errorf("getTransactions: %w", err)
			}
			for i := range page.Transactions {
				t := page.Transactions[i]
				replayable := t.Status == "SUCCESS" || t.Status == "FAILED" && opts.IncludeFailed
				if t.Ledger > report.To || !replayable || t.EnvelopeXDR == "" {
					continue
				}
				decoded, err := opts.Decode(ctx, t.EnvelopeXDR, t.ResultMetaXDR)
				if err != nil || decoded.HostFunction.ContractID != opts.Contract {
					continue
				}
				c := add(t.TxHash, t.Ledger, SourceScan)
				c.tx, c.decoded = &t, &decoded
			}
			if len(page.Transactions) < pageSize || page.Cursor == "" || page.Cursor == cursor {
				break
			}
			cursor = page.Cursor
		}
	}

	// Source 3: what a Signet deployment indexed.
	if opts.Indexed != nil {
		report.PerSource[SourceIndexer] = 0
		hashes, err := opts.Indexed(ctx)
		if err != nil {
			return Report{}, fmt.Errorf("the Signet indexer: %w", err)
		}
		for _, h := range hashes {
			add(h, 0, SourceIndexer)
		}
	}

	hashes := make([]string, 0, len(found))
	for h := range found {
		hashes = append(hashes, h)
	}
	slices.Sort(hashes)
	if err := prefetch(ctx, client, opts.Cache, found, concurrency()); err != nil {
		return Report{}, err
	}
	for _, hash := range hashes {
		c := found[hash]
		if c.fetched && c.tx.Ledger > 0 {
			c.ledger = c.tx.Ledger
		}
		left := Left{Hash: hash, Ledger: c.ledger, Sources: c.sources}
		if c.tx == nil {
			if err := fetchInto(ctx, client, opts.Cache, hash, c); err != nil {
				return Report{}, err
			}
		}
		if c.fetched {
			left.Ledger = c.ledger
		} else if opts.Cache != nil {
			if raw, err := json.Marshal(c.tx); err == nil {
				_ = opts.Cache.PutTx(hash, raw)
			}
		}
		switch c.tx.Status {
		case "SUCCESS":
		case "NOT_FOUND":
			left.Reason = fmt.Sprintf("not retrievable: outside the RPC's retention window (ledgers %d–%d)", report.From, report.To)
			report.NotRetrievable = append(report.NotRetrievable, left)
			continue
		case "FAILED":
			if opts.IncludeFailed {
				break
			}
			left.Reason = "failed on-chain (include_failed replays it)"
			report.Skipped = append(report.Skipped, left)
			continue
		default:
			left.Reason = "failed on-chain (" + strings.ToLower(c.tx.Status) + ")"
			report.Skipped = append(report.Skipped, left)
			continue
		}
		if c.decoded == nil {
			decoded, err := opts.Decode(ctx, c.tx.EnvelopeXDR, c.tx.ResultMetaXDR)
			if err != nil {
				left.Reason = "could not be decoded: " + err.Error()
				report.Skipped = append(report.Skipped, left)
				continue
			}
			c.decoded = &decoded
		}
		hf := c.decoded.HostFunction
		switch {
		case !hf.Replayable:
			left.Reason = "not replayable: " + hf.Reason
			report.Skipped = append(report.Skipped, left)
			continue
		case hf.ContractID != opts.Contract:
			left.Reason = fmt.Sprintf("called the contract through %s, not directly", short(hf.ContractID))
			report.Skipped = append(report.Skipped, left)
			continue
		}
		report.Transactions = append(report.Transactions, Tx{Hash: hash, Ledger: c.ledger, Sources: c.sources, Decoded: *c.decoded, Failed: c.tx.Status == "FAILED"})
	}
	slices.SortFunc(report.Transactions, func(a, b Tx) int {
		if a.Ledger != b.Ledger {
			return int(b.Ledger) - int(a.Ledger)
		}
		return strings.Compare(a.Hash, b.Hash)
	})
	if opts.Limit >= 0 && len(report.Transactions) > opts.Limit {
		report.Transactions = report.Transactions[:opts.Limit]
	}
	return report, nil
}

// rangeError is how an RPC refuses a startLedger outside its window:
// "startLedger must be within the ledger range: 5276464 - 5397423".
var rangeError = regexp.MustCompile(`ledger range: (\d+) - \d+`)

// outOfRange is the oldest ledger an RPC named when it refused a
// startLedger as out of its range.
func outOfRange(err error) (uint32, bool) {
	if err == nil {
		return 0, false
	}
	m := rangeError.FindStringSubmatch(err.Error())
	if m == nil {
		return 0, false
	}
	n, perr := strconv.ParseUint(m[1], 10, 32)
	return uint32(n), perr == nil
}

// readEvents reads the contract's events in ledgers lo to hi-1, in at most
// pages pages. complete is false when the pages ran out first.
func readEvents(ctx context.Context, client RPC, contract string, report *Report, lo, hi uint32, pages int) (events []rpc.Event, used int, complete bool, err error) {
	cursor := ""
	for used < pages {
		req := rpc.EventsRequest{Filters: []rpc.EventFilter{{Type: "contract", ContractIDs: []string{contract}}}, Limit: pageSize}
		if cursor == "" {
			// endLedger is exclusive, and a request with a cursor carries
			// neither ledger (Stellar RPC getEvents).
			req.StartLedger, req.EndLedger = lo, hi
		} else {
			req.Cursor = cursor
		}
		page, err := client.GetEvents(ctx, req)
		used++
		if oldest, ok := outOfRange(err); ok && cursor == "" && oldest > lo {
			// The window moved between getHealth and getEvents: start
			// where the RPC says it now starts.
			report.From = max(report.From, oldest)
			if oldest >= hi {
				return events, used, true, nil
			}
			lo, req.StartLedger = oldest, oldest
			page, err = client.GetEvents(ctx, req)
			used++
		}
		if err != nil {
			return nil, used, false, fmt.Errorf("getEvents: %w", err)
		}
		for _, e := range page.Events {
			if e.Ledger >= hi {
				// A page read on from a cursor runs past the span, into
				// ledgers already read.
				return events, used, true, nil
			}
			events = append(events, e)
		}
		if len(page.Events) < pageSize || page.Cursor == "" || page.Cursor == cursor {
			return events, used, true, nil
		}
		cursor = page.Cursor
	}
	return events, used, false, nil
}

// willReplay fetches and decodes a transaction its events found, and reports
// whether Collect will replay it. What it cannot decode is decoded again, and
// reported, with the rest.
func willReplay(ctx context.Context, client RPC, opts Options, hash string, c *candidate) (bool, error) {
	if c.tx == nil {
		if err := fetchInto(ctx, client, opts.Cache, hash, c); err != nil {
			return false, err
		}
	}
	if c.tx.Status != "SUCCESS" && (c.tx.Status != "FAILED" || !opts.IncludeFailed) {
		return false, nil
	}
	if c.decoded == nil {
		decoded, err := opts.Decode(ctx, c.tx.EnvelopeXDR, c.tx.ResultMetaXDR)
		if err != nil {
			return false, nil
		}
		c.decoded = &decoded
	}
	hf := c.decoded.HostFunction
	return hf.Replayable && hf.ContractID == opts.Contract, nil
}

// fetchInto reads a candidate's transaction with fetch.
func fetchInto(ctx context.Context, client RPC, cache Cache, hash string, c *candidate) error {
	t, err := fetch(ctx, client, cache, hash)
	if err != nil {
		return fmt.Errorf("getTransaction %s: %w", short(hash), err)
	}
	c.tx, c.fetched = &t, true
	if t.Ledger > 0 {
		c.ledger = t.Ledger
	}
	return nil
}

// fetch reads a transaction from the cache, or from RPC into the cache. A
// transaction RPC no longer has is not cached: it may be another RPC's;
// only a final status is.
func fetch(ctx context.Context, client RPC, cache Cache, hash string) (rpc.Transaction, error) {
	if cache != nil {
		if raw, err := cache.Tx(hash); err == nil && raw != nil {
			var t rpc.Transaction
			if json.Unmarshal(raw, &t) == nil && t.Status != "" {
				return t, nil
			}
		}
	}
	t, err := client.GetTransaction(ctx, hash)
	if err != nil {
		return rpc.Transaction{}, err
	}
	if cache != nil && (t.Status == "SUCCESS" || t.Status == "FAILED") {
		if raw, err := json.Marshal(t); err == nil {
			_ = cache.PutTx(hash, raw)
		}
	}
	return t, nil
}

func short(s string) string {
	if len(s) > 12 {
		return s[:4] + "…" + s[len(s)-4:]
	}
	return s
}
