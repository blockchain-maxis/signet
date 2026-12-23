package bundle

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// vectorsDir holds the bundle-hash test vectors (#1194). Each file's
// bundleHash is its expected hash; sandbox/protocol/check-bundle-hash.mjs
// recomputes the same files in Node. SIGNET_UPDATE_BUNDLE_VECTORS=1
// rewrites the hashes after a deliberate change to a vector.
var vectorsDir = filepath.Join("..", "..", "..", "sandbox", "protocol", "testdata", "bundle-hash")

var hashField = regexp.MustCompile(`"bundleHash": "[0-9a-f]{64}"`)

func vectors(t *testing.T) []string {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(vectorsDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) < 6 {
		t.Fatalf("want at least 6 bundle-hash vectors in %s, have %d", vectorsDir, len(paths))
	}
	return paths
}

func TestBundleVectorsHashAsListed(t *testing.T) {
	for _, path := range vectors(t) {
		t.Run(filepath.Base(path), func(t *testing.T) {
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if os.Getenv("SIGNET_UPDATE_BUNDLE_VECTORS") == "1" {
				raw = rehashVector(t, path, raw)
			}
			b, err := Decode(raw)
			if err != nil {
				t.Fatalf("%s: %v", path, err)
			}
			wantV1 := strings.HasPrefix(filepath.Base(path), "v1-")
			if (b.Version == VersionV1) != wantV1 {
				t.Fatalf("%s is version %d", path, b.Version)
			}
		})
	}
}

func rehashVector(t *testing.T, path string, raw []byte) []byte {
	t.Helper()
	var hash string
	if strings.HasPrefix(filepath.Base(path), "v1-") {
		dec, err := decodeTyped(raw)
		if err != nil {
			t.Fatal(err)
		}
		if hash, err = Hash(dec); err != nil {
			t.Fatal(err)
		}
	} else {
		var err error
		if hash, err = HashDocument(raw); err != nil {
			t.Fatal(err)
		}
	}
	out := hashField.ReplaceAll(raw, []byte(`"bundleHash": "`+hash+`"`))
	if err := os.WriteFile(path, out, 0o644); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestBundleV1FixturesStillVerify(t *testing.T) {
	for _, path := range []string{
		filepath.Join("..", "..", "..", "sandbox", "fixtures", "bundles", "registry-count.json"),
		filepath.Join("..", "..", "..", "sandbox", "testdata", "registry.bundle.json"),
	} {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		b, err := Decode(raw)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if b.Version != VersionV1 {
			t.Fatalf("%s: version %d", path, b.Version)
		}
	}
}

func readVector(t *testing.T, name string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(vectorsDir, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func wantEdited(t *testing.T, doc, what string) {
	t.Helper()
	_, err := Decode([]byte(doc))
	var re *ReadError
	if !errors.As(err, &re) || re.Kind != "edited" {
		t.Fatalf("%s: want an edited error, got %v", what, err)
	}
}

func TestBundleWithAnUnknownFieldIsRefusedAsEdited(t *testing.T) {
	v2 := readVector(t, "v2-minimal.json")
	wantEdited(t, strings.Replace(v2, `"version": 2,`, `"version": 2, "note": "hi",`, 1), "top-level field on v2")
	wantEdited(t, strings.Replace(v2, `"result": "passed"`, `"result": "passed", "score": 1`, 1), "report field on v2")
	wantEdited(t, strings.Replace(v2, `"group": "",`, `"group": "", "extra": true,`, 1), "replay field on v2")
	v1 := readVector(t, "v1-minimal.json")
	wantEdited(t, strings.Replace(v1, `"version": 1,`, `"version": 1, "note": "hi",`, 1), "top-level field on v1")
	wantEdited(t, strings.Replace(v1, `"protocol": 23`, `"protocol": 23, "name": "testnet"`, 1), "v2-only field on v1")
}

func TestBundleV1WithV2FieldsIsRefusedEvenWhenRehashed(t *testing.T) {
	b, err := decodeTyped([]byte(readVector(t, "v1-minimal.json")))
	if err != nil {
		t.Fatal(err)
	}
	b.Network.Name = "testnet"
	if b.BundleHash, err = Hash(b); err != nil {
		t.Fatal(err)
	}
	out, err := Encode(b, DefaultMaxSize)
	if err != nil {
		t.Fatal(err)
	}
	wantEdited(t, string(out), "rehashed v1 with network.name")
}

func TestBundleWithAnEditedValueIsRefused(t *testing.T) {
	wantEdited(t, strings.Replace(readVector(t, "v2-big-integer.json"), "18446744073709551615", "18446744073709551614", 1), "u64 off by one")
	wantEdited(t, strings.Replace(readVector(t, "v2-minimal.json"), `"result": "passed"`, `"result": "failed"`, 1), "report result")
	wantEdited(t, strings.Replace(readVector(t, "v1-minimal.json"), `"ledger": 1200`, `"ledger": 1201`, 1), "v1 ledger")
}

func TestBundleVersionsOtherThanOneAndTwoAreRefused(t *testing.T) {
	_, err := Decode([]byte(strings.Replace(readVector(t, "v2-minimal.json"), `"version": 2,`, `"version": 3,`, 1)))
	var re *ReadError
	if !errors.As(err, &re) || re.Kind != "version" || !strings.Contains(re.Msg, "reads versions 1 and 2") {
		t.Fatalf("got %v", err)
	}
	_, err = Decode([]byte(strings.Replace(readVector(t, "v2-minimal.json"), `"report": {`, `"unused": {`, 1)))
	if err == nil {
		t.Fatal("a v2 bundle without a report was accepted")
	}
}

func TestBundleCanonicalForm(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{`{"b": 1, "a": 2}`, `{"a":2,"b":1}`},
		{`{"s": "<&>"}`, `{"s":"<&>"}`},
		{`{"s": "\u003c\u0026\u003e"}`, `{"s":"<&>"}`},
		{`{"n": 18446744073709551615, "m": -170141183460469231731687303715884105728}`, `{"m":-170141183460469231731687303715884105728,"n":18446744073709551615}`},
		{`{"a": 1.0, "b": 1e3, "c": -0, "d": 0.10, "e": 2E-7}`, `{"a":1.0,"b":1e3,"c":-0,"d":0.10,"e":2E-7}`},
		{"{\"s\": \"x\u2028y\u2029z\"}", "{\"s\":\"x\u2028y\u2029z\"}"},
		{`{"s": "\u001f\t\n\"\\\/"}`, `{"s":"\u001f\t\n\"\\/"}`},
		{`{"s": "\ud83d\ude00"}`, "{\"s\":\"\U0001F600\"}"},
		// Code point order: U+FF5E sorts before U+1F600, where UTF-16 order
		// (JavaScript's default sort) would put the emoji first.
		{"{\"\U0001F600\": 1, \"\uFF5E\": 2, \"z\": 3}", "{\"z\":3,\"\uFF5E\":2,\"\U0001F600\":1}"},
		{`{"bundleHash": "x", "a": {"bundleHash": "kept"}}`, `{"a":{"bundleHash":"kept"}}`},
		{" {\"a\" : [ 1 , true , null , \"x\" ] }\n", `{"a":[1,true,null,"x"]}`},
	} {
		got, err := CanonicalDocument([]byte(c.in))
		if err != nil {
			t.Fatalf("%s: %v", c.in, err)
		}
		if string(got) != c.want {
			t.Errorf("%s\n got %s\nwant %s", c.in, got, c.want)
		}
	}
	for _, bad := range []string{
		`{"a": 1, "a": 2}`,
		`{"s": "\ud83d"}`,
		`{"s": "\ude00"}`,
		`{"s": "\ud83d\u0041"}`,
		`{"n": 01}`,
		`{"n": 1.}`,
		`{"n": +1}`,
		`{"a": 1,}`,
		`{"a": 1} x`,
		`[1]`,
		"{\"s\": \"\xff\"}",
		"{\"s\": \"a\nb\"}",
	} {
		if _, err := CanonicalDocument([]byte(bad)); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestBundleWithReportWritesAVersion2BundleThatReadsBack(t *testing.T) {
	raw := readVector(t, "v1-minimal.json")
	b, err := decodeTyped([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	b.Calls[0].Name = "a<b>&c"
	b.Calls[0].Args = map[string]any{"amount": "18446744073709551615"}
	report := Report{
		Summary: map[string]int{"replays": 1},
		Replays: []Replay{{Name: "a<b>&c", Source: "saved", Function: "count", Differences: []Difference{}}},
		Spec:    []Finding{},
		Layout:  []Finding{},
		FailOn:  []string{"breaking"},
		Result:  "passed",
	}
	if err := b.WithReport(report, &Source{Repo: "github:o/r", Commit: strings.Repeat("0", 40)}, "testnet"); err != nil {
		t.Fatal(err)
	}
	if b.Version != 2 {
		t.Fatalf("version %d", b.Version)
	}
	out, err := Encode(b, DefaultMaxSize)
	if err != nil {
		t.Fatal(err)
	}
	// Encode indents and escapes < as \u003c; the hash is over the parsed
	// document, so neither changes it.
	if !strings.Contains(string(out), `\u003c`) {
		t.Fatal("expected encoding/json's HTML escaping in the file")
	}
	back, err := Decode(out)
	if err != nil {
		t.Fatal(err)
	}
	if back.BundleHash != b.BundleHash || back.Report.Result != "passed" || back.Network.Name != "testnet" {
		t.Fatalf("read back %+v", back)
	}
}

func decodeTyped(raw []byte) (*Bundle, error) {
	var b Bundle
	if err := json.Unmarshal(raw, &b); err != nil {
		return nil, err
	}
	return &b, nil
}
