package main

import "time"

// Manager is the one account that opens the reports. Employees never sign in:
// they pick their name on the check-in screen.
type Manager struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Email     string    `json:"email"`
	PassHash  string    `json:"passHash"`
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
	Active    bool      `json:"active"`
	CreatedAt time.Time `json:"createdAt"`
	// CodeDigest is HMAC-SHA256 of the employee's personal code under a secret
	// that only lives in the server's environment. The code itself is never
	// stored, and the digest never leaves the server.
	CodeDigest string `json:"codeDigest,omitempty"`
	// HasCode is only for the manager's screen: whether a code is set.
	HasCode bool `json:"hasCode"`
}

// Settings is the company location every mark is measured against. Until the
// manager sets it, no mark is ever called outside.
type Settings struct {
	Lat    float64 `json:"lat"`
	Lon    float64 `json:"lon"`
	Radius float64 `json:"radius"`
	Set    bool    `json:"set"`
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
	s.HasCode = s.CodeDigest != ""
	s.CodeDigest = ""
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

	CreateSession(s Session) error
	SessionManager(tokenHash string, now time.Time) (Manager, error)
	DeleteSession(tokenHash string) error
	PruneSessions(now time.Time) error

	ListStaff() ([]Staff, error)
	StaffByID(id string) (Staff, error)
	CreateStaff(s Staff) (Staff, error)
	UpdateStaff(id, name, phone string, active bool) (Staff, error)
	SetStaffCode(id, digest string) error
	StaffByCodeDigest(digest string) (Staff, error)
	DeleteStaff(id string) error

	RecordsDay(day string) ([]Record, error)
	RecordsMonth(month string) ([]Record, error)
	MarkRecord(staff Staff, day, kind string, m Mark, outside bool, dist float64) (Record, error)
	DeleteRecord(id string) error

	GetSettings() (Settings, error)
	SaveSettings(s Settings) error
}
