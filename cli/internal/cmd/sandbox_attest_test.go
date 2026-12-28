package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/blockchain-maxis/signet/cli/internal/bundle"
	"github.com/blockchain-maxis/signet/cli/internal/exitcode"
	"github.com/blockchain-maxis/signet/cli/internal/simulator"
)

const (
	attestCommit = "0123456789abcdef0123456789abcdef01234567"
	// attestRegistry is any valid contract address.
	attestRegistry = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526"
	attestTx       = "7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e"
)

// attestEnv is the fixture RPC and fake simulator, on which the registry
// contract runs registryWasmHash, and localnet's fake stellar CLI.
type attestEnv struct {
	t       *testing.T
	rpc     *registryRPC
	stellar string
	state   string
	live    string
	stdin   string
}

func newAttestEnv(t *testing.T) *attestEnv {
	t.Helper()
	isolateConfigDir(t)
	dir := t.TempDir()
	e := &attestEnv{t: t, rpc: newRegistryRPC(t), stellar: filepath.Join(dir, "stellar"), state: t.TempDir(), live: registryWasmHash}
	if runtime.GOOS == "windows" {
		e.stellar += ".exe"
	}
	if out, err := exec.Command("go", "build", "-o", e.stellar, "../localnet/testdata/fakebin").CombinedOutput(); err != nil {
		t.Fatalf("build the fake stellar: %v: %s", err, out)
	}
	t.Setenv("FAKEBIN_DIR", e.state)
	t.Setenv("FAKEBIN_LOG", filepath.Join(e.state, "log"))
	if err := os.WriteFile(filepath.Join(e.state, "identities"), []byte("alice\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return e
}

// bundle writes a version 2 bundle of an upgrade of the registry contract.
func (e *attestEnv) bundle(edit func(*bundle.Bundle)) string {
	e.t.Helper()
	b, err := loadBundle(filepath.Join(bundleVectors, "v2-minimal.json"))
	if err != nil {
		e.t.Fatal(err)
	}
	b.Fork.Contract, b.Wasm.Deployed.SHA256 = registryContract, registryWasmHash
	b.Wasm.Local = bundle.WasmOf([]byte("\x00asm new"))
	b.Source = &bundle.Source{Repo: "https://github.com/o/r", Commit: attestCommit}
	if edit != nil {
		edit(b)
	}
	if b.BundleHash, err = bundle.Hash(b); err != nil {
		e.t.Fatal(err)
	}
	raw, err := bundle.Encode(b, bundle.DefaultMaxSize)
	if err != nil {
		e.t.Fatal(err)
	}
	path := filepath.Join(e.t.TempDir(), "upgrade.json")
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		e.t.Fatal(err)
	}
	return path
}

func (e *attestEnv) run(path string, args ...string) (stdout, stderr string, err error) {
	e.t.Helper()
	sim := buildFakeSimulator(e.t)
	info := registryInfo()
	info["wasm_hash"] = e.live
	deps := defaultDeps()
	deps.KeysBinary = e.stellar
	deps.ForkRoot = func() (string, error) {
		e.t.Error("attest used the fork cache; a cached fork is not what the contract runs now")
		return e.t.TempDir(), nil
	}
	deps.LocateSimulator = func(context.Context, string, func(string)) (string, error) { return sim, nil }
	deps.SimulatorOptions = []simulator.Option{simulator.WithEnv("FAKESIM_SCRIPT=" + e.rpc.forkScript(e.t, info))}
	cmd := newRootCmdWithDeps("0.0.0-test", "abc1234", deps)
	out, errOut := &bytes.Buffer{}, &bytes.Buffer{}
	cmd.SetOut(out)
	cmd.SetErr(errOut)
	cmd.SetIn(strings.NewReader(e.stdin))
	cmd.SetArgs(append([]string{"sandbox", "attest", path, "--rpc-url", e.rpc.srv.URL}, args...))
	err = cmd.Execute()
	return out.String(), errOut.String(), err
}

// calls is every stellar invocation, and sent the attest call's arguments.
func (e *attestEnv) calls() string {
	raw, _ := os.ReadFile(filepath.Join(e.state, "log"))
	return string(raw)
}

func (e *attestEnv) sent() []string {
	raw, err := os.ReadFile(filepath.Join(e.state, "attest.json"))
	if os.IsNotExist(err) {
		return nil
	}
	var args []string
	if err := json.Unmarshal(raw, &args); err != nil {
		e.t.Fatal(err)
	}
	return args
}

func TestSandboxAttestSendsTheExactArguments(t *testing.T) {
	for _, tc := range []struct {
		name           string
		edit           func(*bundle.Bundle)
		result, reason string
	}{
		{"passed", nil, "Passed", "0"},
		{"failed", func(b *bundle.Bundle) {
			b.Report.Result = "failed"
			b.Report.Replays[0].Failed = true
		}, "Failed", "501"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newAttestEnv(t)
			path := e.bundle(tc.edit)
			b, err := loadBundle(path)
			if err != nil {
				t.Fatal(err)
			}
			stdout, stderr, err := e.run(path, "--source", "alice", "--registry", attestRegistry, "--yes")
			if err != nil {
				t.Fatalf("%v\n%s", err, stderr)
			}
			verifier, err := exec.Command(e.stellar, "keys", "address", "alice").Output()
			if err != nil {
				t.Fatal(err)
			}
			want := []string{
				"contract", "invoke", "--id", attestRegistry, "--source", "alice",
				"--rpc-url", e.rpc.srv.URL, "--network-passphrase", testnetPhrase, "--send", "yes",
				"--", "attest", "--verifier", strings.TrimSpace(string(verifier)),
				"--att", `{"wasm_hash":"` + b.Wasm.Local.SHA256 + `","method":"UpgradeCheck","result":"` + tc.result +
					`","source_uri":"https://codeload.github.com/o/r/tar.gz/` + attestCommit +
					`","source_sha256":null,"build_image":"","reason":` + tc.reason + `,"bundle_hash":"` + b.BundleHash + `"}`,
			}
			if got := e.sent(); !reflect.DeepEqual(got, want) {
				t.Fatalf("sent\n%q\nwant\n%q", got, want)
			}
			for _, s := range []string{"Transaction: " + attestTx, "/upgrade/" + b.BundleHash, tc.result, b.Wasm.Local.SHA256} {
				if !strings.Contains(stdout, s) {
					t.Errorf("the output does not say %s:\n%s", s, stdout)
				}
			}
		})
	}
}

func TestSandboxAttestRefusesAStaleCheckBeforeAnyStellarCall(t *testing.T) {
	e := newAttestEnv(t)
	e.live = strings.Repeat("ee", 32)
	_, _, err := e.run(e.bundle(nil), "--source", "alice", "--registry", attestRegistry, "--yes")
	if ExitCode(err) != exitcode.InvalidInput || !strings.Contains(err.Error(), "the check is stale") || !strings.Contains(err.Error(), e.live) {
		t.Fatalf("exit %d: %v", ExitCode(err), err)
	}
	if calls := e.calls(); calls != "" {
		t.Fatalf("stellar ran:\n%s", calls)
	}
}

func TestSandboxAttestDryRunSendsNothing(t *testing.T) {
	e := newAttestEnv(t)
	path := e.bundle(nil)
	stdout, stderr, err := e.run(path, "--source", "alice", "--registry", attestRegistry, "--dry-run")
	if err != nil {
		t.Fatalf("%v\n%s", err, stderr)
	}
	if strings.Contains(e.calls(), "invoke") || e.sent() != nil {
		t.Fatalf("--dry-run invoked the contract:\n%s", e.calls())
	}
	if !strings.Contains(stdout, "contract invoke --id "+attestRegistry) || !strings.Contains(stdout, `--network-passphrase '`+testnetPhrase+`'`) {
		t.Fatalf("the command is not printed, quoted for a shell:\n%s", stdout)
	}

	stdout, _, err = e.run(path, "--source", "alice", "--registry", attestRegistry, "--dry-run", "--json")
	var res attestResult
	if err != nil || json.Unmarshal([]byte(stdout), &res) != nil || res.Tx != "" || len(res.Command) == 0 {
		t.Fatalf("--json: %v\n%s", err, stdout)
	}
}

func TestSandboxAttestAsksFirst(t *testing.T) {
	was := stdinIsTerminal
	t.Cleanup(func() { stdinIsTerminal = was })
	stdinIsTerminal = func(io.Reader) bool { return true }
	for stdin, sends := range map[string]bool{"y\n": true, "\n": false, "": false, "no\n": false} {
		e := newAttestEnv(t)
		e.stdin = stdin
		stdout, _, err := e.run(e.bundle(nil), "--source", "alice", "--registry", attestRegistry)
		if err != nil {
			t.Fatal(err)
		}
		if (e.sent() != nil) != sends {
			t.Errorf("answering %q: sent = %v, want %v", stdin, e.sent() != nil, sends)
		}
		if at, q := strings.Index(stdout, "bundle_hash"), strings.Index(stdout, "[y/N]"); at < 0 || q < at {
			t.Errorf("the attestation is not shown before the question:\n%s", stdout)
		}
	}
}

func TestSandboxAttestRefusesBadInput(t *testing.T) {
	e := newAttestEnv(t)
	good := e.bundle(nil)
	raw, err := os.ReadFile(good)
	if err != nil {
		t.Fatal(err)
	}
	edited := filepath.Join(t.TempDir(), "edited.json")
	if err := os.WriteFile(edited, bytes.Replace(raw, []byte(`"result": "passed"`), []byte(`"result": "failed"`), 1), 0o600); err != nil {
		t.Fatal(err)
	}
	mainnet := e.bundle(func(b *bundle.Bundle) { b.Network.Passphrase = "Public Global Stellar Network ; September 2015" })
	ok := []string{"--source", "alice", "--registry", attestRegistry, "--yes"}
	for _, tc := range []struct {
		name, path, want string
		args             []string
	}{
		{"v1 bundle", filepath.Join(bundleVectors, "v1-minimal.json"), "a version 1 bundle has no upgrade report", ok},
		{"edited bundle", edited, "has been edited", ok},
		{"another network's check", mainnet, "is a check on mainnet, but testnet is selected", ok},
		{"no source", good, "--source <name>", []string{"--registry", attestRegistry, "--yes"}},
		{"secret key", good, "never a secret key", []string{"--source", secretCanary, "--registry", attestRegistry, "--yes"}},
		{"seed phrase", good, "never a secret key", []string{"--source", "kite urban fox", "--registry", attestRegistry, "--yes"}},
		{"no registry", good, "--registry C…", []string{"--source", "alice", "--yes"}},
		{"account as registry", good, "is an account address", []string{"--source", "alice", "--registry", testWallet, "--yes"}},
		{"no terminal", good, "needs --yes", []string{"--source", "alice", "--registry", attestRegistry}},
	} {
		stdout, stderr, err := e.run(tc.path, tc.args...)
		if ExitCode(err) != exitcode.InvalidInput || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: exit %d, %v; want 2 and %q", tc.name, ExitCode(err), err, tc.want)
		}
		if strings.Contains(stdout+stderr+errorString(err), secretCanary) {
			t.Errorf("%s: the secret was printed", tc.name)
		}
	}
	if calls := e.calls(); calls != "" {
		t.Fatalf("stellar ran:\n%s", calls)
	}
}

func TestSandboxAttestReportsAFailedInvoke(t *testing.T) {
	e := newAttestEnv(t)
	t.Setenv("FAKEBIN_INVOKE_FAIL", "attest")
	stdout, _, err := e.run(e.bundle(nil), "--source", "alice", "--registry", attestRegistry, "--yes")
	if ExitCode(err) != exitcode.Network || !strings.Contains(err.Error(), "transaction simulation failed") || strings.Contains(stdout, "Attested") {
		t.Fatalf("exit %d: %v\n%s", ExitCode(err), err, stdout)
	}
}
