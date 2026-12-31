package main

import "testing"

func TestPayrollSkipsFridays(t *testing.T) {
	// 2027-01-01 is a Friday. January 2027 has 31 days and five Fridays.
	st := Settings{AbsentFee: 100, PayrollFrom: "2027-01-01"}
	staff := []Staff{{ID: "a", Name: "A", Active: true, Salary: 3000, WorkStart: "09:00", WorkEnd: "16:00"}}
	p := buildPayroll(staff, nil, "2027-01", "2027-01-31", st)
	if !p.StartedYet || p.From != "2027-01-01" || p.To != "2027-01-31" {
		t.Fatalf("window = %+v", p)
	}
	if p.Rows[0].WorkDays != 26 {
		t.Fatalf("workdays = %d, want 26", p.Rows[0].WorkDays)
	}
	if p.Rows[0].Absent != 26 || p.Rows[0].Fee != 2600 || p.Rows[0].Net != 400 {
		t.Fatalf("row = %+v", p.Rows[0])
	}
}

func TestPayrollMidMonthAndBeforeStart(t *testing.T) {
	st := Settings{AbsentFee: 100, PayrollFrom: "2027-01-01"}
	staff := []Staff{{ID: "a", Name: "A", Active: true, Salary: 3000}}
	recs := []Record{
		{StaffID: "a", Day: "2027-01-02", In: &Mark{}},
		{StaffID: "a", Day: "2027-01-03", In: &Mark{}},
		{StaffID: "a", Day: "2027-01-08", In: &Mark{}}, // Friday: attended, but it is not a workday
	}
	p := buildPayroll(staff, recs, "2027-01", "2027-01-10", st)
	// 2..10 minus Friday the 8th = 8 workdays; attended on two of them.
	if p.Rows[0].WorkDays != 8 || p.Rows[0].Present != 2 || p.Rows[0].Absent != 6 || p.Rows[0].Fee != 600 {
		t.Fatalf("mid-month row = %+v", p.Rows[0])
	}
	before := buildPayroll(staff, nil, "2026-12", "2027-01-31", st)
	if before.StartedYet {
		t.Fatalf("December must not count: %+v", before)
	}
	if len(before.Rows) != 1 || before.Rows[0].WorkDays != 0 || before.Rows[0].Absent != 0 || before.Rows[0].Net != 3000 {
		t.Fatalf("before-start rows = %+v", before.Rows)
	}
}

func TestCleanShift(t *testing.T) {
	if a, b, c, e := cleanShift("", "", 0); a != "09:00" || b != "16:00" || c != 3000 || e != "" {
		t.Fatalf("defaults = %v %v %v %q", a, b, c, e)
	}
	if a, b, _, e := cleanShift("11:00", "18:00", 3500); a != "11:00" || b != "18:00" || e != "" {
		t.Fatalf("late shift = %v %v %q", a, b, e)
	}
	if _, _, _, e := cleanShift("18:00", "11:00", 3000); e == "" {
		t.Fatal("end before start must be refused")
	}
	if _, _, _, e := cleanShift("25:00", "16:00", 3000); e == "" {
		t.Fatal("25:00 must be refused")
	}
}
