package main

import "testing"

func TestANarrowToolbarLosesNamesAndThenButtons(t *testing.T) {
	for _, test := range []struct {
		times  int
		labels bool
		named  bool
		moved  int
	}{
		{0, false, false, 0}, {2, false, false, 2}, {9, false, false, 5},
		{0, true, true, 0}, {1, true, false, 0}, {3, true, false, 2},
	} {
		if named, moved := squeezed(test.times, test.labels, 5); named != test.named || moved != test.moved {
			t.Errorf("squeezed(%d, %v) = %v, %d", test.times, test.labels, named, moved)
		}
	}
}
