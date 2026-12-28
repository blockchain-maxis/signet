package cmd

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"regexp"
	"strings"

	"github.com/spf13/cobra"

	"github.com/blockchain-maxis/signet/cli/internal/attest"
	"github.com/blockchain-maxis/signet/cli/internal/exitcode"
	"github.com/blockchain-maxis/signet/cli/internal/keys"
	"github.com/blockchain-maxis/signet/cli/internal/networkcheck"
	"github.com/blockchain-maxis/signet/cli/internal/rpc"
)

// attestFlags are signet sandbox attest's flags.
type attestFlags struct {
	source, registry string
	yes, dryRun      bool
}

// newSandboxAttestCmd is `signet sandbox attest <upgrade.json>` (#1203): the
// one sandbox command that sends a transaction.
func newSandboxAttestCmd() *cobra.Command {
	var o attestFlags
	cmd := &cobra.Command{
		Use:   "attest <upgrade.json> --source <identity>",
		Short: "Record an upgrade check on-chain as an UpgradeCheck attestation",
		Long: `Record an upgrade check on the attestation registry, signed by a registered
verifier. <upgrade.json> is the version 2 repro bundle signet sandbox
upgrade-check -o writes. Unlike the other sandbox commands, this one sends a
real transaction.

The bundle must be unedited (its bundleHash matches), and the contract must
still run the code the check replayed as deployed: if it was upgraded since,
the check is stale and is refused. Run it again.

The attestation is on the new WASM's hash, with the result Passed or Failed,
the reason code of a failure, the source the bundle names and the bundleHash.
It is shown in full and asked about before it is sent; --yes skips the
question, and --dry-run prints the stellar command and sends nothing.

--source is the name of a stellar CLI identity (stellar keys ls). The stellar
CLI signs; signet never reads the secret key, and refuses one given here.`,
		Example: `  signet sandbox attest upgrade.json --source alice --registry CC… --dry-run
  signet sandbox attest upgrade.json --source alice --network mainnet --rpc-url https://my-rpc.example`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return runAttest(cmd, args[0], o)
		},
	}
	f := cmd.Flags()
	f.StringVar(&o.source, "source", "", "the stellar identity that signs, a registered verifier (required)")
	f.StringVar(&o.registry, "registry", "", "the attestation registry's C… address (default the network's, once one is deployed)")
	f.BoolVar(&o.yes, "yes", false, "skip the confirmation prompt")
	f.BoolVar(&o.dryRun, "dry-run", false, "print the stellar command without sending anything")
	return cmd
}

// identityName is a stellar CLI identity's name. The stellar CLI's --source
// also takes a secret key or a seed phrase, which would end up in ps and in
// the printed command, so those must not get through.
var (
	identityName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]*$`)
	secretKey    = regexp.MustCompile(`^S[A-Z2-7]{55}$`)
)

func (o *attestFlags) check(in io.Reader) error {
	if o.source == "" {
		return &inputError{"signet sandbox attest needs the identity that signs: --source <name> (stellar keys ls lists them)"}
	}
	// Not echoed: it may be a secret.
	if !identityName.MatchString(o.source) || secretKey.MatchString(o.source) {
		return &inputError{"--source takes the name of a stellar identity, never a secret key or seed phrase; save the key with stellar keys add <name>"}
	}
	if !o.yes && !o.dryRun && !stdinIsTerminal(in) {
		return &inputError{"signet sandbox attest needs --yes when not run interactively"}
	}
	return nil
}

func runAttest(cmd *cobra.Command, path string, o attestFlags) error {
	deps, err := depsFor(cmd)
	if err != nil {
		return err
	}
	if err := o.check(cmd.InOrStdin()); err != nil {
		return err
	}
	b, err := loadBundle(path)
	if err != nil {
		return err
	}
	att, err := attest.FromBundle(b)
	if err != nil {
		return &inputError{fmt.Sprintf("%s: %v", path, err)}
	}
	network, err := sandboxNetwork(cmd, deps)
	if err != nil {
		return err
	}
	if b.Network.Passphrase != network.Passphrase {
		ran := fmt.Sprintf("%q", b.Network.Passphrase)
		if name, ok := networkcheck.NameFor(b.Network.Passphrase); ok {
			ran = name
		}
		return &inputError{fmt.Sprintf("%s is a check on %s, but %s is selected; pick the check's network with --network", path, ran, network.Name)}
	}
	registry := o.registry
	if registry == "" {
		registry = attest.Registry(network.Name)
	}
	if registry == "" {
		return &inputError{fmt.Sprintf("signet knows no attestation registry on %s yet; pass its address with --registry C…", network.Name)}
	}
	if err := requireContract(registry); err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt)
	defer stop()
	printer := printerFor(cmd)
	live, err := liveWasmHash(ctx, deps, network, b.Fork.Contract, printer.Progress)
	if err != nil {
		return err
	}
	if live != b.Wasm.Deployed.SHA256 {
		now := "no longer runs a WASM"
		if live != "" {
			now = "now runs " + live
		}
		return &inputError{fmt.Sprintf("the check is stale: it replayed against %s, but %s %s. Run signet sandbox upgrade-check again", b.Wasm.Deployed.SHA256, b.Fork.Contract, now)}
	}

	verifier, err := keys.ResolvePublicKey(deps.KeysBinary, o.source)
	if err != nil {
		return err
	}
	args, err := attest.Call{
		Registry: registry, Source: o.source, Verifier: verifier,
		RPCURL: network.RPCURL, Passphrase: network.Passphrase, Attestation: att,
	}.Args()
	if err != nil {
		return err
	}
	result := attestResult{
		Network: network.Name, Registry: registry, Verifier: verifier, Attestation: att,
		Page: strings.TrimSuffix(deps.Config.BaseURL, "/") + "/upgrade/" + b.BundleHash,
	}
	printer.Progress(describeAttestation(result, b.Fork.Contract, b.Report.FailOn))

	if o.dryRun {
		result.Command = append([]string{deps.KeysBinary}, args...)
		return printer.Result(result, func(w io.Writer) error {
			_, err := fmt.Fprintf(w, "Dry run, nothing was sent. The command:\n%s\n", shellCommand(result.Command))
			return err
		})
	}
	if !o.yes {
		ok, err := confirmAttest(cmd.InOrStdin(), printer.Interactive(), network.Name)
		if err != nil {
			return err
		}
		if !ok {
			printer.Progress("Cancelled. Nothing was sent.")
			return nil
		}
	}
	if result.Tx, err = sendAttest(ctx, deps.KeysBinary, args); err != nil {
		return err
	}
	return printer.Result(result, func(w io.Writer) error {
		tx := result.Tx
		if tx == "" {
			tx = "the stellar CLI did not print its hash"
		}
		_, err := fmt.Fprintf(w, "Attested.\nTransaction: %s\nPage: %s\n", tx, result.Page)
		return err
	})
}

// attestResult is what --json prints. Command is set by --dry-run, Tx when
// the attestation was sent.
type attestResult struct {
	Network     string             `json:"network"`
	Registry    string             `json:"registry"`
	Verifier    string             `json:"verifier"`
	Attestation attest.Attestation `json:"attestation"`
	Page        string             `json:"page"`
	Tx          string             `json:"tx,omitempty"`
	Command     []string           `json:"command,omitempty"`
}

// liveWasmHash is the hash of the WASM a contract runs now, or "" when it runs
// none (a Stellar Asset Contract). It reads through a throwaway fork, so the
// answer never comes from a cached one and none is left behind.
func liveWasmHash(ctx context.Context, deps Deps, network rpc.Network, contract string, progress func(string)) (string, error) {
	dir, err := os.MkdirTemp("", "signet-attest-")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	deps.ForkRoot = func() (string, error) { return dir, nil }
	m, _, err := createFork(ctx, deps, network, contract, progress)
	return m.WasmHash, err
}

// describeAttestation is everything that will be signed. What comes from the
// bundle's author is quoted, so it cannot write to the terminal.
func describeAttestation(r attestResult, contract string, failOn []string) string {
	a := r.Attestation
	return fmt.Sprintf(`Attestation for %s's upgrade, on %s:
  registry       %s
  verifier       %s
  wasm_hash      %s
  method         %s
  result         %s (checked for %q)
  reason         %d
  source_uri     %q
  source_sha256  none
  build_image    %q
  bundle_hash    %s`,
		shorten(contract, 4, 3), r.Network, r.Registry, r.Verifier, a.WasmHash, a.Method, a.Result, failOn, a.Reason, a.SourceURI, a.BuildImage, *a.BundleHash)
}

// confirmAttest asks before signing. Anything but y or yes is a no.
func confirmAttest(in io.Reader, out io.Writer, network string) (bool, error) {
	if _, err := fmt.Fprintf(out, "Sign and send this to %s? [y/N] ", network); err != nil {
		return false, err
	}
	scanner := bufio.NewScanner(in)
	if !scanner.Scan() {
		return false, scanner.Err()
	}
	answer := strings.ToLower(strings.TrimSpace(scanner.Text()))
	return answer == "y" || answer == "yes", nil
}

// sentTx is how the stellar CLI reports the transaction, on stderr.
var sentTx = regexp.MustCompile(`(?i)transaction[^\n]*?\b([0-9a-f]{64})\b`)

// sendAttest runs the stellar CLI and returns the transaction's hash. A
// failure names the hash too when there is one: the transaction may have gone
// out before the CLI gave up on it.
func sendAttest(ctx context.Context, binary string, args []string) (string, error) {
	cmd := exec.CommandContext(ctx, binary, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	tx := ""
	if m := sentTx.FindStringSubmatch(stderr.String()); m != nil {
		tx = m[1]
	}
	if err == nil {
		return tx, nil
	}
	detail := strings.TrimSpace(stderr.String())
	if detail == "" {
		detail = err.Error()
	}
	if tx != "" {
		detail += "\nCheck transaction " + tx + " before trying again: it may have been sent"
	}
	return "", fmt.Errorf("%w: stellar contract invoke: %s", exitcode.ErrNetwork, detail)
}

// shellCommand quotes a command for a POSIX shell.
func shellCommand(args []string) string {
	plain := regexp.MustCompile(`^[A-Za-z0-9_@%+=:,./-]+$`)
	quoted := make([]string, len(args))
	for i, a := range args {
		if !plain.MatchString(a) {
			a = "'" + strings.ReplaceAll(a, "'", `'\''`) + "'"
		}
		quoted[i] = a
	}
	return strings.Join(quoted, " ")
}
