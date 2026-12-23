package bundle

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCycleReportIsOptionalAndKept(t *testing.T) {
	old, err := json.Marshal(Cycle{Type: "cycle"})
	if err != nil || strings.Contains(string(old), "report") {
		t.Fatalf("an empty report must be omitted: %s %v", old, err)
	}
	var cycle Cycle
	if err := json.Unmarshal([]byte(`{"type":"cycle","report":{"verdict":"breaking"}}`), &cycle); err != nil {
		t.Fatal(err)
	}
	if string(cycle.Report) != `{"verdict":"breaking"}` {
		t.Fatalf("report was lost: %s", cycle.Report)
	}
}
