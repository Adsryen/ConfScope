package updatecheck

import "testing"

func TestProbePrereleaseOrdering(t *testing.T) {
	cases := [][3]string{
		{"1.13.1-beta-r3", "1.13.1-beta-r2", "1"},
		{"1.13.1-beta-r10", "1.13.1-beta-r9", "1"}, // semver：r10 应大于 r9
		{"1.13.1-beta-r2", "1.13.1-beta-r2", "0"},
		{"1.13.1", "1.13.1-beta-r3", "1"},
	}
	for _, c := range cases {
		got := CompareVersions(c[0], c[1])
		sign := "0"
		if got > 0 {
			sign = "1"
		} else if got < 0 {
			sign = "-1"
		}
		t.Logf("%s vs %s = %s", c[0], c[1], sign)
		if sign != c[2] {
			t.Errorf("%s vs %s 期望 %s 实际 %s", c[0], c[1], c[2], sign)
		}
	}
}
