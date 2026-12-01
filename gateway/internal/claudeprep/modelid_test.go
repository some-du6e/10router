package claudeprep

import (
	"encoding/json"
	"os"
	"testing"
)

// testdata/model_version_keys.json is the table
// tests/unit/model-id-match.test.js holds Node's modelVersionKey to.
func TestModelVersionKeyMatchesNode(t *testing.T) {
	raw, err := os.ReadFile("testdata/model_version_keys.json")
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Keys    [][2]string `json:"keys"`
		Same    [][2]string `json:"same"`
		Differs [][2]string `json:"differs"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Keys) < 20 || len(table.Same) == 0 || len(table.Differs) == 0 {
		t.Fatalf("table too small: %d keys", len(table.Keys))
	}
	for _, c := range table.Keys {
		if got := ModelVersionKey(c[0]); got != c[1] {
			t.Errorf("ModelVersionKey(%q) = %q, want %q", c[0], got, c[1])
		}
	}
	for _, c := range table.Same {
		if !ModelIDsMatch(c[0], c[1]) {
			t.Errorf("%q and %q should match", c[0], c[1])
		}
	}
	for _, c := range table.Differs {
		if ModelIDsMatch(c[0], c[1]) {
			t.Errorf("%q and %q should not match", c[0], c[1])
		}
	}
}
