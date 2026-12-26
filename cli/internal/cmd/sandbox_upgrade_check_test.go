package cmd

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blockchain-maxis/signet/cli/internal/exitcode"
	"github.com/blockchain-maxis/signet/cli/internal/jsonschema"
)

// gone is a transaction getEvents finds that getTransaction no longer has:
// an upgrade check lists it as not replayed, never drops it.
const gone = "00000000000000000000000000000000000000000000000000000000000000aa"

// upgradeCheckEnv is the fixture RPC serving counter_v1 as deployed with
// three recorded real transactions of it (generate-calls.mjs), which the
// ledger scan finds, and one event whose transaction is gone.
func upgradeCheckEnv(t *testing.T) (*callEnv, string) {
	t.Helper()
	e := newCallEnv(t)
	raw, err := os.ReadFile(filepath.Join(registryTestdata, "calls-transactions.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Contract     string           `json:"contract"`
		Transactions []map[string]any `json:"transactions"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if f.Contract != counterContract(t) || len(f.Transactions) != 3 {
		t.Fatalf("calls-transactions.json is of %s with %d transactions: rerun generate-calls.mjs", f.Contract, len(f.Transactions))
	}
	window := map[string]any{"latestLedger": 4887004, "oldestLedger": 4886005}
	e.rpc.mu.Lock()
	defer e.rpc.mu.Unlock()
	e.rpc.override["getHealth"] = map[string]any{"status": "healthy", "latestLedger": 4887004, "oldestLedger": 4886005, "ledgerRetentionWindow": 1000}
	e.rpc.override["getEvents"] = map[string]any{"latestLedger": 4887004, "cursor": "", "events": []any{map[string]any{
		"type": "contract", "ledger": 4886500, "ledgerClosedAt": "2026-09-26T21:00:00Z", "contractId": f.Contract,
		"id": "0020990563622375424-0000000001", "txHash": gone, "inSuccessfulContractCall": true, "topic": []string{}, "value": "AAAAAQ==",
	}}}
	e.rpc.override["getTransaction"] = merge(window, map[string]any{"status": "NOT_FOUND"})
	e.rpc.override["getTransactions"] = merge(window, map[string]any{"cursor": "", "transactions": f.Transactions})
	return e, f.Contract
}

func merge(a, b map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		out[k] = v
	}
	return out
}

// upgradeCheckRun is one upgrade check's exit code, --json result and
// report.
type upgradeCheckRun struct {
	code   int
	result struct {
		ForkLedger  uint32 `json:"forkLedger"`
		Real        int    `json:"real"`
		NotReplayed []struct {
			Hash   string `json:"hash"`
			Reason string `json:"reason"`
		} `json:"notReplayed"`
		BundleHash string `json:"bundleHash"`
	}
	report map[string]any
	stderr string
}

func upgradeCheck(t *testing.T, e *callEnv, contract, wasm string, extra ...string) upgradeCheckRun {
	t.Helper()
	root, _ := filepath.Abs(filepath.Join("..", "..", ".."))
	dir := t.TempDir()
	report, junit := filepath.Join(dir, "report.json"), filepath.Join(dir, "junit.xml")
	args := append([]string{"sandbox", "upgrade-check", contract, "--rpc-url", e.rpc.srv.URL, "--json",
		"--wasm", filepath.Join(root, "sandbox", "fixtures", "wasm", wasm+".wasm"), "--scan-ledgers", "20",
		"--report", report, "--junit", junit}, extra...)
	stdout, stderr, err := e.cli(args...)
	run := upgradeCheckRun{code: ExitCode(err), stderr: stderr}
	if err := json.Unmarshal([]byte(stdout), &run.result); err != nil {
		t.Fatalf("no --json result (exit %d, %v): %v\n%s\n%s", run.code, err, err, stdout, stderr)
	}
	raw, err := os.ReadFile(report)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &run.report); err != nil {
		t.Fatal(err)
	}
	schema, err := jsonschema.Load(filepath.Join(root, "sandbox", "protocol", "schema", "v1", "ci-report.json"))
	if err != nil {
		t.Fatal(err)
	}
	if errs := jsonschema.Validate(schema, schema, run.report); len(errs) > 0 {
		t.Fatalf("the report does not match ci-report.json: %s", strings.Join(errs, "\n"))
	}
	if run.report["exit_code"] != float64(run.code) {
		t.Fatalf("the report says exit %v, the command exited %d", run.report["exit_code"], run.code)
	}
	return run
}

// replays are the report's replays as name: source group failed.
func (r upgradeCheckRun) replays() []string {
	var out []string
	for _, x := range r.report["replays"].([]any) {
		m := x.(map[string]any)
		failed := ""
		if m["failed"] == true {
			failed = " failed"
		}
		out = append(out, m["source"].(string)+" "+m["group"].(string)+failed)
	}
	return out
}

func TestSandboxUpgradeCheckFindsABreakingUpgrade(t *testing.T) {
	e, contract := upgradeCheckEnv(t)
	bundlePath := filepath.Join(t.TempDir(), "upgrade.json")
	commit := strings.Repeat("ab", 20)
	run := upgradeCheck(t, e, contract, "counter_v2_return", "-o", bundlePath,
		"--source-repo", "https://github.com/example/counter", "--commit", commit)
	if run.code != exitcode.DiffFound {
		t.Fatalf("a breaking return change exits %d, want 10\n%s", run.code, run.stderr)
	}
	if got := strings.Join(run.replays(), ", "); got != "real breaking failed, real breaking failed, real breaking failed" {
		t.Fatalf("the three real transactions replay as %s", got)
	}
	if run.result.Real != 3 || run.result.ForkLedger != 4887004 || !strings.Contains(run.stderr, "ledger 4887004 (the latest ledger)") ||
		!strings.Contains(run.stderr, "✗ counter_v2_return.wasm · install") {
		t.Fatalf("replayed %d at ledger %d; the pinned ledger is printed:\n%s", run.result.Real, run.result.ForkLedger, run.stderr)
	}
	if len(run.result.NotReplayed) != 1 || run.result.NotReplayed[0].Hash != gone || !strings.Contains(run.stderr, "0000…00aa") {
		t.Fatalf("the transaction getTransaction no longer has is listed, not dropped: %+v\n%s", run.result.NotReplayed, run.stderr)
	}
	spec := ""
	for _, f := range run.report["spec"].([]any) {
		spec += f.(map[string]any)["name"].(string) + "\n"
	}
	if !strings.Contains(spec, "return-type-changed functions.get.outputs") {
		t.Fatalf("spec_diff between the deployed and the new WASM: %s", spec)
	}

	raw, err := os.ReadFile(bundlePath)
	if err != nil {
		t.Fatal(err)
	}
	var b map[string]any
	if err := json.Unmarshal(raw, &b); err != nil {
		t.Fatal(err)
	}
	root, _ := filepath.Abs(filepath.Join("..", "..", ".."))
	schema, err := jsonschema.Load(filepath.Join(root, "sandbox", "protocol", "schema", "v1", "bundle.json"))
	if err != nil {
		t.Fatal(err)
	}
	if errs := jsonschema.Validate(schema, schema, b); len(errs) > 0 {
		t.Fatalf("the bundle does not match bundle.json:\n  %s", strings.Join(errs, "\n  "))
	}
	report := b["report"].(map[string]any)
	if b["version"] != float64(2) || b["bundleHash"] != run.result.BundleHash || report["result"] != "failed" ||
		b["source"].(map[string]any)["commit"] != commit || len(report["replays"].([]any)) != 3 {
		t.Fatalf("a v2 bundle with the report and source, and the printed hash %s: version %v, hash %v, result %v, source %v",
			run.result.BundleHash, b["version"], b["bundleHash"], report["result"], b["source"])
	}
	first := report["replays"].([]any)[0].(map[string]any)
	if first["function"] == "" || first["ledger"] == nil || first["tx"] == "" {
		t.Fatalf("a real replay in the bundle says its function, ledger and transaction: %v", first)
	}
	if stdout, stderr, err := e.cli("sandbox", "replay", bundlePath, "--stream", filepath.Join(t.TempDir(), "s.ndjson")); err != nil {
		t.Fatalf("signet sandbox replay of the bundle: %v\n%s\n%s", err, stdout, stderr)
	}
}

func TestSandboxUpgradeCheckPassesABehaviouralChangeWithFailOnBreaking(t *testing.T) {
	e, contract := upgradeCheckEnv(t)
	run := upgradeCheck(t, e, contract, "counter_v2_event", "--fail-on", "breaking")
	if run.code != exitcode.OK || run.report["result"] != "clean" {
		t.Fatalf("an added event with --fail-on breaking exits %d (%v), want 0\n%s", run.code, run.report["result"], run.stderr)
	}
	behavioural := 0
	for _, r := range run.replays() {
		if r == "real behavioural" {
			behavioural++
		}
	}
	if behavioural == 0 || !strings.Contains(run.stderr, "behavioural") {
		t.Fatalf("the added event is listed behavioural: %v\n%s", run.replays(), run.stderr)
	}
}

func TestSandboxUpgradeCheckIsCleanForTheDeployedCode(t *testing.T) {
	e, contract := upgradeCheckEnv(t)
	run := upgradeCheck(t, e, contract, "counter_v1")
	if run.code != exitcode.OK || strings.Join(run.replays(), ", ") != "real , real , real " {
		t.Fatalf("the deployed code against itself: exit %d, %v\n%s", run.code, run.replays(), run.stderr)
	}
}

func TestSandboxUpgradeCheckPrefetchesTheThreeRealTransactionFootprints(t *testing.T) {
	e, contract := upgradeCheckEnv(t)
	run := upgradeCheck(t, e, contract, "counter_v1", "--verbose")
	if run.code != exitcode.OK || run.result.Real != 3 {
		t.Fatalf("three recorded real transactions should replay: exit %d, real %d\n%s", run.code, run.result.Real, run.stderr)
	}
	if !strings.Contains(run.stderr, "real-transaction footprint keys; ") ||
		!strings.Contains(run.stderr, "real-transaction replays needed a fetch") {
		t.Fatalf("verbose output does not report prefetched keys and replay fetches:\n%s", run.stderr)
	}

	e.rpc.mu.Lock()
	methods := append([]string(nil), e.rpc.methods...)
	batches := append([][]string(nil), e.rpc.batches...)
	e.rpc.mu.Unlock()
	lastTransaction := -1
	for i, method := range methods {
		if method == "getTransaction" {
			lastTransaction = i
		}
	}
	if lastTransaction < 0 {
		t.Fatal("the recorded real transactions were not collected")
	}
	afterCollection := 0
	for _, method := range methods[lastTransaction+1:] {
		if method == "getLedgerEntries" {
			afterCollection++
		}
	}
	if afterCollection != 1 {
		t.Fatalf("after transaction collection, getLedgerEntries ran %d times; want one footprint batch and no replay fetches (all batches: %v)", afterCollection, batches)
	}
}

// The flags are read before anything touches the network or the simulator.
func TestSandboxUpgradeCheckRefusesBadFlags(t *testing.T) {
	isolateConfigDir(t)
	e := &callEnv{t: t, rpc: newRegistryRPC(t), root: t.TempDir()}
	contract := counterContract(t)
	wasm := filepath.Join("..", "..", "..", "sandbox", "fixtures", "wasm", "counter_v1.wasm")
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{}, "--wasm"},
		{[]string{"--wasm", wasm, "--ledger", "4886975"}, "goes with --archive"},
		{[]string{"--wasm", wasm, "--recent", "0"}, "--recent must be at least 1"},
		{[]string{"--wasm", wasm, "--commit", strings.Repeat("a", 40)}, "go together"},
		{[]string{"--wasm", wasm, "--source-repo", "r", "--commit", strings.Repeat("a", 40)}, "go with -o"},
		{[]string{"--wasm", wasm, "-o", "b.json", "--source-repo", "r", "--commit", "abc1234"}, "full 40-character"},
		{[]string{"--wasm", wasm, "--fail-on", "speed"}, "--fail-on takes"},
		{[]string{"--wasm", filepath.Join(t.TempDir(), "missing.wasm")}, "missing.wasm"},
	} {
		_, _, err := e.cli(append([]string{"sandbox", "upgrade-check", contract, "--rpc-url", e.rpc.srv.URL}, c.args...)...)
		if ExitCode(err) != exitcode.InvalidInput || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%v: exit %d, %v; want 2 saying %q", c.args, ExitCode(err), err, c.want)
		}
	}
}
