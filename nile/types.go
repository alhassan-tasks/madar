package main

import "time"

// Manager is the one account that opens the reports. Employees never sign in:
// they pick their name on the check-in screen.
type Manager struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Email    string `json:"email"`
	PassHash string `json:"passHash"`
	// Role is "owner" (the account that made the app, never deleted) or
	// "manager" (same powers, but the owner can remove him at any time).
	Role      string    `json:"role"`
	CreatedAt time.Time `json:"createdAt"`
}

type Session struct {
	TokenHash string
	ManagerID string
	ExpiresAt time.Time
}

// Staff is one employee on the list: his full name and his phone. The phone is
// never sent to the open check-in screen; only the manager sees it.
type Staff struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Phone     string    `json:"phone"`
	Username  string    `json:"username"`
	Active    bool      `json:"active"`
	CreatedAt time.Time `json:"createdAt"`
	// PassHash is the employee's password, hashed with a salt. It never leaves
	// the server; the manager's screen only sees HasPassword.
	PassHash    string `json:"passHash,omitempty"`
	HasPassword bool   `json:"hasPassword"`
	// WorkStart/WorkEnd are the shift the manager set for this employee
	// ("09:00" → "16:00"). Salary is the monthly pay in EGP.
	// Self is true for the row that holds the owner's own punches. It is
	// never listed as an employee, never counted, and never in a report.
	Self bool `json:"self,omitempty"`
	WorkStart string `json:"workStart"`
	WorkEnd   string `json:"workEnd"`
	Salary    int    `json:"salary"`
}

// EmpSession is one signed-in employee's session on one phone.
type EmpSession struct {
	TokenHash string
	StaffID   string
	ExpiresAt time.Time
}

// Settings is the company location every mark is measured against. Until the
// manager sets it, no mark is ever called outside.
type Settings struct {
	Lat    float64 `json:"lat"`
	Lon    float64 `json:"lon"`
	Radius float64 `json:"radius"`
	Set    bool    `json:"set"`
	// ReportAt is the hour the daily summary notification goes out (Cairo
	// time), "21:00" unless the manager changes it.
	ReportAt string `json:"reportAt"`
	// AbsentFee is what one absent workday costs (EGP). PayrollFrom is the day
	// payroll starts counting; anything before it never becomes an absence.
	AbsentFee   int    `json:"absentFee"`
	PayrollFrom string `json:"payrollFrom"`
}

// Mark is one stamp: the server time it happened and the place the phone sent.
type Mark struct {
	At  time.Time `json:"at"`
	Lat float64   `json:"lat"`
	Lon float64   `json:"lon"`
	Acc float64   `json:"acc"`
}

// Record is one employee's day: the check-in, the check-out, and how far the
// first stamp was from the company location.
type Record struct {
	ID      string  `json:"id"`
	StaffID string  `json:"staffId"`
	Staff   string  `json:"staff"`
	Day     string  `json:"day"`
	In      *Mark   `json:"in"`
	Out     *Mark   `json:"out"`
	Outside bool    `json:"outside"`
	Dist    float64 `json:"dist"`
}

// public is the employee as the browser may see him: never the code digest.
func (s Staff) public() Staff {
	s.HasPassword = s.PassHash != ""
	s.PassHash = ""
	return s
}

// Store is everything the app keeps. Two implementations: Postgres when the
// app is hosted, one JSON file when it runs on a PC for a look.
type Store interface {
	Kind() string
	Close() error

	ManagerCount() (int, error)
	CreateManager(m Manager) error
	ManagerByEmail(email string) (Manager, error)
	ManagerByID(id string) (Manager, error)
	UpdateManager(id, name, email, passHash string) error
	ListManagers() ([]Manager, error)
	DeleteManager(id string) error

	CreateSession(s Session) error
	SessionManager(tokenHash string, now time.Time) (Manager, error)
	DeleteSession(tokenHash string) error
	TouchSession(tokenHash string, exp time.Time) error
	PruneSessions(now time.Time) error

	ListStaff() ([]Staff, error)
	StaffByID(id string) (Staff, error)
	CreateStaff(s Staff) (Staff, error)
	UpdateStaff(id, name, phone, username string, active bool) (Staff, error)
	SetStaffPay(id, workStart, workEnd string, salary int) error
	SetStaffPassword(id, hash string) error
	StaffByUsername(username string) (Staff, error)
	SelfStaffIDs() ([]string, error)
	DeleteStaff(id string) error

	CreateEmpSession(x EmpSession) error
	EmpSessionStaff(tokenHash string, now time.Time) (Staff, error)
	DeleteEmpSession(tokenHash string) error
	TouchEmpSession(tokenHash string, exp time.Time) error

	RecordsDay(day string) ([]Record, error)
	RecordsMonth(month string) ([]Record, error)
	MarkRecord(staff Staff, day, kind string, m Mark, outside bool, dist float64) (Record, error)
	DeleteRecord(id string) error

	GetSettings() (Settings, error)
	SaveSettings(s Settings) error
}

// PayrollRow is one employee's month: the workdays he owed (Fridays are paid
// days off, so they are never counted), what he attended, what he missed, and
// the money that follows from it.
type PayrollRow struct {
	StaffID   string `json:"staffId"`
	Name      string `json:"name"`
	Username  string `json:"username"`
	Active    bool   `json:"active"`
	WorkStart string `json:"workStart"`
	WorkEnd   string `json:"workEnd"`
	Salary    int    `json:"salary"`
	WorkDays  int    `json:"workDays"`
	Present   int    `json:"present"`
	Absent    int    `json:"absent"`
	Fee       int    `json:"fee"`
	Net       int    `json:"net"`
}

// Payroll is the whole month: the rows, the rules used, and the totals.
type Payroll struct {
	Month      string       `json:"month"`
	From       string       `json:"from"`
	To         string       `json:"to"`
	FeePerDay  int          `json:"feePerDay"`
	Salary     int          `json:"salary"`
	Rows       []PayrollRow `json:"rows"`
	WorkDays   int          `json:"workDays"`
	Present    int          `json:"present"`
	Absent     int          `json:"absent"`
	Fee        int          `json:"fee"`
	Net        int          `json:"net"`
	SalarySum  int          `json:"salarySum"`
	StartedYet bool         `json:"startedYet"`
}
