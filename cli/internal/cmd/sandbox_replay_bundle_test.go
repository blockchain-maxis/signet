package cmd

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// loadBundle reads the committed v1 fixture and the v2 vectors, and refuses
// an edited one (#1194). None of this needs a simulator.

var bundleVectors = filepath.Join("..", "..", "..", "sandbox", "protocol", "testdata", "bundle-hash")

func TestLoadBundleReadsTheV1FixtureAndV2Vectors(t *testing.T) {
	for _, path := range []string{
		filepath.Join("..", "..", "..", "sandbox", "fixtures", "bundles", "registry-count.json"),
		filepath.Join(bundleVectors, "v2-minimal.json"),
		filepath.Join(bundleVectors, "v2-big-integer.json"),
	} {
		if _, err := loadBundle(path); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
	}
}

func TestLoadBundleRefusesABundleWithAnUnknownFieldAsEdited(t *testing.T) {
	for _, name := range []string{"v2-minimal.json", "v1-minimal.json"} {
		raw, err := os.ReadFile(filepath.Join(bundleVectors, name))
		if err != nil {
			t.Fatal(err)
		}
		edited := strings.Replace(string(raw), `"createdBy":`, `"comment": "added", "createdBy":`, 1)
		path := filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(path, []byte(edited), 0o644); err != nil {
			t.Fatal(err)
		}
		_, err = loadBundle(path)
		if ExitCode(err) == 0 || !strings.Contains(err.Error(), "has been edited") {
			t.Fatalf("%s: got %v", name, err)
		}
	}
}

func TestLoadBundleNamesTheVersionsItReads(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(bundleVectors, "v2-minimal.json"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "v3.json")
	if err := os.WriteFile(path, []byte(strings.Replace(string(raw), `"version": 2,`, `"version": 3,`, 1)), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err = loadBundle(path)
	if err == nil || !strings.Contains(err.Error(), "is bundle version 3; this signet reads versions 1 and 2") {
		t.Fatalf("got %v", err)
	}
}
