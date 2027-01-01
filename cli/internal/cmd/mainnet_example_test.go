package cmd

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blockchain-maxis/signet/cli/internal/bundle"
	"github.com/blockchain-maxis/signet/cli/internal/dev"
	"github.com/blockchain-maxis/signet/cli/internal/jsonschema"
	"github.com/blockchain-maxis/signet/cli/internal/simulator"
	"github.com/blockchain-maxis/signet/cli/internal/upgradereport"
)

const mainnetBundleMaxBytes = 5 << 20 // 5 MB budget (#1202)

// summaryForMainnetBundle derives the plain-words upgradereport.Summary from a
// v2 upgrade bundle's report so tests can verify README headlines verbatim.
func summaryForMainnetBundle(b *bundle.Bundle) upgradereport.Summary {
	var minLedger, maxLedger uint32
	var resultsDiffer, eventsDiffer, lowFidelity int
	for _, r := range b.Report.Replays {
		if r.Ledger > 0 {
			if minLedger == 0 || r.Ledger < minLedger {
				minLedger = r.Ledger
			}
			if r.Ledger > maxLedger {
				maxLedger = r.Ledger
			}
		}
		if r.Group == "low-fidelity" {
			lowFidelity++
			continue
		}
		if r.Group == "breaking" {
			resultsDiffer++
		} else if r.Group == "behavioural" {
			eventsDiffer++
		}
	}
	days := 1
	if maxLedger > minLedger {
		// Stellar mainnet closes a ledger roughly every 5.2 seconds.
		if approx := int(math.Round(float64(maxLedger-minLedger) * 5.2 / 86400.0)); approx > 1 {
			days = approx
		}
	}
	return upgradereport.Summary{
		Replayed:      len(b.Report.Replays),
		Days:          days,
		ResultsDiffer: resultsDiffer,
		EventsDiffer:  eventsDiffer,
		LowFidelity:   lowFidelity,
	}
}

func TestMainnetWalkthroughBundlesAndReadmeHeadlines(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "examples", "upgrade-check-mainnet")
	readmeBytes, err := os.ReadFile(filepath.Join(dir, "README.md"))
	if err != nil {
		t.Fatal(err)
	}
	readme := string(readmeBytes)

	schema, err := jsonschema.Load(filepath.Join(root, "sandbox", "protocol", "schema", "v1", "bundle.json"))
	if err != nil {
		t.Fatal(err)
	}

	for _, patch := range []string{"breaking.patch", "harmless.patch"} {
		info, err := os.Stat(filepath.Join(dir, patch))
		if err != nil {
			t.Fatalf("missing %s: %v", patch, err)
		}
		if info.Size() == 0 {
			t.Fatalf("%s is empty", patch)
		}
	}

	cases := []struct {
		file       string
		wantResult string
		wantSpec   bool
	}{
		{file: "breaking.upgrade.json", wantResult: "failed", wantSpec: true},
		{file: "harmless.upgrade.json", wantResult: "passed", wantSpec: false},
	}

	for _, tc := range cases {
		path := filepath.Join(dir, tc.file)
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("%s: %v", tc.file, err)
		}
		if len(raw) >= mainnetBundleMaxBytes {
			t.Fatalf("%s is %d bytes; must stay under 5 MB (%d bytes)", tc.file, len(raw), mainnetBundleMaxBytes)
		}

		// Schema validation against sandbox/protocol/schema/v1/bundle.json.
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("%s: invalid json: %v", tc.file, err)
		}
		if errs := jsonschema.Validate(schema, schema, doc); len(errs) > 0 {
			t.Fatalf("%s does not match bundle.json:\n  %s", tc.file, strings.Join(errs, "\n  "))
		}

		// Canonical v2 bundleHash and structural invariants.
		b, err := loadBundle(path)
		if err != nil {
			t.Fatalf("%s: loadBundle failed: %v", tc.file, err)
		}
		if b.Version != bundle.Version {
			t.Fatalf("%s: version = %d, want %d", tc.file, b.Version, bundle.Version)
		}
		if b.Network.Name != "mainnet" {
			t.Fatalf("%s: network.name = %q, want mainnet", tc.file, b.Network.Name)
		}
		if len(b.Overrides) != 0 {
			t.Fatalf("%s: overrides = %d, want 0 (public chain state only)", tc.file, len(b.Overrides))
		}
		if len(b.Fork.Drifted) != 0 {
			t.Fatalf("%s: drifted = %d, want 0", tc.file, len(b.Fork.Drifted))
		}
		if len(b.Calls) < 20 {
			t.Fatalf("%s: calls = %d, want at least 20 real direct invocations", tc.file, len(b.Calls))
		}
		if b.Report == nil {
			t.Fatalf("%s: missing v2 report", tc.file)
		}
		if b.Report.Result != tc.wantResult {
			t.Fatalf("%s: report.result = %q, want %q", tc.file, b.Report.Result, tc.wantResult)
		}
		hasFailedSpec := false
		for _, f := range b.Report.Spec {
			if f.Failed {
				hasFailedSpec = true
				if !strings.Contains(readme, f.Name) {
					t.Fatalf("%s: README.md does not mention failed spec finding %q", tc.file, f.Name)
				}
			}
		}
		if hasFailedSpec != tc.wantSpec {
			t.Fatalf("%s: failed spec finding = %v, want %v (spec=%+v)", tc.file, hasFailedSpec, tc.wantSpec, b.Report.Spec)
		}

		headline := summaryForMainnetBundle(b).Headline()
		if !strings.Contains(readme, headline) {
			t.Fatalf("%s: README.md does not contain verbatim headline:\n  %s", tc.file, headline)
		}
	}
}

func TestCycleRecordIncludesFetchedAndMissKeys(t *testing.T) {
	cycle := dev.Cycle{
		Outcomes: []dev.Outcome{
			{
				Name: "ok-call",
				A: dev.Run{Result: &simulator.SimulateResult{
					ReturnValueXDR: "AAAAAQ==",
					Resources: &simulator.Resources{
						Footprint: simulator.Footprint{
							ReadOnly:  []string{"key-ro"},
							ReadWrite: []string{"key-rw"},
						},
					},
				}},
				B: dev.Run{Result: &simulator.SimulateResult{ReturnValueXDR: "AAAAAQ=="}},
			},
			{
				Name: "err-call",
				A:    dev.Run{Error: &simulator.ContractError{Code: "Error(Contract, #1217)", Misses: []string{"key-miss-a"}}},
				B:    dev.Run{Error: &simulator.ContractError{Code: "Error(Contract, #1225)", Misses: []string{"key-miss-b"}}},
			},
		},
	}
	replays := []dev.Replay{
		{Name: "ok-call", Params: simulator.SimulateParams{Function: "submit"}},
		{Name: "err-call", Params: simulator.SimulateParams{Function: "submit"}},
	}

	got := cycleRecord(cycle, replays, nil, "key-fetched", "key-ro")
	want := []string{"key-fetched", "key-miss-a", "key-miss-b", "key-ro", "key-rw"}
	if !reflect.DeepEqual(got.Keys, want) {
		t.Fatalf("cycleRecord().Keys = %v, want %v", got.Keys, want)
	}
}
