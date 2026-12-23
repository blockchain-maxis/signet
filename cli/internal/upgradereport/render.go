// Package upgradereport puts an upgrade check's results in plain words.
package upgradereport

import (
	"fmt"
	"strings"
)

// Summary is what the headline needs from a bundle's report.
type Summary struct {
	Replayed, Days, ResultsDiffer, EventsDiffer, LowFidelity int
}

// Headline counts every replay once: low-fidelity ones are set apart, not called unchanged.
func (s Summary) Headline() string {
	unchanged := s.Replayed - s.ResultsDiffer - s.EventsDiffer - s.LowFidelity
	text := fmt.Sprintf(
		"Replayed %s from the last %s against the new build: %d would get a different result, "+
			"%d would emit different events, %d unchanged.",
		plural(s.Replayed, "real transaction"), plural(s.Days, "day"),
		s.ResultsDiffer, s.EventsDiffer, unchanged)
	if s.LowFidelity > 0 {
		text += fmt.Sprintf(" %s low-fidelity and not counted.", pluralVerb(s.LowFidelity))
	}
	return text
}

// Markdown renders the summary for pasting into a pull request.
func Markdown(s Summary, findings []string) string {
	var out strings.Builder
	fmt.Fprintf(&out, "## Upgrade check\n\n%s\n", s.Headline())
	if len(findings) > 0 {
		out.WriteString("\n### Findings\n\n")
		for _, finding := range findings {
			// Text from a bundle must not break out of its list item.
			fmt.Fprintf(&out, "- %s\n", strings.Join(strings.Fields(finding), " "))
		}
	}
	return out.String()
}

func plural(n int, word string) string {
	if n == 1 {
		return "1 " + word
	}
	return fmt.Sprintf("%d %ss", n, word)
}

func pluralVerb(n int) string {
	if n == 1 {
		return "1 replay is"
	}
	return fmt.Sprintf("%d replays are", n)
}
