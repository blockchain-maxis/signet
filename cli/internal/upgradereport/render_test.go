package upgradereport

import (
	"strings"
	"testing"
)

func TestHeadline(t *testing.T) {
	got := Summary{Replayed: 50, Days: 7, ResultsDiffer: 7, EventsDiffer: 2, LowFidelity: 3}.Headline()
	want := "Replayed 50 real transactions from the last 7 days against the new build: 7 would get a " +
		"different result, 2 would emit different events, 38 unchanged. 3 replays are low-fidelity and not counted."
	if got != want {
		t.Fatalf("got %q", got)
	}
}

func TestMarkdownKeepsFindingsInTheirItem(t *testing.T) {
	got := Markdown(Summary{Replayed: 1, Days: 1}, []string{"removed fn\n## injected"})
	if !strings.Contains(got, "- removed fn ## injected\n") {
		t.Fatalf("got %q", got)
	}
}
