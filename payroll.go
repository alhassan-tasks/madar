package main

import "time"

const (
	defaultSalary      = 3000
	defaultFee         = 100
	defaultPayrollFrom = "2027-01-01"
)

// buildPayroll works out one month of money from the attendance that is already
// in the database. Two rules the manager asked for and that never bend:
//   - Friday is a paid weekly day off: never counted as work and never absent.
//   - Nothing before payroll_from is ever counted (the office starts 1/1/2027).
func buildPayroll(staff []Staff, recs []Record, month, today string, st Settings) Payroll {
	feePerDay := st.AbsentFee
	if feePerDay <= 0 {
		feePerDay = defaultFee
	}
	from := st.PayrollFrom
	if from == "" {
		from = defaultPayrollFrom
	}
	out := Payroll{Month: month, FeePerDay: feePerDay, Rows: []PayrollRow{}}
	out.From = from

	monthStart := month + "-01"
	start := monthStart
	if from > start {
		start = from
	}
	// آخر الشهر من غير مكتبات تقويم: أول يوم من الشهر اللي بعده ناقص يوم.
	first, err := time.Parse("2006-01-02", monthStart)
	if err != nil {
		return out
	}
	monthEnd := first.AddDate(0, 1, -1).Format("2006-01-02")
	end := monthEnd
	if today < end {
		end = today
	}
	started := end >= start
	if started {
		out.From, out.To, out.StartedYet = start, end, true
	} else {
		out.From, out.To, out.StartedYet = start, "", false
	}

	// الأيام اللي على الموظفين حضورها: كل يوم في المدى ما عدا الجمعة.
	var workdays []string
	for d := start; started && d <= end; {
		t, err := time.Parse("2006-01-02", d)
		if err != nil {
			break
		}
		if t.Weekday() != time.Friday {
			workdays = append(workdays, d)
		}
		d = t.AddDate(0, 0, 1).Format("2006-01-02")
	}

	attended := map[string]map[string]bool{}
	for _, r := range recs {
		if r.In == nil {
			continue
		}
		if attended[r.StaffID] == nil {
			attended[r.StaffID] = map[string]bool{}
		}
		attended[r.StaffID][r.Day] = true
	}

	for _, s := range staff {
		if !s.Active {
			continue
		}
		salary := s.Salary
		if salary <= 0 {
			salary = defaultSalary
		}
		present := 0
		for _, d := range workdays {
			if attended[s.ID][d] {
				present++
			}
		}
		absent := len(workdays) - present
		fee := absent * feePerDay
		net := salary - fee
		if net < 0 {
			net = 0
		}
		row := PayrollRow{
			StaffID: s.ID, Name: s.Name, Username: s.Username, Active: s.Active,
			WorkStart: s.WorkStart, WorkEnd: s.WorkEnd, Salary: salary,
			WorkDays: len(workdays), Present: present, Absent: absent, Fee: fee, Net: net,
		}
		out.Rows = append(out.Rows, row)
		out.WorkDays += row.WorkDays
		out.Present += row.Present
		out.Absent += row.Absent
		out.Fee += row.Fee
		out.Net += row.Net
		out.SalarySum += salary
	}
	out.Salary = defaultSalary
	return out
}

// hhmm reports whether s is a clock time the shift fields accept, and returns
// it padded ("9:5" → "09:05").
func hhmm(s string) (string, bool) {
	t, err := time.Parse("15:04", s)
	if err != nil {
		return "", false
	}
	return t.Format("15:04"), true
}

// minutesOfClock turns "09:30" into 570, or -1 when it is not a clock time.
func minutesOfClock(s string) int {
	t, err := time.Parse("15:04", s)
	if err != nil {
		return -1
	}
	return t.Hour()*60 + t.Minute()
}
