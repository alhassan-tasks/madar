package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// fileStore is the same data in one JSON file. It is what the app uses when it
// runs on a PC without a database: a look at the screens, not the real thing.
type fileStore struct {
	mu   sync.Mutex
	path string
	d    fileData
}

type fileData struct {
	Managers    []Manager    `json:"managers"`
	Sessions    []Session    `json:"sessions"`
	EmpSessions []EmpSession `json:"empSessions"`
	Staff       []Staff      `json:"staff"`
	Records     []Record     `json:"records"`
	Settings    Settings     `json:"settings"`
}

func openFile(path string) (*fileStore, error) {
	s := &fileStore{path: path, d: fileData{Settings: Settings{Radius: 150}}}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	b, err := os.ReadFile(path)
	if err == nil && len(b) > 0 {
		if err := json.Unmarshal(b, &s.d); err != nil {
			return nil, err
		}
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	s.ensureOwner()
	return s, nil
}

func (s *fileStore) save() error {
	b, err := json.MarshalIndent(s.d, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

func (s *fileStore) Kind() string { return "file" }
func (s *fileStore) Close() error { return nil }

func (s *fileStore) ManagerCount() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.d.Managers), nil
}

func (s *fileStore) CreateManager(m Manager) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, x := range s.d.Managers {
		if equalFold(x.Email, m.Email) {
			return errConflict
		}
	}
	if m.Role == "" {
		m.Role = "manager"
	}
	s.d.Managers = append(s.d.Managers, m)
	s.ensureOwner()
	return s.save()
}

// ensureOwner keeps exactly one owner: the oldest account, if none is marked.
func (s *fileStore) ensureOwner() {
	for _, m := range s.d.Managers {
		if m.Role == "owner" {
			return
		}
	}
	if len(s.d.Managers) == 0 {
		return
	}
	oldest := 0
	for i := range s.d.Managers {
		if s.d.Managers[i].CreatedAt.Before(s.d.Managers[oldest].CreatedAt) {
			oldest = i
		}
	}
	s.d.Managers[oldest].Role = "owner"
}

func (s *fileStore) ListManagers() ([]Manager, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Manager, len(s.d.Managers))
	copy(out, s.d.Managers)
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (s *fileStore) DeleteManager(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	keep := s.d.Managers[:0]
	found := false
	for _, m := range s.d.Managers {
		if m.ID == id && m.Role != "owner" {
			found = true
			continue
		}
		keep = append(keep, m)
	}
	s.d.Managers = keep
	if !found {
		return errNotFound
	}
	kept := s.d.Sessions[:0]
	for _, x := range s.d.Sessions {
		if x.ManagerID != id {
			kept = append(kept, x)
		}
	}
	s.d.Sessions = kept
	return s.save()
}

func (s *fileStore) ManagerByEmail(email string) (Manager, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, m := range s.d.Managers {
		if equalFold(m.Email, email) {
			return m, nil
		}
	}
	return Manager{}, errNotFound
}

func (s *fileStore) ManagerByID(id string) (Manager, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, m := range s.d.Managers {
		if m.ID == id {
			return m, nil
		}
	}
	return Manager{}, errNotFound
}

func (s *fileStore) UpdateManager(id, name, email, passHash string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.d.Managers {
		if s.d.Managers[i].ID == id {
			s.d.Managers[i].Name = name
			s.d.Managers[i].Email = email
			if passHash != "" {
				s.d.Managers[i].PassHash = passHash
			}
			return s.save()
		}
	}
	return errNotFound
}

func (s *fileStore) CreateSession(x Session) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.d.Sessions = append(s.d.Sessions, x)
	return s.save()
}

func (s *fileStore) SessionManager(tokenHash string, now time.Time) (Manager, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, x := range s.d.Sessions {
		if x.TokenHash == tokenHash && x.ExpiresAt.After(now) {
			for _, m := range s.d.Managers {
				if m.ID == x.ManagerID {
					return m, nil
				}
			}
		}
	}
	return Manager{}, errNotFound
}

func (s *fileStore) DeleteSession(tokenHash string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	keep := s.d.Sessions[:0]
	for _, x := range s.d.Sessions {
		if x.TokenHash != tokenHash {
			keep = append(keep, x)
		}
	}
	s.d.Sessions = keep
	return s.save()
}

func (s *fileStore) PruneSessions(now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	keep := s.d.Sessions[:0]
	for _, x := range s.d.Sessions {
		if x.ExpiresAt.After(now) {
			keep = append(keep, x)
		}
	}
	s.d.Sessions = keep
	return s.save()
}

func (s *fileStore) ListStaff() ([]Staff, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []Staff{}
	for _, st := range s.d.Staff {
		if !st.Self {
			out = append(out, st)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (s *fileStore) StaffByID(id string) (Staff, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, st := range s.d.Staff {
		if st.ID == id {
			return st, nil
		}
	}
	return Staff{}, errNotFound
}

func (s *fileStore) CreateStaff(st Staff) (Staff, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.d.Staff = append(s.d.Staff, st)
	return st, s.save()
}

func (s *fileStore) UpdateStaff(id, name, phone, username string, active bool) (Staff, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.d.Staff {
		if s.d.Staff[i].ID == id {
			s.d.Staff[i].Name = name
			s.d.Staff[i].Phone = phone
			s.d.Staff[i].Username = username
			s.d.Staff[i].Active = active
			return s.d.Staff[i], s.save()
		}
	}
	return Staff{}, errNotFound
}

func (s *fileStore) SetStaffPay(id, workStart, workEnd string, salary int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.d.Staff {
		if s.d.Staff[i].ID == id {
			s.d.Staff[i].WorkStart = workStart
			s.d.Staff[i].WorkEnd = workEnd
			s.d.Staff[i].Salary = salary
			return s.save()
		}
	}
	return errNotFound
}

func (s *fileStore) SetStaffPassword(id, hash string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.d.Staff {
		if s.d.Staff[i].ID == id {
			s.d.Staff[i].PassHash = hash
			s.d.Staff[i].HasPassword = hash != ""
			return s.save()
		}
	}
	return errNotFound
}

func (s *fileStore) StaffByUsername(username string) (Staff, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, st := range s.d.Staff {
		if st.Username != "" && equalFold(st.Username, strings.TrimSpace(username)) {
			return st, nil
		}
	}
	return Staff{}, errNotFound
}

func (s *fileStore) CreateEmpSession(x EmpSession) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.d.EmpSessions = append(s.d.EmpSessions, x)
	return s.save()
}

func (s *fileStore) EmpSessionStaff(tokenHash string, now time.Time) (Staff, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, e := range s.d.EmpSessions {
		if e.TokenHash == tokenHash && e.ExpiresAt.After(now) {
			for _, st := range s.d.Staff {
				if st.ID == e.StaffID && st.Active {
					return st, nil
				}
			}
		}
	}
	return Staff{}, errNotFound
}

func (s *fileStore) DeleteEmpSession(tokenHash string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	keep := s.d.EmpSessions[:0]
	for _, e := range s.d.EmpSessions {
		if e.TokenHash != tokenHash {
			keep = append(keep, e)
		}
	}
	s.d.EmpSessions = keep
	return s.save()
}

func (s *fileStore) DeleteStaff(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	staff := s.d.Staff[:0]
	for _, st := range s.d.Staff {
		if st.ID == id {
			found = true
			continue
		}
		staff = append(staff, st)
	}
	if !found {
		return errNotFound
	}
	s.d.Staff = staff
	recs := s.d.Records[:0]
	for _, r := range s.d.Records {
		if r.StaffID != id {
			recs = append(recs, r)
		}
	}
	s.d.Records = recs
	return s.save()
}

func (s *fileStore) RecordsDay(day string) ([]Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []Record{}
	for _, r := range s.d.Records {
		if r.Day == day {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Staff < out[j].Staff })
	return out, nil
}

func (s *fileStore) RecordsMonth(month string) ([]Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []Record{}
	for _, r := range s.d.Records {
		if len(r.Day) >= 7 && r.Day[:7] == month {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Day != out[j].Day {
			return out[i].Day < out[j].Day
		}
		return out[i].Staff < out[j].Staff
	})
	return out, nil
}

func (s *fileStore) MarkRecord(staff Staff, day, kind string, m Mark, outside bool, dist float64) (Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.d.Records {
		if s.d.Records[i].StaffID == staff.ID && s.d.Records[i].Day == day {
			r := &s.d.Records[i]
			if kind == "in" {
				if r.In != nil {
					return *r, errAlready
				}
				mm := m
				r.In = &mm
				r.Outside, r.Dist = outside, dist
			} else {
				if r.Out != nil {
					return *r, errAlready
				}
				mm := m
				r.Out = &mm
				if r.In == nil {
					r.Outside, r.Dist = outside, dist
				}
			}
			return *r, s.save()
		}
	}
	r := Record{ID: newID(), StaffID: staff.ID, Staff: staff.Name, Day: day, Outside: outside, Dist: dist}
	mm := m
	if kind == "in" {
		r.In = &mm
	} else {
		r.Out = &mm
	}
	s.d.Records = append(s.d.Records, r)
	return r, s.save()
}

func (s *fileStore) DeleteRecord(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	keep := s.d.Records[:0]
	for _, r := range s.d.Records {
		if r.ID == id {
			found = true
			continue
		}
		keep = append(keep, r)
	}
	if !found {
		return errNotFound
	}
	s.d.Records = keep
	return s.save()
}

func (s *fileStore) GetSettings() (Settings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.d.Settings, nil
}

func (s *fileStore) SaveSettings(st Settings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.d.Settings = st
	return s.save()
}

func equalFold(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := 0; i < len(a); i++ {
		ca, cb := a[i], b[i]
		if 'A' <= ca && ca <= 'Z' {
			ca += 32
		}
		if 'A' <= cb && cb <= 'Z' {
			cb += 32
		}
		if ca != cb {
			return false
		}
	}
	return true
}

func (s *fileStore) TouchSession(tokenHash string, exp time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.d.Sessions {
		if s.d.Sessions[i].TokenHash == tokenHash {
			s.d.Sessions[i].ExpiresAt = exp
			return s.save()
		}
	}
	return errNotFound
}

func (s *fileStore) TouchEmpSession(tokenHash string, exp time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.d.EmpSessions {
		if s.d.EmpSessions[i].TokenHash == tokenHash {
			s.d.EmpSessions[i].ExpiresAt = exp
			return s.save()
		}
	}
	return errNotFound
}

func (s *fileStore) SelfStaffIDs() ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []string{}
	for _, st := range s.d.Staff {
		if st.Self {
			out = append(out, st.ID)
		}
	}
	return out, nil
}
