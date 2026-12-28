// Package attest turns an upgrade check's repro bundle into the attestation
// that records it on the attestation registry, and into the `stellar contract
// invoke` that sends it (#1203). It never sees a secret key: the stellar CLI
// signs with an identity it holds.
package attest

import (
	"bytes"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"

	"github.com/blockchain-maxis/signet/cli/internal/bundle"
)

const (
	// methodUpgradeCheck is Method::UpgradeCheck.
	methodUpgradeCheck = "UpgradeCheck"
	verdictPassed      = "Passed"
	verdictFailed      = "Failed"
	// maxSourceURI is the contract's MAX_SOURCE_URI_LEN, in bytes.
	maxSourceURI = 256
)

// Attestation is the contract's Attestation struct, in the JSON the stellar
// CLI reads for it (packages/contracts/attestation-registry/spec.json): bytes
// as hex, a unit variant as its name and None as null.
type Attestation struct {
	WasmHash     string  `json:"wasm_hash"`
	Method       string  `json:"method"`
	Result       string  `json:"result"`
	SourceURI    string  `json:"source_uri"`
	SourceSHA256 *string `json:"source_sha256"`
	BuildImage   string  `json:"build_image"`
	Reason       uint32  `json:"reason"`
	BundleHash   *string `json:"bundle_hash"`
}

// FromBundle is the attestation for a bundle bundle.Decode has accepted, so
// its bundleHash is already known to match its content.
func FromBundle(b *bundle.Bundle) (Attestation, error) {
	if b.Version != bundle.Version || b.Report == nil {
		return Attestation{}, fmt.Errorf("a version %d bundle has no upgrade report to attest: write a version %d one with signet sandbox upgrade-check -o", b.Version, bundle.Version)
	}
	// The hash is what gets signed, and nothing before this compares it with
	// the bytes that were replayed.
	raw, err := base64.StdEncoding.DecodeString(b.Wasm.Local.Base64)
	if err != nil {
		return Attestation{}, fmt.Errorf("wasm.local is not base64: %v", err)
	}
	if got := bundle.WasmOf(raw).SHA256; got != b.Wasm.Local.SHA256 {
		return Attestation{}, fmt.Errorf("wasm.local says it is %s, but its bytes hash to %s", b.Wasm.Local.SHA256, got)
	}

	a := Attestation{WasmHash: b.Wasm.Local.SHA256, Method: methodUpgradeCheck, SourceURI: sourceURI(b.Source), BundleHash: &b.BundleHash}
	if n := len(a.SourceURI); n > maxSourceURI {
		return Attestation{}, fmt.Errorf("the source URI is %d bytes, and the registry takes at most %d: %q", n, maxSourceURI, a.SourceURI)
	}
	switch b.Report.Result {
	case "passed":
		a.Result = verdictPassed
	case "failed":
		a.Result = verdictFailed
		if a.Reason, err = failedReason(b.Report); err != nil {
			return Attestation{}, err
		}
	default:
		return Attestation{}, fmt.Errorf("the report's result is %q, not passed or failed", b.Report.Result)
	}
	return a, nil
}

var (
	// githubRepo is a GitHub repository, as a URL or as github:<owner>/<repo>.
	githubRepo = regexp.MustCompile(`^(?:https://github\.com/|github:)([A-Za-z0-9-]+)/([A-Za-z0-9._-]+?)(?:\.git)?/?$`)
	// fullCommit is a whole commit id. A dirty tree's "<sha>-dirty" (#1210) is
	// not one: no archive on GitHub is what was built.
	fullCommit = regexp.MustCompile(`^[0-9a-f]{40}$`)
)

// sourceURI is where to get the source: GitHub's archive of the commit when
// the bundle names one, else the repository as the bundle gives it.
func sourceURI(s *bundle.Source) string {
	if s == nil {
		return ""
	}
	m := githubRepo.FindStringSubmatch(s.Repo)
	if m == nil || m[2] == "." || m[2] == ".." || !fullCommit.MatchString(s.Commit) {
		return s.Repo
	}
	return fmt.Sprintf("https://codeload.github.com/%s/%s/tar.gz/%s", m[1], m[2], s.Commit)
}

// reasonsJSON is a copy of packages/contracts/attestation-registry/reasons.json,
// which is outside this module; a test holds the two equal.
//
//go:embed reasons.json
var reasonsJSON []byte

// failedReason is the reason code for a failed report.
func failedReason(r *bundle.Report) (uint32, error) {
	switch {
	case slices.ContainsFunc(r.Replays, func(x bundle.Replay) bool { return x.Failed }):
		return reasonCode("upgrade_call_failed")
	case slices.ContainsFunc(r.Spec, func(x bundle.Finding) bool { return x.Failed }):
		return reasonCode("upgrade_interface_changed")
	case slices.ContainsFunc(r.Layout, func(x bundle.Finding) bool { return x.Failed }):
		return 0, fmt.Errorf("the check failed only on storage layout, and the registry has no reason code for that; signing another reason would be untrue")
	}
	return 0, fmt.Errorf("the report says it failed, but nothing in it did")
}

// reasonCode looks a slug up in the reason table.
func reasonCode(slug string) (uint32, error) {
	var table []struct {
		Code     uint32   `json:"code"`
		Slug     string   `json:"slug"`
		Methods  []string `json:"methods"`
		Verdicts []string `json:"verdicts"`
	}
	if err := json.Unmarshal(reasonsJSON, &table); err != nil {
		return 0, fmt.Errorf("reasons.json: %v", err)
	}
	for _, r := range table {
		if r.Slug == slug && slices.Contains(r.Methods, methodUpgradeCheck) && slices.Contains(r.Verdicts, verdictFailed) {
			return r.Code, nil
		}
	}
	return 0, fmt.Errorf("reasons.json has no %s for a failed upgrade check", slug)
}

// Call is one attest call.
type Call struct {
	Registry string
	// Source is the stellar identity that signs, and Verifier its address.
	Source, Verifier   string
	RPCURL, Passphrase string
	Attestation        Attestation
}

// Args are the stellar CLI's arguments for the call. The network goes in as
// its RPC and passphrase, not its alias: they are the ones the deployed hash
// was read with, and stellar 25.2.0 fails on the alias (docs/TROUBLESHOOTING.md).
func (c Call) Args() ([]string, error) {
	var att bytes.Buffer
	enc := json.NewEncoder(&att)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(c.Attestation); err != nil {
		return nil, err
	}
	return []string{
		"contract", "invoke", "--id", c.Registry, "--source", c.Source,
		"--rpc-url", c.RPCURL, "--network-passphrase", c.Passphrase, "--send", "yes",
		"--", "attest", "--verifier", c.Verifier, "--att", string(bytes.TrimSpace(att.Bytes())),
	}, nil
}
