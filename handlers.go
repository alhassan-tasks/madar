package main

import (
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"math"
	"net"
	"net/http"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

var markCount atomic.Uint64

/* ------------------------------ helpers ------------------------------ */

func metersBetween(lat1, lon1, lat2, lon2 float64) float64 {
	const r = 6371000.0
	rad := math.Pi / 180
	dLat := (lat2 - lat1) * rad
	dLon := (lon2 - lon1) * rad
	x := math.Sin(dLat/2)*math.Sin(dLat/2) +
		math.Cos(lat1*rad)*math.Cos(lat2*rad)*math.Sin(dLon/2)*math.Sin(dLon/2)
	return 2 * r * math.Atan2(math.Sqrt(x), math.Sqrt(1-x))
}

// normName is the form a name is compared in: no diacritics, one shape for the
// alef and the yaa, so «أحمد» and «احمد» are the same employee and the list
// does not grow a second copy of one person.
func normName(s string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(s) {
		switch {
		case r == '\u0640': // tatweel
			continue
		case r >= '\u064B' && r <= '\u0652': // harakat
			continue
		case r == '\u0670':
			continue
		case r == 'أ' || r == 'إ' || r == 'آ' || r == 'ٱ':
			r = 'ا'
		case r == 'ى':
			r = 'ي'
		case r == 'ؤ':
			r = 'و'
		case r == 'ئ':
			r = 'ي'
		case r == 'ة':
			r = 'ه'
		}
		b.WriteRune(r)
	}
	return strings.Join(strings.Fields(strings.ToLower(b.String())), " ")
}

func digitsOf(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= '0' && r <= '9':
			b.WriteRune(r)
		case r >= '٠' && r <= '٩':
			b.WriteRune('0' + (r - '٠'))
		}
	}
	return b.String()
}

func validDay(d string) bool {
	if len(d) != 10 {
		return false
	}
	_, err := time.Parse("2006-01-02", d)
	return err == nil
}

func validMonth(m string) bool {
	if len(m) != 7 {
		return false
	}
	_, err := time.Parse("2006-01", m)
	return err == nil
}

// probeKey is the client address a public endpoint is rate limited on.
// probeKey هو اللي بيتحسب عليه حد المحاولات: آخر عنوان في X-Forwarded-For،
// لأنه اللي الـproxy اللي قدامنا كتبه. العناوين اللي على الشمال بيبعتها
// الزائر نفسه، فأي حد يقدر يغيّرها كل طلب ومايتوقفش أبدًا.
func probeKey(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		parts := strings.Split(xff, ",")
		return strings.TrimSpace(parts[len(parts)-1])
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

func (a *app) setSession(w http.ResponseWriter, managerID string) error {
	tok := newToken()
	if err := a.store.CreateSession(Session{TokenHash: tokenHash(tok), ManagerID: managerID, ExpiresAt: time.Now().Add(sessionTTL)}); err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    tok,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   a.secure,
		MaxAge:   int(sessionTTL.Seconds()),
	})
	return nil
}

func (a *app) currentManager(r *http.Request) (Manager, bool) {
	for _, tok := range sessionTokenCandidates(r, sessionCookie, mgrTokenHeader) {
		if m, err := a.store.SessionManager(tokenHash(tok), time.Now()); err == nil {
			return m, true
		}
	}
	return Manager{}, false
}

func (a *app) requireManager(w http.ResponseWriter, r *http.Request) (Manager, bool) {
	m, ok := a.currentManager(r)
	if !ok {
		fail(w, http.StatusUnauthorized, "يجب تسجيل الدخول بحساب المدير أولًا")
		return Manager{}, false
	}
	return m, true
}

/* ------------------------------ state ------------------------------ */

// attPeople is the public shape of the list: a name to pick and an id to send.
// No phone, no times, nothing else leaves the server on the check-in screen.
type attPeople struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// attTimes is what the open screen may see about a day: nothing. The hours and
// the places are the manager's business.
type stateOut struct {
	Today      string `json:"today"`
	Day        string `json:"day"`
	Month      string `json:"month"`
	IsManager  bool   `json:"isManager"`
	IsEmployee bool   `json:"isEmployee"`
	NeedsSetup bool   `json:"needsSetup"`
	Me         any    `json:"me"`
	MyToday    any    `json:"myToday"`
	Counts     any    `json:"counts,omitempty"`
	Staff      any    `json:"staff,omitempty"`
	DayRecords any    `json:"dayRecords,omitempty"`
	MonthRecs  any    `json:"monthRecords,omitempty"`
	Settings   any    `json:"settings,omitempty"`
	Payroll    any    `json:"payroll,omitempty"`
	// Managers is the owner's list of accounts. It is sent to the owner only.
	Managers any `json:"managers,omitempty"`
	// StaffCount is the only thing the opening screen needs, and the only
	// thing an anonymous visitor is told about the team.
	StaffCount int `json:"staffCount"`
	// PresentCount is how many are checked in right now (in today, not out).
	PresentCount int `json:"presentCount"`
	// EmpName is the employee signed in on this phone. It stays separate from
	// Me so a device that also carries a manager session still greets the
	// employee by his own name.
	EmpName string `json:"empName,omitempty"`
}

func (a *app) handleState(w http.ResponseWriter, r *http.Request) {
	a.renewSessions(w, r)
	me, signedIn := a.currentManager(r)
	emp, isEmployee := a.currentEmployee(r)

	day := r.URL.Query().Get("day")
	if !validDay(day) {
		day = a.today()
	}
	month := r.URL.Query().Get("month")
	if !validMonth(month) {
		month = day[:7]
	}

	n, err := a.store.ManagerCount()
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}

	out := stateOut{
		Today:      a.today(),
		Day:        day,
		Month:      month,
		IsManager:  signedIn,
		IsEmployee: isEmployee,
		NeedsSetup: n == 0,
	}

	if all, err := a.store.ListStaff(); err == nil {
		n := 0
		active := map[string]bool{}
		for _, st := range all {
			if st.Active {
				n++
				active[st.ID] = true
			}
		}
		out.StaffCount = n
		if recs, err := a.store.RecordsDay(a.today()); err == nil {
			here := 0
			for _, rec := range recs {
				if active[rec.StaffID] && rec.In != nil && rec.Out == nil {
					here++
				}
			}
			out.PresentCount = here
		}
	}

	if signedIn {
		out.Me = map[string]any{"id": me.ID, "name": me.Name, "email": me.Email, "role": me.Role}
		if me.Role == "owner" {
			if list, err := a.store.ListManagers(); err == nil {
				rows := make([]map[string]any, 0, len(list))
				for _, m := range list {
					rows = append(rows, map[string]any{
						"id": m.ID, "name": m.Name, "email": m.Email, "role": m.Role,
						"createdAt": m.CreatedAt,
					})
				}
				out.Managers = rows
			}
		}
	}
	if isEmployee {
		out.EmpName = emp.Name
		if !signedIn {
			out.Me = map[string]any{"id": emp.ID, "name": emp.Name}
		}
		records, err := a.store.RecordsDay(a.today())
		if err != nil {
			fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
			return
		}
		for _, rec := range records {
			if rec.StaffID == emp.ID {
				out.MyToday = rec
				break
			}
		}
	}

	if signedIn {
		all, err := a.store.ListStaff()
		if err != nil {
			fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
			return
		}
		active := 0
		safe := make([]Staff, 0, len(all))
		for _, st := range all {
			if st.Active {
				active++
			}
			safe = append(safe, st.public())
		}
		records, err := a.store.RecordsDay(day)
		if err != nil {
			fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
			return
		}
		// تسجيلات المالك لنفسه مش جزء من حضور الموظفين.
		selfIDs := map[string]bool{}
		if ids, err := a.store.SelfStaffIDs(); err == nil {
			for _, id := range ids {
				selfIDs[id] = true
			}
		}
		present := 0
		kept := make([]Record, 0, len(records))
		for _, rec := range records {
			if selfIDs[rec.StaffID] {
				continue
			}
			kept = append(kept, rec)
			if rec.In != nil {
				present++
			}
		}
		records = kept
		monthRecords, err := a.store.RecordsMonth(month)
		if err != nil {
			fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
			return
		}
		if len(selfIDs) > 0 {
			keptMonth := make([]Record, 0, len(monthRecords))
			for _, rec := range monthRecords {
				if !selfIDs[rec.StaffID] {
					keptMonth = append(keptMonth, rec)
				}
			}
			monthRecords = keptMonth
		}
		settings, err := a.store.GetSettings()
		if err != nil {
			fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
			return
		}
		out.Counts = map[string]int{"present": present, "absent": active - present, "total": active}
		out.Staff = safe
		out.Payroll = buildPayroll(safe, monthRecords, month, a.today(), settings)
		out.DayRecords = records
		out.MonthRecs = monthRecords
		out.Settings = settings
	}
	writeJSON(w, http.StatusOK, out)
}

/* ------------------------------ manager account ------------------------------ */

// handleSetup creates the manager account, once. After that the door is shut:
// a second account would be a second manager.
func (a *app) handleSetup(w http.ResponseWriter, r *http.Request) {
	n, err := a.store.ManagerCount()
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	if n > 0 {
		fail(w, http.StatusConflict, "يوجد حساب مدير بالفعل. سجّل الدخول به.")
		return
	}
	// حساب المدير ما يتعملش غير بكود الإعداد اللي على السيرفر: اللينك عام، ومن
	// غيره أي واحد يفتحه يقدر ياخد التطبيق قبل صاحبه. الكود مش بيتبعت للواجهة.
	if a.setupCode == "" {
		fail(w, http.StatusForbidden, "الإعداد مغلق: كود الإعداد غير مهيأ على الخادم")
		return
	}
	key := "setup:" + probeKey(r)
	if !a.loginRL.allow(key) {
		fail(w, http.StatusTooManyRequests, "محاولات كثيرة، انتظر قليلًا ثم حاول مرة أخرى")
		return
	}
	var in struct {
		Name      string `json:"name"`
		Email     string `json:"email"`
		Password  string `json:"password"`
		SetupCode string `json:"setupCode"`
	}
	if !decode(w, r, &in) {
		return
	}
	if subtle.ConstantTimeCompare([]byte(strings.TrimSpace(in.SetupCode)), []byte(a.setupCode)) != 1 {
		a.loginRL.fail(key)
		fail(w, http.StatusForbidden, "كود الإعداد غير صحيح")
		return
	}
	a.loginRL.clear(key)
	in.Name = strings.Join(strings.Fields(in.Name), " ")
	in.Email = strings.TrimSpace(in.Email)
	if utf8.RuneCountInString(in.Name) < 2 {
		fail(w, http.StatusBadRequest, "أدخل اسمك")
		return
	}
	if !strings.Contains(in.Email, "@") || len(in.Email) < 5 {
		fail(w, http.StatusBadRequest, "أدخل بريدًا إلكترونيًا صحيحًا")
		return
	}
	if len(in.Password) < 6 {
		fail(w, http.StatusBadRequest, "كلمة المرور ٦ أحرف أو أرقام على الأقل")
		return
	}
	m := Manager{ID: newID(), Name: in.Name, Email: in.Email, PassHash: hashPassword(in.Password), Role: "owner", CreatedAt: time.Now()}
	if err := a.store.CreateManager(m); err != nil {
		if errors.Is(err, errConflict) {
			fail(w, http.StatusConflict, "هذا البريد مستخدم بالفعل")
			return
		}
		fail(w, http.StatusInternalServerError, "تعذّر إنشاء الحساب")
		return
	}
	if err := a.setSession(w, m.ID); err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر بدء الجلسة")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": m.ID, "name": m.Name, "email": m.Email})
}

func (a *app) handleLogin(w http.ResponseWriter, r *http.Request) {
	key := "login:" + probeKey(r)
	if !a.loginRL.allow(key) {
		fail(w, http.StatusTooManyRequests, "محاولات دخول كثيرة، انتظر قليلًا ثم حاول مرة أخرى")
		return
	}
	var in struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if !decode(w, r, &in) {
		return
	}
	m, err := a.store.ManagerByEmail(strings.TrimSpace(in.Email))
	if err != nil || !verifyPassword(in.Password, m.PassHash) {
		a.loginRL.fail(key)
		fail(w, http.StatusUnauthorized, "البريد أو كلمة المرور غير صحيح")
		return
	}
	a.loginRL.clear(key)
	if err := a.setSession(w, m.ID); err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر بدء الجلسة")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": m.ID, "name": m.Name, "email": m.Email})
}

func (a *app) handleLogout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookie); err == nil && c.Value != "" {
		_ = a.store.DeleteSession(tokenHash(c.Value))
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", MaxAge: -1, HttpOnly: true, Secure: a.secure, SameSite: http.SameSiteLaxMode})
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleManagerUpdate changes the manager's own name, email or password.
// ------------------------------ managers ------------------------------
// المالك هو اللي أنشأ التطبيق، وحسابه ما يتحذفش من الواجهة أبدًا. المدير عنده
// نفس صلاحيات المالك بالظبط، بس المالك يقدر يحذفه في أي وقت.

// handleManagerCreate adds a manager. The owner only.
func (a *app) handleManagerCreate(w http.ResponseWriter, r *http.Request) {
	me, ok := a.currentManager(r)
	if !ok {
		fail(w, http.StatusUnauthorized, "يجب تسجيل الدخول بحساب المدير أولًا")
		return
	}
	if me.Role != "owner" {
		fail(w, http.StatusForbidden, "إضافة المديرين من صلاحيات المالك فقط")
		return
	}
	var in struct {
		Name     string `json:"name"`
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if !decode(w, r, &in) {
		return
	}
	name := strings.Join(strings.Fields(in.Name), " ")
	email := strings.ToLower(strings.TrimSpace(in.Email))
	if utf8.RuneCountInString(name) < 2 {
		fail(w, http.StatusBadRequest, "أدخل اسم المدير")
		return
	}
	if !strings.Contains(email, "@") || len(email) < 5 {
		fail(w, http.StatusBadRequest, "أدخل بريدًا إلكترونيًا صحيحًا")
		return
	}
	if len(in.Password) < 6 {
		fail(w, http.StatusBadRequest, "كلمة المرور ٦ أحرف أو أرقام على الأقل")
		return
	}
	m := Manager{ID: newID(), Name: name, Email: email, PassHash: hashPassword(in.Password), Role: "manager", CreatedAt: time.Now()}
	if err := a.store.CreateManager(m); err != nil {
		if errors.Is(err, errConflict) {
			fail(w, http.StatusConflict, "هذا البريد مستخدم بالفعل")
			return
		}
		fail(w, http.StatusInternalServerError, "تعذّر إنشاء حساب المدير")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": m.ID, "name": m.Name, "email": m.Email, "role": m.Role})
}

// handleManagerPassword lets the owner set a new password for a manager. The
// owner's own password is changed from the account tab, with the current one.
func (a *app) handleManagerPassword(w http.ResponseWriter, r *http.Request) {
	me, ok := a.currentManager(r)
	if !ok {
		fail(w, http.StatusUnauthorized, "يجب تسجيل الدخول بحساب المدير أولًا")
		return
	}
	if me.Role != "owner" {
		fail(w, http.StatusForbidden, "تغيير كلمات مرور المديرين من صلاحيات المالك فقط")
		return
	}
	id := r.PathValue("id")
	target, err := a.store.ManagerByID(id)
	if err != nil {
		fail(w, http.StatusNotFound, "المدير غير موجود")
		return
	}
	if target.Role == "owner" {
		fail(w, http.StatusForbidden, "غيّر كلمة مرورك من قسم «الحساب»")
		return
	}
	var in struct {
		Password string `json:"password"`
	}
	if !decode(w, r, &in) {
		return
	}
	if len(in.Password) < 6 {
		fail(w, http.StatusBadRequest, "كلمة المرور ٦ أحرف أو أرقام على الأقل")
		return
	}
	if err := a.store.UpdateManager(target.ID, target.Name, target.Email, hashPassword(in.Password)); err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر حفظ كلمة المرور")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleManagerDelete removes a manager and signs him out at once. The owner
// can never be removed, and a manager can never remove anyone.
func (a *app) handleManagerDelete(w http.ResponseWriter, r *http.Request) {
	me, ok := a.currentManager(r)
	if !ok {
		fail(w, http.StatusUnauthorized, "يجب تسجيل الدخول بحساب المدير أولًا")
		return
	}
	if me.Role != "owner" {
		fail(w, http.StatusForbidden, "حذف المديرين من صلاحيات المالك فقط")
		return
	}
	id := r.PathValue("id")
	if id == "" {
		fail(w, http.StatusBadRequest, "المدير غير محدد")
		return
	}
	if id == me.ID {
		fail(w, http.StatusForbidden, "لا يمكن حذف حساب المالك")
		return
	}
	target, err := a.store.ManagerByID(id)
	if err != nil {
		fail(w, http.StatusNotFound, "المدير غير موجود")
		return
	}
	if target.Role == "owner" {
		fail(w, http.StatusForbidden, "لا يمكن حذف حساب المالك")
		return
	}
	if err := a.store.DeleteManager(id); err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر حذف المدير")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) handleManagerUpdate(w http.ResponseWriter, r *http.Request) {
	me, ok := a.requireManager(w, r)
	if !ok {
		return
	}
	var in struct {
		Name            string `json:"name"`
		Email           string `json:"email"`
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
	}
	if !decode(w, r, &in) {
		return
	}
	name := strings.Join(strings.Fields(in.Name), " ")
	email := strings.TrimSpace(in.Email)
	if utf8.RuneCountInString(name) < 2 {
		fail(w, http.StatusBadRequest, "أدخل اسمك")
		return
	}
	if !strings.Contains(email, "@") || len(email) < 5 {
		fail(w, http.StatusBadRequest, "أدخل بريدًا إلكترونيًا صحيحًا")
		return
	}
	hash := ""
	if strings.TrimSpace(in.NewPassword) != "" {
		if !verifyPassword(in.CurrentPassword, me.PassHash) {
			fail(w, http.StatusForbidden, "كلمة المرور الحالية غير صحيحة")
			return
		}
		if len(in.NewPassword) < 6 {
			fail(w, http.StatusBadRequest, "كلمة المرور الجديدة ٦ أحرف أو أرقام على الأقل")
			return
		}
		hash = hashPassword(in.NewPassword)
	}
	if err := a.store.UpdateManager(me.ID, name, email, hash); err != nil {
		if errors.Is(err, errConflict) {
			fail(w, http.StatusConflict, "هذا البريد مستخدم في حساب تاني")
			return
		}
		fail(w, http.StatusInternalServerError, "تعذّر حفظ التعديل")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"name": name, "email": email})
}

/* ------------------------------ employees ------------------------------ */

// handleJoin lets an employee put himself on the list with his full name and
// his phone. The screen is open, so it is rate limited per address, and a name
// that is already on the list comes back with the employee that is there
// instead of a second copy of the same person.
/* ------------------------------ employee sign-in ------------------------------ */

const empCookie = "madar_emp"

// هيدرز التطبيق: نفس توكن الكوكي، بيتقرا لو الكوكي مش موجود.
const (
	empTokenHeader = "X-Madar-Emp"
	mgrTokenHeader = "X-Madar-Mgr"
)

func (a *app) setEmpSession(w http.ResponseWriter, staffID string) (string, error) {
	tok := newToken()
	if err := a.store.CreateEmpSession(EmpSession{TokenHash: tokenHash(tok), StaffID: staffID, ExpiresAt: time.Now().Add(sessionTTL)}); err != nil {
		return "", err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     empCookie,
		Value:    tok,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   a.secure,
		MaxAge:   int(sessionTTL.Seconds()),
	})
	return tok, nil
}

// currentEmployee is the employee signed in on this phone, if any. The row is
// read on every request, so stopping an employee cuts him off at once.
func (a *app) currentEmployee(r *http.Request) (Staff, bool) {
	for _, tok := range sessionTokenCandidates(r, empCookie, empTokenHeader) {
		if st, err := a.store.EmpSessionStaff(tokenHash(tok), time.Now()); err == nil {
			return st, true
		}
	}
	return Staff{}, false
}

// handleEmpLogin signs one employee in with the name and password the manager
// gave him. The session stays on his phone, so he types them once.
func (a *app) handleEmpLogin(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if !decode(w, r, &in) {
		return
	}
	who := strings.TrimSpace(in.Username)
	key := "emplogin:" + probeKey(r) + "|" + strings.ToLower(who)
	if !a.loginRL.allow(key) {
		fail(w, http.StatusTooManyRequests, "محاولات دخول كثيرة، انتظر قليلًا ثم حاول مرة أخرى")
		return
	}

	// المدير بيدخل من نفس الخانة: لو كتب بريده بدل اسم دخول موظف، وده بريد
	// المدير، نفتح جلسة مدير على طول ونوديه لوحة المدير.
	if strings.Contains(who, "@") {
		if mgr, err := a.store.ManagerByEmail(who); err == nil && verifyPassword(in.Password, mgr.PassHash) {
			a.loginRL.clear(key)
			if err := a.setSession(w, mgr.ID); err != nil {
				fail(w, http.StatusInternalServerError, "تعذّر بدء الجلسة")
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"manager": true, "id": mgr.ID, "name": mgr.Name})
			return
		}
	}

	st, err := a.store.StaffByUsername(who)
	if err != nil || !verifyPassword(in.Password, st.PassHash) {
		a.loginRL.fail(key)
		fail(w, http.StatusUnauthorized, "اسم الدخول أو كلمة المرور غير صحيح")
		return
	}
	if !st.Active {
		a.loginRL.fail(key)
		fail(w, http.StatusForbidden, "حسابك موقوف، راجع المدير")
		return
	}
	a.loginRL.clear(key)
	token, err := a.setEmpSession(w, st.ID)
	if err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر بدء الجلسة")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": st.ID, "name": st.Name, "token": token})
}

func (a *app) handleEmpLogout(w http.ResponseWriter, r *http.Request) {
	for _, tok := range sessionTokenCandidates(r, empCookie, empTokenHeader) {
		_ = a.store.DeleteEmpSession(tokenHash(tok))
	}
	http.SetCookie(w, &http.Cookie{Name: empCookie, Value: "", Path: "/", MaxAge: -1, HttpOnly: true, Secure: a.secure, SameSite: http.SameSiteLaxMode})
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleCheck stores «حضور» or «انصراف» with the place the phone sent. The
// screen is open, so the marks are rate limited per address; a second mark of
// the same kind that day is refused with the mark that is already stored.
func (a *app) handleCheck(w http.ResponseWriter, r *http.Request) {
	kind := r.PathValue("kind")
	if kind != "in" && kind != "out" {
		fail(w, http.StatusBadRequest, "نوع التسجيل غير معروف")
		return
	}
	staff, ok := a.currentEmployee(r)
	if !ok {
		fail(w, http.StatusUnauthorized, "لازم تدخل باسمك وكلمة المرور الأول")
		return
	}
	key := probeKey(r)
	if !a.attRL.allow(key) {
		w.Header().Set("Retry-After", "600")
		fail(w, http.StatusTooManyRequests, "محاولات كثيرة من الجهاز نفسه، انتظر قليلًا ثم حاول مرة أخرى")
		return
	}
	var in struct {
		Lat *float64 `json:"lat"`
		Lon *float64 `json:"lon"`
		Acc float64  `json:"acc"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Lat == nil || in.Lon == nil {
		fail(w, http.StatusBadRequest, "يجب السماح بالوصول إلى الموقع لتسجيل الحضور")
		return
	}
	lat, lon := *in.Lat, *in.Lon
	if lat < -90 || lat > 90 || lon < -180 || lon > 180 {
		fail(w, http.StatusBadRequest, "إحداثيات الموقع غير صحيحة، لم يتم التسجيل")
		return
	}
	if in.Acc < 0 || in.Acc > 100000 {
		in.Acc = 0
	}
	a.attRL.fail(key)
	if markCount.Add(1)%512 == 0 {
		a.attRL.sweep()
	}

	settings, err := a.store.GetSettings()
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	outside, dist := false, -1.0
	if settings.Set {
		dist = metersBetween(settings.Lat, settings.Lon, lat, lon)
		outside = settings.Radius > 0 && dist > settings.Radius
	}

	// الانصراف بعد منتصف الليل: لو فيه حضور مفتوح من إمبارح من غير انصراف،
	// الانصراف ده يكمّله — وإلا كان اليوم الجديد هيتسجل بانصراف لوحده.
	day := a.today()
	if kind == "out" {
		if prev, perr := a.store.RecordsDay(a.yesterday()); perr == nil {
			for _, r0 := range prev {
				if r0.StaffID == staff.ID && r0.In != nil && r0.Out == nil {
					day = r0.Day
					break
				}
			}
		}
	}
	rec, err := a.store.MarkRecord(staff, day, kind, Mark{At: time.Now(), Lat: lat, Lon: lon, Acc: in.Acc}, outside, dist)
	if errors.Is(err, errAlready) {
		msg := "سجّلت حضورك اليوم بالفعل"
		when := ""
		if kind == "in" {
			if rec.In != nil {
				when = rec.In.At.In(a.cairo).Format("15:04")
			}
		} else {
			msg = "سجّلت انصرافك اليوم بالفعل"
			if rec.Out != nil {
				when = rec.Out.At.In(a.cairo).Format("15:04")
			}
		}
		if when != "" {
			msg += " الساعة " + when
		}
		writeJSON(w, http.StatusConflict, map[string]any{"error": msg, "record": rec})
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر حفظ التسجيل، حاول مرة أخرى")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

// handleStaffCreate adds one employee with the name and password the manager
// chooses. The manager is the only one who can make or change them.
func (a *app) handleStaffCreate(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	var in struct {
		Name      string `json:"name"`
		Phone     string `json:"phone"`
		Username  string `json:"username"`
		Password  string `json:"password"`
		WorkStart string `json:"workStart"`
		WorkEnd   string `json:"workEnd"`
		Salary    int    `json:"salary"`
	}
	if !decode(w, r, &in) {
		return
	}
	name := strings.Join(strings.Fields(in.Name), " ")
	if utf8.RuneCountInString(name) < 3 {
		fail(w, http.StatusBadRequest, "أدخل اسم الموظف الكامل")
		return
	}
	shiftStart, shiftEnd, salary, shiftErr := cleanShift(in.WorkStart, in.WorkEnd, in.Salary)
	if shiftErr != "" {
		fail(w, http.StatusBadRequest, shiftErr)
		return
	}
	username, errMsg := cleanUsername(in.Username)
	if errMsg != "" {
		fail(w, http.StatusBadRequest, errMsg)
		return
	}
	if len(strings.TrimSpace(in.Password)) < 6 {
		fail(w, http.StatusBadRequest, "كلمة المرور ٦ أحرف أو أرقام على الأقل")
		return
	}
	if _, err := a.store.StaffByUsername(username); err == nil {
		fail(w, http.StatusConflict, "اسم الدخول هذا مستخدم بالفعل، اختر غيره")
		return
	} else if !errors.Is(err, errNotFound) {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	existing, err := a.store.ListStaff()
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	for _, s := range existing {
		if normName(s.Name) == normName(name) {
			fail(w, http.StatusConflict, "يوجد موظف بهذا الاسم بالفعل في القائمة")
			return
		}
	}
	saved, err := a.store.CreateStaff(Staff{
		ID: newID(), Name: name, Phone: digitsOf(in.Phone), Username: username,
		Active: true, CreatedAt: time.Now(), PassHash: hashPassword(in.Password),
		WorkStart: shiftStart, WorkEnd: shiftEnd, Salary: salary,
	})
	if err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر حفظ الموظف")
		return
	}
	writeJSON(w, http.StatusOK, saved.public())
}

// cleanShift checks the shift and the salary the manager typed, and fills the
// defaults (09:00 → 16:00, 3000 EGP) when they are left empty.
func cleanShift(start, end string, salary int) (string, string, int, string) {
	start = strings.TrimSpace(start)
	end = strings.TrimSpace(end)
	if start == "" {
		start = "09:00"
	}
	if end == "" {
		end = "16:00"
	}
	cs, ok1 := hhmm(start)
	ce, ok2 := hhmm(end)
	if !ok1 || !ok2 {
		return "", "", 0, "المواعيد بصيغة 24 ساعة، مثال 09:00"
	}
	if minutesOfClock(cs) >= minutesOfClock(ce) {
		return "", "", 0, "وقت النهاية يجب أن يكون بعد البداية"
	}
	if salary < 0 || salary > 1000000 {
		return "", "", 0, "الراتب رقم غير منطقي"
	}
	if salary == 0 {
		salary = defaultSalary
	}
	return cs, ce, salary, ""
}

// cleanUsername is the shape a login name has to take: no spaces, at least
// three characters, letters, digits, dot, dash or underscore.
func cleanUsername(raw string) (string, string) {
	u := strings.ToLower(strings.TrimSpace(raw))
	if utf8.RuneCountInString(u) < 3 {
		return "", "اسم الدخول ٣ حروف على الأقل"
	}
	if utf8.RuneCountInString(u) > 32 {
		return "", "اسم الدخول طويل جدًا"
	}
	for _, r := range u {
		ok := (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-'
		if !ok {
			return "", "اسم الدخول بحروف إنجليزية وأرقام ونقطة أو شرطة فقط (دون مسافات)"
		}
	}
	return u, ""
}

// handleStaffPassword sets a new password for one employee. Empty means the
// server makes one and answers with it once, so the manager can hand it over.
func (a *app) handleStaffPassword(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	staff, err := a.store.StaffByID(r.PathValue("id"))
	if errors.Is(err, errNotFound) {
		fail(w, http.StatusNotFound, "الموظف غير موجود")
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	var in struct {
		Password string `json:"password"`
	}
	_ = decode(w, r, &in)
	pw := strings.TrimSpace(in.Password)
	if pw == "" {
		pw = newPassword()
	} else if len(pw) < 6 {
		fail(w, http.StatusBadRequest, "كلمة المرور ٦ أحرف أو أرقام على الأقل")
		return
	}
	if err := a.store.SetStaffPassword(staff.ID, hashPassword(pw)); err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر حفظ كلمة المرور")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": staff.ID, "name": staff.Name, "password": pw})
}

// newPassword is a short password that is easy to read over the phone.
func newPassword() string {
	const letters = "abcdefghjkmnpqrstuvwxyz23456789"
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	out := make([]byte, 8)
	for i, x := range b {
		out[i] = letters[int(x)%len(letters)]
	}
	return string(out)
}

func (a *app) handleStaffUpdate(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	var in struct {
		Name      string `json:"name"`
		Phone     string `json:"phone"`
		Username  string `json:"username"`
		Password  string `json:"password"`
		Active    *bool  `json:"active"`
		WorkStart string `json:"workStart"`
		WorkEnd   string `json:"workEnd"`
		Salary    int    `json:"salary"`
	}
	if !decode(w, r, &in) {
		return
	}
	cur, err := a.store.StaffByID(r.PathValue("id"))
	if errors.Is(err, errNotFound) {
		fail(w, http.StatusNotFound, "الموظف غير موجود")
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	name := strings.Join(strings.Fields(in.Name), " ")
	if utf8.RuneCountInString(name) < 3 {
		fail(w, http.StatusBadRequest, "أدخل اسم الموظف الكامل")
		return
	}
	username, errMsg := cleanUsername(in.Username)
	if errMsg != "" {
		fail(w, http.StatusBadRequest, errMsg)
		return
	}
	if other, err := a.store.StaffByUsername(username); err == nil && other.ID != cur.ID {
		fail(w, http.StatusConflict, "اسم الدخول هذا مستخدم بالفعل، اختر غيره")
		return
	}
	active := cur.Active
	if in.Active != nil {
		active = *in.Active
	}
	saved, err := a.store.UpdateStaff(cur.ID, name, digitsOf(in.Phone), username, active)
	if errors.Is(err, errNotFound) {
		fail(w, http.StatusNotFound, "الموظف غير موجود")
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر حفظ التعديل")
		return
	}
	if in.WorkStart != "" || in.WorkEnd != "" || in.Salary != 0 {
		shiftStart, shiftEnd, salary, shiftErr := cleanShift(in.WorkStart, in.WorkEnd, in.Salary)
		if shiftErr != "" {
			fail(w, http.StatusBadRequest, shiftErr)
			return
		}
		if err := a.store.SetStaffPay(saved.ID, shiftStart, shiftEnd, salary); err != nil {
			fail(w, http.StatusInternalServerError, "تعذّر حفظ المواعيد والراتب")
			return
		}
		saved.WorkStart, saved.WorkEnd, saved.Salary = shiftStart, shiftEnd, salary
	}
	if pw := strings.TrimSpace(in.Password); pw != "" {
		if len(pw) < 6 {
			fail(w, http.StatusBadRequest, "كلمة المرور ٦ أحرف أو أرقام على الأقل")
			return
		}
		if err := a.store.SetStaffPassword(saved.ID, hashPassword(pw)); err != nil {
			fail(w, http.StatusInternalServerError, "تعذّر حفظ كلمة المرور")
			return
		}
		saved.PassHash = "x"
	}
	writeJSON(w, http.StatusOK, saved.public())
}

func (a *app) handleStaffDelete(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	err := a.store.DeleteStaff(r.PathValue("id"))
	if errors.Is(err, errNotFound) {
		fail(w, http.StatusNotFound, "الموظف غير موجود")
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر الحذف")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"deleted": true})
}

func (a *app) handleRecordDelete(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	err := a.store.DeleteRecord(r.PathValue("id"))
	if errors.Is(err, errNotFound) {
		fail(w, http.StatusNotFound, "التسجيل غير موجود")
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر الحذف")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"deleted": true})
}

// handleSettingsSave stores the company location every mark is measured
// against: the manager takes it from his own phone or types it.
func (a *app) handleSettingsSave(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	var in struct {
		Lat      *float64 `json:"lat"`
		Lon      *float64 `json:"lon"`
		Radius   float64  `json:"radius"`
		ReportAt string   `json:"reportAt"`
		Clear    bool     `json:"clear"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Clear {
		if err := a.store.SaveSettings(Settings{Radius: 150, ReportAt: a.reportAt()}); err != nil {
			fail(w, http.StatusInternalServerError, "تعذّر المسح")
			return
		}
		writeJSON(w, http.StatusOK, Settings{Radius: 150})
		return
	}
	// وقت التقرير لوحده يتغير من غير ما المدير يلمس الموقع.
	if in.Lat == nil && in.Lon == nil {
		at := strings.TrimSpace(in.ReportAt)
		if !clockRE.MatchString(at) {
			fail(w, http.StatusBadRequest, "أدخل خط العرض وخط الطول، أو استخدم موقعك الحالي")
			return
		}
		st, err := a.store.GetSettings()
		if err != nil {
			fail(w, http.StatusInternalServerError, "تعذّر الحفظ")
			return
		}
		st.ReportAt = at
		if err := a.store.SaveSettings(st); err != nil {
			fail(w, http.StatusInternalServerError, "تعذّر الحفظ")
			return
		}
		writeJSON(w, http.StatusOK, st)
		return
	}
	if in.Lat == nil || in.Lon == nil {
		fail(w, http.StatusBadRequest, "أدخل خط العرض وخط الطول، أو استخدم موقعك الحالي")
		return
	}
	if *in.Lat < -90 || *in.Lat > 90 || *in.Lon < -180 || *in.Lon > 180 {
		fail(w, http.StatusBadRequest, "الإحداثيات غير صحيحة")
		return
	}
	radius := in.Radius
	if radius <= 0 {
		radius = 150
	}
	if radius > 5000 {
		fail(w, http.StatusBadRequest, "النطاق كبير جدًا، اجعله ٥٠٠٠ متر أو أقل")
		return
	}
	reportAt := strings.TrimSpace(in.ReportAt)
	if reportAt == "" {
		reportAt = a.reportAt()
	}
	if !clockRE.MatchString(reportAt) {
		fail(w, http.StatusBadRequest, "وقت التقرير اليومي يجب أن يكون بالشكل 21:00")
		return
	}
	st := Settings{Lat: *in.Lat, Lon: *in.Lon, Radius: radius, Set: true, ReportAt: reportAt}
	if err := a.store.SaveSettings(st); err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر الحفظ")
		return
	}
	writeJSON(w, http.StatusOK, st)
}

// renewSessions يمدّد الجلسة الحالية كل مرة التطبيق يسأل، ويعيد إرسال الكوكي
// بتاريخ جديد — عشان الجلسة ما تقعش بعد إعادة تحميل أو قفل شاشة أو تغيير شبكة.
func (a *app) renewSessions(w http.ResponseWriter, r *http.Request) {
	exp := time.Now().Add(sessionTTL)
	// بنجدّد الجلسة اللي اشتغلت فعلًا (كوكي أو توكن التطبيق) وبنصلّح الكوكي
	// لو كان ميت، عشان الزيارة الجاية تمشي من غير أي رسالة «انتهت جلستك».
	for _, tok := range sessionTokenCandidates(r, sessionCookie, mgrTokenHeader) {
		if err := a.store.TouchSession(tokenHash(tok), exp); err == nil {
			http.SetCookie(w, &http.Cookie{
				Name: sessionCookie, Value: tok, Path: "/", HttpOnly: true,
				SameSite: http.SameSiteLaxMode, Secure: a.secure, MaxAge: int(sessionTTL.Seconds()),
			})
			break
		}
	}
	for _, tok := range sessionTokenCandidates(r, empCookie, empTokenHeader) {
		if err := a.store.TouchEmpSession(tokenHash(tok), exp); err == nil {
			http.SetCookie(w, &http.Cookie{
				Name: empCookie, Value: tok, Path: "/", HttpOnly: true,
				SameSite: http.SameSiteLaxMode, Secure: a.secure, MaxAge: int(sessionTTL.Seconds()),
			})
			break
		}
	}
}
