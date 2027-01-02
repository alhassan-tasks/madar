package main

import (
	"database/sql"
	"errors"
	"strings"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

// pgStore keeps everything in one Postgres, inside its own schema so the app
// shares nothing with any other program on the same database server.
type pgStore struct{ db *sql.DB }

const madarSchemaSQL = `
CREATE SCHEMA IF NOT EXISTS madar;
CREATE TABLE IF NOT EXISTS madar.managers (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  email      TEXT NOT NULL UNIQUE,
  pass_hash  TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE madar.managers ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'manager';
UPDATE madar.managers SET role = 'owner'
 WHERE id = (SELECT id FROM madar.managers ORDER BY created_at, id LIMIT 1)
   AND NOT EXISTS (SELECT 1 FROM madar.managers WHERE role = 'owner');
CREATE TABLE IF NOT EXISTS madar.sessions (
  token_hash TEXT PRIMARY KEY,
  manager_id TEXT NOT NULL REFERENCES madar.managers(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS madar_sessions_mgr_idx ON madar.sessions(manager_id);
CREATE TABLE IF NOT EXISTS madar.staff (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL DEFAULT '',
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE madar.staff ADD COLUMN IF NOT EXISTS username TEXT NOT NULL DEFAULT '';
ALTER TABLE madar.staff ADD COLUMN IF NOT EXISTS pass_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE madar.staff ADD COLUMN IF NOT EXISTS self BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE madar.staff DROP COLUMN IF EXISTS code_digest;
CREATE UNIQUE INDEX IF NOT EXISTS madar_staff_username ON madar.staff (lower(username)) WHERE username <> '';
CREATE TABLE IF NOT EXISTS madar.emp_sessions (
  token_hash TEXT PRIMARY KEY,
  staff_id   TEXT NOT NULL REFERENCES madar.staff(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS madar_emp_sessions_staff ON madar.emp_sessions(staff_id);
CREATE TABLE IF NOT EXISTS madar.records (
  id         TEXT PRIMARY KEY,
  staff_id   TEXT NOT NULL REFERENCES madar.staff(id) ON DELETE CASCADE,
  staff_name TEXT NOT NULL,
  day        TEXT NOT NULL,
  in_at      TIMESTAMPTZ,
  in_lat     DOUBLE PRECISION,
  in_lon     DOUBLE PRECISION,
  in_acc     DOUBLE PRECISION,
  out_at     TIMESTAMPTZ,
  out_lat    DOUBLE PRECISION,
  out_lon    DOUBLE PRECISION,
  out_acc    DOUBLE PRECISION,
  outside    BOOLEAN NOT NULL DEFAULT FALSE,
  dist       DOUBLE PRECISION NOT NULL DEFAULT -1
);
CREATE UNIQUE INDEX IF NOT EXISTS madar_records_staff_day ON madar.records(staff_id, day);
CREATE INDEX IF NOT EXISTS madar_records_day_idx ON madar.records(day);
CREATE TABLE IF NOT EXISTS madar.settings (
  id     TEXT PRIMARY KEY,
  lat    DOUBLE PRECISION NOT NULL DEFAULT 0,
  lon    DOUBLE PRECISION NOT NULL DEFAULT 0,
  radius DOUBLE PRECISION NOT NULL DEFAULT 150,
  is_set BOOLEAN NOT NULL DEFAULT FALSE
);
ALTER TABLE madar.settings ADD COLUMN IF NOT EXISTS report_at TEXT NOT NULL DEFAULT '21:00';
ALTER TABLE madar.staff ADD COLUMN IF NOT EXISTS work_start TEXT NOT NULL DEFAULT '09:00';
ALTER TABLE madar.staff ADD COLUMN IF NOT EXISTS work_end   TEXT NOT NULL DEFAULT '16:00';
ALTER TABLE madar.staff ADD COLUMN IF NOT EXISTS salary     INTEGER NOT NULL DEFAULT 3000;
ALTER TABLE madar.settings ADD COLUMN IF NOT EXISTS absent_fee   INTEGER NOT NULL DEFAULT 100;
ALTER TABLE madar.settings ADD COLUMN IF NOT EXISTS payroll_from TEXT NOT NULL DEFAULT '2027-01-01';
`

// openPG opens the database and makes sure its schema is there. The free
// database sleeps, so the first try can fail while it wakes up.

// conflictOf بيحوّل خطأ «قيمة مكررة» من Postgres لخطأ تعارض مفهوم، عشان
// الشاشة تقول «البريد مستخدم» بدل «تعذّر الحفظ».
func conflictOf(err error) error {
	if err == nil {
		return nil
	}
	var se interface{ SQLState() string }
	if errors.As(err, &se) && se.SQLState() == "23505" {
		return errConflict
	}
	if strings.Contains(err.Error(), "23505") || strings.Contains(err.Error(), "duplicate key") {
		return errConflict
	}
	return err
}

func openPG(dsn string) (*pgStore, error) {
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(8)
	db.SetConnMaxIdleTime(5 * time.Minute)
	var lastErr error
	for i := 0; i < 6; i++ {
		if _, err := db.Exec(madarSchemaSQL); err == nil {
			return &pgStore{db: db}, nil
		} else {
			lastErr = err
			time.Sleep(time.Duration(i+1) * 1500 * time.Millisecond)
		}
	}
	db.Close()
	return nil, lastErr
}

func (s *pgStore) Kind() string { return "postgres" }
func (s *pgStore) Close() error { return s.db.Close() }

func scanManager(sc interface{ Scan(...any) error }) (Manager, error) {
	var m Manager
	err := sc.Scan(&m.ID, &m.Name, &m.Email, &m.PassHash, &m.Role, &m.CreatedAt)
	return m, err
}

func (s *pgStore) ManagerCount() (int, error) {
	var n int
	err := s.db.QueryRow(`SELECT count(*) FROM madar.managers`).Scan(&n)
	return n, err
}

func (s *pgStore) CreateManager(m Manager) error {
	role := m.Role
	if role == "" {
		role = "manager"
	}
	_, err := s.db.Exec(`INSERT INTO madar.managers (id, name, email, pass_hash, role, created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
		m.ID, m.Name, m.Email, m.PassHash, role, m.CreatedAt)
	return conflictOf(err)
}

func (s *pgStore) ManagerByEmail(email string) (Manager, error) {
	m, err := scanManager(s.db.QueryRow(`SELECT id, name, email, pass_hash, role, created_at FROM madar.managers WHERE lower(email) = lower($1)`, email))
	if errors.Is(err, sql.ErrNoRows) {
		return Manager{}, errNotFound
	}
	return m, err
}

func (s *pgStore) ManagerByID(id string) (Manager, error) {
	m, err := scanManager(s.db.QueryRow(`SELECT id, name, email, pass_hash, role, created_at FROM madar.managers WHERE id = $1`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return Manager{}, errNotFound
	}
	return m, err
}

func (s *pgStore) UpdateManager(id, name, email, passHash string) error {
	var err error
	if passHash == "" {
		_, err = s.db.Exec(`UPDATE madar.managers SET name=$2, email=$3 WHERE id=$1`, id, name, email)
	} else {
		_, err = s.db.Exec(`UPDATE madar.managers SET name=$2, email=$3, pass_hash=$4 WHERE id=$1`, id, name, email, passHash)
	}
	return conflictOf(err)
}

func (s *pgStore) ListManagers() ([]Manager, error) {
	rows, err := s.db.Query(`SELECT id, name, email, pass_hash, role, created_at FROM madar.managers ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Manager{}
	for rows.Next() {
		m, err := scanManager(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// DeleteManager removes a manager for good. The owner is never removed here, and
// the sessions row goes with him (ON DELETE CASCADE), so his phone is signed out
// on its very next request.
func (s *pgStore) DeleteManager(id string) error {
	res, err := s.db.Exec(`DELETE FROM madar.managers WHERE id = $1 AND role <> 'owner'`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errNotFound
	}
	return nil
}

func (s *pgStore) CreateSession(x Session) error {
	_, err := s.db.Exec(`INSERT INTO madar.sessions (token_hash, manager_id, expires_at) VALUES ($1,$2,$3)`,
		x.TokenHash, x.ManagerID, x.ExpiresAt)
	return err
}

func (s *pgStore) SessionManager(tokenHash string, now time.Time) (Manager, error) {
	m, err := scanManager(s.db.QueryRow(`
		SELECT m.id, m.name, m.email, m.pass_hash, m.role, m.created_at
		FROM madar.sessions s JOIN madar.managers m ON m.id = s.manager_id
		WHERE s.token_hash = $1 AND s.expires_at > $2`, tokenHash, now))
	if errors.Is(err, sql.ErrNoRows) {
		return Manager{}, errNotFound
	}
	return m, err
}

func (s *pgStore) DeleteSession(tokenHash string) error {
	_, err := s.db.Exec(`DELETE FROM madar.sessions WHERE token_hash = $1`, tokenHash)
	return err
}

func (s *pgStore) PruneSessions(now time.Time) error {
	_, err := s.db.Exec(`DELETE FROM madar.sessions WHERE expires_at <= $1`, now)
	return err
}

func scanStaff(sc interface{ Scan(...any) error }) (Staff, error) {
	var st Staff
	err := sc.Scan(&st.ID, &st.Name, &st.Phone, &st.Username, &st.Active, &st.CreatedAt, &st.PassHash,
		&st.WorkStart, &st.WorkEnd, &st.Salary, &st.Self)
	st.HasPassword = st.PassHash != ""
	return st, err
}

func (s *pgStore) ListStaff() ([]Staff, error) {
	// صف المالك (self) مش موظف: ما يظهرش في القايمة ولا في العدّاد ولا في التقارير.
	rows, err := s.db.Query(`SELECT id, name, phone, username, active, created_at, pass_hash, work_start, work_end, salary, self FROM madar.staff WHERE NOT self ORDER BY created_at`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Staff{}
	for rows.Next() {
		st, err := scanStaff(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

func (s *pgStore) StaffByID(id string) (Staff, error) {
	st, err := scanStaff(s.db.QueryRow(`SELECT id, name, phone, username, active, created_at, pass_hash, work_start, work_end, salary, self FROM madar.staff WHERE id = $1`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return Staff{}, errNotFound
	}
	return st, err
}

func (s *pgStore) CreateStaff(st Staff) (Staff, error) {
	_, err := s.db.Exec(`INSERT INTO madar.staff (id, name, phone, username, active, created_at, pass_hash, work_start, work_end, salary, self) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
		st.ID, st.Name, st.Phone, st.Username, st.Active, st.CreatedAt, st.PassHash, st.WorkStart, st.WorkEnd, st.Salary, st.Self)
	return st, err
}

func (s *pgStore) UpdateStaff(id, name, phone, username string, active bool) (Staff, error) {
	res, err := s.db.Exec(`UPDATE madar.staff SET name=$2, phone=$3, username=$4, active=$5 WHERE id=$1`, id, name, phone, username, active)
	if err != nil {
		return Staff{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Staff{}, errNotFound
	}
	return s.StaffByID(id)
}

// SetStaffPassword stores a new password hash for one employee.
func (s *pgStore) SetStaffPay(id, workStart, workEnd string, salary int) error {
	res, err := s.db.Exec(`UPDATE madar.staff SET work_start=$2, work_end=$3, salary=$4 WHERE id=$1`, id, workStart, workEnd, salary)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errNotFound
	}
	return nil
}

func (s *pgStore) SetStaffPassword(id, hash string) error {
	res, err := s.db.Exec(`UPDATE madar.staff SET pass_hash=$2 WHERE id=$1`, id, hash)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errNotFound
	}
	return nil
}

// StaffByUsername finds the employee by his login name, ignoring case.
func (s *pgStore) StaffByUsername(username string) (Staff, error) {
	if strings.TrimSpace(username) == "" {
		return Staff{}, errNotFound
	}
	st, err := scanStaff(s.db.QueryRow(`SELECT id, name, phone, username, active, created_at, pass_hash, work_start, work_end, salary, self FROM madar.staff WHERE lower(username) = lower($1)`, strings.TrimSpace(username)))
	if errors.Is(err, sql.ErrNoRows) {
		return Staff{}, errNotFound
	}
	return st, err
}

func (s *pgStore) CreateEmpSession(x EmpSession) error {
	_, err := s.db.Exec(`INSERT INTO madar.emp_sessions (token_hash, staff_id, expires_at) VALUES ($1,$2,$3)`,
		x.TokenHash, x.StaffID, x.ExpiresAt)
	return err
}

func (s *pgStore) EmpSessionStaff(tokenHash string, now time.Time) (Staff, error) {
	st, err := scanStaff(s.db.QueryRow(`
		SELECT s.id, s.name, s.phone, s.username, s.active, s.created_at, s.pass_hash,
			s.work_start, s.work_end, s.salary, s.self
		FROM madar.emp_sessions e JOIN madar.staff s ON s.id = e.staff_id
		WHERE e.token_hash = $1 AND e.expires_at > $2 AND s.active`, tokenHash, now))
	if errors.Is(err, sql.ErrNoRows) {
		return Staff{}, errNotFound
	}
	return st, err
}

func (s *pgStore) DeleteEmpSession(tokenHash string) error {
	_, err := s.db.Exec(`DELETE FROM madar.emp_sessions WHERE token_hash = $1`, tokenHash)
	return err
}

func (s *pgStore) DeleteStaff(id string) error {
	res, err := s.db.Exec(`DELETE FROM madar.staff WHERE id = $1`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errNotFound
	}
	return nil
}

const recCols = `id, staff_id, staff_name, day, in_at, in_lat, in_lon, in_acc, out_at, out_lat, out_lon, out_acc, outside, dist`

func scanRecord(sc interface{ Scan(...any) error }) (Record, error) {
	var r Record
	var inAt, outAt sql.NullTime
	var inLat, inLon, inAcc, outLat, outLon, outAcc sql.NullFloat64
	err := sc.Scan(&r.ID, &r.StaffID, &r.Staff, &r.Day, &inAt, &inLat, &inLon, &inAcc, &outAt, &outLat, &outLon, &outAcc, &r.Outside, &r.Dist)
	if err != nil {
		return Record{}, err
	}
	if inAt.Valid {
		r.In = &Mark{At: inAt.Time, Lat: inLat.Float64, Lon: inLon.Float64, Acc: inAcc.Float64}
	}
	if outAt.Valid {
		r.Out = &Mark{At: outAt.Time, Lat: outLat.Float64, Lon: outLon.Float64, Acc: outAcc.Float64}
	}
	return r, nil
}

func (s *pgStore) RecordsDay(day string) ([]Record, error) {
	rows, err := s.db.Query(`SELECT `+recCols+` FROM madar.records WHERE day = $1 ORDER BY staff_name`, day)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Record{}
	for rows.Next() {
		r, err := scanRecord(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *pgStore) RecordsMonth(month string) ([]Record, error) {
	rows, err := s.db.Query(`SELECT `+recCols+` FROM madar.records WHERE substr(day,1,7) = $1 ORDER BY day, staff_name`, month)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Record{}
	for rows.Next() {
		r, err := scanRecord(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *pgStore) recordByStaffDay(staffID, day string) (Record, error) {
	r, err := scanRecord(s.db.QueryRow(`SELECT `+recCols+` FROM madar.records WHERE staff_id = $1 AND day = $2`, staffID, day))
	if errors.Is(err, sql.ErrNoRows) {
		return Record{}, errNotFound
	}
	return r, err
}

func (s *pgStore) MarkRecord(staff Staff, day, kind string, m Mark, outside bool, dist float64) (Record, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return Record{}, err
	}
	defer tx.Rollback()

	var cur Record
	row := tx.QueryRow(`SELECT `+recCols+` FROM madar.records WHERE staff_id = $1 AND day = $2 FOR UPDATE`, staff.ID, day)
	cur, err = scanRecord(row)
	if errors.Is(err, sql.ErrNoRows) {
		_, err = tx.Exec(`INSERT INTO madar.records (id, staff_id, staff_name, day, in_at, in_lat, in_lon, in_acc, out_at, out_lat, out_lon, out_acc, outside, dist)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
			newID(), staff.ID, staff.Name, day,
			nullTime(kind == "in", m.At), nullF(kind == "in", m.Lat), nullF(kind == "in", m.Lon), nullF(kind == "in", m.Acc),
			nullTime(kind == "out", m.At), nullF(kind == "out", m.Lat), nullF(kind == "out", m.Lon), nullF(kind == "out", m.Acc),
			outside, dist)
		if err != nil {
			return Record{}, err
		}
		if err := tx.Commit(); err != nil {
			return Record{}, err
		}
		return s.recordByStaffDay(staff.ID, day)
	}
	if err != nil {
		return Record{}, err
	}
	if kind == "in" {
		if cur.In != nil {
			return cur, errAlready
		}
		_, err = tx.Exec(`UPDATE madar.records SET in_at=$2, in_lat=$3, in_lon=$4, in_acc=$5, outside=$6, dist=$7 WHERE id=$1`,
			cur.ID, m.At, m.Lat, m.Lon, m.Acc, outside, dist)
	} else {
		if cur.Out != nil {
			return cur, errAlready
		}
		_, err = tx.Exec(`UPDATE madar.records SET out_at=$2, out_lat=$3, out_lon=$4, out_acc=$5,
			outside = CASE WHEN in_at IS NULL THEN $6 ELSE outside END,
			dist = CASE WHEN in_at IS NULL THEN $7 ELSE dist END WHERE id=$1`,
			cur.ID, m.At, m.Lat, m.Lon, m.Acc, outside, dist)
	}
	if err != nil {
		return Record{}, err
	}
	if err := tx.Commit(); err != nil {
		return Record{}, err
	}
	return s.recordByStaffDay(staff.ID, day)
}

func (s *pgStore) DeleteRecord(id string) error {
	res, err := s.db.Exec(`DELETE FROM madar.records WHERE id = $1`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errNotFound
	}
	return nil
}

func (s *pgStore) GetSettings() (Settings, error) {
	var st Settings
	err := s.db.QueryRow(`SELECT lat, lon, radius, is_set, report_at, absent_fee, payroll_from FROM madar.settings WHERE id = 'company'`).
		Scan(&st.Lat, &st.Lon, &st.Radius, &st.Set, &st.ReportAt, &st.AbsentFee, &st.PayrollFrom)
	if errors.Is(err, sql.ErrNoRows) {
		return Settings{Radius: 150, ReportAt: "21:00", AbsentFee: 100, PayrollFrom: defaultPayrollFrom}, nil
	}
	if st.ReportAt == "" {
		st.ReportAt = "21:00"
	}
	if st.AbsentFee <= 0 {
		st.AbsentFee = 100
	}
	if st.PayrollFrom == "" {
		st.PayrollFrom = defaultPayrollFrom
	}
	return st, err
}

func (s *pgStore) SaveSettings(st Settings) error {
	if st.ReportAt == "" {
		st.ReportAt = "21:00"
	}
	if st.AbsentFee <= 0 {
		st.AbsentFee = 100
	}
	if st.PayrollFrom == "" {
		st.PayrollFrom = defaultPayrollFrom
	}
	_, err := s.db.Exec(`INSERT INTO madar.settings (id, lat, lon, radius, is_set, report_at, absent_fee, payroll_from) VALUES ('company',$1,$2,$3,$4,$5,$6,$7)
		ON CONFLICT (id) DO UPDATE SET lat=$1, lon=$2, radius=$3, is_set=$4, report_at=$5, absent_fee=$6, payroll_from=$7`,
		st.Lat, st.Lon, st.Radius, st.Set, st.ReportAt, st.AbsentFee, st.PayrollFrom)
	return err
}

func nullTime(use bool, t time.Time) any {
	if !use {
		return nil
	}
	return t
}

func nullF(use bool, f float64) any {
	if !use {
		return nil
	}
	return f
}

// TouchSession يمدّد جلسة المدير لو لسه مستخدمها — الجلسة ما تقعش على حد
// بيستخدم التطبيق كل يوم.
func (s *pgStore) TouchSession(tokenHash string, exp time.Time) error {
	_, err := s.db.Exec(`UPDATE madar.sessions SET expires_at = $2 WHERE token_hash = $1`, tokenHash, exp)
	return err
}

// TouchEmpSession نفس الحكاية لجلسة الموظف.
func (s *pgStore) TouchEmpSession(tokenHash string, exp time.Time) error {
	_, err := s.db.Exec(`UPDATE madar.emp_sessions SET expires_at = $2 WHERE token_hash = $1`, tokenHash, exp)
	return err
}

// SelfStaffIDs are the rows that hold the owner's own punches.
func (s *pgStore) SelfStaffIDs() ([]string, error) {
	rows, err := s.db.Query(`SELECT id FROM madar.staff WHERE self`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}
