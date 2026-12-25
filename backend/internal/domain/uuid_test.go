package domain

import "testing"

func TestIsUUID(t *testing.T) {
	cases := []struct {
		in   string
		want bool
		why  string
	}{
		{"019a1f3c-7b2e-7cc4-9d5a-2f6b8e4c1a30", true, "v7, lowercase"},
		{"550E8400-E29B-41D4-A716-446655440000", true, "uppercase hex is still canonical"},
		{"00000000-0000-0000-0000-000000000000", true, "nil uuid is well-formed"},
		{"", false, "empty"},
		{"019a1f3c7b2e7cc49d5a2f6b8e4c1a30", false, "no hyphens"},
		{"{550e8400-e29b-41d4-a716-446655440000}", false, "braced"},
		{"urn:uuid:550e8400-e29b-41d4-a716-446655440000", false, "urn prefix"},
		{"550e8400-e29b-41d4-a716-44665544000g", false, "non-hex digit"},
		{"550e8400-e29b_41d4-a716-446655440000", false, "hyphen out of place"},
		{"550e8400-e29b-41d4-a716-4466554400", false, "too short"},
		{"beginner", false, "the D1 wart: a word where a uuid belongs"},
	}
	for _, c := range cases {
		if got := IsUUID(c.in); got != c.want {
			t.Errorf("IsUUID(%q) = %v, want %v (%s)", c.in, got, c.want, c.why)
		}
	}
}
