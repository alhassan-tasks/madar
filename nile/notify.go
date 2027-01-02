package main

// The phone app (APK) keeps a small background service that asks these two
// endpoints for news and turns them into notifications. They are the manager's
// own data, so both need the manager session — the app reuses the same cookie
// the browser uses after login.

import (
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"time"
)

// stampEvent is one stamp as the phone shows it: who, what, when, where.
type stampEvent struct {
	ID      string  `json:"id"`
	Name    string  `json:"name"`
	Kind    string  `json:"kind"` // in | out
	At      string  `json:"at"`   // RFC3339, Cairo time
	Time    string  `json:"time"` // 08:12
	Day     string  `json:"day"`
	Outside bool    `json:"outside"`
	Dist    float64 `json:"dist"`
	Lat     float64 `json:"lat"`
	Lon     float64 `json:"lon"`
}

// pollPlan is how often the phone asks for news. It travels with the feed so
// the schedule can be changed later from the manager screen without shipping a
// new APK: the phone just obeys what the server sends.
type pollPlan struct {
	WorkStart string `json:"workStart"` // 08:00 Cairo
	WorkEnd   string `json:"workEnd"`   // 18:00 Cairo
	WorkSec   int    `json:"workSec"`   // every 2 minutes inside work hours
	OffSec    int    `json:"offSec"`    // every hour outside them
}

type feedOut struct {
	Events   []stampEvent `json:"events"`
	Cursor   string       `json:"cursor"`
	NowDate  string       `json:"nowDate"`
	NowTime  string       `json:"nowTime"`
	ReportAt string       `json:"reportAt"`
	Poll     pollPlan     `json:"poll"`
}

var clockRE = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)

// pollPlan is fixed for now; the manager screen can drive it later. The work
// window is the real cost on the free plan, so it stays a short one.
//
// برّا مواعيد العمل السؤال كل ساعتين، بس وقت التقرير اليومي مستثنى: لو السؤال
// الجاي هيعدّي وقت التقرير، بنقص المدة عشان يقع على الوقت بالظبط — كده التقرير
// ييجي 21:00 مهما كان الجدول، والتكلفة سؤال زيادة في اليوم.
func (a *app) pollPlan() pollPlan {
	now := time.Now().In(a.cairo)
	return planFor(now.Format("15:04"), a.reportAt())
}

func planFor(hhmm, rep string) pollPlan {
	p := pollPlan{WorkStart: "08:00", WorkEnd: "18:00", WorkSec: 120, OffSec: 7200}
	if hhmm < p.WorkStart || hhmm >= p.WorkEnd {
		nowMin, repMin := minutesBetween("00:00", hhmm), minutesBetween("00:00", rep)
		if nowMin < repMin && nowMin+p.OffSec/60 > repMin {
			if mins := repMin - nowMin; mins >= 1 {
				p.OffSec = mins * 60
			}
		}
	}
	return p
}

// addMinutes shifts an "HH:MM" clock string forward and wraps at midnight.
func addMinutes(hhmm string, mins int) string {
	h, m, ok := splitClock(hhmm)
	if !ok {
		return hhmm
	}
	total := (h*60 + m + mins) % (24 * 60)
	return padClock(total/60) + ":" + padClock(total%60)
}

// minutesBetween is how long from a to b on the same day (b later than a).
func minutesBetween(a, b string) int {
	ha, ma, ok1 := splitClock(a)
	hb, mb, ok2 := splitClock(b)
	if !ok1 || !ok2 {
		return 0
	}
	return (hb*60 + mb) - (ha*60 + ma)
}

func splitClock(hhmm string) (int, int, bool) {
	if !clockRE.MatchString(hhmm) {
		return 0, 0, false
	}
	return int(hhmm[0]-'0')*10 + int(hhmm[1]-'0'), int(hhmm[3]-'0')*10 + int(hhmm[4]-'0'), true
}

func padClock(v int) string {
	return fmt.Sprintf("%02d", v)
}

// reportAt is the hour the daily summary notification goes out, in Cairo time.
func (a *app) reportAt() string {
	st, err := a.store.GetSettings()
	if err == nil && clockRE.MatchString(st.ReportAt) {
		return st.ReportAt
	}
	return "21:00"
}

// stampOutside says whether one stamp was outside the company circle. The
// check-in answer is stored with the record; the check-out one is measured here
// so both stamps can be shown the same way.
func (a *app) stampOutside(m *Mark, stored bool, storedDist float64) (bool, float64) {
	if stored {
		return true, storedDist
	}
	st, err := a.store.GetSettings()
	if err != nil || !st.Set {
		return false, -1
	}
	d := metersBetween(st.Lat, st.Lon, m.Lat, m.Lon)
	return d > st.Radius, d
}

func (a *app) handleFeed(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	now := time.Now().In(a.cairo)
	out := feedOut{
		Events:   []stampEvent{},
		Cursor:   now.Format(time.RFC3339),
		NowDate:  now.Format("2006-01-02"),
		NowTime:  now.Format("15:04"),
		ReportAt: a.reportAt(),
		Poll:     a.pollPlan(),
	}
	since, err := time.Parse(time.RFC3339, r.URL.Query().Get("since"))
	if err != nil {
		// First run: hand back the cursor only, so the app starts watching from
		// now instead of buzzing for everything that happened before.
		writeJSON(w, http.StatusOK, out)
		return
	}

	days := []string{now.Format("2006-01-02"), now.AddDate(0, 0, -1).Format("2006-01-02")}
	evs := make([]stampEvent, 0, 16)
	for _, day := range days {
		recs, err := a.store.RecordsDay(day)
		if err != nil {
			fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
			return
		}
		for _, rec := range recs {
			if rec.In != nil && rec.In.At.After(since) {
				at := rec.In.At.In(a.cairo)
				evs = append(evs, stampEvent{
					ID: rec.ID + ":in:" + at.Format(time.RFC3339), Name: rec.Staff, Kind: "in",
					At: at.Format(time.RFC3339), Time: at.Format("15:04"), Day: rec.Day,
					Outside: rec.Outside, Dist: rec.Dist, Lat: rec.In.Lat, Lon: rec.In.Lon,
				})
			}
			if rec.Out != nil && rec.Out.At.After(since) {
				at := rec.Out.At.In(a.cairo)
				outside, dist := a.stampOutside(rec.Out, false, 0)
				evs = append(evs, stampEvent{
					ID: rec.ID + ":out:" + at.Format(time.RFC3339), Name: rec.Staff, Kind: "out",
					At: at.Format(time.RFC3339), Time: at.Format("15:04"), Day: rec.Day,
					Outside: outside, Dist: dist, Lat: rec.Out.Lat, Lon: rec.Out.Lon,
				})
			}
		}
	}
	sort.Slice(evs, func(i, j int) bool { return evs[i].At < evs[j].At })
	if len(evs) > 30 {
		evs = evs[len(evs)-30:]
	}
	out.Events = evs
	if n := len(evs); n > 0 {
		out.Cursor = evs[n-1].At
	}
	writeJSON(w, http.StatusOK, out)
}

type reportRow struct {
	Name       string  `json:"name"`
	In         string  `json:"in"`
	Out        string  `json:"out"`
	OutsideIn  bool    `json:"outsideIn"`
	OutsideOut bool    `json:"outsideOut"`
	DistIn     float64 `json:"distIn"`
	DistOut    float64 `json:"distOut"`
	Lat        float64 `json:"lat"`
	Lon        float64 `json:"lon"`
}

type reportOut struct {
	Day     string      `json:"day"`
	Total   int         `json:"total"`
	Present int         `json:"present"`
	Absent  int         `json:"absent"`
	Rows    []reportRow `json:"rows"`
}

// handleReport builds the end-of-day summary: every active employee, the hour
// he came and left, and whether he was outside the circle.
func (a *app) handleReport(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	day := r.URL.Query().Get("day")
	if !validDay(day) {
		day = a.today()
	}
	staff, err := a.store.ListStaff()
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	recs, err := a.store.RecordsDay(day)
	if err != nil {
		fail(w, http.StatusInternalServerError, "حدثت مشكلة في قاعدة البيانات")
		return
	}
	byStaff := make(map[string]Record, len(recs))
	for _, rec := range recs {
		byStaff[rec.StaffID] = rec
	}
	out := reportOut{Day: day, Rows: []reportRow{}}
	for _, st := range staff {
		if !st.Active {
			continue
		}
		out.Total++
		row := reportRow{Name: st.Name}
		if rec, ok := byStaff[st.ID]; ok && rec.In != nil {
			out.Present++
			row.In = rec.In.At.In(a.cairo).Format("15:04")
			row.OutsideIn = rec.Outside
			row.DistIn = rec.Dist
			row.Lat, row.Lon = rec.In.Lat, rec.In.Lon
			if rec.Out != nil {
				row.Out = rec.Out.At.In(a.cairo).Format("15:04")
				row.OutsideOut, row.DistOut = a.stampOutside(rec.Out, false, 0)
			}
		}
		out.Rows = append(out.Rows, row)
	}
	out.Absent = out.Total - out.Present
	writeJSON(w, http.StatusOK, out)
}
