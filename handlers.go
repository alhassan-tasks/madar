package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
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

// digestCode is the only form of an employee's code the server keeps: an
// HMAC under a secret that lives in the environment, so the database alone
// cannot be used to guess a short code.
func (a *app) digestCode(code string) string {
	mac := hmac.New(sha256.New, a.codeKey)
	mac.Write([]byte(strings.TrimSpace(code)))
	return hex.EncodeToString(mac.Sum(nil))
}

func (a *app) codeMatches(st Staff, code string) bool {
	if st.CodeDigest == "" {
		return false
	}
	want, err1 := hex.DecodeString(st.CodeDigest)
	got, err2 := hex.DecodeString(a.digestCode(code))
	if err1 != nil || err2 != nil {
		return false
	}
	return hmac.Equal(want, got)
}

// randomCode is six digits, the kind of thing that can be read out loud once
// and typed on a phone.
func randomCode() string {
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	out := make([]byte, 6)
	for i, x := range b {
		out[i] = '0' + x%10
	}
	return string(out)
}

// newCode makes a code nobody else on the list has, and returns it with its
// digest. The plain code is handed back to the manager once and never stored.
func (a *app) newCode() (string, string, error) {
	for i := 0; i < 30; i++ {
		code := randomCode()
		d := a.digestCode(code)
		if _, err := a.store.StaffByCodeDigest(d); errors.Is(err, errNotFound) {
			return code, d, nil
		} else if err != nil {
			return "", "", err
		}
	}
	return "", "", errors.New("no free code")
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
func probeKey(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		if i := strings.IndexByte(xff, ','); i > 0 {
			return strings.TrimSpace(xff[:i])
		}
		return strings.TrimSpace(xff)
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
	c, err := r.Cookie(sessionCookie)
	if err != nil || c.Value == "" {
		return Manager{}, false
	}
	m, err := a.store.SessionManager(tokenHash(c.Value), time.Now())
	if err != nil {
		return Manager{}, false
	}
	return m, true
}

func (a *app) requireManager(w http.ResponseWriter, r *http.Request) (Manager, bool) {
	m, ok := a.currentManager(r)
	if !ok {
		fail(w, http.StatusUnauthorized, "لازم تدخل بحساب المدير الأول")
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
	Today      string      `json:"today"`
	Day        string      `json:"day"`
	Month      string      `json:"month"`
	IsManager  bool        `json:"isManager"`
	NeedsSetup bool        `json:"needsSetup"`
	People     []attPeople `json:"people"`
	Me         any         `json:"me"`
	Counts     any         `json:"counts,omitempty"`
	Staff      any         `json:"staff,omitempty"`
	DayRecords any         `json:"dayRecords,omitempty"`
	MonthRecs  any         `json:"monthRecords,omitempty"`
	Settings   any         `json:"settings,omitempty"`
}

func (a *app) handleState(w http.ResponseWriter, r *http.Request) {
	me, signedIn := a.currentManager(r)

	day := r.URL.Query().Get("day")
	if !validDay(day) {
		day = a.today()
	}
	month := r.URL.Query().Get("month")
	if !validMonth(month) {
		month = day[:7]
	}

	all, err := a.store.ListStaff()
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	people := []attPeople{}
	active := 0
	for _, s := range all {
		if !s.Active {
			continue
		}
		people = append(people, attPeople{ID: s.ID, Name: s.Name})
		active++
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
		NeedsSetup: n == 0,
		People:     people,
	}
	if signedIn {
		out.Me = map[string]any{"id": me.ID, "name": me.Name, "email": me.Email}
	}

	if signedIn {
		records, err := a.store.RecordsDay(day)
		if err != nil {
			fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
			return
		}
		present := 0
		for _, rec := range records {
			if rec.In != nil {
				present++
			}
		}
		monthRecords, err := a.store.RecordsMonth(month)
		if err != nil {
			fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
			return
		}
		settings, err := a.store.GetSettings()
		if err != nil {
			fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
			return
		}
		out.Counts = map[string]int{"present": present, "absent": active - present, "total": active}
		safe := make([]Staff, 0, len(all))
		for _, st := range all {
			safe = append(safe, st.public())
		}
		out.Staff = safe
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
		fail(w, http.StatusConflict, "فيه حساب مدير بالفعل. ادخل بيه.")
		return
	}
	// حساب المدير ما يتعملش غير بكود الإعداد اللي على السيرفر: اللينك عام، ومن
	// غيره أي واحد يفتحه يقدر ياخد التطبيق قبل صاحبه. الكود مش بيتبعت للواجهة.
	if a.setupCode == "" {
		fail(w, http.StatusForbidden, "الإعداد مقفول: كود الإعداد مش متظبط على السيرفر")
		return
	}
	key := "setup:" + probeKey(r)
	if !a.loginRL.allow(key) {
		fail(w, http.StatusTooManyRequests, "محاولات كتير، استنى شوية وجرّب تاني")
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
		fail(w, http.StatusForbidden, "كود الإعداد مش صح")
		return
	}
	a.loginRL.clear(key)
	in.Name = strings.Join(strings.Fields(in.Name), " ")
	in.Email = strings.TrimSpace(in.Email)
	if utf8.RuneCountInString(in.Name) < 2 {
		fail(w, http.StatusBadRequest, "اكتب اسمك")
		return
	}
	if !strings.Contains(in.Email, "@") || len(in.Email) < 5 {
		fail(w, http.StatusBadRequest, "اكتب بريد إلكتروني صحيح")
		return
	}
	if len(in.Password) < 6 {
		fail(w, http.StatusBadRequest, "كلمة المرور ٦ حروف أو أرقام على الأقل")
		return
	}
	m := Manager{ID: newID(), Name: in.Name, Email: in.Email, PassHash: hashPassword(in.Password), CreatedAt: time.Now()}
	if err := a.store.CreateManager(m); err != nil {
		if errors.Is(err, errConflict) {
			fail(w, http.StatusConflict, "البريد ده مستخدم بالفعل")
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
		fail(w, http.StatusTooManyRequests, "محاولات دخول كتير، استنى شوية وجرّب تاني")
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
		fail(w, http.StatusUnauthorized, "البريد أو كلمة المرور مش صح")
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
		fail(w, http.StatusBadRequest, "اكتب اسمك")
		return
	}
	if !strings.Contains(email, "@") || len(email) < 5 {
		fail(w, http.StatusBadRequest, "اكتب بريد إلكتروني صحيح")
		return
	}
	hash := ""
	if strings.TrimSpace(in.NewPassword) != "" {
		if !verifyPassword(in.CurrentPassword, me.PassHash) {
			fail(w, http.StatusForbidden, "كلمة المرور الحالية مش صح")
			return
		}
		if len(in.NewPassword) < 6 {
			fail(w, http.StatusBadRequest, "كلمة المرور الجديدة ٦ حروف أو أرقام على الأقل")
			return
		}
		hash = hashPassword(in.NewPassword)
	}
	if err := a.store.UpdateManager(me.ID, name, email, hash); err != nil {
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
func (a *app) handleJoin(w http.ResponseWriter, r *http.Request) {
	key := "join:" + probeKey(r)
	if !a.attRL.allow(key) {
		w.Header().Set("Retry-After", "600")
		fail(w, http.StatusTooManyRequests, "محاولات كتير من نفس الجهاز، استنى شوية وجرّب تاني")
		return
	}
	var in struct {
		Name  string `json:"name"`
		Phone string `json:"phone"`
		Code  string `json:"code"`
	}
	if !decode(w, r, &in) {
		return
	}
	name := strings.Join(strings.Fields(in.Name), " ")
	if utf8.RuneCountInString(name) < 3 {
		fail(w, http.StatusBadRequest, "اكتب اسمك زي ما هو عند المدير")
		return
	}
	code := digitsOf(in.Code)
	if code == "" {
		fail(w, http.StatusBadRequest, "اكتب الكود الشخصي اللي المدير اداه لك")
		return
	}
	all, err := a.store.ListStaff()
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	var found Staff
	ok := false
	for _, st := range all {
		if st.Active && normName(st.Name) == normName(name) {
			found, ok = st, true
			break
		}
	}
	if !ok {
		fail(w, http.StatusNotFound, "الاسم ده مش في القائمة، اطلب من المدير يضيفك الأول")
		return
	}
	if found.CodeDigest == "" {
		fail(w, http.StatusBadRequest, "اسمك لسه من غير كود، اطلب من المدير يعمل لك كود")
		return
	}
	if !a.codeMatches(found, code) {
		a.attRL.fail(key)
		fail(w, http.StatusForbidden, "الكود مش صح، راجع المدير")
		return
	}
	phone := digitsOf(in.Phone)
	if found.Phone != "" && phone != "" && phone != found.Phone {
		a.attRL.fail(key)
		fail(w, http.StatusForbidden, "رقم الموبايل مش زي اللي عند المدير")
		return
	}
	a.attRL.clear(key)
	writeJSON(w, http.StatusOK, map[string]any{"id": found.ID, "name": found.Name})
}

// handleMark stores «حاضر» or «انصراف» with the place the phone sent. The
// screen is open, so the marks are rate limited per address; a second mark of
// the same kind that day is refused with the mark that is already stored.
func (a *app) handleMark(w http.ResponseWriter, r *http.Request) {
	kind := r.PathValue("kind")
	if kind != "in" && kind != "out" {
		fail(w, http.StatusBadRequest, "نوع التسجيل غير معروف")
		return
	}
	key := probeKey(r)
	if !a.attRL.allow(key) {
		w.Header().Set("Retry-After", "600")
		fail(w, http.StatusTooManyRequests, "محاولات كتير من نفس الجهاز، استنى شوية وجرّب تاني")
		return
	}
	var in struct {
		Lat  *float64 `json:"lat"`
		Lon  *float64 `json:"lon"`
		Acc  float64  `json:"acc"`
		Code string   `json:"code"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Lat == nil || in.Lon == nil {
		fail(w, http.StatusBadRequest, "لازم تسمح بالوصول للموقع عشان الحضور يتسجل")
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
	staff, err := a.store.StaffByID(r.PathValue("id"))
	if errors.Is(err, errNotFound) {
		fail(w, http.StatusNotFound, "الاسم مش موجود في القائمة، سجّل اسمك الأول")
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	if !staff.Active {
		fail(w, http.StatusBadRequest, "الاسم ده موقوف، راجع المدير")
		return
	}
	// الكود الشخصي بيتأكد في كل تسجيل، مش أول مرة بس: جهاز تاني مش هيعرف يسجل
	// باسمه من غير الكود.
	if staff.CodeDigest == "" {
		fail(w, http.StatusForbidden, "اسمك لسه من غير كود، اطلب من المدير يعمل لك كود")
		return
	}
	if !a.codeMatches(staff, digitsOf(in.Code)) {
		a.attRL.fail(key)
		fail(w, http.StatusForbidden, "الكود مش صح، راجع المدير")
		return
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

	rec, err := a.store.MarkRecord(staff, a.today(), kind, Mark{At: time.Now(), Lat: lat, Lon: lon, Acc: in.Acc}, outside, dist)
	if errors.Is(err, errAlready) {
		msg := "سجلت حضورك النهارده بالفعل"
		when := ""
		if kind == "in" {
			if rec.In != nil {
				when = rec.In.At.In(a.cairo).Format("15:04")
			}
		} else {
			msg = "سجلت انصرافك النهارده بالفعل"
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
		fail(w, http.StatusInternalServerError, "تعذّر حفظ التسجيل، جرّب تاني")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (a *app) handleStaffCreate(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	var in struct {
		Name  string `json:"name"`
		Phone string `json:"phone"`
		Code  string `json:"code"`
	}
	if !decode(w, r, &in) {
		return
	}
	name := strings.Join(strings.Fields(in.Name), " ")
	phone := digitsOf(in.Phone)
	if utf8.RuneCountInString(name) < 3 {
		fail(w, http.StatusBadRequest, "اكتب اسم الموظف الكامل")
		return
	}
	existing, err := a.store.ListStaff()
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	for _, s := range existing {
		if normName(s.Name) == normName(name) {
			fail(w, http.StatusConflict, "فيه موظف بالاسم ده بالفعل في القائمة")
			return
		}
	}
	// الكود الشخصي: المدير يقدر يكتبه بنفسه (٤ لـ ٨ أرقام)، وإلا السيرفر بيعمل
	// واحد. الكود بيظهر في الرد مرة واحدة بس، والمحفوظ هو بصمته.
	code := digitsOf(in.Code)
	if code != "" && (len(code) < 4 || len(code) > 8) {
		fail(w, http.StatusBadRequest, "الكود من ٤ لـ ٨ أرقام")
		return
	}
	digest := ""
	if code != "" {
		digest = a.digestCode(code)
		if _, err := a.store.StaffByCodeDigest(digest); err == nil {
			fail(w, http.StatusConflict, "الكود ده مستخدم لموظف تاني، اختار كود غيره")
			return
		} else if !errors.Is(err, errNotFound) {
			fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
			return
		}
	} else {
		code, digest, err = a.newCode()
		if err != nil {
			fail(w, http.StatusInternalServerError, "تعذّر توليد الكود، جرّب تاني")
			return
		}
	}
	saved, err := a.store.CreateStaff(Staff{ID: newID(), Name: name, Phone: phone, Active: true, CreatedAt: time.Now(), CodeDigest: digest})
	if err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر حفظ الموظف")
		return
	}
	saved.HasCode = true
	writeJSON(w, http.StatusOK, map[string]any{"staff": saved.public(), "code": code})
}

// handleStaffCode sets a new personal code for one employee, and answers with
// the plain code once so the manager can write it down or print it.
func (a *app) handleStaffCode(w http.ResponseWriter, r *http.Request) {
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
		Code string `json:"code"`
	}
	_ = decode(w, r, &in)
	code := digitsOf(in.Code)
	if code != "" && (len(code) < 4 || len(code) > 8) {
		fail(w, http.StatusBadRequest, "الكود من ٤ لـ ٨ أرقام")
		return
	}
	digest := ""
	if code != "" {
		digest = a.digestCode(code)
		if other, err := a.store.StaffByCodeDigest(digest); err == nil && other.ID != staff.ID {
			fail(w, http.StatusConflict, "الكود ده مستخدم لموظف تاني، اختار كود غيره")
			return
		}
	} else {
		code, digest, err = a.newCode()
		if err != nil {
			fail(w, http.StatusInternalServerError, "تعذّر توليد الكود، جرّب تاني")
			return
		}
	}
	if err := a.store.SetStaffCode(staff.ID, digest); err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر حفظ الكود")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": staff.ID, "name": staff.Name, "code": code})
}

func (a *app) handleStaffUpdate(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	var in struct {
		Name   string `json:"name"`
		Phone  string `json:"phone"`
		Active *bool  `json:"active"`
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
		fail(w, http.StatusBadRequest, "اكتب اسم الموظف الكامل")
		return
	}
	active := cur.Active
	if in.Active != nil {
		active = *in.Active
	}
	saved, err := a.store.UpdateStaff(cur.ID, name, digitsOf(in.Phone), active)
	if errors.Is(err, errNotFound) {
		fail(w, http.StatusNotFound, "الموظف غير موجود")
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر حفظ التعديل")
		return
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
		Lat    *float64 `json:"lat"`
		Lon    *float64 `json:"lon"`
		Radius float64  `json:"radius"`
		Clear  bool     `json:"clear"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Clear {
		if err := a.store.SaveSettings(Settings{Radius: 150}); err != nil {
			fail(w, http.StatusInternalServerError, "تعذّر المسح")
			return
		}
		writeJSON(w, http.StatusOK, Settings{Radius: 150})
		return
	}
	if in.Lat == nil || in.Lon == nil {
		fail(w, http.StatusBadRequest, "اكتب خط العرض وخط الطول، أو خد موقعك الحالي")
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
		fail(w, http.StatusBadRequest, "النطاق كبير أوي، خليه ٥٠٠٠ متر أو أقل")
		return
	}
	st := Settings{Lat: *in.Lat, Lon: *in.Lon, Radius: radius, Set: true}
	if err := a.store.SaveSettings(st); err != nil {
		fail(w, http.StatusInternalServerError, "تعذّر الحفظ")
		return
	}
	writeJSON(w, http.StatusOK, st)
}
