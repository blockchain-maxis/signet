package attest

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blockchain-maxis/signet/cli/internal/bundle"
)

var contractDir = filepath.Join("..", "..", "..", "packages", "contracts", "attestation-registry")

const commit = "0123456789abcdef0123456789abcdef01234567"

func passed() *bundle.Bundle {
	b := &bundle.Bundle{Version: 2, BundleHash: strings.Repeat("cd", 32), Report: &bundle.Report{Result: "passed"}}
	b.Wasm.Local = bundle.WasmOf([]byte("\x00asm new"))
	return b
}

func failed(r bundle.Report) *bundle.Bundle {
	b := passed()
	r.Result = "failed"
	b.Report = &r
	return b
}

func TestReasonsAreTheContractsTable(t *testing.T) {
	want, err := os.ReadFile(filepath.Join(contractDir, "reasons.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(bytes.ReplaceAll(want, []byte("\r\n"), []byte("\n")), bytes.ReplaceAll(reasonsJSON, []byte("\r\n"), []byte("\n"))) {
		t.Fatal("reasons.json differs from packages/contracts/attestation-registry/reasons.json; copy it here again")
	}
}

func TestSourceURI(t *testing.T) {
	archive := "https://codeload.github.com/o/r.js/tar.gz/" + commit
	for _, tc := range []struct {
		src  *bundle.Source
		want string
	}{
		{nil, ""},
		{&bundle.Source{Repo: "https://github.com/o/r.js", Commit: commit}, archive},
		{&bundle.Source{Repo: "https://github.com/o/r.js.git", Commit: commit}, archive},
		{&bundle.Source{Repo: "https://github.com/o/r.js/", Commit: commit}, archive},
		{&bundle.Source{Repo: "github:o/r.js", Commit: commit}, archive},
		// What was built from a dirty tree is not in the commit's archive.
		{&bundle.Source{Repo: "https://github.com/o/r", Commit: commit + "-dirty"}, "https://github.com/o/r"},
		{&bundle.Source{Repo: "https://gitlab.com/o/r", Commit: commit}, "https://gitlab.com/o/r"},
		{&bundle.Source{Repo: "https://github.com.evil.example/o/r", Commit: commit}, "https://github.com.evil.example/o/r"},
		{&bundle.Source{Repo: "https://github.com/o/..", Commit: commit}, "https://github.com/o/.."},
	} {
		if got := sourceURI(tc.src); got != tc.want {
			t.Errorf("sourceURI(%+v) = %q, want %q", tc.src, got, tc.want)
		}
	}
}

func TestFailedReason(t *testing.T) {
	bad, fine := bundle.Finding{Failed: true}, bundle.Finding{}
	for _, tc := range []struct {
		name   string
		report bundle.Report
		want   uint32
		err    string
	}{
		{"a replayed call", bundle.Report{Replays: []bundle.Replay{{}, {Failed: true}}, Spec: []bundle.Finding{bad}}, 501, ""},
		{"the interface alone", bundle.Report{Replays: []bundle.Replay{{}}, Spec: []bundle.Finding{fine, bad}}, 502, ""},
		{"the layout alone", bundle.Report{Spec: []bundle.Finding{fine}, Layout: []bundle.Finding{bad}}, 0, "no reason code"},
		{"nothing", bundle.Report{}, 0, "nothing in it did"},
	} {
		a, err := FromBundle(failed(tc.report))
		if tc.err != "" {
			if err == nil || !strings.Contains(err.Error(), tc.err) {
				t.Errorf("%s: err = %v, want %q", tc.name, err, tc.err)
			}
			continue
		}
		if err != nil || a.Result != "Failed" || a.Reason != tc.want {
			t.Errorf("%s: %+v, %v; want Failed with reason %d", tc.name, a, err, tc.want)
		}
	}
}

func TestFromBundleRefuses(t *testing.T) {
	long := passed()
	long.Source = &bundle.Source{Repo: strings.Repeat("é", 129), Commit: commit} // 258 bytes, 129 characters
	v1 := passed()
	v1.Version, v1.Report = 1, nil
	swapped := passed()
	swapped.Wasm.Local.SHA256 = strings.Repeat("ab", 32)
	odd := passed()
	odd.Report.Result = "clean"
	for want, b := range map[string]*bundle.Bundle{
		"at most 256": long, "a version 1 bundle has no upgrade report": v1,
		"its bytes hash to": swapped, `result is "clean"`: odd,
	} {
		if _, err := FromBundle(b); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("err = %v, want %q", err, want)
		}
	}
	long.Source.Repo = strings.Repeat("é", 128)
	if _, err := FromBundle(long); err != nil {
		t.Errorf("256 bytes is within the cap: %v", err)
	}
}

// TestArgsMatchTheContractSpec holds the --att JSON to spec.json (#1128): the
// fields of Attestation, no more and no fewer, each in the form the stellar
// CLI reads its type from.
func TestArgsMatchTheContractSpec(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(contractDir, "spec.json"))
	if err != nil {
		t.Fatal(err)
	}
	type field struct {
		Name string          `json:"name"`
		Type json.RawMessage `json:"type_"`
	}
	var spec []struct {
		Function *struct {
			Name   string  `json:"name"`
			Inputs []field `json:"inputs"`
		} `json:"function_v0"`
		Struct *struct {
			Name   string  `json:"name"`
			Fields []field `json:"fields"`
		} `json:"udt_struct_v0"`
		Union *struct {
			Name  string `json:"name"`
			Cases []struct {
				Void *struct {
					Name string `json:"name"`
				} `json:"void_v0"`
			} `json:"cases"`
		} `json:"udt_union_v0"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	var inputs, fields []field
	cases := map[string]bool{}
	for _, e := range spec {
		switch {
		case e.Function != nil && e.Function.Name == "attest":
			inputs = e.Function.Inputs
		case e.Struct != nil && e.Struct.Name == "Attestation":
			fields = e.Struct.Fields
		case e.Union != nil:
			for _, c := range e.Union.Cases {
				if c.Void != nil {
					cases[e.Union.Name+"."+c.Void.Name] = true
				}
			}
		}
	}
	if len(inputs) == 0 || len(fields) == 0 {
		t.Fatal("spec.json has no attest function or Attestation struct")
	}

	for _, b := range []*bundle.Bundle{passed(), failed(bundle.Report{Replays: []bundle.Replay{{Failed: true}}})} {
		a, err := FromBundle(b)
		if err != nil {
			t.Fatal(err)
		}
		args, err := Call{Registry: "C", Source: "alice", Verifier: "G", RPCURL: "u", Passphrase: "p", Attestation: a}.Args()
		if err != nil {
			t.Fatal(err)
		}
		fn := args[len(args)-1-2*len(inputs):]
		if fn[0] != "attest" {
			t.Fatalf("args end %q, want attest and its %d arguments", fn, len(inputs))
		}
		for i, in := range inputs {
			if fn[1+2*i] != "--"+in.Name {
				t.Errorf("argument %d is %s, want --%s", i, fn[1+2*i], in.Name)
			}
		}
		var att map[string]any
		if err := json.Unmarshal([]byte(args[len(args)-1]), &att); err != nil {
			t.Fatal(err)
		}
		if len(att) != len(fields) {
			t.Errorf("--att has %d fields, the contract's struct has %d", len(att), len(fields))
		}
		for _, f := range fields {
			v, ok := att[f.Name]
			if !ok {
				t.Errorf("--att has no %s", f.Name)
				continue
			}
			var typ bytes.Buffer
			_ = json.Compact(&typ, f.Type)
			s, isString := v.(string)
			good := false
			switch typ.String() {
			case `"string"`:
				good = isString
			case `"u32"`:
				_, good = v.(float64)
			case `{"bytes_n":{"n":32}}`:
				good = len(s) == 64
			case `{"option":{"value_type":{"bytes_n":{"n":32}}}}`:
				good = v == nil || len(s) == 64
			case `{"udt":{"name":"Method"}}`:
				good = cases["Method."+s]
			case `{"udt":{"name":"Verdict"}}`:
				good = cases["Verdict."+s]
			}
			if !good {
				t.Errorf("%s = %v does not fit the contract's %s", f.Name, v, typ.String())
			}
		}
	}
}
