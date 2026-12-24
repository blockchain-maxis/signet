package cmd

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"

	"github.com/spf13/cobra"

	"github.com/blockchain-maxis/signet/cli/internal/bundle"
	"github.com/blockchain-maxis/signet/cli/internal/dev"
	"github.com/blockchain-maxis/signet/cli/internal/devconfig"
	"github.com/blockchain-maxis/signet/cli/internal/exitcode"
	"github.com/blockchain-maxis/signet/cli/internal/fork"
	"github.com/blockchain-maxis/signet/cli/internal/realtx"
	"github.com/blockchain-maxis/signet/cli/internal/rpc"
	"github.com/blockchain-maxis/signet/cli/internal/simulator"
)

// upgradeCheckFlags are signet sandbox upgrade-check's flags.
type upgradeCheckFlags struct {
	wasm, config, output, sourceRepo, commit string
	archive, includeFailed                   bool
	verbose                                  bool
	ledger, scan                             uint32
	recent                                   int
	ci                                       ciFlags
}

// upgradeCheckDefaultRecent is --recent's default.
const upgradeCheckDefaultRecent = 50

// commitPattern is a full git commit id, as bundle.json's source.commit.
var commitPattern = regexp.MustCompile(`^[0-9a-f]{40}$`)

// newSandboxUpgradeCheckCmd is `signet sandbox upgrade-check <C…> --wasm
// <new.wasm>` (#1195): signet dev --ci's question, "would this upgrade break
// what real users did?", for a built WASM, with no crate, no cargo and no
// signet.dev.toml.
func newSandboxUpgradeCheckCmd() *cobra.Command {
	var o upgradeCheckFlags
	cmd := &cobra.Command{
		Use:   "upgrade-check <contract> --wasm <new.wasm>",
		Short: "Replay a live contract's recent real calls against a built WASM",
		Long: `Check a built WASM as an upgrade of a deployed contract: fork the contract,
replay its newest real transactions on the deployed code and on the new one,
and compare its interface (spec_diff) and storage layout (layout_check) with
the deployed code's. It needs no cargo, no crate and no signet.dev.toml, so it
answers for a release WASM of a contract you did not write.

The fork is pinned at the latest ledger, or with --archive at one consistent
history-archive checkpoint (--ledger picks which). The pinned ledger is
printed first.

The replays are the newest --recent (default 50) direct, successful
invocations of the contract, found as signet dev finds them: getEvents over
the RPC's retention window, and with --scan-ledgers a scan of the newest N
ledgers for transactions that emitted no event. --include-failed also keeps
failed ones, whose replay must fail too. A transaction that cannot be
replayed (not a direct invocation, gone from retention, not InvokeContract)
is counted and listed, never dropped. --config adds a signet.dev.toml's saved
calls, overrides and [diff] rules.

Output and exit codes follow signet dev --ci: replays are grouped breaking,
behavioural, cost and low-fidelity; exit 0 is clean and 10 a difference in a
--fail-on class (default breaking,spec,layout). An RPC failure exits 6, a
timeout 7, a lane the simulator does not run 11 and a simulator failure 13.
--report writes ci-report.json (its crate is the WASM's file name) and
--junit a JUnit file.

-o writes a version 2 repro bundle of the check, with its report and, from
--source-repo and --commit, where the WASM was built from, and prints its
bundleHash. signet sandbox replay replays it offline.`,
		Example: `  signet sandbox upgrade-check CCZ… --wasm target/wasm32v1-none/release/token.wasm
  signet sandbox upgrade-check CCZ… --wasm new.wasm --network mainnet --recent 100 --scan-ledgers 500
  signet sandbox upgrade-check CCZ… --wasm new.wasm --archive -o upgrade.json \
    --source-repo https://github.com/me/token --commit 0123456789abcdef0123456789abcdef01234567`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := o.check(cmd); err != nil {
				return err
			}
			return runUpgradeCheck(cmd, args[0], o)
		},
	}
	f := cmd.Flags()
	f.StringVar(&o.wasm, "wasm", "", "the built WASM to check as the upgrade (required)")
	f.BoolVar(&o.archive, "archive", false, "fork every entry of the contract from one history-archive checkpoint (stellar snapshot create; slow)")
	f.Uint32Var(&o.ledger, "ledger", 0, "with --archive: the checkpoint ledger (default the latest archived)")
	f.IntVar(&o.recent, "recent", upgradeCheckDefaultRecent, "how many of the contract's newest real transactions to replay")
	f.Uint32Var(&o.scan, "scan-ledgers", 0, "also scan the newest N ledgers for the contract's transactions that emitted no event (slow: every transaction in them is decoded)")
	f.BoolVar(&o.includeFailed, "include-failed", false, "also replay transactions that failed on-chain, checking they fail again")
	f.BoolVar(&o.verbose, "verbose", false, "print every difference and real-transaction footprint prefetch statistics")
	f.StringVar(&o.config, "config", "", "a signet.dev.toml whose saved calls, overrides and [diff] rules to add")
	f.StringVar(&o.ci.failOn, "fail-on", ciDefaultFailOn, "what exits 10: breaking, behavioural, cost (replay differences), spec, layout")
	f.StringVar(&o.ci.report, "report", "", "write a JSON report (ci-report.json) here")
	f.StringVar(&o.ci.junit, "junit", "", "write a JUnit XML file here")
	f.StringVarP(&o.output, "output", "o", "", "write a version 2 repro bundle of the check here")
	f.StringVar(&o.sourceRepo, "source-repo", "", "with -o: the repository the WASM was built from")
	f.StringVar(&o.commit, "commit", "", "with -o and --source-repo: the full commit the WASM was built from")
	return cmd
}

// check reads the flags that need no network.
func (o *upgradeCheckFlags) check(cmd *cobra.Command) error {
	if o.wasm == "" {
		return &inputError{"signet sandbox upgrade-check needs the new code: --wasm <file>"}
	}
	if cmd.Flags().Changed("ledger") && !o.archive {
		return &inputError{"--ledger picks a history-archive checkpoint, so it goes with --archive"}
	}
	if o.recent < 1 {
		return &inputError{fmt.Sprintf("--recent must be at least 1, not %d", o.recent)}
	}
	if (o.sourceRepo == "") != (o.commit == "") {
		return &inputError{"--source-repo and --commit go together"}
	}
	if o.sourceRepo != "" && o.output == "" {
		return &inputError{"--source-repo and --commit describe the bundle, so they go with -o"}
	}
	if o.commit != "" && !commitPattern.MatchString(o.commit) {
		return &inputError{fmt.Sprintf("--commit takes a full 40-character commit id, not %q", o.commit)}
	}
	var err error
	o.ci.classes, err = parseFailOn(o.ci.failOn)
	return err
}

func runUpgradeCheck(cmd *cobra.Command, contract string, o upgradeCheckFlags) error {
	deps, err := depsFor(cmd)
	if err != nil {
		return err
	}
	if err := requireContract(contract); err != nil {
		return err
	}
	if _, err := os.Stat(o.wasm); err != nil {
		return &inputError{fmt.Sprintf("--wasm %s: %v", o.wasm, err)}
	}
	var file *devconfig.File
	if o.config != "" {
		if file, err = devconfig.Load(o.config); err != nil {
			return &inputError{err.Error()}
		}
		if file.Address != "" && file.Address != contract {
			return &inputError{fmt.Sprintf("%s is for %s, not %s", o.config, file.Address, contract)}
		}
	}
	mode, err := driftMode(cmd)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt)
	defer stop()
	printer := printerFor(cmd)
	locate := deps.LocateSimulator
	if locate == nil {
		locate = simulator.Find
	}
	if _, err := locate(ctx, deps.Version, printer.Progress); err != nil {
		return err
	}

	forkAt := func(ctx context.Context, network rpc.Network) (fork.Manifest, error) {
		if o.archive {
			return archiveFork(ctx, deps, network, contract, o.ledger, printer.Progress)
		}
		return forkWithDrift(ctx, deps, network, contract, mode, printer.Progress)
	}
	header := func(m fork.Manifest) string {
		pinned := "the latest ledger"
		if m.Consistent {
			pinned = "a history-archive checkpoint, consistent"
		}
		return fmt.Sprintf("signet sandbox upgrade-check · %s @ %s ledger %d (%s) · lane p%d · %s",
			shorten(contract, 4, 3), m.Network, m.ForkLedger, pinned, m.Protocol, filepath.Base(o.wasm))
	}
	live, err := openLiveFork(ctx, cmd, deps, contract, file, forkAt, header, printer.Progress)
	if err != nil {
		return err
	}
	defer live.Close()
	session, m := live.session, live.m
	failOnLow := file != nil && file.Replay.FailOnLowFidelity
	session.view, session.wasm = dev.RenderOptions{FailOnLowFidelity: failOnLow, Verbose: o.verbose}, filepath.Base(o.wasm)
	found, err := session.collectReal(ctx, live.client, live.network.Name, contract, o.recent, o.includeFailed, o.scan, printer.Progress)
	if err != nil {
		return err
	}

	// A bundle is built from the session log, as signet sandbox export
	// builds one: the log keeps the cycle's calls and build, the fork cache
	// the entries they read.
	if o.output != "" {
		logDir, err := os.MkdirTemp("", "signet-upgrade-check-")
		if err != nil {
			return err
		}
		defer func() { _ = os.RemoveAll(logDir) }()
		if err := session.startLog(logDir, deps.Version); err != nil {
			return fmt.Errorf("%w: the session log the bundle is built from: %v", exitcode.ErrConfiguration, err)
		}
	}
	replays := session.replays(file)
	cycle, err := session.runCycle(ctx, o.wasm, 0, replays, printer.Progress)
	if err != nil {
		return err
	}

	report := &ciReport{
		Version: 1, Contract: contract, Crate: filepath.Base(o.wasm), FailOn: o.ci.classes,
		Network: m.Network, ForkLedger: m.ForkLedger, Protocol: m.Protocol, Wasm: o.wasm,
		Note: fmt.Sprintf("an upgrade check on a live fork of %s at ledger %d: real-transaction replays and the fetched state depend on the network; the -o bundle replays offline", m.Network, m.ForkLedger),
	}
	report.judge(&cycle, failOnLow)

	result := upgradeCheckResult{
		Contract: contract, Network: m.Network, ForkLedger: m.ForkLedger, Consistent: m.Consistent, Protocol: m.Protocol,
		Wasm: o.wasm, NotReplayed: []realtx.Left{}, Report: report,
	}
	if found != nil {
		result.Real = len(found.Transactions)
		result.NotReplayed = append(append(result.NotReplayed, found.NotRetrievable...), found.Skipped...)
	}
	if o.output != "" {
		var src *bundle.Source
		if o.sourceRepo != "" {
			src = &bundle.Source{Repo: o.sourceRepo, Commit: o.commit}
		}
		hash, err := writeUpgradeBundle(session, report, replays, src, o.output)
		if err != nil {
			return err
		}
		result.Bundle, result.BundleHash = o.output, hash
		printer.Progress(fmt.Sprintf("Wrote %s: bundleHash %s", o.output, hash))
	}
	return report.finish(printer, o.ci, result)
}

// upgradeCheckResult is what --json prints.
type upgradeCheckResult struct {
	Contract   string `json:"contract"`
	Network    string `json:"network"`
	ForkLedger uint32 `json:"forkLedger"`
	Consistent bool   `json:"consistent"`
	Protocol   int    `json:"protocol"`
	Wasm       string `json:"wasm"`
	// Real is how many real transactions were replayed; NotReplayed are
	// those found but not replayed, each with why.
	Real        int           `json:"real"`
	NotReplayed []realtx.Left `json:"notReplayed"`
	Bundle      string        `json:"bundle,omitempty"`
	BundleHash  string        `json:"bundleHash,omitempty"`
	Report      *ciReport     `json:"report"`
}

// writeUpgradeBundle writes the check's version 2 repro bundle to path and
// returns its bundleHash: the session log's cycle with the fork cache's
// entries (bundle.Build, as export), and the report (bundle.WithReport).
func writeUpgradeBundle(s *devSession, report *ciReport, replays []dev.Replay, src *bundle.Source, path string) (string, error) {
	session, builds, cycles, err := bundle.Read(s.log.Path())
	if err != nil {
		return "", err
	}
	entries, err := s.cache.Entries()
	if err != nil {
		return "", err
	}
	b, err := bundle.Build(session, builds, cycles, entries)
	if err != nil {
		return "", err
	}
	if err := b.WithReport(bundleReport(report, replays), src, session.Network.Name); err != nil {
		return "", err
	}
	out, err := bundle.Encode(b, bundle.DefaultMaxSize)
	if err != nil {
		return "", &inputError{err.Error()}
	}
	if err := os.WriteFile(path, out, 0o644); err != nil {
		return "", fmt.Errorf("%w: %v", exitcode.ErrConfiguration, err)
	}
	return b.BundleHash, nil
}

// bundleReport is a ci report as a version 2 bundle keeps it: no timing,
// and each replay with its function and, for a real one, its ledger.
// report.Replays are in the order of replays, one each.
func bundleReport(report *ciReport, replays []dev.Replay) bundle.Report {
	r := bundle.Report{
		Summary: report.Summary, Replays: []bundle.Replay{}, Spec: []bundle.Finding{}, Layout: []bundle.Finding{},
		FailOn: report.FailOn, Result: "passed",
	}
	if report.Result == "failed" {
		r.Result = "failed"
	}
	for i, x := range report.Replays {
		y := bundle.Replay{Name: x.Name, Source: x.Source, Tx: x.Tx, Group: x.Group, Failed: x.Failed, Differences: []bundle.Difference{}}
		if i < len(replays) {
			y.Function = replays[i].Params.Function
			if real := replays[i].Real; real != nil {
				y.Ledger = real.Tx.Ledger
			}
		}
		for _, d := range x.Differences {
			y.Differences = append(y.Differences, bundle.Difference{Class: d.Class, Text: d.Text})
		}
		if v := x.Verdict; v != nil {
			y.Verdict = &bundle.Verdict{Expect: v.Expect, Pass: v.Pass, Reason: v.Reason}
		}
		if f := x.Fidelity; f != nil {
			y.Fidelity = &bundle.Fidelity{High: f.High, Reason: f.Reason}
		}
		r.Replays = append(r.Replays, y)
	}
	for _, f := range report.Spec {
		r.Spec = append(r.Spec, bundle.Finding{Name: f.Name, Class: f.Class, Reason: f.Reason, Failed: f.Failed})
	}
	for _, f := range report.Layout {
		r.Layout = append(r.Layout, bundle.Finding{Name: f.Name, Class: f.Class, Reason: f.Reason, Failed: f.Failed})
	}
	return r
}
