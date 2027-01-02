import re, json, pathlib
root = pathlib.Path('/workspace/madar2/web')
css = (root / 'style.css').read_text()
html = (root / 'index.html').read_text()
app = (root / 'app.js').read_text()

# section
m = re.search(r'<section id="view-office" hidden>.*?</section>', html, re.S)
section = m.group(0).replace('<section id="view-office" hidden>', '<section id="view-office">')

# 3d block
b = re.search(r'/\* ===== المكتب 3D ===== \*/.*?/\* ===== نهاية المكتب 3D ===== \*/', app, re.S).group(0)

def fn(name):
    m = re.search(r'\nfunction ' + name + r'\([^)]*\) \{.*?\n\}\n', app, re.S)
    if not m:
        raise SystemExit('missing ' + name)
    return m.group(0)

extra = "const WEEKDAYS = ['الأحد','الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت'];\n" + ''.join(fn(n) for n in ['officeStaff', 'officeStatusOf', 'officeRecords', 'cairoTime', 'weekdayOf'])

STAFF = [
    {"id": "a1", "name": "أمانى عبدالصبور", "active": True},
    {"id": "a2", "name": "رحمة أحمد", "active": True},
    {"id": "a3", "name": "ريهام", "active": True},
    {"id": "a4", "name": "مريم محمود", "active": True},
    {"id": "a5", "name": "نور الليثي", "active": True},
]
RECS = [
    {"staffId": "a1", "staff": "أمانى عبدالصبور", "in": {"at": "2027-01-03T09:03:00+02:00"}, "out": None},
    {"staffId": "a2", "staff": "رحمة أحمد", "in": {"at": "2027-01-03T09:12:00+02:00"}, "out": None},
    {"staffId": "a3", "staff": "ريهام", "in": {"at": "2027-01-03T11:02:00+02:00"}, "out": {"at": "2027-01-03T18:05:00+02:00"}},
]

tpl = """<!doctype html>
<html dir="rtl" lang="ar"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>o3</title><style>%s</style></head>
<body>
%s
<script>
window.onerror = function (m, src, l) { document.title = 'ERR ' + m + ' @' + l; return false; };
window.addEventListener('unhandledrejection', function (e) { document.title = 'REJ ' + (e.reason && e.reason.message || e.reason); });
%s
let AVIEW = 'office';
const S = %s;
%s
office3dOpen();
var iv = setInterval(function () {
  document.title = 'err=' + (window.__madar3dErr || 'none') + ' ms=' + (window.__madar3dMs || 0) + ' o=' + !!window.__madarO3;
  var o = window.__madarO3 && window.__madarO3();
  if (!o) return;
  clearInterval(iv);
  o.renderer.render(o.scene, o.cam);
  if (location.search.indexOf('face') >= 0) {
    var p = o.items[0].person;
    var hx = p.position.x, hy = p.position.y + 1.235 * p.scale.y, hz = p.position.z;
    o.cam.position.set(hx + 0.55, hy + 0.5, hz + 1.1);
    o.cam.lookAt(hx, hy - 0.02, hz);
    setInterval(function () {
      var h = 0.20, a = 1.2;
      o.cam.left = -h * a; o.cam.right = h * a; o.cam.top = h; o.cam.bottom = -h;
      o.cam.position.set(hx + 0.55, hy + 0.5, hz + 1.1);
      o.cam.lookAt(hx, hy - 0.02, hz);
      o.cam.updateProjectionMatrix();
    }, 100);
  }
}, 150);
</script>
</body></html>
"""

def write(path, today, recs):
    s = {"today": today, "staff": STAFF, "dayRecords": recs}
    pathlib.Path(path).write_text(tpl % (css, section, b, json.dumps(s, ensure_ascii=False), extra))

write('/workspace/o3a.html', '2027-01-03', RECS)          # يوم عادي: 2 حاضر + 1 منصرف + 2 غايب
write('/workspace/o3f.html', '2027-01-01', RECS)          # الجمعة
print('ok')
