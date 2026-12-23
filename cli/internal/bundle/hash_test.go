package bundle

import (
	"encoding/json"
	"testing"
)

const seed = `{"version":1}`

// Arbitrary bytes that decode as a bundle must hash without panicking, and the marshalled form must
// parse back to the same hash.
func FuzzHash(f *testing.F) {
	f.Add([]byte(seed))
	f.Add([]byte(`{}`))
	f.Add([]byte(`{"version":1,"unknown":[null]}`))
	f.Fuzz(func(t *testing.T, data []byte) {
		var b Bundle
		if json.Unmarshal(data, &b) != nil {
			return
		}
		first, err := Hash(&b)
		if err != nil {
			return
		}
		encoded, err := json.Marshal(&b)
		if err != nil {
			t.Fatalf("hashed but does not marshal: %v", err)
		}
		var again Bundle
		if err := json.Unmarshal(encoded, &again); err != nil {
			t.Fatalf("marshalled output does not parse: %v", err)
		}
		second, err := Hash(&again)
		if err != nil || second != first {
			t.Fatalf("hash changed after a round trip: %s then %s (%v)", first, second, err)
		}
	})
}

func TestHashIgnoresKeyOrderAndWhitespace(t *testing.T) {
	hashOf := func(text string) string {
		var b Bundle
		if err := json.Unmarshal([]byte(text), &b); err != nil {
			t.Fatal(err)
		}
		h, err := Hash(&b)
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	raw, err := json.Marshal(Bundle{})
	if err != nil {
		t.Fatal(err)
	}
	var generic map[string]any
	if err := json.Unmarshal(raw, &generic); err != nil {
		t.Fatal(err)
	}
	// A map marshals with sorted keys, so this reorders them.
	reordered, err := json.MarshalIndent(generic, "", "    ")
	if err != nil {
		t.Fatal(err)
	}
	if hashOf(string(raw)) != hashOf(string(reordered)) {
		t.Fatal("key order or whitespace changed the hash")
	}
}
