'use strict';

/* النيل — الحضور والانصراف
   شاشة واحدة للموظف (يدخل ويضغط حضور أو انصراف) وشاشة للمدير (اليوم،
   الشهر، الموظفون، موقع الشركة). كل حاجة الصفحة بترسمها بتيجي من /api/state. */

const MONTHS = ['يناير','فبراير','مارس','أبريل','مايو','يونيو','يوليو','أغسطس','سبتمبر','أكتوبر','نوفمبر','ديسمبر'];
const WEEKDAYS = ['الأحد','الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت'];

/* لوحة ألوان الموظفين: لكل موظفة لون واحد ثابت في كل الشاشات — الكارت،
   الآفطار، والاسم. الألوان زاهية وواضحة من غير فسفورية. */
const STAFF_COLORS = [
  '#0d9488', '#7c3aed', '#d97706', '#db2777', '#4338ca', '#047857',
  '#0284c7', '#be123c', '#4d7c0f', '#a21caf', '#0e7490', '#c2410c'
];
const STAFF_PINS = [
  [/امان/, 0], [/رحم/, 1], [/ريهام/, 2], [/مريم/, 3], [/نور/, 4], [/محمود كمال/, 5]
];
function arNorm(v) {
  return String(v || '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').trim();
}
function staffColorOf(who) {
  const name = typeof who === 'string' ? who : ((who && who.name) || '');
  const id = who && typeof who === 'object' ? String(who.id || '') : '';
  const n = arNorm(name);
  for (const [re, i] of STAFF_PINS) if (re.test(n)) return STAFF_COLORS[i];
  const seed = arNorm(id || name);
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 100000;
  return STAFF_COLORS[6 + (h % (STAFF_COLORS.length - 6))];
}
function staffInitial(name) {
  return String(name || '').trim().charAt(0);
}

const $ = (id) => document.getElementById(id);

let S = null;              // آخر حالة جاية من السيرفر
let DAY = '';              // اليوم المختار
let MONTH = '';            // الشهر المختار
let AVIEW = 'report';      // report | staff | place | account
let REP = 'day';           // day | month داخل «التقرير»
let editingStaff = null;
let pollTimer = null;
let lastJSON = '';

/* ------------------------------ helpers ------------------------------ */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function pad(n) { return String(n).padStart(2, '0'); }

/* كل وقت ويوم بيتقرا بتوقيت القاهرة، مهما كان ساعة الموبايل مظبوطة ولا لأ. */
function cairoTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit' });
}
function fmtDay(s) {
  if (!s) return '';
  const [y, m, d] = s.split('-').map(Number);
  const wd = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${wd} ${d} ${MONTHS[m - 1]} ${y}`;
}
function shortDay(s) {
  if (!s) return '';
  const [y, m, d] = s.split('-').map(Number);
  const wd = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${d} ${MONTHS[m - 1]} — ${wd}`;
}
function minutesOf(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}
function hhmmOf(min) {
  const m = Math.round(min);
  return `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`;
}
function hoursText(inIso, outIso) {
  if (!inIso || !outIso) return '';
  const mins = Math.round((new Date(outIso) - new Date(inIso)) / 60000);
  if (!isFinite(mins) || mins <= 0) return '';
  return `${Math.floor(mins / 60)} س ${pad(mins % 60)} د`;
}
function hoursMinutes(inIso, outIso) {
  if (!inIso || !outIso) return 0;
  const mins = Math.round((new Date(outIso) - new Date(inIso)) / 60000);
  return mins > 0 ? mins : 0;
}
function placeCell(r) {
  if (!r) return '<span class="muted-cell">—</span>';
  const mark = r.in || r.out;
  if (!mark) return '<span class="muted-cell">—</span>';
  const dist = typeof r.dist === 'number' && r.dist >= 0 ? `${Math.round(r.dist)} م` : '';
  const tag = r.outside ? '<span class="tag out">خارج النطاق</span>' : '<span class="tag inside">داخل النطاق</span>';
  const map = `<a class="map" href="https://www.google.com/maps?q=${mark.lat},${mark.lon}" target="_blank" rel="noopener">خريطة</a>`;
  return `${tag}${dist ? `<span class="sub">${dist}</span>` : ''}${map}`;
}
function mapLink(r) {
  const mark = r && (r.in || r.out);
  if (!mark) return '';
  return `<a class="map" href="https://www.google.com/maps?q=${mark.lat},${mark.lon}" target="_blank" rel="noopener">خريطة</a>`;
}
function dayShort(day) {
  const [, m, d] = String(day).split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}`;
}
function weekdayOf(day) {
  const [y, m, d] = String(day).split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

/* ------------------------------ api ------------------------------ */
const API_TIMEOUT_MS = 95000;

/* توكن الجلسة بيتحفظ كمان في المتصفح نفسه، وبيتبعت في هيدر مع كل طلب:
   كده لو الwebview ضيّع الكوكي، الجلسة ما تقعش. */
let EMP_TOKEN = '';
try { EMP_TOKEN = localStorage.getItem('madar_emp_token') || ''; } catch (e) {}
function saveEmpToken(t) {
  EMP_TOKEN = t || '';
  try {
    if (EMP_TOKEN) localStorage.setItem('madar_emp_token', EMP_TOKEN);
    else localStorage.removeItem('madar_emp_token');
  } catch (e) {}
}

async function api(method, url, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (EMP_TOKEN) headers['X-Madar-Emp'] = EMP_TOKEN;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctrl.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('لم يستجب الخادم في وقت مناسب، ولم نتأكد من إتمام التسجيل');
    throw new Error('لا يوجد اتصال بالإنترنت، ولم يُسجَّل شيء. حاول مرة أخرى');
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `حدثت مشكلة (${res.status})، ولم يُسجَّل شيء`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.hidden = true; }, 3200);
}

/* فشل الحفظ يفضل على الشاشة لحد ما يتقفل: تنبيه ٣ ثواني بيغيب قبل ما يبص. */
function opError(msg) {
  let el = $('opError');
  if (!el) {
    el = document.createElement('div');
    el.id = 'opError';
    el.className = 'op-error';
    el.setAttribute('role', 'alert');
    el.innerHTML = '<span class="op-error-text"></span>' +
      '<button type="button" class="op-error-x" aria-label="إخفاء التنبيه">إخفاء</button>';
    el.querySelector('.op-error-x').addEventListener('click', () => { el.hidden = true; });
    document.body.appendChild(el);
  }
  el.querySelector('.op-error-text').textContent = msg;
  el.hidden = false;
}
function clearOpError() {
  const el = $('opError');
  if (el) el.hidden = true;
}

/* ------------------------------ state ------------------------------ */
async function load(force) {
  const _cin = true;
  const p = new URLSearchParams();
  if (DAY) p.set('day', DAY);
  if (MONTH) p.set('month', MONTH);
  const data = await api('GET', 'api/state' + (p.toString() ? '?' + p.toString() : ''));
  const json = JSON.stringify(data);
  if (!force && json === lastJSON) return;
  lastJSON = json;
  S = data;
  DAY = data.day;
  MONTH = data.month;
  if (typeof data.staffCount === 'number' && data.staffCount > 0) {
    try { localStorage.setItem('madar_staff_count', String(data.staffCount)); } catch (e) {}
    const num = document.getElementById('cinNum');
    const box = document.getElementById('cinema');
    const here = typeof data.presentCount === 'number' ? data.presentCount : 0;
    if (num && box && !box.classList.contains('gone') && Number(num.textContent) !== here) {
      cinemaStart(here, data.staffCount);
    }
  }
  if (AVIEW === 'cinema') cinemaCards();
  render();
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') load(false).catch(() => {});
  }, 20000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') load(false).catch(() => {});
  });
}
function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

/* ------------------------------ screens ------------------------------ */
function showScreen(which) {
  const admin = which === 'admin';
  $('screen-checkin').hidden = admin;
  $('screen-admin').hidden = !admin;
  $('btnAdmin').hidden = admin || !(S && S.isManager);
  const backBtn = $('btnBack');
  if (backBtn) backBtn.hidden = true;
  document.body.classList.toggle('auth-view', !admin);
  $('barSub').textContent = admin ? 'لوحة المدير: الحضور والغياب والمكان' : 'سجِّل حضورك وانصرافك من هاتفك';
  if (admin) renderAdmin();
  window.scrollTo({ top: 0 });
}

/* ------------------------------ the employee screen ------------------------------ */
/* الموظف بيدخل باسم الدخول وكلمة المرور اللي المدير اداهم له، والجلسة بتفضل
   مفتوحة على موبايله. بعد كده شاشتين بس: حضور وانصراف. */
function renderEmployee() {
  // شاشة الحضور للموظفين بس. المالك/المدير مالهوش تسجيل حضور.
  const signedIn = !!(S && S.isEmployee);
  $('empLoginCard').hidden = signedIn;
  $('empPunchCard').hidden = !signedIn;
  if (!signedIn) return;

  $('empHello').textContent = `مرحبًا، ${S.empName || (S.me && S.me.name) || ''}`;
  const rec = S.myToday || null;
  const st = $('myState');
  if (rec && rec.in && rec.out) {
    st.className = 'mystate ok';
    st.textContent = `حضور ${cairoTime(rec.in.at)} · انصراف ${cairoTime(rec.out.at)} — انتهى دوام اليوم`;
  } else if (rec && rec.in) {
    st.className = 'mystate ok';
    st.textContent = `حضرت اليوم ${cairoTime(rec.in.at)}${rec.outside ? ' (خارج نطاق الشركة)' : ''}`;
  } else if (rec && rec.out) {
    st.className = 'mystate warn';
    st.textContent = `سُجّل الانصراف ${cairoTime(rec.out.at)} دون تسجيل حضور`;
  } else {
    st.className = 'mystate';
    st.textContent = 'اضغط على «حضور» عند الوصول، و«انصراف» عند المغادرة';
  }
}

/* ------------------------------ location ------------------------------ */
/* الموقع بيتقرا مرة واحدة لحظة الضغط بس — مش تتبع مستمر، عشان البطارية
   والخصوصية. لو الإذن مرفوض بنقول للموظف يعمله إزاي. */
function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('هذا المتصفح لا يدعم تحديد الموقع. افتح الرابط من هاتفك بمتصفح Chrome.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve(pos.coords),
      (e) => {
        if (e && e.code === 1) {
          reject(new Error('يحتاج التطبيق إلى إذن الموقع لتسجيل حضورك. من علامة القفل بجوار الرابط أعلى الصفحة → الموقع (Location) → السماح، ثم اضغط مرة أخرى.'));
        } else if (e && e.code === 2) {
          reject(new Error('لا يمكن تحديد موقعك الآن. تأكد من تشغيل خدمة الموقع في الهاتف ثم حاول مرة أخرى.'));
        } else {
          reject(new Error('استغرق تحديد الموقع وقتًا طويلًا. حاول مرة أخرى وأنت في مكان مفتوح.'));
        }
      },
      { enableHighAccuracy: true, timeout: 25000, maximumAge: 0 }
    );
  });
}

async function mark(kind, btn) {
  if (!S || !S.isEmployee) return;
  if (btn.dataset.busy === '1') return;
  btn.dataset.busy = '1';
  btn.disabled = true;
  const other = kind === 'in' ? $('btnOut') : $('btnIn');
  other.disabled = true;
  clearOpError();
  $('myState').className = 'mystate';
  $('myState').textContent = 'جارٍ تحديد موقعك…';
  try {
    const coords = await getPosition();
    const body = { lat: coords.latitude, lon: coords.longitude, acc: coords.accuracy || 0 };
    const saved = await api('POST', `/api/check/${kind}`, body);
    await load(true);
    const parts = [];
    if (saved && saved.in) parts.push(`حضور ${cairoTime(saved.in.at)}`);
    if (saved && saved.out) parts.push(`انصراف ${cairoTime(saved.out.at)}`);
    toast((kind === 'in' ? 'تم تسجيل حضورك' : 'تم تسجيل انصرافك') +
      (parts.length ? ` — ${parts.join(' · ')}` : '') +
      (saved && saved.outside ? ' (خارج نطاق الشركة)' : ''));
  } catch (e) {
    if (e.status === 409) {
      await load(true).catch(() => {});
      toast(e.message);
    } else if (e.status === 401) {
      await load(true).catch(() => {});
      opError('انتهت جلستك، سجّل الدخول مرة أخرى باسم المستخدم وكلمة المرور');
    } else {
      opError(e.message);
    }
  } finally {
    btn.dataset.busy = '';
    btn.disabled = false;
    other.disabled = false;
    renderEmployee();
  }
}

async function empLogin() {
  const err = (m) => { $('empLoginError').textContent = m; $('empLoginError').hidden = false; };
  $('empLoginError').hidden = true;
  const username = $('eUser').value.trim();
  const password = $('ePass').value;
  if (!username || !password) return err('أدخل اسم الدخول وكلمة المرور');
  const btn = $('btnEmpLogin');
  btn.disabled = true;
  try {
    const res = await api('POST', 'api/emp/login', { username, password });
    if (res && res.token) saveEmpToken(res.token);
    $('ePass').value = '';
    await load(true);
    if (res && res.manager) {
      showScreen('admin');
      toast('مرحبًا — هذه لوحة المدير');
      return;
    }
    toast('مرحبًا بك');
  } catch (e) {
    err(e.message);
  } finally {
    btn.disabled = false;
  }
}

async function empLogout() {
  try { await api('POST', 'api/emp/logout'); } catch (e) {}
  saveEmpToken('');
  await load(true).catch(() => {});
  toast('تم تسجيل الخروج من حسابك');
}

/* ------------------------------ the manager screen ------------------------------ */
function staffById() {
  const map = {};
  (S.staff || []).forEach((s) => { map[s.id] = s; });
  return map;
}

/* آخر التسجيلات: أهم حاجة للمدير على الموبايل — مين، الساعة كام، فين. */
function renderLatest() {
  const recs = S.dayRecords || [];
  const rows = [];
  recs.forEach((r) => {
    if (r.in) rows.push({ name: r.staff, kind: 'in', at: r.in.at, rec: r, mark: r.in });
    if (r.out) rows.push({ name: r.staff, kind: 'out', at: r.out.at, rec: r, mark: r.out });
  });
  rows.sort((a, b) => (a.at < b.at ? 1 : -1));
  const list = $('latestList');
  $('latestCount').textContent = rows.length ? `${rows.length} تسجيل` : '';
  if (!rows.length) {
    list.innerHTML = '<p class="latest-empty">لا توجد تسجيلات في هذا اليوم.</p>';
    return;
  }
  list.innerHTML = rows.slice(0, 12).map((r) => `<div class="who" style="--sc:${staffColorOf(r.name)}">
      <span class="ava">${esc(staffInitial(r.name))}</span>
      <span class="nm">${esc(r.name)}</span>
      <span class="times">
        <span class="tag ${r.kind === 'in' ? 'in' : 'out'}">${r.kind === 'in' ? 'حضور' : 'انصراف'} ${cairoTime(r.at)}</span>
        ${r.rec.outside ? '<span class="tag out">خارج النطاق</span>' : ''}
        <a class="map" href="https://www.google.com/maps?q=${r.mark.lat},${r.mark.lon}" target="_blank" rel="noopener">خريطة</a>
      </span>
    </div>`).join('');
}

function renderTodayAdmin() {
  const fenceSet = !!(S.settings && S.settings.set);
  $('fenceNote').hidden = fenceSet;
  const c = S.counts || { present: 0, absent: 0, total: 0 };
  $('aPresent').textContent = c.present;
  $('aAbsent').textContent = c.absent;
  $('aTotal').textContent = c.total;
  $('dayPick').value = S.day;
  $('adminDayLabel').textContent = fmtDay(S.day);
  renderLatest();

  const byId = {};
  (S.dayRecords || []).forEach((r) => { byId[r.staffId] = r; });
  const staff = (S.staff || []).slice().sort((a, b) => (a.active === b.active ? a.name.localeCompare(b.name, 'ar') : (a.active ? -1 : 1)));
  if (!staff.length) {
    $('dayBody').innerHTML = `<tr><td colspan="5" class="muted-cell">لا يوجد موظفون في القائمة. أضفهم من قسم «الموظفون» أو دعهم يسجّلون أسماءهم.</td></tr>`;
    return;
  }
  $('dayBody').innerHTML = staff.map((s, si) => {
    const r = byId[s.id];
    const inT = r && r.in ? cairoTime(r.in.at) : '';
    const outT = r && r.out ? cairoTime(r.out.at) : '';
    const hours = r ? hoursText(r.in && r.in.at, r.out && r.out.at) : '';
    const dist = r && typeof r.dist === 'number' && r.dist >= 0 ? `${Math.round(r.dist)} م` : '';
    const shift = s.workStart && s.workEnd ? `${s.workStart} – ${s.workEnd}` : '';
    const late = r && r.in && s.workStart && cairoTime(r.in.at) > s.workStart;
    const sub = [shift, late ? 'متأخر' : '', hours, dist].filter(Boolean).join(' · ');
    const lateTag = late ? ' <span class="off">متأخر</span>' : '';
    const stTag = !r ? '<span class="st-tag absent">غايب</span>'
      : (r.out ? '<span class="st-tag out">انصرف</span>'
      : (late ? '<span class="st-tag late">حاضر متأخر</span>' : '<span class="st-tag in">حاضر</span>'));
    return `<tr style="--sc:${staffColorOf(s)};animation-delay:${si * 45}ms">
      <td data-label="الموظف"><span class="sc-ava">${esc(staffInitial(s.name))}</span><span class="sc-main"><b class="nm">${esc(s.name)}</b>${s.active ? '' : ' <span class="off">(موقوف)</span>'}${stTag}${sub ? `<span class="sub">${sub}</span>` : ''}</span></td>
      <td class="num" data-label="حضور">${inT || '<span class="muted-cell">—</span>'}</td>
      <td class="num" data-label="انصراف">${outT || '<span class="muted-cell">—</span>'}</td>
      <td data-label="المكان">${placeCell(r)}</td>
      <td class="acts">${r ? `<button class="btn link danger" data-del="${esc(r.id)}" type="button">حذف</button>` : ''}</td>
    </tr>`;
  }).join('');
}

/* أيام العمل هي الأيام اللي فيها تسجيل فعلًا، فالعطلة أو اليوم اللي محدش جه فيه
   مش بيتحسب غياب للكل. */
function monthStats() {
  const recs = (S.monthRecords || []).filter((r) => r.in);
  const workDays = [...new Set(recs.map((r) => r.day))]
    .filter((d) => d.startsWith(MONTH) && d <= S.today)
    .sort();
  const monthStart = `${MONTH}-01`;
  return (S.staff || []).map((s) => {
    const mine = recs.filter((r) => r.staffId === s.id);
    const attended = new Set(mine.map((r) => r.day));
    const created = s.createdAt ? new Date(s.createdAt) : null;
    const from = created ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(created) : monthStart;
    const start = from > monthStart ? from : monthStart;
    const absent = workDays.filter((d) => d >= start && d <= S.today && !attended.has(d)).length;
    const avg = mine.length
      ? hhmmOf(mine.reduce((sum, r) => sum + minutesOf(cairoTime(r.in.at)), 0) / mine.length)
      : '';
    const total = (S.monthRecords || [])
      .filter((r) => r.staffId === s.id)
      .reduce((sum, r) => sum + hoursMinutes(r.in && r.in.at, r.out && r.out.at), 0);
    return { staff: s, days: mine.length, absent, avg, total };
  });
}

function renderMonthAdmin() {
  $('monthPick').value = MONTH;
  const rows = monthStats();
  const pay = {};
  ((S.payroll && S.payroll.rows) || []).forEach((p) => { pay[p.staffId] = p; });
  const started = S.payroll && S.payroll.startedYet;
  $('monthBody').innerHTML = rows.length
    ? rows.map((r) => {
        const p = pay[r.staff.id];
        const money = (v) => (v === undefined || !started ? '<span class="muted-cell">—</span>' : `${v} ج`);
        return `<tr>
        <td data-label="الموظف">${esc(r.staff.name)}${r.staff.active ? '' : ' <span class="off">(موقوف)</span>'}</td>
        <td class="num" data-label="أيام العمل">${started ? (p ? p.workDays : 0) : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="أيام حضور">${r.days}</td>
        <td class="num" data-label="أيام غياب">${started ? (p ? p.absent : 0) : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="خصم">${money(p ? p.fee : 0)}</td>
        <td class="num" data-label="الصافي"><b>${money(p ? p.net : 0)}</b></td>
        <td class="num" data-label="متوسط الحضور">${r.avg || '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="إجمالي الساعات">${r.total ? `${Math.floor(r.total / 60)} س ${pad(r.total % 60)} د` : '<span class="muted-cell">—</span>'}</td>
      </tr>`;
      }).join('')
    : `<tr><td colspan="8" class="muted-cell">لا يوجد موظفون في القائمة.</td></tr>`;

  const recs = (S.monthRecords || []).slice().sort((a, b) => (a.day === b.day ? String(a.staff).localeCompare(String(b.staff), 'ar') : (a.day < b.day ? -1 : 1)));
  $('monthDetailBody').innerHTML = recs.length
    ? recs.map((r, ri) => {
        const hours = hoursText(r.in && r.in.at, r.out && r.out.at);
        return `<tr style="--sc:${staffColorOf(r.staff)};animation-delay:${ri * 30}ms">
        <td data-label="التاريخ"><b class="nm">${dayShort(r.day)}</b><span class="sub">${weekdayOf(r.day)}</span></td>
        <td data-label="الموظف"><span class="sc-ava">${esc(staffInitial(r.staff))}</span><span class="sc-main"><b class="nm">${esc(r.staff)}</b>${hours ? `<span class="sub">${hours}</span>` : ''}</span></td>
        <td class="num" data-label="حضور">${r.in ? cairoTime(r.in.at) : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="انصراف">${r.out ? cairoTime(r.out.at) : '<span class="muted-cell">—</span>'}</td>
        <td data-label="المكان">${placeCell(r)}</td>
      </tr>`;
      }).join('')
    : `<tr><td colspan="5" class="muted-cell">لا توجد تسجيلات في هذا الشهر.</td></tr>`;
}

/* الرواتب: نفس الحساب اللي في السيرفر (مصدر واحد للحقيقة). */
function renderPayroll() {
  const p = S.payroll || { rows: [], startedYet: false };
  if ($('payrollPick')) $('payrollPick').value = MONTH;
  const started = !!p.startedYet;
  const money = (v) => `${Number(v || 0).toLocaleString('en-US')} ج`;
  $('pSalary').textContent = started ? money(p.salarySum) : '—';
  $('pFee').textContent = started ? money(p.fee) : '—';
  $('pNet').textContent = started ? money(p.net) : '—';
  $('payrollRange').textContent = started ? `من ${p.from} إلى ${p.to}` : 'لم يبدأ الحساب في هذا الشهر بعد';
  const rows = (p.rows || []);
  $('payrollBody').innerHTML = rows.length
    ? rows.map((r, pi) => `<tr style="--sc:${staffColorOf(r.name)};animation-delay:${pi * 45}ms">
        <td data-label="الموظف"><span class="sc-ava">${esc(staffInitial(r.name))}</span><span class="sc-main"><b class="nm">${esc(r.name)}</b><span class="sub">${esc(r.username || '')}</span></span></td>
        <td class="num" data-label="المواعيد">${esc(r.workStart)} – ${esc(r.workEnd)}</td>
        <td class="num" data-label="أيام العمل">${started ? r.workDays : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="حضور">${started ? r.present : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="غياب">${started ? r.absent : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="خصم">${started ? money(r.fee) : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="الصافي"><b>${started ? money(r.net) : money(r.salary)}</b></td>
        <td class="acts"><button class="btn link" data-stmt="${esc(r.staffId)}" type="button">كشف الشهر</button></td>
      </tr>`).join('')
    : `<tr><td colspan="8" class="muted-cell">لا يوجد موظفون على القائمة.</td></tr>`;
  if ($('payrollNote')) {
    $('payrollNote').textContent = started
      ? `الجمعة إجازة مدفوعة (لا تُحسب غيابًا). يُخصم عن الغياب ${p.feePerDay} جنيه، والراتب ${p.salary} جنيه في الشهر. الحساب من ${p.from} إلى ${p.to}.`
      : `يبدأ الحساب من ${p.from || '2027-01-01'}، لذا لا توجد أرقام لهذا الشهر بعد. الجمعة إجازة مدفوعة، ويُخصم عن الغياب ${p.feePerDay || 100} جنيه.`;
  }
}

function renderStaffAdmin() {
  const staff = S.staff || [];
  $('staffBody').innerHTML = staff.length
    ? staff.map((s, si) => `<tr style="--sc:${staffColorOf(s)};animation-delay:${si * 40}ms">
        <td data-label="الموظف"><span class="sc-ava">${esc(staffInitial(s.name))}</span><span class="sc-main"><b class="nm">${esc(s.name)}</b></span></td>
        <td class="num">${s.username ? esc(s.username) : '<span class="muted-cell">—</span>'}</td>
        <td class="num">${s.phone ? esc(s.phone) : '<span class="muted-cell">—</span>'}</td>
        <td>${s.active ? '<span class="on">نشط</span>' : '<span class="off">موقوف</span>'}</td>
        <td class="acts"><button class="btn link" data-edit="${esc(s.id)}" type="button">تعديل</button>
            <button class="btn link" data-pass="${esc(s.id)}" type="button">كلمة مرور</button>
            <button class="btn link danger" data-staffdel="${esc(s.id)}" type="button">حذف</button></td>
      </tr>`).join('')
    : `<tr><td colspan="5" class="muted-cell">لا يوجد موظفون بعد. اضغط «+ موظف جديد».</td></tr>`;
}

function renderPlace() {
  const s = S.settings || { set: false };
  if ($('wReportAt') && !$('wReportAt').value) $('wReportAt').value = (S.settings && S.settings.reportAt) || '21:00';
  if (s.set) {
    if (!$('wLat').value) $('wLat').value = Number(s.lat).toFixed(6);
    if (!$('wLon').value) $('wLon').value = Number(s.lon).toFixed(6);
    if (!$('wRadius').value) $('wRadius').value = String(Math.round(s.radius || 150));
  $('settingsState').textContent = `موقع الشركة محفوظ · النطاق ${Math.round(s.radius)} متر`;
    $('settingsState').className = 'hint';
  } else {
    $('settingsState').textContent = 'موقع الشركة غير محدد — تُحفظ كل التسجيلات دون علامة «خارج النطاق».';
    $('settingsState').className = 'hint warn';
    if (!$('wRadius').value) $('wRadius').value = '150';
  }
  // بطاقة الحالة: إحداثيات ونطاق ووسم واضح، وتحذير لو مش محدد.
  if ($('fenceCard')) {
    const rad = Math.round((s.set ? s.radius : (parseFloat($('wRadius').value) || 150)) || 150);
    $('fenceRadius').textContent = rad + ' متر';
    if (s.set) {
      $('fenceCoords').textContent = Number(s.lat).toFixed(5) + ' , ' + Number(s.lon).toFixed(5);
      $('fenceBadge').textContent = 'محدد ومحفوظ';
      $('fenceBadge').className = 'fence-badge ok';
      $('fenceWarn').hidden = true;
      $('fenceTip').textContent = 'كل تسجيل يُقاس على هذا الموقع داخل نطاق ' + rad + ' متر.';
      const link = $('fenceMapLink');
      if (link) link.href = 'https://www.google.com/maps?q=' + Number(s.lat).toFixed(6) + ',' + Number(s.lon).toFixed(6);
    } else {
      $('fenceCoords').textContent = '—';
      $('fenceBadge').textContent = 'غير محدد';
      $('fenceBadge').className = 'fence-badge';
      $('fenceWarn').hidden = false;
    }
    fenceMapInit().then(fenceSyncMap);
  }
}

/* ------------------------------ خريطة موقع الشركة ------------------------------ */
/* الخريطة اختيارية: لو مكتبة الخريطة ما نزلتش، الحقول وزرار «استخدم موقعي
   الحالي» بيفضلوا شغالين عادي. */
let FENCE_MAP = null, FENCE_MARK = null, FENCE_CIRCLE = null;
function fenceLib() {
  return new Promise((resolve, reject) => {
    if (window.L) return resolve(window.L);
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    document.head.appendChild(css);
    const sc = document.createElement('script');
    sc.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
    sc.onload = () => (window.L ? resolve(window.L) : reject(new Error('no map')));
    sc.onerror = () => reject(new Error('no map'));
    document.head.appendChild(sc);
  });
}
function fencePaint(lat, lon, saved) {
  const r = parseFloat($('wRadius').value) || 150;
  $('fenceCoords').textContent = Number(lat).toFixed(5) + ' , ' + Number(lon).toFixed(5);
  $('fenceRadius').textContent = Math.round(r) + ' متر';
  const badge = $('fenceBadge');
  if (saved) {
    badge.textContent = 'محدد ومحفوظ';
    badge.className = 'fence-badge ok';
    $('fenceWarn').hidden = true;
    $('fenceTip').textContent = 'كل تسجيل يُقاس على هذا الموقع داخل نطاق ' + Math.round(r) + ' متر.';
  } else {
    badge.textContent = 'جاهز للحفظ';
    badge.className = 'fence-badge ok';
    $('fenceWarn').hidden = true;
    $('fenceTip').textContent = 'تم تحديد الموقع — اضغط «حفظ موقع الشركة» لاعتماده.';
  }
  const link = $('fenceMapLink');
  if (link) link.href = 'https://www.google.com/maps?q=' + Number(lat).toFixed(6) + ',' + Number(lon).toFixed(6);
}
function fenceFields(lat, lon) {
  $('wLat').value = Number(lat).toFixed(6);
  $('wLon').value = Number(lon).toFixed(6);
  fencePaint(lat, lon, false);
}
async function fenceMapInit() {
  if (FENCE_MAP || !$('fenceMap')) return;
  try {
    const L = await fenceLib();
    const s = S.settings || {};
    const lat = isFinite(parseFloat($('wLat').value)) ? parseFloat($('wLat').value) : (s.set ? s.lat : 26.0077);
    const lon = isFinite(parseFloat($('wLon').value)) ? parseFloat($('wLon').value) : (s.set ? s.lon : 32.3174);
    const rad = parseFloat($('wRadius').value) || 150;
    FENCE_MAP = L.map('fenceMap', { zoomControl: true, attributionControl: false }).setView([lat, lon], s.set ? 16 : 11);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(FENCE_MAP);
    if (s.set) {
      FENCE_MARK = L.marker([lat, lon]).addTo(FENCE_MAP);
      FENCE_CIRCLE = L.circle([lat, lon], { radius: rad, color: '#0a3a2c', weight: 1, fillOpacity: .12 }).addTo(FENCE_MAP);
    }
    FENCE_MAP.on('click', (e) => {
      const la = e.latlng.lat, lo = e.latlng.lng;
      if (!FENCE_MARK) FENCE_MARK = L.marker([la, lo]).addTo(FENCE_MAP);
      else FENCE_MARK.setLatLng([la, lo]);
      if (!FENCE_CIRCLE) FENCE_CIRCLE = L.circle([la, lo], { radius: parseFloat($('wRadius').value) || 150, color: '#0a3a2c', weight: 1, fillOpacity: .12 }).addTo(FENCE_MAP);
      else FENCE_CIRCLE.setLatLng([la, lo]);
      fenceFields(la, lo);
    });
  } catch (e) { /* بدون خريطة: الحقول شغالة */ }
}
function fenceSyncMap() {
  if (!FENCE_MAP || !window.L) return;
  const lat = parseFloat($('wLat').value), lon = parseFloat($('wLon').value);
  if (!isFinite(lat) || !isFinite(lon)) return;
  const rad = parseFloat($('wRadius').value) || 150;
  if (!FENCE_MARK) FENCE_MARK = window.L.marker([lat, lon]).addTo(FENCE_MAP);
  else FENCE_MARK.setLatLng([lat, lon]);
  if (!FENCE_CIRCLE) FENCE_CIRCLE = window.L.circle([lat, lon], { radius: rad, color: '#0a3a2c', weight: 1, fillOpacity: .12 }).addTo(FENCE_MAP);
  else { FENCE_CIRCLE.setLatLng([lat, lon]); FENCE_CIRCLE.setRadius(rad); }
  FENCE_MAP.setView([lat, lon], FENCE_MAP.getZoom() < 13 ? 16 : FENCE_MAP.getZoom());
}

function renderAccount() {
  const me = S.me || {};
  $('mName').value = me.name || '';
  $('mEmail').value = me.email || '';
}

/* المديرون: قائمة للمالك بس، كل مدير بكارت وبلونه، وحساب المالك ما يتحذفش. */
function renderManagers() {
  const list = (S && S.managers) || [];
  const box = $('managersList');
  if (!box) return;
  if (!list.length) {
    box.innerHTML = '<p class="latest-empty">لا يوجد مديرون بعد.</p>';
    return;
  }
  box.innerHTML = list.map((m, i) => {
    const owner = m.role === 'owner';
    return `<div class="mgr-card" style="--sc:${owner ? '#f6c453' : staffColorOf(m)};animation-delay:${i * 55}ms">
      <span class="sc-ava">${esc(staffInitial(m.name))}</span>
      <div class="mgr-main">
        <b class="mgr-name">${esc(m.name)}</b>
        <span class="mgr-mail" dir="ltr">${esc(m.email)}</span>
        <span class="mgr-role ${owner ? 'owner' : ''}">${owner ? 'المالك' : 'مدير'}</span>
      </div>
      ${owner ? '' : `<span class="mgr-acts"><button class="btn link" data-mgr-pass="${esc(m.id)}" type="button">كلمة مرور</button><button class="btn link danger mgr-del" data-mgr-del="${esc(m.id)}" type="button">حذف</button></span>`}
    </div>`;
  }).join('');
}

async function addManager() {
  const err = $('mgError');
  err.hidden = true;
  const body = {
    name: ($('mgName').value || '').trim(),
    email: ($('mgEmail').value || '').trim(),
    password: $('mgPass').value || '',
  };
  const show = (m) => { err.textContent = m; err.hidden = false; };
  if (body.name.length < 2) return show('أدخل اسم المدير');
  if (!body.email.includes('@')) return show('أدخل بريدًا إلكترونيًا صحيحًا');
  if (body.password.length < 6) return show('كلمة المرور ٦ أحرف أو أرقام على الأقل');
  const btn = $('btnAddManager');
  btn.disabled = true;
  try {
    await api('POST', 'api/managers', body);
    $('mgName').value = '';
    $('mgEmail').value = '';
    $('mgPass').value = '';
    await load(true);
    renderAdmin();
    toast('تمت إضافة المدير');
  } catch (e) {
    show(e.message);
  } finally {
    btn.disabled = false;
  }
}

async function deleteManager(id, name) {
  if (!confirm(`حذف المدير «${name}»؟ سيفقد الدخول فورًا.`)) return;
  try {
    await api('DELETE', `/api/managers/${encodeURIComponent(id)}`);
    await load(true);
    renderAdmin();
    toast('تم حذف المدير');
  } catch (e) {
    opError('تعذّر الحذف: ' + e.message);
  }
}

let mgrPassTarget = null;

function openMgrPass(id, name) {
  mgrPassTarget = id;
  $('mgrPassWho').textContent = `المدير: ${name}`;
  $('mgrPassNew').value = '';
  $('mgrPassError').hidden = true;
  $('mgrPassOverlay').hidden = false;
  setTimeout(() => $('mgrPassNew').focus(), 40);
}
function closeMgrPass() {
  $('mgrPassOverlay').hidden = true;
  mgrPassTarget = null;
}
async function saveMgrPass() {
  const err = $('mgrPassError');
  const pw = $('mgrPassNew').value || '';
  err.hidden = true;
  if (pw.length < 6) { err.textContent = 'كلمة المرور ٦ أحرف أو أرقام على الأقل'; err.hidden = false; return; }
  const btn = $('mgrPassSave');
  btn.disabled = true;
  try {
    await api('POST', `/api/managers/${encodeURIComponent(mgrPassTarget)}/password`, { password: pw });
    closeMgrPass();
    toast('تم حفظ كلمة المرور');
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
  }
}


/* قائمة الشهور بالعربي — منتقي الشهر الافتراضي في المتصفح بيكتب أسماء
   الشهور بالإنجليزي، وده مش مكانه في واجهة عربية. */
function fillMonthPickers() {
  const now = new Date();
  const opts = [];
  for (let i = 0; i < 18; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const v = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    opts.push('<option value="' + v + '">' + MONTHS[d.getMonth()] + ' ' + d.getFullYear() + '</option>');
  }
  const html = opts.join('');
  ['monthPick', 'payrollPick'].forEach(function (id) {
    const el = $(id);
    if (el) el.innerHTML = html;
  });
}

function renderAdmin() {
  if (!S || !S.isManager) return;
  document.querySelectorAll('.subtab').forEach((b) => b.classList.toggle('is-on', b.dataset.view === AVIEW));
  $('view-report').hidden = AVIEW !== 'report';
  $('view-today').hidden = REP !== 'day';
  $('view-month').hidden = REP !== 'month';
  $('view-payroll').hidden = AVIEW !== 'payroll';
  $('view-office').hidden = AVIEW !== 'office';
  $('view-staff').hidden = AVIEW !== 'staff';
  $('view-place').hidden = AVIEW !== 'place';
  $('view-account').hidden = AVIEW !== 'account';
  const isOwner = !!(S.me && S.me.role === 'owner');
  if ($('tabManagers')) $('tabManagers').hidden = !isOwner;
  if (AVIEW === 'managers' && !isOwner) AVIEW = 'report';
  $('view-managers').hidden = AVIEW !== 'managers';
  document.querySelectorAll('.seg').forEach((b) => b.classList.toggle('is-on', b.dataset.rep === REP));
  if (AVIEW === 'report' && REP === 'day') renderTodayAdmin();
  if (AVIEW === 'report' && REP === 'month') renderMonthAdmin();
  if (AVIEW === 'cinema') cinemaBigStart((S && S.presentCount) || 0);
  else cinemaBigClose();
  if (AVIEW === 'office') { renderOffice(); office3dEnsure(); }
  if (AVIEW === 'payroll') renderPayroll();
  if (AVIEW === 'staff') renderStaffAdmin();
  if (AVIEW === 'place') renderPlace();
  if (AVIEW === 'account') renderAccount();
  if (AVIEW === 'managers') renderManagers();
}

function render() {
  if (!S) return;
  renderEmployee();
  if (!$('screen-admin').hidden) renderAdmin();
  // الزر ظاهر دايمًا على شاشة الحضور: المدير بيدخل منه، والموظف لو داسه بيلاقي
  // شاشة الدخول بس، من غير أي بيانات.
  $('btnAdmin').hidden = !$('screen-admin').hidden;
  if (S.needsSetup) openSetup();
}

/* ------------------------------ print ------------------------------ */
function printReport(kind) {
  const head = $('printHead');
  const now = cairoTime(new Date().toISOString());
  if (kind === 'payroll') {
    head.innerHTML = `<b>رواتب شهر ${MONTHS[Number(MONTH.slice(5, 7)) - 1]} ${MONTH.slice(0, 4)}</b><span>النيل — طُبع ${fmtDay(S.today)} الساعة ${now}</span>`;
  } else if (kind === 'month') {
    head.innerHTML = `<b>تقرير حضور شهر ${MONTHS[Number(MONTH.slice(5, 7)) - 1]} ${MONTH.slice(0, 4)}</b><span>النيل — طُبع ${fmtDay(S.today)} الساعة ${now}</span>`;
  } else {
    head.innerHTML = `<b>تقرير حضور يوم ${fmtDay(S.day)}</b><span>النيل — طُبع ${fmtDay(S.today)} الساعة ${now}</span>`;
  }
  window.print();
}

/* ------------------------------ staff form ------------------------------ */
function openStaff(s) {
  editingStaff = s ? s.id : null;
  $('staffTitle').textContent = s ? 'تعديل بيانات الموظف' : 'موظف جديد';
  $('sName').value = s ? s.name : '';
  $('sPhone').value = s ? s.phone || '' : '';
  $('sUser').value = s ? s.username || '' : '';
  $('sPassE').value = '';
  $('sStart').value = (s && s.workStart) || '09:00';
  $('sEnd').value = (s && s.workEnd) || '16:00';
  $('sSalary').value = s && s.salary ? s.salary : 3000;
  $('sPassWrap').hidden = !!s;
  $('activeWrap').hidden = !s;
  $('sActive').checked = s ? !!s.active : true;
  $('staffError').hidden = true;
  $('staffOverlay').hidden = false;
  setTimeout(() => $('sName').focus(), 40);
}
function closeStaff() {
  $('staffOverlay').hidden = true;
  editingStaff = null;
}

async function submitStaff(e) {
  e.preventDefault();
  const err = (m) => { $('staffError').textContent = m; $('staffError').hidden = false; };
  const body = {
    name: $('sName').value.trim(),
    phone: $('sPhone').value.trim(),
    username: $('sUser').value.trim(),
    workStart: $('sStart').value || '09:00',
    workEnd: $('sEnd').value || '16:00',
    salary: Number($('sSalary').value || 3000),
  };
  if (body.name.length < 3) return err('أدخل الاسم الكامل');
  if (body.username.length < 3) return err('أدخل اسم دخول من ٣ أحرف على الأقل');
  if (!editingStaff) {
    body.password = $('sPassE').value;
    if (body.password.length < 6) return err('كلمة المرور ٦ أحرف أو أرقام على الأقل');
  }
  try {
    if (editingStaff) {
      body.active = $('sActive').checked;
      await api('PUT', `/api/staff/${editingStaff}`, body);
      toast('تم حفظ التعديل');
    } else {
      await api('POST', 'api/staff', body);
      toast('تمت إضافة الموظف');
      showLogin(body.name, body.username, body.password);
    }
    closeStaff();
    await load(true);
  } catch (er) {
    err(er.message);
  }
}

/* ------------------------------ the login the manager hands out ------------------------------ */
function showCred(title, lines, copyValue) {
  $('codeTitle').textContent = title;
  $('codeWho').innerHTML = lines;
  $('codeValue').textContent = copyValue || '—';
  $('codeOverlay').hidden = false;
  $('btnCopyCode').onclick = async () => {
    try {
      await navigator.clipboard.writeText(copyValue || '');
      toast('تم النسخ');
    } catch (e) {
      toast('انسخه يدويًا من الأعلى');
    }
  };
}

function showLogin(name, username, password) {
  showCred('بيانات دخول الموظف',
    `الموظف: ${esc(name)}<br>اسم الدخول: <b dir="ltr">${esc(username)}</b><br>كلمة المرور:`,
    password);
}

function showPassword(name, password) {
  showCred('كلمة مرور جديدة', `الموظف: ${esc(name)}`, password);
}

/* ------------------------------ sign in / first account ------------------------------ */
function openLogin() {
  $('loginError').hidden = true;
  $('lPass').value = '';
  $('loginOverlay').hidden = false;
  setTimeout(() => $('lEmail').focus(), 40);
}
function closeLogin() { $('loginOverlay').hidden = true; }

async function submitLogin(e) {
  e.preventDefault();
  const err = (m) => { $('loginError').textContent = m; $('loginError').hidden = false; };
  try {
    await api('POST', 'api/login', { email: $('lEmail').value.trim(), password: $('lPass').value });
    closeLogin();
    await load(true);
    showScreen('admin');
  } catch (er) {
    err(er.message);
  }
}

function openSetup() {
  $('setupError').hidden = true;
  $('setupOverlay').hidden = false;
  if (!$('sNameM').value && S && S.me) $('sNameM').value = S.me.name || '';
}
function closeSetup() { $('setupOverlay').hidden = true; }

async function submitSetup(e) {
  e.preventDefault();
  const err = (m) => { $('setupError').textContent = m; $('setupError').hidden = false; };
  try {
    await api('POST', 'api/setup', {
      name: $('sNameM').value.trim(),
      email: $('sEmail').value.trim(),
      password: $('sPass').value,
      setupCode: $('sSetupCode').value.trim(),
    });
    closeSetup();
    $('sPass').value = '';
    $('sSetupCode').value = '';
    await load(true);
    showScreen('admin');
    toast('تم إنشاء حساب المدير');
  } catch (er) {
    err(er.message);
  }
}

/* ------------------------------ install ------------------------------ */
let installEvent = null;
function initInstall() {
  const card = $('installCard');
  if (!card) return;
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (standalone) return;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent = e;
    card.hidden = false;
  });
  window.addEventListener('appinstalled', () => { card.hidden = true; installEvent = null; });
  $('btnInstall').addEventListener('click', async () => {
    if (!installEvent) { toast('من قائمة كروم (⋮) اختر «إضافة إلى الشاشة الرئيسية»'); return; }
    installEvent.prompt();
    try { await installEvent.userChoice; } catch (e) {}
    installEvent = null;
    card.hidden = true;
  });
}

/* ------------------------------ wiring ------------------------------ */
document.addEventListener('DOMContentLoaded', () => {
  fillMonthPickers();
  cinemaInit();
  $('btnIn').addEventListener('click', (e) => askPunch('in', e.currentTarget));
  $('btnOut').addEventListener('click', (e) => askPunch('out', e.currentTarget));

  $('btnAdmin').addEventListener('click', () => {
    if (S && S.isManager) showScreen('admin');
    else if (S && S.needsSetup) openSetup();
    else openLogin();
  });
  const backBtn = $('btnBack');
  if (backBtn) backBtn.addEventListener('click', () => showScreen('checkin'));

  if ($('office3dToggle')) $('office3dToggle').addEventListener('click', () => {
    if (O3 || o3busy) { try { localStorage.setItem('madar_office_3d', '0'); } catch (e) {} o3forced2d = true; office3dStop(); officeUse2d('off'); }
    else { try { localStorage.setItem('madar_office_3d', '1'); } catch (e) {} o3forced2d = false; office3dOpen(); }
  });
  if ($('btnAddManager')) $('btnAddManager').addEventListener('click', addManager);
  if ($('mgrPassSave')) $('mgrPassSave').addEventListener('click', saveMgrPass);
  if ($('mgrPassClose')) $('mgrPassClose').addEventListener('click', closeMgrPass);
  if ($('mgrPassCancel')) $('mgrPassCancel').addEventListener('click', closeMgrPass);
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-mgr-pass]');
    if (!b) return;
    const m = ((S && S.managers) || []).find((x) => x.id === b.dataset.mgrPass);
    openMgrPass(b.dataset.mgrPass, m ? m.name : '');
  });
  document.addEventListener('click', (e) => {
    const d = e.target.closest && e.target.closest('[data-mgr-del]');
    if (!d) return;
    const m = ((S && S.managers) || []).find((x) => x.id === d.dataset.mgrDel);
    deleteManager(d.dataset.mgrDel, m ? m.name : '');
  });
  document.querySelectorAll('.subtab').forEach((b) => b.addEventListener('click', () => {
    AVIEW = b.dataset.view;
    renderAdmin();
  }));
  document.querySelectorAll('.seg').forEach((b) => b.addEventListener('click', () => {
    REP = b.dataset.rep;
    renderAdmin();
  }));

  $('dayPick').addEventListener('change', async (e) => {
    if (!e.target.value) return;
    DAY = e.target.value;
    await load(true);
    renderAdmin();
  });
  $('btnToday').addEventListener('click', async () => {
    DAY = S.today;
    await load(true);
    renderAdmin();
  });
  $('monthPick').addEventListener('change', async (e) => {
    if (!e.target.value) return;
    MONTH = e.target.value;
    await load(true);
    renderAdmin();
  });
  if ($('payrollPick')) $('payrollPick').addEventListener('change', async (e) => {
    if (!e.target.value) return;
    MONTH = e.target.value;
    await load(true);
    renderAdmin();
  });
  if ($('btnPayrollPrint')) $('btnPayrollPrint').addEventListener('click', () => printReport('payroll'));
  if ($('cinemaClose')) $('cinemaClose').addEventListener('click', () => {
    AVIEW = 'report';
    renderAdmin();
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-stmt]');
    if (!b) return;
    const url = `/api/admin/statement?month=${encodeURIComponent(MONTH)}&staff=${encodeURIComponent(b.dataset.stmt)}`;
    window.open(url, '_blank');
  });
  $('btnDayPrint').addEventListener('click', () => printReport('day'));
  $('btnShareReport').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const r = await api('GET', `/api/admin/report?day=${encodeURIComponent(S.day)}`);
      const text = reportText(r);
      if (navigator.share) {
        try { await navigator.share({ text }); } catch (err) { if (err && err.name === 'AbortError') return; throw err; }
      } else if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        toast('تم نسخ التقرير، ويمكنك لصقه في واتساب');
      } else {
        window.prompt('انسخ التقرير:', text);
      }
    } catch (er) {
      opError('تعذّر إعداد التقرير: ' + er.message);
    } finally {
      btn.disabled = false;
    }
  });
  $('btnMonthPrint').addEventListener('click', () => printReport('month'));

  $('dayBody').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-del]');
    if (!b) return;
    if (!confirm('حذف تسجيل هذا اليوم؟')) return;
    try {
      await api('DELETE', `/api/records/${b.dataset.del}`);
      await load(true);
      renderAdmin();
      toast('تم حذف التسجيل');
    } catch (er) {
      opError('لم يتم الحذف: ' + er.message);
    }
  });

  $('btnAddStaff').addEventListener('click', () => openStaff(null));
  $('staffBody').addEventListener('click', async (e) => {
    const ed = e.target.closest('button[data-edit]');
    if (ed) {
      const s = staffById()[ed.dataset.edit];
      if (s) openStaff(s);
      return;
    }
    const rc = e.target.closest('button[data-pass]');
    if (rc) {
      const st = staffById()[rc.dataset.pass];
      if (!st) return;
      if (!confirm(`كلمة مرور جديدة لـ «${st.name}»؟ ستصبح كلمة المرور القديمة غير صالحة.`)) return;
      try {
        const res = await api('POST', `/api/staff/${st.id}/password`, {});
        showPassword(st.name, res.password);
      } catch (er) {
        opError('لم يتم التغيير: ' + er.message);
      }
      return;
    }
    const del = e.target.closest('button[data-staffdel]');
    if (!del) return;
    const s = staffById()[del.dataset.staffdel];
    if (!s) return;
    if (!confirm(`حذف «${s.name}» وكل تسجيلات حضوره؟ لا يمكن التراجع عن ذلك.`)) return;
    try {
      await api('DELETE', `/api/staff/${s.id}`);
      await load(true);
      renderAdmin();
      toast('تم حذف الموظف');
    } catch (er) {
      opError('لم يتم الحذف: ' + er.message);
    }
  });

  $('btnGoFence').addEventListener('click', () => { AVIEW = 'place'; renderAdmin(); });

  if ($('wRadius')) $('wRadius').addEventListener('input', () => {
    const r = parseFloat($('wRadius').value) || 150;
    if ($('fenceRadius')) $('fenceRadius').textContent = Math.round(r) + ' متر';
    if (FENCE_CIRCLE) FENCE_CIRCLE.setRadius(r);
  });
  $('btnUseHere').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const c = await getPosition();
      $('wLat').value = c.latitude.toFixed(6);
      $('wLon').value = c.longitude.toFixed(6);
      if ($('fenceCoords')) fencePaint(c.latitude, c.longitude, false);
      fenceSyncMap();
      // ضغطة واحدة: نقرأ موقعك ونحفظه على طول.
      $('btnSaveSettings').click();
      if (!$('wRadius').value) $('wRadius').value = '150';
      toast('تم قراءة موقعك، اضغط «حفظ موقع الشركة»');
    } catch (er) {
      opError(er.message);
    } finally {
      btn.disabled = false;
    }
  });
  $('btnSaveSettings').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    $('settingsError').hidden = true;
    const lat = parseFloat($('wLat').value);
    const lon = parseFloat($('wLon').value);
    const radius = parseFloat($('wRadius').value) || 150;
    const reportAt = ($('wReportAt') && $('wReportAt').value.trim()) || undefined;
    if (!isFinite(lat) || !isFinite(lon)) {
      $('settingsError').textContent = 'اكتب خط العرض وخط الطول، أو اضغط «استخدم موقعي الحالي»';
      $('settingsError').hidden = false;
      return;
    }
    btn.disabled = true;
    try {
      await api('PUT', 'api/settings', { lat, lon, radius, reportAt });
      await load(true);
      renderAdmin();
      toast('تم حفظ موقع الشركة');
    } catch (er) {
      $('settingsError').textContent = 'لم يتم الحفظ: ' + er.message;
      $('settingsError').hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  $('btnSaveReportAt').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    $('settingsError').hidden = true;
    const v = ($('wReportAt').value || '').trim();
    if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(v)) {
      $('settingsError').textContent = 'أدخل الوقت بالشكل 21:00';
      $('settingsError').hidden = false;
      return;
    }
    btn.disabled = true;
    try {
      await api('PUT', 'api/settings', { reportAt: v });
      await load(true);
      toast('تم حفظ وقت التقرير اليومي');
    } catch (er) {
      $('settingsError').textContent = 'لم يتم الحفظ: ' + er.message;
      $('settingsError').hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  $('btnClearSettings').addEventListener('click', async () => {
    if (!confirm('مسح موقع الشركة؟ بعد ذلك لن يُعلَّم أي تسجيل بـ«خارج النطاق».')) return;
    try {
      await api('PUT', 'api/settings', { clear: true });
      $('wLat').value = ''; $('wLon').value = ''; $('wRadius').value = '150';
      await load(true);
      renderAdmin();
      toast('تم مسح موقع الشركة');
    } catch (er) {
      opError('لم يتم المسح: ' + er.message);
    }
  });

  $('btnSaveAccount').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    $('accountError').hidden = true;
    btn.disabled = true;
    try {
      await api('PUT', 'api/manager', {
        name: $('mName').value.trim(),
        email: $('mEmail').value.trim(),
        currentPassword: $('mCur').value,
        newPassword: $('mNew').value,
      });
      $('mCur').value = ''; $('mNew').value = '';
      await load(true);
      toast('تم حفظ الحساب');
    } catch (er) {
      $('accountError').textContent = er.message;
      $('accountError').hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  $('btnLogout').addEventListener('click', async () => {
    try { await api('POST', 'api/logout'); } catch (e) {}
    await load(true).catch(() => {});
    showScreen('checkin');
    toast('تم تسجيل الخروج من حساب المدير');
  });

  $('codeClose').addEventListener('click', () => { $('codeOverlay').hidden = true; });
  $('codeDone').addEventListener('click', () => { $('codeOverlay').hidden = true; });
  $('codeOverlay').addEventListener('click', (e) => { if (e.target === $('codeOverlay')) $('codeOverlay').hidden = true; });

  $('btnEmpLogin').addEventListener('click', empLogin);
  $('ePass').addEventListener('keydown', (e) => { if (e.key === 'Enter') empLogin(); });
  $('btnEmpLogout').addEventListener('click', empLogout);

  $('staffClose').addEventListener('click', closeStaff);
  $('staffCancel').addEventListener('click', closeStaff);
  $('staffForm').addEventListener('submit', submitStaff);
  $('staffOverlay').addEventListener('click', (e) => { if (e.target === $('staffOverlay')) closeStaff(); });

  $('loginClose').addEventListener('click', closeLogin);
  $('loginCancel').addEventListener('click', closeLogin);
  $('loginForm').addEventListener('submit', submitLogin);
  $('loginOverlay').addEventListener('click', (e) => { if (e.target === $('loginOverlay')) closeLogin(); });

  $('setupClose').addEventListener('click', closeSetup);
  $('setupCancel').addEventListener('click', closeSetup);
  $('setupForm').addEventListener('submit', submitSetup);
  $('setupOverlay').addEventListener('click', (e) => { if (e.target === $('setupOverlay')) closeSetup(); });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('staffOverlay').hidden) closeStaff();
    if (!$('loginOverlay').hidden) closeLogin();
    if (!$('setupOverlay').hidden) closeSetup();
  });

  initInstall();
  boot();
});

/* ---------- الشاشة السينمائية: العدّاد والحلقة ---------- */
function cinemaStart(count, total) {
  const box = document.getElementById('cinema');
  if (!box) return;
  const n = Math.max(0, Math.min(60, Number(count) || 0));
  const dots = document.getElementById('cinDots');
  if (dots && !dots.childElementCount && n) {
    for (let i = 0; i < n; i++) {
      const d = document.createElement('i');
      d.style.setProperty('--a', (360 / n) * i + 'deg');
      d.style.animationDelay = 0.55 + i * 0.11 + 's';
      dots.appendChild(d);
    }
  }
  const el = document.getElementById('cinNum');
  const tot = document.getElementById('cinTotal');
  if (tot) tot.textContent = 'من إجمالي ' + (Number(total) || Number(localStorage.getItem('madar_staff_count') || 0) || n) + ' موظفين';
  if (!el) return;
  const dur = 1300, t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / dur);
    el.textContent = String(Math.round(n * (1 - Math.pow(1 - k, 3))));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ===== المكتب 3D ===== */
const O3_CDN = [
  'https://unpkg.com/three@0.160.0/build/three.module.min.js',
  'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.min.js'
];
const O3_COLORS = ['#2bb673', '#4f7cff', '#b06bff', '#ff7a59', '#00b8b8', '#e05d8a', '#7ac74f', '#f5b301'];
let O3 = null, o3busy = false, o3forced2d = false;

function officePref3d() {
  try { if (localStorage.getItem('madar_office_3d') === '0') return false; } catch (e) {}
  try { if (new URLSearchParams(location.search).get('office2d') === '1') return false; } catch (e) {}
  return true;
}

function officeWebGL() {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (c.getContext('webgl') || c.getContext('experimental-webgl')));
  } catch (e) { return false; }
}

function officeUse2d(reason) {
  const wrap = document.getElementById('officeWrap');
  const box = document.getElementById('office3d');
  const plan = document.getElementById('officePlan');
  const note = document.getElementById('office3dNote');
  const btn = document.getElementById('office3dToggle');
  if (box) { box.hidden = true; box.innerHTML = ''; }
  if (wrap) wrap.classList.remove('is-3d');
  if (plan) plan.hidden = false;
  if (note) {
    if (reason === 'off') { note.hidden = true; note.textContent = ''; }
    else { note.hidden = false; note.textContent = 'النسخة الخفيفة تعمل على هذا الجهاز'; }
  }
  if (btn) btn.textContent = 'تشغيل العرض المجسَّم';
}

async function office3dOpen() {
  if (O3 || o3busy) return;
  if (o3forced2d || !officePref3d()) { officeUse2d('off'); return; }
  if (!officeWebGL()) { officeUse2d('webgl'); return; }
  o3busy = true;
  const t0 = performance.now();
  let THREE = null;
  for (let i = 0; i < O3_CDN.length && !THREE; i++) {
    try {
      THREE = await Promise.race([
        import(O3_CDN[i]),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 7000))
      ]);
      if (!THREE || !THREE.Scene) THREE = null;
    } catch (e) { THREE = null; }
  }
  o3busy = false;
  if (!THREE) { officeUse2d('load'); return; }
  try {
    office3dBuild(THREE);
    window.__madar3dMs = Math.round(performance.now() - t0);
    const note = document.getElementById('office3dNote');
    if (note) { note.hidden = false; note.textContent = 'العرض المجسَّم جاهز في ' + (window.__madar3dMs / 1000).toFixed(1) + ' ثانية'; }
    const btn = document.getElementById('office3dToggle');
    if (btn) btn.textContent = 'النسخة الخفيفة 2D';
  } catch (e) { window.__madar3dErr = String(e && e.message || e); try { console.error('madar3d', e); } catch (x) {} officeUse2d('build'); }
}

function office3dEnsure() {
  if (O3) { office3dSync(); return; }
  if (o3busy || o3forced2d) return;
  if (!officePref3d()) { officeUse2d('off'); return; }
  office3dOpen();
}

/* مقاس الكادر: يضمن إن المكتب كله داخل الشاشة مهما كان عرضها */
function office3dFit(aspect) {
  const needW = 4.62, needH = 2.72;
  return Math.max(needH, needW / Math.max(0.6, aspect));
}

function office3dMat(T, color, rough, metal) {
  return new T.MeshStandardMaterial({ color: new T.Color(color), roughness: rough == null ? 0.6 : rough, metalness: metal || 0 });
}

function office3dBuild(T) {
  const wrap = document.getElementById('officeWrap');
  const box = document.getElementById('office3d');
  const plan = document.getElementById('officePlan');
  if (!box || !wrap) return;
  box.hidden = false;
  box.innerHTML = '';
  if (plan) plan.hidden = true;
  wrap.classList.add('is-3d');

  const mobile = window.matchMedia('(max-width: 640px)').matches;
  const w = Math.max(280, box.clientWidth || wrap.clientWidth || 720);
  const h = Math.round(Math.max(300, Math.min(440, w * (mobile ? 0.92 : 0.58))));

  const renderer = new T.WebGLRenderer({ antialias: !mobile, alpha: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, mobile ? 1.5 : 2));
  renderer.setSize(w, h, false);
  if (T.SRGBColorSpace) renderer.outputColorSpace = T.SRGBColorSpace;
  renderer.shadowMap.enabled = !mobile;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.domElement.style.cssText = 'display:block;width:100%;height:' + h + 'px';
  box.appendChild(renderer.domElement);

  const scene = new T.Scene();
  const aspect = w / h;
  const halfH = office3dFit(aspect);
  const cam = new T.OrthographicCamera(-halfH * aspect, halfH * aspect, halfH, -halfH, 0.1, 100);
  cam.position.set(6.4, 5.6, 6.4);
  cam.lookAt(0, 0.55, 0);

  scene.add(new T.HemisphereLight(0xffffff, 0x8f97bb, 0.95));
  const dir = new T.DirectionalLight(0xfff4d6, 1.15);
  dir.position.set(4.5, 8, 3.5);
  if (!mobile) {
    dir.castShadow = true;
    dir.shadow.mapSize.set(512, 512);
    dir.shadow.camera.left = -6;
    dir.shadow.camera.right = 6;
    dir.shadow.camera.top = 6;
    dir.shadow.camera.bottom = -6;
    dir.shadow.bias = -0.0006;
  }
  scene.add(dir);
  const warm = new T.PointLight(0xffc94d, 0.6, 18);
  warm.position.set(-3.5, 3.4, 2.6);
  scene.add(warm);

  const floor = new T.Mesh(new T.BoxGeometry(6.6, 0.16, 4.9), office3dMat(T, 0xf7f2e4, 0.95, 0));
  floor.position.y = -0.08;
  floor.receiveShadow = true;
  scene.add(floor);

  const trimMat = office3dMat(T, 0xf5b301, 0.35, 0.55);
  [[0, 0.02, 2.47, 6.7, 0.09, 0.09], [0, 0.02, -2.47, 6.7, 0.09, 0.09],
   [3.32, 0.02, 0, 0.09, 0.09, 5.0], [-3.32, 0.02, 0, 0.09, 0.09, 5.0]].forEach((p) => {
    const m = new T.Mesh(new T.BoxGeometry(p[3], p[4], p[5]), trimMat);
    m.position.set(p[0], p[1], p[2]);
    scene.add(m);
  });

  const rug = new T.Mesh(new T.PlaneGeometry(5.0, 3.6), office3dMat(T, 0xefe4cb, 0.95, 0));
  rug.rotation.x = -Math.PI / 2;
  rug.position.y = 0.005;
  rug.receiveShadow = true;
  scene.add(rug);

  [[-2.78, 1.15], [2.78, -1.15]].forEach((p) => {
    const pot = new T.Mesh(new T.CylinderGeometry(0.17, 0.13, 0.3, 12), office3dMat(T, 0xd9c9a8, 0.8, 0));
    pot.position.set(p[0], 0.15, p[1]); pot.castShadow = true; scene.add(pot);
    const trunk = new T.Mesh(new T.CylinderGeometry(0.035, 0.045, 0.5, 8), office3dMat(T, 0x8a6b4a, 0.9, 0));
    trunk.position.set(p[0], 0.5, p[1]); scene.add(trunk);
    [[0, 0.78, 0, 0.28], [0.14, 0.68, 0.1, 0.19], [-0.13, 0.7, -0.08, 0.18]].forEach((f) => {
      const leaf = new T.Mesh(new T.SphereGeometry(f[3], 12, 10), office3dMat(T, 0x3f9b63, 0.85, 0));
      leaf.position.set(p[0] + f[0], f[1], p[1] + f[2]);
      leaf.castShadow = true; scene.add(leaf);
    });
  });

  const root = new T.Group();
  scene.add(root);

  O3 = { T: T, renderer: renderer, scene: scene, cam: cam, root: root, mobile: mobile, warm: warm,
         face: {},
         items: [], staffKey: '', raf: 0, t0: performance.now(), frame: 0 };
  window.__madarO3 = function () { return O3; };
  office3dLayout();
  office3dSync();
  office3dLoop();
  window.addEventListener('resize', office3dResize);
}

function office3dDesk(T) {
  const g = new T.Group();
  const wood = office3dMat(T, 0xf2e6cd, 0.7, 0.04);
  const metal = office3dMat(T, 0xc9b48c, 0.6, 0.2);
  const gold = office3dMat(T, 0xf5b301, 0.35, 0.5);
  const top = new T.Mesh(new T.BoxGeometry(1.42, 0.09, 0.8), wood);
  top.position.y = 0.74; top.castShadow = true; top.receiveShadow = true; g.add(top);
  const plate = new T.Mesh(new T.BoxGeometry(0.64, 0.025, 0.09), gold);
  plate.position.set(0, 0.79, 0.34); g.add(plate);
  const mon = new T.Mesh(new T.BoxGeometry(0.46, 0.31, 0.05), office3dMat(T, 0x2b3459, 0.45, 0.1));
  mon.position.set(0, 0.96, 0.18); mon.rotation.x = 0.1; mon.castShadow = true; g.add(mon);
  const stand = new T.Mesh(new T.CylinderGeometry(0.032, 0.055, 0.15, 8), metal);
  stand.position.set(0, 0.845, 0.18); g.add(stand);
  const keys = new T.Mesh(new T.BoxGeometry(0.36, 0.022, 0.12), office3dMat(T, 0xe2e7f3, 0.6, 0.05));
  keys.position.set(0, 0.797, -0.05); g.add(keys);
  [[-0.62, 0.34, -0.3], [0.62, 0.34, -0.3], [-0.62, 0.34, 0.3], [0.62, 0.34, 0.3]].forEach((p) => {
    const leg = new T.Mesh(new T.BoxGeometry(0.07, 0.68, 0.07), metal);
    leg.position.set(p[0], p[1], p[2]); leg.castShadow = true; g.add(leg);
  });
  return g;
}

function office3dChair(T) {
  const g = new T.Group();
  const mat = office3dMat(T, 0xc7d0e8, 0.65, 0.05);
  const seat = new T.Mesh(new T.CylinderGeometry(0.19, 0.19, 0.07, 14), mat);
  seat.position.y = 0.42; seat.castShadow = true; g.add(seat);
  const back = new T.Mesh(new T.BoxGeometry(0.34, 0.34, 0.07), mat);
  back.position.set(0, 0.62, 0.17); back.rotation.x = 0.12; back.castShadow = true; g.add(back);
  const post = new T.Mesh(new T.CylinderGeometry(0.035, 0.035, 0.4, 8), office3dMat(T, 0xa9b3d0, 0.5, 0.35));
  post.position.y = 0.2; g.add(post);
  const base = new T.Mesh(new T.CylinderGeometry(0.18, 0.18, 0.03, 12), office3dMat(T, 0xa9b3d0, 0.5, 0.35));
  base.position.y = 0.02; g.add(base);
  return g;
}

/* ستايل كل موظفة: شكل الشعر أو الطرحة ولونها */
const O3_STYLES = [
  { style: 'pony', hair: 0x2a1a12 },
  { style: 'scarf', hair: 0xa8506f },
  { style: 'bob', hair: 0x4a2a18 },
  { style: 'scarf', hair: 0x2f8f9a },
  { style: 'long', hair: 0x6b3a1f }
];

/* وش كرتوني مرسوم على canvas وملزوق على الرأس (مع خط الشعر) */
function office3dFace(T, closed, hairHex) {
  const W = 512, H = 256;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  c.fillStyle = '#f3cda9';
  c.fillRect(0, 0, W, H);
  const cx = W * 0.25, eyeY = H * 0.425, dx = 30;
  /* خدود */
  [-1, 1].forEach((s) => {
    const g = c.createRadialGradient(cx + s * 48, H * 0.515, 1, cx + s * 48, H * 0.515, 26);
    g.addColorStop(0, 'rgba(226,124,124,0.26)');
    g.addColorStop(1, 'rgba(226,124,124,0)');
    c.fillStyle = g;
    c.beginPath(); c.arc(cx + s * 48, H * 0.515, 26, 0, 7); c.fill();
  });
  /* حواجب */
  c.strokeStyle = '#4a2b1b'; c.lineWidth = 4.4; c.lineCap = 'round';
  [-1, 1].forEach((s) => {
    c.beginPath();
    c.moveTo(cx + s * dx - s * 17, eyeY - 20);
    c.quadraticCurveTo(cx + s * dx, eyeY - 27, cx + s * dx + s * 17, eyeY - 17);
    c.stroke();
  });
  /* عيون */
  [-1, 1].forEach((s) => {
    const ex = cx + s * dx, ey = eyeY;
    if (closed) {
      c.strokeStyle = '#2a1710'; c.lineWidth = 4.2; c.lineCap = 'round';
      c.beginPath(); c.moveTo(ex - 15, ey + 1); c.quadraticCurveTo(ex, ey + 8, ex + 15, ey + 1); c.stroke();
      return;
    }
    c.fillStyle = '#ffffff';
    c.beginPath(); c.ellipse(ex, ey, 16.5, 12.5, 0, 0, 7); c.fill();
    c.strokeStyle = 'rgba(120,80,50,0.28)'; c.lineWidth = 1.5;
    c.beginPath(); c.ellipse(ex, ey, 16.5, 12.5, 0, 0, 7); c.stroke();
    c.fillStyle = '#6b4526';
    c.beginPath(); c.arc(ex + s * 1.5, ey + 1, 9.2, 0, 7); c.fill();
    c.fillStyle = '#1e1309';
    c.beginPath(); c.arc(ex + s * 1.5, ey + 1.5, 5, 0, 7); c.fill();
    c.fillStyle = 'rgba(255,255,255,0.95)';
    c.beginPath(); c.arc(ex - 3.5, ey - 4.5, 3.6, 0, 7); c.fill();
    c.fillStyle = 'rgba(255,255,255,0.55)';
    c.beginPath(); c.arc(ex + 5, ey + 5, 1.8, 0, 7); c.fill();
    c.strokeStyle = '#2a1710'; c.lineWidth = 4.2; c.lineCap = 'round';
    c.beginPath(); c.arc(ex, ey + 1, 15.5, Math.PI * 1.10, Math.PI * 1.90); c.stroke();
  });
  /* أنف */
  c.fillStyle = 'rgba(198,140,96,0.34)';
  c.beginPath(); c.ellipse(cx, H * 0.497, 5, 3.6, 0, 0, 7); c.fill();
  c.fillStyle = 'rgba(150,96,60,0.28)';
  c.beginPath(); c.arc(cx - 5.5, H * 0.507, 1.9, 0, 7); c.fill();
  c.beginPath(); c.arc(cx + 5.5, H * 0.507, 1.9, 0, 7); c.fill();
  /* ابتسامة */
  c.strokeStyle = '#b8545f'; c.lineWidth = 3.8; c.lineCap = 'round';
  c.beginPath();
  c.moveTo(cx - 13, H * 0.552);
  c.quadraticCurveTo(cx, H * 0.585, cx + 13, H * 0.552);
  c.stroke();
  c.strokeStyle = 'rgba(255,255,255,0.45)'; c.lineWidth = 2;
  c.beginPath();
  c.moveTo(cx - 7, H * 0.569);
  c.quadraticCurveTo(cx, H * 0.581, cx + 7, H * 0.569);
  c.stroke();
  /* خط الشعر: قوس ناعم أعلى الوش */
  const hex = '#' + ('000000' + (hairHex >>> 0).toString(16)).slice(-6);
  c.fillStyle = hex;
  c.beginPath();
  c.moveTo(0, 0); c.lineTo(W, 0);
  for (let x = W; x >= 0; x -= 4) {
    const u = x / W;
    const y = H * (0.285 + 0.055 * (1 - Math.cos(2 * Math.PI * (u - 0.25))) / 2 + 0.012 * Math.sin(u * 40));
    c.lineTo(x, y);
  }
  c.closePath(); c.fill();
  const tex = new T.CanvasTexture(cv);
  if (T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
  tex.anisotropy = 2;
  return tex;
}

/* كاش لملامح الوش: واحدة لكل لون شعر/طرحة */
function office3dFaceFor(T, hairHex, closed) {
  const key = hairHex + (closed ? 'c' : 'o');
  if (!O3.face[key]) O3.face[key] = office3dFace(T, closed, hairHex);
  return O3.face[key];
}

/* لافتة الاسم فوق المكتب (بتلفّ مع الكاميرا) */
function office3dTag(T, name) {
  const W = 320, H = 84;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  const r = 26;
  c.fillStyle = 'rgba(10,16,40,0.78)';
  c.beginPath();
  c.moveTo(r, 0); c.lineTo(W - r, 0); c.quadraticCurveTo(W, 0, W, r);
  c.lineTo(W, H - r); c.quadraticCurveTo(W, H, W - r, H);
  c.lineTo(r, H); c.quadraticCurveTo(0, H, 0, H - r);
  c.lineTo(0, r); c.quadraticCurveTo(0, 0, r, 0);
  c.closePath(); c.fill();
  c.strokeStyle = 'rgba(245,179,1,0.85)'; c.lineWidth = 3; c.stroke();
  c.fillStyle = '#fff';
  c.textAlign = 'center'; c.textBaseline = 'middle'; c.direction = 'rtl';
  let txt = String(name || ''), size = 44;
  c.font = '600 ' + size + 'px "Segoe UI", Tahoma, Arial, sans-serif';
  while (size > 20 && c.measureText(txt).width > W - 30) {
    size -= 2;
    c.font = '600 ' + size + 'px "Segoe UI", Tahoma, Arial, sans-serif';
  }
  c.fillText(txt, W / 2, H / 2 + 2);
  const tex = new T.CanvasTexture(cv);
  if (T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
  const sp = new T.Sprite(new T.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: false }));
  sp.renderOrder = 10;
  sp.scale.set(0.9, 0.236, 1);
  return sp;
}

function office3dPerson(T, color, idx, name) {
  const st = O3_STYLES[idx % O3_STYLES.length];
  const g = new T.Group();
  const blouse = office3dMat(T, color, 0.62, 0.02);
  const skinMat = office3dMat(T, 0xf3cda9, 0.85, 0);
  const hairMat = office3dMat(T, st.hair, 0.9, 0);
  hairMat.side = T.DoubleSide;
  const skirtMat = office3dMat(T, new T.Color(color).lerp(new T.Color(0x1b2033), 0.42), 0.72, 0.02);

  /* جسم: كتاف + وسط + حزام + جيبة */
  const chest = new T.Mesh(new T.SphereGeometry(0.152, 16, 12), blouse);
  chest.scale.set(1, 0.74, 0.84);
  chest.position.y = 1.0;
  chest.castShadow = true;
  g.add(chest);
  const waist = new T.Mesh(new T.CylinderGeometry(0.126, 0.116, 0.24, 14), blouse);
  waist.position.y = 0.86; waist.castShadow = true; g.add(waist);
  const belt = new T.Mesh(new T.CylinderGeometry(0.123, 0.123, 0.035, 14), office3dMat(T, 0xe6c778, 0.4, 0.45));
  belt.position.y = 0.752; g.add(belt);
  const skirt = new T.Mesh(new T.ConeGeometry(0.248, 0.34, 18), skirtMat);
  skirt.position.y = 0.6; skirt.castShadow = true; g.add(skirt);

  /* رقبة + رأس بوش مرسوم */
  const neck = new T.Mesh(new T.CylinderGeometry(0.046, 0.052, 0.1, 10), skinMat);
  neck.position.y = 1.1; g.add(neck);
  const faceOpen = office3dFaceFor(T, st.hair, false);
  const faceClosed = office3dFaceFor(T, st.hair, true);
  const headMat = new T.MeshStandardMaterial({ map: faceOpen, roughness: 0.8, metalness: 0 });
  const head = new T.Mesh(new T.SphereGeometry(0.166, 26, 20), headMat);
  head.scale.set(1, 1.05, 1);
  head.position.y = 1.235; head.rotation.x = -0.16; head.castShadow = true; g.add(head);

  /* دراعات على المكتب + إيدين */
  const armGeo = new T.CylinderGeometry(0.043, 0.036, 0.30, 8);
  const handGeo = new T.SphereGeometry(0.048, 10, 8);
  const sleeveGeo = new T.CylinderGeometry(0.056, 0.048, 0.13, 10);
  const arms = [];
  [-1, 1].forEach((s) => {
    const a = new T.Group();
    a.position.set(s * 0.155, 1.005, 0.01);
    const fore = new T.Mesh(armGeo, skinMat);
    fore.position.y = -0.15; a.add(fore);
    const hand = new T.Mesh(handGeo, skinMat);
    hand.position.y = -0.30; hand.scale.set(1, 0.8, 1.15); a.add(hand);
    const sleeve = new T.Mesh(sleeveGeo, blouse);
    sleeve.position.y = -0.05; a.add(sleeve);
    a.rotation.x = -0.60;
    a.rotation.z = s * 0.16;
    g.add(a);
    arms.push(a);
  });

  /* شعر أو طرحة */
  const capGeo = new T.SphereGeometry(0.192, 24, 16, Math.PI / 2 + 0.95, Math.PI * 2 - 1.90, 0, Math.PI * 0.52);
  if (st.style === 'scarf') {
    const sc = new T.Mesh(new T.SphereGeometry(0.202, 24, 16, Math.PI / 2 + 0.72, Math.PI * 2 - 1.44, 0, Math.PI * 0.80), hairMat);
    sc.position.y = 1.235; g.add(sc);
    const drape = new T.Mesh(new T.CylinderGeometry(0.15, 0.22, 0.3, 18, 1, true), hairMat);
    drape.position.y = 0.98; g.add(drape);
    const shoulder = new T.Mesh(new T.SphereGeometry(0.18, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.5), hairMat);
    shoulder.position.y = 0.88; shoulder.scale.set(1, 0.72, 0.85); g.add(shoulder);
  } else {
    const cap = new T.Mesh(capGeo, hairMat);
    cap.position.y = 1.24; cap.rotation.x = -0.18; g.add(cap);
  }
  let pony = null;
  if (st.style === 'pony') {
    pony = new T.Group();
    pony.position.set(0, 1.33, -0.135);
    const tail = new T.Mesh(new T.CylinderGeometry(0.052, 0.032, 0.30, 10), hairMat);
    tail.position.y = -0.15; tail.rotation.x = 0.24; pony.add(tail);
    const tip = new T.Mesh(new T.SphereGeometry(0.042, 10, 8), hairMat);
    tip.position.set(0, -0.30, 0.04); pony.add(tip);
    g.add(pony);
  }
  if (st.style === 'bob') {
    const back = new T.Mesh(new T.SphereGeometry(0.19, 18, 12), hairMat);
    back.scale.set(1.02, 1.0, 0.85);
    back.position.set(0, 1.19, -0.055);
    g.add(back);
  }
  if (st.style === 'long') {
    [-1, 1].forEach((s) => {
      const lock = new T.Mesh(new T.BoxGeometry(0.11, 0.34, 0.09), hairMat);
      lock.position.set(s * 0.095, 1.05, -0.125);
      lock.rotation.z = s * 0.05; lock.rotation.x = -0.07;
      g.add(lock);
    });
  }

  g.userData.arms = arms;
  g.userData.pony = pony;
  g.userData.head = head;
  g.userData.headMat = headMat;
  g.userData.faceOpen = faceOpen;
  g.userData.faceClosed = faceClosed;
  g.userData.chest = chest;
  g.userData.name = name || '';
  g.userData.eyesClosed = false;
  g.userData.blinkEnd = 0;
  g.userData.nextBlink = 1.4 + Math.random() * 3.2;
  return g;
}

function office3dClear() {
  if (!O3) return;
  const T = O3.T;
  O3.root.children.slice().forEach((c) => {
    O3.root.remove(c);
    c.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) { if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose()); else o.material.dispose(); }
    });
  });
  O3.items = [];
}

function office3dLayout() {
  if (!O3) return;
  const T = O3.T;
  office3dClear();
  const staff = officeStaff();
  const n = staff.length;
  const perRow = n <= 3 ? Math.max(1, n) : 3;
  const rows = Math.ceil(n / perRow);
  staff.forEach((s, i) => {
    const row = Math.floor(i / perRow);
    const inRow = Math.min(perRow, n - row * perRow);
    const col = i % perRow;
    const x = (col - (inRow - 1) / 2) * 1.82;
    const z = (row - (rows - 1) / 2) * 1.82;
    const desk = office3dDesk(T);
    desk.position.set(x, 0, z);
    O3.root.add(desk);
    const chair = office3dChair(T);
    chair.position.set(x, 0, z - 0.60);
    O3.root.add(chair);
    const person = office3dPerson(T, O3_COLORS[i % O3_COLORS.length], i, s.name);
    person.position.set(x, -0.20, z - 0.55);
    person.rotation.y = 0;
    person.scale.setScalar(1.26);
    person.userData.baseY = -0.20;
    O3.root.add(person);
    const tag = office3dTag(T, s.name);
    tag.position.set(x, 1.12, z + 0.30);
    O3.root.add(tag);
    const mark = new T.Mesh(new T.TorusGeometry(0.16, 0.028, 8, 22), office3dMat(T, 0xd64545, 0.5, 0.1));
    mark.rotation.x = -Math.PI / 2;
    mark.position.set(x, 0.81, z);
    O3.root.add(mark);
    O3.items.push({ id: s.id, desk: desk, chair: chair, person: person, mark: mark, tag: tag, baseZ: z - 0.60, status: '' });
  });
  O3.staffKey = staff.map((s) => s.id).join(',');
}

function office3dSync() {
  if (!O3 || !S) return;
  const staff = officeStaff();
  const key = staff.map((s) => s.id).join(',');
  if (key !== O3.staffKey) office3dLayout();
  const byId = officeRecords();
  const friday = weekdayOf(S.day || S.today) === 'الجمعة';
  const T = O3.T;
  O3.items.forEach((it) => {
    const s = staff.find((x) => x.id === it.id);
    if (!s) return;
    const stt = officeStatusOf(s, byId, friday);
    const prev = it.status;
    const present = stt.cls === 'in';
    it.person.visible = present;
    it.mark.visible = stt.cls === 'absent' || stt.cls === 'out';
    if (it.mark.visible) {
      it.mark.material.color.set(stt.cls === 'absent' ? 0xd64545 : 0x8f97b8);
      it.mark.material.emissive.set(stt.cls === 'absent' ? 0x3a0b0b : 0x1b2033);
    }
    it.chair.rotation.y = stt.cls === 'out' ? 0.7 : 0;
    it.chair.position.z = it.baseZ + (stt.cls === 'out' ? 0.42 : 0);
    it.status = stt.cls;
    if (it.tag) it.tag.material.opacity = present ? 1 : 0.45;
  });
  if (O3.warm) O3.warm.intensity = friday ? 0.95 : 0.55;
}

function office3dLoop() {
  if (!O3) return;
  O3.raf = requestAnimationFrame(office3dLoop);
  if (document.hidden || AVIEW !== 'office') return;
  O3.frame++;
  if (O3.mobile && O3.frame % 2) return;
  const t = (performance.now() - O3.t0) / 1000;
  O3.items.forEach((it, i) => {
    const p = it.person;
    if (!p || !p.visible) return;
    const u = p.userData;
    const ph = t + i * 1.7;
    p.position.y = (u.baseY || 0) + Math.sin(ph * 1.5) * 0.008;
    p.rotation.y = Math.sin(ph * 0.55) * 0.05;
    if (u.chest) {
      const b = 1 + Math.sin(ph * 1.8) * 0.014;
      u.chest.scale.set(1, 0.74 * b, 0.84 * b);
    }
    if (it.status === 'in' && u.arms && u.arms.length === 2) {
      const k = Math.sin(t * 8.5 + i * 2.1) * 0.075;
      u.arms[0].rotation.x = -0.60 + k;
      u.arms[1].rotation.x = -0.60 - k;
      if (u.head) u.head.rotation.x = Math.sin(t * 4.2 + i) * 0.03;
    }
    if (u.eyesClosed) {
      if (t >= u.blinkEnd) { u.eyesClosed = false; if (u.headMat) u.headMat.map = u.faceOpen; }
    } else if (t >= u.nextBlink) {
      u.eyesClosed = true;
      if (u.headMat) u.headMat.map = u.faceClosed;
      u.blinkEnd = t + 0.12;
      u.nextBlink = t + 2.6 + Math.random() * 3.4;
    }
    if (u.pony) u.pony.rotation.z = Math.sin(ph * 1.4) * 0.10;
  });
  O3.renderer.render(O3.scene, O3.cam);
}

function office3dResize() {
  if (!O3) return;
  const box = document.getElementById('office3d');
  if (!box) return;
  const w = Math.max(280, box.clientWidth || 720);
  const mobile = O3.mobile;
  const h = Math.round(Math.max(300, Math.min(440, w * (mobile ? 0.92 : 0.58))));
  O3.renderer.setSize(w, h, false);
  O3.renderer.domElement.style.height = h + 'px';
  const aspect = w / h;
  const halfH = office3dFit(aspect);
  O3.cam.left = -halfH * aspect; O3.cam.right = halfH * aspect;
  O3.cam.top = halfH; O3.cam.bottom = -halfH;
  O3.cam.updateProjectionMatrix();
}

function office3dStop() {
  if (!O3) return;
  cancelAnimationFrame(O3.raf);
  office3dClear();
  try { O3.renderer.dispose(); } catch (e) {}
  const box = document.getElementById('office3d');
  if (box) box.innerHTML = '';
  window.removeEventListener('resize', office3dResize);
  O3 = null;
}
/* ===== نهاية المكتب 3D ===== */

function officeStaff() {
  return (S && S.staff ? S.staff : []).filter((s) => s.active);
}

function officeStatusOf(s, byId, friday) {
  const r = byId[s.id];
  if (r && r.in) {
    if (r.out) return { cls: 'out', st: 'انصرف', t: cairoTime(r.out.at) };
    return { cls: 'in', st: 'حاضر', t: cairoTime(r.in.at) };
  }
  if (friday) return { cls: 'off', st: 'إجازة', t: '' };
  return { cls: 'absent', st: 'غائب', t: '' };
}

function officeRecords() {
  const byId = {};
  (S && S.dayRecords ? S.dayRecords : []).forEach((r) => { byId[r.staffId] = r; });
  return byId;
}

function renderOffice() {
  const box = document.getElementById('officePlan');
  if (!box || !S) return;
  const staff = officeStaff();
  const byId = officeRecords();
  const day = S.day || S.today;
  const friday = weekdayOf(day) === 'الجمعة';
  let present = 0;
  box.innerHTML = staff.map((s, i) => {
    const stt = officeStatusOf(s, byId, friday);
    const cls = stt.cls, st = stt.st, t = stt.t;
    if (cls === 'in') present++;
    const initial = (s.name || '?').trim().charAt(0);
    return `<div class="desk ${cls}" style="animation-delay:${(i * 0.06).toFixed(2)}s">
      <span class="dnum">${i + 1}</span>
      <div class="scene">
        ${cls === 'in' ? `<div class="person">${esc(initial)}<i class="dot"></i></div>` : ''}
        <div class="dsk"><i class="top"><i class="mon"></i><i class="plate"></i></i><i class="edge"></i></div>
        <i class="leg l"></i><i class="leg r"></i>
        <div class="chair"></div>
        ${cls === 'absent' ? '<i class="xmark"></i>' : ''}
      </div>
      <div class="nm">${esc(s.name)}</div>
      <div class="st">${st}${t ? ' · ' + t : ''}</div>
    </div>`;
  }).join('') || '<p class="hint">لا يوجد موظفون نشطون في المكتب.</p>';
  const now = document.getElementById('officeNow');
  const isToday = day === S.today;
  if (now) now.textContent = String(isToday && typeof S.presentCount === 'number' ? S.presentCount : present);
  const tot = document.getElementById('officeTotal');
  if (tot) tot.textContent = String(staff.length);
  const d = document.getElementById('officeDate');
  if (d) d.textContent = fmtDay(day) + (friday ? ' · إجازة أسبوعية' : '');
  office3dSync();
}

function cinemaCards() {
  const box = document.getElementById('cinCards');
  if (!box || !S) return;
  const staff = (S.staff || []).filter((s) => s.active);
  const byId = {};
  (S.dayRecords || []).forEach((r) => { byId[r.staffId] = r; });
  const friday = weekdayOf(S.day || S.today) === 'الجمعة';
  box.innerHTML = staff.map((s, i) => {
    const r = byId[s.id];
    let cls = 'absent', st = 'غائب', t = '';
    if (r && r.in) {
      if (r.out) { cls = 'out'; st = 'انصرف'; t = cairoTime(r.out.at); }
      else { cls = 'in'; st = 'حاضر'; t = cairoTime(r.in.at); }
    } else if (friday) { cls = 'off'; st = 'إجازة'; }
    const initial = (s.name || '?').trim().charAt(0);
    const shift = s.workStart && s.workEnd ? `${s.workStart} – ${s.workEnd}` : '';
    return `<div class="cin-card ${cls}" role="button" tabindex="0" data-sid="${esc(s.id)}" aria-label="تفاصيل ${esc(s.name)}" style="animation-delay:${0.25 + i * 0.09}s">
      <div class="av">${esc(initial)}</div>
      <div class="nm">${esc(s.name)}</div>
      <div class="sh">${esc(shift)}</div>
      <div class="st">${st}${t ? ' · ' + t : ''}</div>
      <span class="more">التفاصيل ›</span>
    </div>`;
  }).join('');
  const tot = document.getElementById('cinTotal2');
  if (tot) tot.textContent = 'من إجمالي ' + staff.length + ' موظفين';
}

function cinemaBigStart(count) {
  const box = document.getElementById('cinemaBig');
  if (!box) return;
  box.hidden = false;
  cinemaCards();
  const n = Math.max(0, Math.min(60, Number(count) || 0));
  const dots = document.getElementById('cinDots2');
  if (dots && !dots.childElementCount && n) {
    for (let i = 0; i < n; i++) {
      const d = document.createElement('i');
      d.style.setProperty('--a', (360 / n) * i + 'deg');
      d.style.animationDelay = 0.35 + i * 0.1 + 's';
      dots.appendChild(d);
    }
  }
  const el = document.getElementById('cinNum2');
  if (!el) return;
  const dur = 1300, t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / dur);
    el.textContent = String(Math.round(n * (1 - Math.pow(1 - k, 3))));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function cinemaBigClose() {
  const box = document.getElementById('cinemaBig');
  if (box) box.hidden = true;
}

function cinemaDismiss() {
  const box = document.getElementById('cinema');
  if (!box || box.classList.contains('gone')) return;
  box.classList.add('gone');
}

function cinemaInit() {
  const box = document.getElementById('cinema');
  if (!box) return;
  box.addEventListener('click', cinemaDismiss);
  setTimeout(cinemaDismiss, 4400);
  let last = 0;
  try { last = Number(localStorage.getItem('madar_staff_count') || 0); } catch (e) {}
  cinemaStart(last || 5);
}

async function boot() {
  const bt = $('boot');
  try {
    await load(true);
    if (bt) bt.remove();
    startPolling();
    if ('serviceWorker' in navigator) {
      // أي نسخة جديدة من الـservice worker تتنزّل من الشبكة على طول (مش من
      // كاش المتصفح)، ولما تمسك الصفحة نعمل تحديث مرة واحدة عشان الواجهة
      // الجديدة تظهر من أول فتحة.
      navigator.serviceWorker.register('sw.js', { scope: './', updateViaCache: 'none' })
        .then((reg) => { try { reg.update(); } catch (e) {} })
        .catch(() => {});
      let swReloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (swReloaded) return;
        swReloaded = true;
        location.reload();
      });
    }
  } catch (e) {
    if (bt) bt.remove();
    opError('تعذّر فتح التطبيق: ' + e.message);
    setTimeout(() => location.reload(), 6000);
  }
}

/* ===== تفاصيل الموظف: الضغط على الكارت في شاشة العرض يفتح كل حاجة عنه ===== */
function cairoSec(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function weekdayOfDay(day) {
  const [y, m, d] = day.split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}
function dayStatusOf(s, rec, day) {
  if (rec && rec.in) {
    const late = !!(s.workStart && cairoTime(rec.in.at) > s.workStart);
    if (rec.out) return { cls: 'out', label: late ? 'انصرف · متأخر' : 'انصرف' };
    return { cls: 'in', label: late ? 'حاضر · متأخر' : 'حاضر' };
  }
  if (weekdayOfDay(day) === 'الجمعة') return { cls: 'off', label: 'إجازة' };
  return { cls: 'absent', label: 'غائب' };
}
function monthDaysOf(s) {
  const monthStart = MONTH + '-01';
  let from = monthStart;
  if (s.createdAt) {
    const c = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(s.createdAt));
    if (c > from) from = c;
  }
  const byDay = {};
  (S.monthRecords || []).forEach((r) => { if (r.staffId === s.id) byDay[r.day] = r; });
  const out = [];
  let t = new Date(from + 'T00:00:00Z').getTime();
  const last = new Date(S.today + 'T00:00:00Z').getTime();
  while (t <= last) {
    const ds = new Date(t).toISOString().slice(0, 10);
    out.push({ day: ds, rec: byDay[ds] || null });
    t += 86400000;
  }
  return out;
}
function openEmpDetail(id) {
  if (!S) return;
  const s = (S.staff || []).find((x) => x.id === id);
  if (!s) return;
  const rec = (S.dayRecords || []).find((r) => r.staffId === id) || null;
  const days = monthDaysOf(s);
  const attended = days.filter((d) => d.rec && d.rec.in);
  const lateDays = attended.filter((d) => s.workStart && cairoTime(d.rec.in.at) > s.workStart).length;
  const totalMin = (S.monthRecords || []).filter((r) => r.staffId === id)
    .reduce((sum, r) => sum + hoursMinutes(r.in && r.in.at, r.out && r.out.at), 0);
  const st = dayStatusOf(s, rec, S.day);
  const mark = rec ? (rec.in || rec.out) : null;
  const dist = (rec && typeof rec.dist === 'number' && rec.dist >= 0) ? Math.round(rec.dist) + ' م' : '';
  const shift = (s.workStart && s.workEnd) ? s.workStart + ' – ' + s.workEnd : 'غير محدد';
  const row = (label, val) => '<div class="dt-row"><span class="dt-l">' + label + '</span><span class="dt-v">' + val + '</span></div>';
  const dash = '<span class="muted-cell">—</span>';
  const loc = mark
    ? '<span class="dt-loc"><bdi class="dt-coord">' + mark.lat.toFixed(5) + ', ' + mark.lon.toFixed(5) + '</bdi>' +
      '<br>' + (rec.outside ? '<span class="tag out">خارج النطاق</span>' : '<span class="tag inside">داخل النطاق</span>') +
      (dist ? ' · يبعد ' + dist : '') +
      ' <a class="map" href="https://www.google.com/maps?q=' + mark.lat + ',' + mark.lon + '" target="_blank" rel="noopener">افتح الخريطة</a></span>'
    : dash;
  const html = ''
    + '<div class="dt-head" style="--sc:' + staffColorOf(s) + '">'
    +   '<span class="dt-ava">' + esc(staffInitial(s.name)) + '</span>'
    +   '<div><b class="dt-name">' + esc(s.name) + '</b>'
    +     '<span class="dt-sub">' + esc(s.username || '') + ' · ' + esc(shift) + '</span></div>'
    +   '<span class="dt-badge ' + st.cls + '">' + st.label + '</span>'
    + '</div>'
    + '<div class="dt-card"><h3>يوم ' + esc(fmtDay(S.day)) + '</h3>'
    +   row('الحضور', (rec && rec.in) ? '<b class="dt-time">' + cairoSec(rec.in.at) + '</b>' : '<span class="muted-cell">لم يسجّل حضور</span>')
    +   row('الانصراف', (rec && rec.out) ? '<b class="dt-time">' + cairoSec(rec.out.at) + '</b>'
          : ((rec && rec.in) ? '<span class="muted-cell">لسه ما سجّلش انصراف</span>' : dash))
    +   row('ساعات العمل', (rec && rec.in && rec.out) ? '<b>' + hoursText(rec.in.at, rec.out.at) + '</b>' : dash)
    +   row('المكان', loc)
    + '</div>'
    + '<div class="dt-card"><h3>ملخّص الشهر</h3><div class="dt-stats">'
    +   '<div><b>' + attended.length + '</b><span>أيام حضور</span></div>'
    +   '<div><b>' + lateDays + '</b><span>أيام تأخير</span></div>'
    +   '<div><b>' + (totalMin ? Math.floor(totalMin / 60) + ' س ' + pad(totalMin % 60) + ' د' : '—') + '</b><span>إجمالي الساعات</span></div>'
    + '</div></div>'
    + '<div class="dt-card"><h3>سجل الشهر</h3><div class="dt-days">'
    +   days.map((d) => {
          const ds = dayStatusOf(s, d.rec, d.day);
          const t1 = (d.rec && d.rec.in) ? cairoTime(d.rec.in.at) : '';
          const t2 = (d.rec && d.rec.out) ? cairoTime(d.rec.out.at) : '';
          const times = t1 ? (t1 + (t2 ? ' · ' + t2 : '')) : '—';
          return '<div class="dt-day ' + ds.cls + '"><span class="dt-d">' + esc(shortDay(d.day)) + '</span>'
            + '<span class="dt-t">' + times + '</span><span class="dt-s">' + ds.label + '</span></div>';
        }).join('')
    + '</div></div>';
  $('empDetailBody').innerHTML = html;
  $('empDetailOv').hidden = false;
  document.body.style.overflow = 'hidden';
}
function closeEmpDetail() {
  const ov = $('empDetailOv');
  if (ov) ov.hidden = true;
  document.body.style.overflow = '';
}
document.addEventListener('click', function (e) {
  const t = e.target;
  if (!t || !t.closest) return;
  const card = t.closest('#cinCards .cin-card');
  if (card && card.dataset.sid) { openEmpDetail(card.dataset.sid); return; }
  if (t.id === 'empDetailClose' || t.id === 'empDetailOv') closeEmpDetail();
});
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape') closeEmpDetail();
  if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.classList && e.target.classList.contains('cin-card')) {
    e.preventDefault();
    if (e.target.dataset.sid) openEmpDetail(e.target.dataset.sid);
  }
});

/* ===== تأكيد قبل ما الحضور/الانصراف يتسجل فعليًا ===== */
let pcPending = null;
function askPunch(kind, btn) {
  if (!S || !S.isEmployee) return;
  pcPending = { kind, btn };
  const isIn = kind === 'in';
  $('pcTitle').textContent = isIn ? 'تأكيد تسجيل الحضور؟' : 'تأكيد تسجيل الانصراف؟';
  $('pcSub').textContent = isIn
    ? 'هيتسجل حضورك بالوقت والمكان اللي انت فيه دلوقتي.'
    : 'هيتسجل انصرافك بالوقت والمكان اللي انت فيه دلوقتي.';
  const ico = $('pcIco');
  ico.textContent = isIn ? '✓' : '↩';
  ico.className = 'pc-ico ' + (isIn ? 'in' : 'out');
  $('punchConfirm').hidden = false;
  document.body.style.overflow = 'hidden';
}
function closePunchAsk() {
  $('punchConfirm').hidden = true;
  document.body.style.overflow = '';
  pcPending = null;
}
function bindPunchConfirm() {
  const ov = $('punchConfirm');
  if (!ov || ov.dataset.bound === '1') return;
  ov.dataset.bound = '1';
  $('pcYes').addEventListener('click', async () => {
    const p = pcPending;
    closePunchAsk();
    if (p && p.btn) await mark(p.kind, p.btn);
  });
  $('pcNo').addEventListener('click', closePunchAsk);
  ov.addEventListener('click', (e) => { if (e.target === ov) closePunchAsk(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !ov.hidden) closePunchAsk(); });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindPunchConfirm);
else bindPunchConfirm();
