package cmd

import (
	"strings"
	"testing"
)

func TestRequireContractNamesMuxedContractAddresses(t *testing.T) {
	err := requireContract("WAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHS3U")
	if err == nil || !strings.Contains(err.Error(), "muxed contract address; pass the C… address it wraps") {
		t.Fatalf("got %v", err)
	}
}
