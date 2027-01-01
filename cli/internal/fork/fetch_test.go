package fork

import (
	"context"
	"reflect"
	"testing"

	"github.com/blockchain-maxis/signet/cli/internal/rpc"
)

type recordingEntrySource struct {
	calls [][]string
}

func (r *recordingEntrySource) GetLedgerEntries(_ context.Context, keys []string) (rpc.LedgerEntries, error) {
	r.calls = append(r.calls, append([]string(nil), keys...))
	return rpc.LedgerEntries{
		LatestLedger: 110,
		Entries: []rpc.LedgerEntry{
			{Key: "k1", XDR: "entry-1", LastModifiedLedgerSeq: 90},
			{Key: "k2", XDR: "entry-2", LastModifiedLedgerSeq: 105},
			{Key: "k3", XDR: "entry-3", LastModifiedLedgerSeq: 95},
		},
	}, nil
}

func TestPrefetchesRealTransactionFootprintUnionBeforeReplay(t *testing.T) {
	cache, err := Create(t.TempDir(), Manifest{
		Passphrase: "Test SDF Network ; September 2015",
		Contract:   "CABC",
		ForkLedger: 100,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cache.Close() }()

	source := &recordingEntrySource{}
	fetcher := &Fetcher{Ctx: context.Background(), Cache: cache, RPC: source, ForkLedger: 100}
	footprints := [][]string{
		{"k1", "missing"},
		{"k1", "k2"},
		{"k3", "missing"},
	}
	union := []string{"k1", "k2", "k3", "missing"}
	if err := fetcher.Prefetch(union); err != nil {
		t.Fatal(err)
	}
	if len(source.calls) != 1 || !reflect.DeepEqual(source.calls[0], union) {
		t.Fatalf("prefetch RPC calls = %v, want one call with %v", source.calls, union)
	}

	for _, keys := range footprints {
		if _, err := fetcher.Fetch(keys); err != nil {
			t.Fatal(err)
		}
	}
	if len(source.calls) != 1 {
		t.Fatalf("replays made %d RPC calls, want none after prefetch", len(source.calls)-1)
	}
	_, absent, err := cache.Lookup([]string{"missing"})
	if err != nil {
		t.Fatal(err)
	}
	if !absent["missing"] {
		t.Fatal("the missing footprint key was not recorded absent")
	}
	if drift := fetcher.Drift(); drift.Count() != 1 || !reflect.DeepEqual(drift.Keys, []string{"k2"}) {
		t.Fatalf("drift = %+v, want k2 reported exactly once", drift)
	}
	if got := fetcher.ReadKeys(); !reflect.DeepEqual(got, union) {
		t.Fatalf("ReadKeys() = %v, want %v", got, union)
	}
}
