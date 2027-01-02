package main

import (
	"html/template"
	"net/http"
	"strings"
	"time"
)

var arDays = map[time.Weekday]string{
	time.Sunday: "الأحد", time.Monday: "الاثنين", time.Tuesday: "الثلاثاء",
	time.Wednesday: "الأربعاء", time.Thursday: "الخميس", time.Friday: "الجمعة", time.Saturday: "السبت",
}

var arMonths = [...]string{"يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
	"يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"}

type stmtRow struct {
	Date   string
	Day    string
	In     string
	Out    string
	Hours  string
	Note   string
	Off    bool // Friday
	Absent bool
	Future bool
}

type stmtData struct {
	Month     string
	MonthName string
	Name      string
	Username  string
	Shift     string
	Salary    int
	Rows      []stmtRow
	WorkDays  int
	Present   int
	Absent    int
	FeePerDay int
	Fee       int
	Net       int
	Hours     string
	Printed   string
	Started   bool
	From      string
	To        string
}

// handleStatement renders one employee's whole month as a standalone A4 page
// the manager can print or save as PDF straight from the browser.
func (a *app) handleStatement(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireManager(w, r); !ok {
		return
	}
	month := r.URL.Query().Get("month")
	if !validMonth(month) {
		month = a.today()[:7]
	}
	id := strings.TrimSpace(r.URL.Query().Get("staff"))
	if id == "" {
		http.Error(w, "الموظف غير محدد", http.StatusBadRequest)
		return
	}
	st, err := a.store.StaffByID(id)
	if err != nil {
		http.Error(w, "الموظف غير موجود", http.StatusNotFound)
		return
	}
	recs, err := a.store.RecordsMonth(month)
	if err != nil {
		http.Error(w, "حدثت مشكلة في قاعدة البيانات", http.StatusInternalServerError)
		return
	}
	settings, err := a.store.GetSettings()
	if err != nil {
		http.Error(w, "حدثت مشكلة في قاعدة البيانات", http.StatusInternalServerError)
		return
	}
	pay := buildPayroll([]Staff{st.public()}, recs, month, a.today(), settings)
	row := PayrollRow{Salary: st.Salary}
	if len(pay.Rows) > 0 {
		row = pay.Rows[0]
	}

	byDay := map[string]Record{}
	for _, rec := range recs {
		if rec.StaffID == st.ID {
			byDay[rec.Day] = rec
		}
	}
	today := a.today()
	first, err := time.Parse("2006-01-02", month+"-01")
	if err != nil {
		http.Error(w, "شهر غير صحيح", http.StatusBadRequest)
		return
	}
	monthEnd := first.AddDate(0, 1, -1).Format("2006-01-02")
	from := settings.PayrollFrom
	if from == "" {
		from = defaultPayrollFrom
	}

	data := stmtData{
		Month: month, MonthName: arMonths[int(first.Month())-1] + " " + month[:4],
		Name: st.Name, Username: st.Username,
		Shift:  st.WorkStart + " – " + st.WorkEnd,
		Salary: row.Salary, WorkDays: row.WorkDays, Present: row.Present, Absent: row.Absent,
		FeePerDay: pay.FeePerDay, Fee: row.Fee, Net: row.Net,
		Printed: time.Now().In(a.cairo).Format("2006/01/02 15:04"),
		Started: pay.StartedYet, From: pay.From, To: pay.To,
	}
	totalMinutes := 0
	for d := month + "-01"; d <= monthEnd; {
		t, err := time.Parse("2006-01-02", d)
		if err != nil {
			break
		}
		rec, has := byDay[d]
		rw := stmtRow{Date: d[8:10] + "/" + d[5:7], Day: arDays[t.Weekday()]}
		switch {
		case t.Weekday() == time.Friday:
			rw.Off = true
			rw.Note = "إجازة"
		case d > today:
			rw.Future = true
		case d < from:
			// قبل بداية الحساب: بيتعرض من غير ما يتحسب غياب
		case has && rec.In != nil:
			rw.In = a.cairoClock(rec.In.At)
			if rec.Out != nil {
				rw.Out = a.cairoClock(rec.Out.At)
				mins := int(rec.Out.At.Sub(rec.In.At).Minutes())
				if mins > 0 {
					totalMinutes += mins
					rw.Hours = clockFromMinutes(mins)
				}
			}
			if rec.Outside {
				rw.Note = "خارج النطاق"
			}
		default:
			rw.Absent = true
			rw.Note = "غياب"
		}
		data.Rows = append(data.Rows, rw)
		d = t.AddDate(0, 0, 1).Format("2006-01-02")
	}
	data.Hours = clockFromMinutes(totalMinutes)

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = stmtTmpl.Execute(w, data)
}

func (a *app) cairoClock(t time.Time) string {
	return t.In(a.cairo).Format("15:04")
}

// clockFromMinutes writes 450 as "7 س 30 د" — the way the manager reads hours.
func clockFromMinutes(m int) string {
	if m <= 0 {
		return ""
	}
	h, mm := m/60, m%60
	if mm == 0 {
		return itoa(h) + " س"
	}
	if h == 0 {
		return itoa(mm) + " د"
	}
	return itoa(h) + " س " + itoa(mm) + " د"
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

const stmtTmplSrc = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>كشف {{.Name}} — {{.MonthName}}</title>
<style>
@page{size:A4;margin:8mm 9mm}
*{box-sizing:border-box}
body{margin:0;background:#eef1f8;font-family:"Segoe UI",Tahoma,"Noto Kufi Arabic",system-ui,sans-serif;color:#161d3d}
.sheet{background:#fff;width:210mm;min-height:297mm;margin:14px auto;padding:12mm 11mm;box-shadow:0 4px 24px rgba(22,29,61,.14)}
.head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2.5px solid #1f2a6b;padding-bottom:7px}
.brand{font-size:22px;font-weight:800;color:#1f2a6b;letter-spacing:.5px}
.brand span{display:block;font-size:11.5px;font-weight:600;color:#6b7391;letter-spacing:0}
.title{text-align:left}
.title b{display:block;font-size:15px;color:#1f2a6b}
.title i{display:block;font-style:normal;font-size:11.5px;color:#6b7391;margin-top:3px}
.who{display:flex;flex-wrap:wrap;gap:6px 14px;margin:8px 0 8px;font-size:11.5px}
.who div{background:#f4f6fc;border:1px solid #e2e7f4;border-radius:8px;padding:5px 10px}
.who b{color:#1f2a6b}
table{width:100%;border-collapse:collapse;font-size:9.6px}
thead th{background:#1f2a6b;color:#fff;font-weight:700;padding:3.5px 6px;text-align:right;border:1px solid #1f2a6b}
tbody td{border:1px solid #dde2f0;padding:1.6px 6px;text-align:right;line-height:1.25}
tbody tr:nth-child(even) td{background:#fafbff}
tbody tr.off td{background:#fff9e8;color:#8a6b00}
tbody tr.absent td{background:#fdf1f1;color:#9b1c1c}
tbody tr.future td{color:#9aa2bd}
td.c,th.c{text-align:center}
.sum{display:flex;gap:7px;margin-top:8px;flex-wrap:wrap}
.sum div{flex:1;min-width:96px;border:1px solid #dde2f0;border-radius:9px;padding:6px 10px;background:#f7f9ff}
.sum span{display:block;font-size:11px;color:#6b7391}
.sum b{display:block;font-size:15px;color:#1f2a6b;margin-top:2px;white-space:nowrap}
.sum .net{background:#eef7f1;border-color:#bfe3cd}
.sum .net b{color:#12855a}
.sign{display:flex;gap:40px;margin-top:16px}
.sign div{flex:1;border-top:1.5px solid #9aa2bd;padding-top:8px;font-size:12px;color:#3b4467;text-align:center}
.foot{margin-top:16px;font-size:10.5px;color:#8b93ad;text-align:center}
.bar{position:fixed;top:12px;left:12px;display:flex;gap:8px}
.bar button{font-family:inherit;font-size:13px;font-weight:700;padding:9px 16px;border-radius:10px;border:0;background:#1f2a6b;color:#fff;cursor:pointer}
.bar button.g{background:#fff;color:#1f2a6b;border:1px solid #c9d1e6}
@media print{body{background:#fff}.sheet{margin:0;box-shadow:none;width:auto;min-height:0;padding:0}thead{display:table-header-group}.bar{display:none}tbody tr:nth-child(even) td{background:#fafbff !important;-webkit-print-color-adjust:exact;print-color-adjust:exact}thead th{background:#1f2a6b !important;-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body>
<div class="bar"><button onclick="window.print()">طباعة / حفظ PDF</button><button class="g" onclick="window.close()">إغلاق</button></div>
<div class="sheet">
  <div class="head">
    <div class="brand">النيل<span>الحضور والانصراف بالساعة والمكان</span></div>
    <div class="title"><b>كشف حضور وراتب شهر {{.MonthName}}</b><i>طُبع في {{.Printed}}</i></div>
  </div>
  <div class="who">
    <div><b>الموظف:</b> {{.Name}}</div>
    <div><b>اسم الدخول:</b> {{.Username}}</div>
    <div><b>المواعيد:</b> {{.Shift}}</div>
    <div><b>الراتب الشهري:</b> {{.Salary}} جنيه</div>
  </div>
  <table>
    <thead><tr><th class="c" style="width:13%">التاريخ</th><th class="c" style="width:14%">اليوم</th><th class="c" style="width:15%">حضور</th><th class="c" style="width:15%">انصراف</th><th class="c" style="width:15%">ساعات</th><th>ملاحظة</th></tr></thead>
    <tbody>
    {{range .Rows}}<tr class="{{if .Off}}off{{else if .Absent}}absent{{else if .Future}}future{{end}}">
      <td class="c">{{.Date}}</td><td class="c">{{.Day}}</td>
      <td class="c">{{if .In}}{{.In}}{{else}}—{{end}}</td>
      <td class="c">{{if .Out}}{{.Out}}{{else}}—{{end}}</td>
      <td class="c">{{if .Hours}}{{.Hours}}{{else}}—{{end}}</td>
      <td>{{.Note}}</td>
    </tr>{{end}}
    </tbody>
  </table>
  <div class="sum">
    <div><span>أيام العمل</span><b>{{.WorkDays}}</b></div>
    <div><span>أيام الحضور</span><b>{{.Present}}</b></div>
    <div><span>أيام الغياب</span><b>{{.Absent}}</b></div>
    <div><span>إجمالي الساعات</span><b>{{if .Hours}}{{.Hours}}{{else}}—{{end}}</b></div>
    <div><span>خصم الغياب ({{.FeePerDay}} ج/يوم)</span><b>{{.Fee}} ج</b></div>
    <div class="net"><span>الصافي المستحق</span><b>{{.Net}} ج</b></div>
  </div>
  <div class="sign">
    <div>توقيع الموظف</div>
    <div>تأشيرة المدير</div>
  </div>
  <p class="foot">الجمعة إجازة أسبوعية مدفوعة — لا تُحسب غيابًا ولا تُخصم. الحساب يبدأ من {{if .From}}{{.From}}{{else}}2027-01-01{{end}}.</p>
</div>
</body></html>`

var stmtTmpl = template.Must(template.New("stmt").Parse(stmtTmplSrc))
