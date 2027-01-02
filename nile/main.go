package main

// النيل — attendance for one office: every employee puts his full name and his
// phone, taps «حضور» or «انصراف», and the server stores the time it
// saw plus the place the phone reported. The manager opens one account and sees
// the day, the month, and whether each stamp was inside the company location.

import (
	"embed"
	"encoding/json"
	"flag"
	"io/fs"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
)

//go:embed web
var webFS embed.FS

type app struct {
	store   Store
	cairo   *time.Location
	secure  bool
	attRL   *rateLimiter
	loginRL *rateLimiter
	// setupCode is the one-time code that lets the first manager account be
	// made. Without it on the server, nobody can create one.
	setupCode string
	// codeKey is the HMAC key for the employees' personal codes.
	codeKey []byte
}

type logWriter struct {
	http.ResponseWriter
	status int
	errMsg string
}

func (w *logWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *logWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	if w.status >= 400 && w.errMsg == "" {
		var m map[string]any
		if json.Unmarshal(b, &m) == nil {
			if s, ok := m["error"].(string); ok {
				w.errMsg = s
			}
		}
	}
	return w.ResponseWriter.Write(b)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		fail(w, http.StatusBadRequest, "البيانات غير مقروءة")
		return false
	}
	return true
}

func envOr(k, def string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return def
}

func (a *app) today() string { return time.Now().In(a.cairo).Format("2006-01-02") }

// yesterday هو يوم أمس بتوقيت مصر، عشان انصراف بعد منتصف الليل يكمّل يوم
// الحضور اللي فات بدل ما يفتح يوم جديد بانصراف لوحده.
func (a *app) yesterday() string {
	return time.Now().In(a.cairo).AddDate(0, 0, -1).Format("2006-01-02")
}

func main() {
	addr := flag.String("addr", "", "listen address, e.g. :8080")
	data := flag.String("data", "madar-data.json", "where the local file store keeps its data")
	flag.Parse()

	cairo, err := time.LoadLocation("Africa/Cairo")
	if err != nil {
		cairo = time.FixedZone("EET", 2*3600)
	}

	var store Store
	if dsn := strings.TrimSpace(os.Getenv("DATABASE_URL")); dsn != "" {
		pg, err := openPG(dsn)
		if err != nil {
			log.Fatalf("database: %v", err)
		}
		store = pg
		log.Printf("store: postgres")
	} else {
		f, err := openFile(*data)
		if err != nil {
			log.Fatalf("data file: %v", err)
		}
		store = f
		log.Printf("store: file %s", *data)
	}
	defer store.Close()

	a := &app{
		store:     store,
		cairo:     cairo,
		secure:    os.Getenv("COOKIE_SECURE") == "1",
		attRL:     newRateLimiter(60, 10*time.Minute),
		loginRL:   newRateLimiter(10, 10*time.Minute),
		setupCode: strings.TrimSpace(os.Getenv("MADAR_SETUP_CODE")),
		codeKey:   []byte(envOr("MADAR_CODE_SECRET", "madar-local-dev-key")),
	}

	mux := http.NewServeMux()
	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		log.Fatal(err)
	}
	static := http.FileServer(http.FS(sub))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p == "/sw.js" {
			// الـservice worker نفسه ما يتخزنش أبدًا: كده أي نسخة جديدة توصل
			// للموبايل من أول فتحة، والقديمة المخزنة تتبدل.
			w.Header().Set("Cache-Control", "no-store, max-age=0")
			w.Header().Set("Service-Worker-Allowed", "/")
		} else if p == "/" || strings.HasSuffix(p, ".html") || strings.HasSuffix(p, ".js") || strings.HasSuffix(p, ".css") || strings.HasSuffix(p, ".json") {
			w.Header().Set("Cache-Control", "no-cache, must-revalidate")
		}
		static.ServeHTTP(w, r)
	})

	// تحميل التطبيق: ملف مباشر من نفس السيرفر، بنوع أندرويد واسم ملف واضح،
	// عشان يفتح تنزيل مش صفحة.
	mux.HandleFunc("GET /nile.apk", func(w http.ResponseWriter, r *http.Request) {
		serveAPK(w, sub, "nile.apk")
	})
	mux.HandleFunc("GET /nile-1.5.apk", func(w http.ResponseWriter, r *http.Request) {
		serveAPK(w, sub, "nile-1.5.apk")
	})
	mux.HandleFunc("GET /nile-1.6.apk", func(w http.ResponseWriter, r *http.Request) {
		serveAPK(w, sub, "nile-1.6.apk")
	})
	mux.HandleFunc("GET /nile-1.7.apk", func(w http.ResponseWriter, r *http.Request) {
		serveAPK(w, sub, "nile-1.7.apk")
	})
	mux.HandleFunc("GET /nile-1.8.apk", func(w http.ResponseWriter, r *http.Request) {
		serveAPK(w, sub, "nile-1.8.apk")
	})

	mux.HandleFunc("GET /api/state", a.handleState)
	mux.HandleFunc("POST /api/setup", a.handleSetup)
	mux.HandleFunc("POST /api/login", a.handleLogin)
	mux.HandleFunc("POST /api/logout", a.handleLogout)
	mux.HandleFunc("PUT /api/manager", a.handleManagerUpdate)
	mux.HandleFunc("POST /api/managers", a.handleManagerCreate)
	mux.HandleFunc("POST /api/managers/{id}/password", a.handleManagerPassword)
	mux.HandleFunc("DELETE /api/managers/{id}", a.handleManagerDelete)
	mux.HandleFunc("POST /api/emp/login", a.handleEmpLogin)
	mux.HandleFunc("POST /api/emp/logout", a.handleEmpLogout)
	mux.HandleFunc("POST /api/check/{kind}", a.handleCheck)
	mux.HandleFunc("POST /api/staff", a.handleStaffCreate)
	mux.HandleFunc("POST /api/staff/{id}/password", a.handleStaffPassword)
	mux.HandleFunc("PUT /api/staff/{id}", a.handleStaffUpdate)
	mux.HandleFunc("DELETE /api/staff/{id}", a.handleStaffDelete)
	mux.HandleFunc("DELETE /api/records/{id}", a.handleRecordDelete)
	mux.HandleFunc("PUT /api/settings", a.handleSettingsSave)
	mux.HandleFunc("GET /api/admin/feed", a.handleFeed)
	mux.HandleFunc("GET /api/admin/report", a.handleReport)
	mux.HandleFunc("GET /api/admin/statement", a.handleStatement)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "store": a.store.Kind()})
	})

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "same-origin")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
		}
		start := time.Now()
		lw := &logWriter{ResponseWriter: w}
		mux.ServeHTTP(lw, r)
		if d := time.Since(start); lw.status >= 500 || lw.status == http.StatusConflict || d > 3*time.Second {
			log.Printf("%s %s -> %d in %s %s", r.Method, r.URL.Path, lw.status, d.Round(time.Millisecond), lw.errMsg)
		}
	})

	go func() {
		for {
			time.Sleep(6 * time.Hour)
			_ = a.store.PruneSessions(time.Now())
		}
	}()

	listen := *addr
	if listen == "" {
		if p := os.Getenv("PORT"); p != "" {
			listen = ":" + p
		} else {
			listen = ":8080"
		}
	}
	srv := &http.Server{
		Addr:              listen,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
	}
	log.Printf("النيل listening on %s", listen)
	if err := srv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}

// serveAPK sends the app file as a download, never as a page.
func serveAPK(w http.ResponseWriter, sub fs.FS, name string) {
	b, err := fs.ReadFile(sub, name)
	if err != nil {
		http.Error(w, "404 page not found", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.android.package-archive")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Length", strconv.Itoa(len(b)))
	w.WriteHeader(http.StatusOK)
	w.Write(b)
}
