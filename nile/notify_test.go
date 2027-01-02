package main

import "testing"

func TestPlanFor(t *testing.T) {
	cases := []struct {
		now, rep string
		off      int
	}{
		{"07:28", "21:00", 7200},
		{"09:00", "21:00", 7200},
		{"17:59", "21:00", 7200},
		{"18:01", "21:00", 7200},
		{"20:01", "21:00", 3540},
		{"20:59", "21:00", 60},
		{"21:30", "21:00", 7200},
		{"23:10", "21:00", 7200},
		{"22:30", "23:00", 1800},
	}
	for _, c := range cases {
		got := planFor(c.now, c.rep)
		if got.OffSec != c.off {
			t.Errorf("planFor(%s,%s).OffSec=%d want %d", c.now, c.rep, got.OffSec, c.off)
		}
		if got.WorkSec != 120 || got.WorkStart != "08:00" || got.WorkEnd != "18:00" {
			t.Errorf("work window changed: %+v", got)
		}
	}
}

func TestClockHelpers(t *testing.T) {
	if addMinutes("23:30", 120) != "01:30" {
		t.Errorf("wrap: %s", addMinutes("23:30", 120))
	}
	if minutesBetween("20:01", "21:00") != 59 {
		t.Errorf("minutesBetween: %d", minutesBetween("20:01", "21:00"))
	}
}
