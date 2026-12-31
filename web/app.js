'use strict';

/* مدار — الحضور والانصراف
   شاشة واحدة للموظف (يدخل ويضغط حضور أو انصراف) وشاشة للمدير (اليوم،
   الشهر، الموظفون، موقع الشركة). كل حاجة الصفحة بترسمها بتيجي من /api/state. */

const MONTHS = ['يناير','فبراير','مارس','أبريل','مايو','يونيو','يوليو','أغسطس','سبتمبر','أكتوبر','نوفمبر','ديسمبر'];
const WEEKDAYS = ['الأحد','الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت'];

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

async function api(method, url, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctrl.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('السيرفر ما ردّش في وقت معقول، وما اتأكدناوش إن التسجيل تم');
    throw new Error('مفيش اتصال بالإنترنت، ما اتسجلش حاجة. جرّب تاني');
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `حصلت مشكلة (${res.status})، ما اتسجلش حاجة`);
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
  const data = await api('GET', '/api/state' + (p.toString() ? '?' + p.toString() : ''));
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
  $('btnBack').hidden = !admin;
  $('barSub').textContent = admin ? 'لوحة المدير: الحضور والغياب والمكان' : 'سجّل حضورك وانصرافك من موبايلك';
  if (admin) renderAdmin();
  window.scrollTo({ top: 0 });
}

/* ------------------------------ the employee screen ------------------------------ */
/* الموظف بيدخل باسم الدخول وكلمة المرور اللي المدير اداهم له، والجلسة بتفضل
   مفتوحة على موبايله. بعد كده شاشتين بس: حضور وانصراف. */
function renderEmployee() {
  const signedIn = !!(S && S.isEmployee);
  $('empLoginCard').hidden = signedIn;
  $('empPunchCard').hidden = !signedIn;
  if (!signedIn) return;

  $('empHello').textContent = `أهلاً ${(S.me && S.me.name) || ''}`;
  const rec = S.myToday || null;
  const st = $('myState');
  if (rec && rec.in && rec.out) {
    st.className = 'mystate ok';
    st.textContent = `حضور ${cairoTime(rec.in.at)} · انصراف ${cairoTime(rec.out.at)} — خلصت النهارده`;
  } else if (rec && rec.in) {
    st.className = 'mystate ok';
    st.textContent = `حضرت النهارده ${cairoTime(rec.in.at)}${rec.outside ? ' (خارج نطاق الشركة)' : ''}`;
  } else if (rec && rec.out) {
    st.className = 'mystate warn';
    st.textContent = `سجلت انصراف ${cairoTime(rec.out.at)} بس من غير حضور`;
  } else {
    st.className = 'mystate';
    st.textContent = 'اضغط حضور لما توصل، وانصراف لما تمشي';
  }
}

/* ------------------------------ location ------------------------------ */
/* الموقع بيتقرا مرة واحدة لحظة الضغط بس — مش تتبع مستمر، عشان البطارية
   والخصوصية. لو الإذن مرفوض بنقول للموظف يعمله إزاي. */
function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('المتصفح ده مش بيدعم تحديد الموقع. افتح اللينك من موبايلك بـ Chrome.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve(pos.coords),
      (e) => {
        if (e && e.code === 1) {
          reject(new Error('التطبيق محتاج إذن الموقع عشان يسجل حضورك. من علامة القفل جنب اللينك فوق → الموقع (Location) → سماح، وبعدين اضغط تاني.'));
        } else if (e && e.code === 2) {
          reject(new Error('مش قادرين نحدد مكانك دلوقتي. اتأكد إن اللوكيشن مفتوح في الموبايل وجرّب تاني.'));
        } else {
          reject(new Error('تحديد الموقع خد وقت طويل. جرّب تاني وأنت في مكان مفتوح.'));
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
  $('myState').textContent = 'بنجيب مكانك…';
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
      opError('جلستك انتهت، ادخل تاني باسمك وكلمة المرور');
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
  if (!username || !password) return err('اكتب اسم الدخول وكلمة المرور');
  const btn = $('btnEmpLogin');
  btn.disabled = true;
  try {
    const res = await api('POST', '/api/emp/login', { username, password });
    $('ePass').value = '';
    await load(true);
    if (res && res.manager) {
      showScreen('admin');
      toast('أهلاً يا هندسة — دي لوحة المدير');
      return;
    }
    toast('أهلاً بيك');
  } catch (e) {
    err(e.message);
  } finally {
    btn.disabled = false;
  }
}

async function empLogout() {
  try { await api('POST', '/api/emp/logout'); } catch (e) {}
  await load(true).catch(() => {});
  toast('خرجت من حسابك');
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
    list.innerHTML = '<p class="latest-empty">مفيش تسجيلات في اليوم ده لسه.</p>';
    return;
  }
  list.innerHTML = rows.slice(0, 12).map((r) => `<div class="who">
      <span class="ava">${esc(String(r.name).trim().charAt(0))}</span>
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
    $('dayBody').innerHTML = `<tr><td colspan="5" class="muted-cell">مفيش موظفين في القايمة. ضيفهم من قسم «الموظفون» أو خليهم يسجلوا أسماءهم.</td></tr>`;
    return;
  }
  $('dayBody').innerHTML = staff.map((s) => {
    const r = byId[s.id];
    const inT = r && r.in ? cairoTime(r.in.at) : '';
    const outT = r && r.out ? cairoTime(r.out.at) : '';
    const hours = r ? hoursText(r.in && r.in.at, r.out && r.out.at) : '';
    const dist = r && typeof r.dist === 'number' && r.dist >= 0 ? `${Math.round(r.dist)} م` : '';
    const shift = s.workStart && s.workEnd ? `${s.workStart} – ${s.workEnd}` : '';
    const late = r && r.in && s.workStart && cairoTime(r.in.at) > s.workStart;
    const sub = [shift, late ? 'متأخر' : '', hours, dist].filter(Boolean).join(' · ');
    const lateTag = late ? ' <span class="off">متأخر</span>' : '';
    return `<tr>
      <td data-label="الموظف"><b class="nm">${esc(s.name)}</b>${s.active ? '' : ' <span class="off">(موقوف)</span>'}${lateTag}${sub ? `<span class="sub">${sub}</span>` : ''}</td>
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
    : `<tr><td colspan="8" class="muted-cell">مفيش موظفين في القايمة.</td></tr>`;

  const recs = (S.monthRecords || []).slice().sort((a, b) => (a.day === b.day ? String(a.staff).localeCompare(String(b.staff), 'ar') : (a.day < b.day ? -1 : 1)));
  $('monthDetailBody').innerHTML = recs.length
    ? recs.map((r) => {
        const hours = hoursText(r.in && r.in.at, r.out && r.out.at);
        return `<tr>
        <td data-label="التاريخ"><b class="nm">${dayShort(r.day)}</b><span class="sub">${weekdayOf(r.day)}</span></td>
        <td data-label="الموظف">${esc(r.staff)}${hours ? `<span class="sub">${hours}</span>` : ''}</td>
        <td class="num" data-label="حضور">${r.in ? cairoTime(r.in.at) : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="انصراف">${r.out ? cairoTime(r.out.at) : '<span class="muted-cell">—</span>'}</td>
        <td data-label="المكان">${placeCell(r)}</td>
      </tr>`;
      }).join('')
    : `<tr><td colspan="5" class="muted-cell">مفيش تسجيلات في الشهر ده.</td></tr>`;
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
  $('payrollRange').textContent = started ? `من ${p.from} لـ ${p.to}` : 'الحساب لسه ما بدأش في الشهر ده';
  const rows = (p.rows || []);
  $('payrollBody').innerHTML = rows.length
    ? rows.map((r) => `<tr>
        <td data-label="الموظف"><b class="nm">${esc(r.name)}</b><span class="sub">${esc(r.username || '')}</span></td>
        <td class="num" data-label="المواعيد">${esc(r.workStart)} – ${esc(r.workEnd)}</td>
        <td class="num" data-label="أيام العمل">${started ? r.workDays : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="حضور">${started ? r.present : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="غياب">${started ? r.absent : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="خصم">${started ? money(r.fee) : '<span class="muted-cell">—</span>'}</td>
        <td class="num" data-label="الصافي"><b>${started ? money(r.net) : money(r.salary)}</b></td>
        <td class="acts"><button class="btn link" data-stmt="${esc(r.staffId)}" type="button">كشف الشهر</button></td>
      </tr>`).join('')
    : `<tr><td colspan="8" class="muted-cell">مفيش موظفين على القايمة.</td></tr>`;
  if ($('payrollNote')) {
    $('payrollNote').textContent = started
      ? `الجمعة إجازة مدفوعة (مش غياب). الغياب بيتخصم عنه ${p.feePerDay} جنيه، والراتب ${p.salary} جنيه في الشهر. الحساب من ${p.from} لـ ${p.to}.`
      : `الحساب بيبدأ من ${p.from || '2027-01-01'}، فالشهر ده لسه من غير أرقام. الجمعة إجازة مدفوعة، والغياب بيتخصم عنه ${p.feePerDay || 100} جنيه.`;
  }
}

function renderStaffAdmin() {
  const staff = S.staff || [];
  $('staffBody').innerHTML = staff.length
    ? staff.map((s) => `<tr>
        <td>${esc(s.name)}</td>
        <td class="num">${s.username ? esc(s.username) : '<span class="muted-cell">—</span>'}</td>
        <td class="num">${s.phone ? esc(s.phone) : '<span class="muted-cell">—</span>'}</td>
        <td>${s.active ? '<span class="on">شغال</span>' : '<span class="off">موقوف</span>'}</td>
        <td class="acts"><button class="btn link" data-edit="${esc(s.id)}" type="button">تعديل</button>
            <button class="btn link" data-pass="${esc(s.id)}" type="button">كلمة مرور</button>
            <button class="btn link danger" data-staffdel="${esc(s.id)}" type="button">حذف</button></td>
      </tr>`).join('')
    : `<tr><td colspan="5" class="muted-cell">مفيش موظفين لسه. اضغط «+ موظف جديد».</td></tr>`;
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
    $('settingsState').textContent = 'موقع الشركة مش متحدد — كل التسجيلات بتتحفظ من غير علامة «خارج النطاق».';
    $('settingsState').className = 'hint warn';
    if (!$('wRadius').value) $('wRadius').value = '150';
  }
}

function renderAccount() {
  const me = S.me || {};
  $('mName').value = me.name || '';
  $('mEmail').value = me.email || '';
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
    head.innerHTML = `<b>رواتب شهر ${MONTHS[Number(MONTH.slice(5, 7)) - 1]} ${MONTH.slice(0, 4)}</b><span>مدار — طُبع ${fmtDay(S.today)} الساعة ${now}</span>`;
  } else if (kind === 'month') {
    head.innerHTML = `<b>تقرير حضور شهر ${MONTHS[Number(MONTH.slice(5, 7)) - 1]} ${MONTH.slice(0, 4)}</b><span>مدار — طُبع ${fmtDay(S.today)} الساعة ${now}</span>`;
  } else {
    head.innerHTML = `<b>تقرير حضور يوم ${fmtDay(S.day)}</b><span>مدار — طُبع ${fmtDay(S.today)} الساعة ${now}</span>`;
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
  if (body.name.length < 3) return err('اكتب الاسم الكامل');
  if (body.username.length < 3) return err('اكتب اسم دخول ٣ حروف على الأقل');
  if (!editingStaff) {
    body.password = $('sPassE').value;
    if (body.password.length < 6) return err('كلمة المرور ٦ حروف أو أرقام على الأقل');
  }
  try {
    if (editingStaff) {
      body.active = $('sActive').checked;
      await api('PUT', `/api/staff/${editingStaff}`, body);
      toast('تم حفظ التعديل');
    } else {
      await api('POST', '/api/staff', body);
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
      toast('انسخه من فوق بإيدك');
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
    await api('POST', '/api/login', { email: $('lEmail').value.trim(), password: $('lPass').value });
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
    await api('POST', '/api/setup', {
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
    if (!installEvent) { toast('من قائمة كروم (⋮) اختار «إضافة إلى الشاشة الرئيسية»'); return; }
    installEvent.prompt();
    try { await installEvent.userChoice; } catch (e) {}
    installEvent = null;
    card.hidden = true;
  });
}

/* ------------------------------ wiring ------------------------------ */
document.addEventListener('DOMContentLoaded', () => {
  cinemaInit();
  $('btnIn').addEventListener('click', (e) => mark('in', e.currentTarget));
  $('btnOut').addEventListener('click', (e) => mark('out', e.currentTarget));

  $('btnAdmin').addEventListener('click', () => {
    if (S && S.isManager) showScreen('admin');
    else if (S && S.needsSetup) openSetup();
    else openLogin();
  });
  $('btnBack').addEventListener('click', () => showScreen('checkin'));

  if ($('office3dToggle')) $('office3dToggle').addEventListener('click', () => {
    if (O3 || o3busy) { try { localStorage.setItem('madar_office_3d', '0'); } catch (e) {} o3forced2d = true; office3dStop(); officeUse2d('off'); }
    else { try { localStorage.setItem('madar_office_3d', '1'); } catch (e) {} o3forced2d = false; office3dOpen(); }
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
        toast('اتنسخ التقرير، تقدر تلصقه في واتساب');
      } else {
        window.prompt('انسخ التقرير:', text);
      }
    } catch (er) {
      opError('مش قادر أجهّز التقرير: ' + er.message);
    } finally {
      btn.disabled = false;
    }
  });
  $('btnMonthPrint').addEventListener('click', () => printReport('month'));

  $('dayBody').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-del]');
    if (!b) return;
    if (!confirm('حذف تسجيل اليوم ده؟')) return;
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
      if (!confirm(`كلمة مرور جديدة لـ «${st.name}»؟ كلمة المرور القديمة هتبقى مش صالحة.`)) return;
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
    if (!confirm(`حذف «${s.name}» وكل تسجيلات حضوره؟ مش هينفع نرجّعها.`)) return;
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

  $('btnUseHere').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const c = await getPosition();
      $('wLat').value = c.latitude.toFixed(6);
      $('wLon').value = c.longitude.toFixed(6);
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
      $('settingsError').textContent = 'اكتب خط العرض وخط الطول، أو اضغط «خد موقعي الحالي»';
      $('settingsError').hidden = false;
      return;
    }
    btn.disabled = true;
    try {
      await api('PUT', '/api/settings', { lat, lon, radius, reportAt });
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
      $('settingsError').textContent = 'اكتب الوقت بالشكل 21:00';
      $('settingsError').hidden = false;
      return;
    }
    btn.disabled = true;
    try {
      await api('PUT', '/api/settings', { reportAt: v });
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
    if (!confirm('مسح موقع الشركة؟ بعد كده مفيش تسجيل هيتعلّم «خارج النطاق».')) return;
    try {
      await api('PUT', '/api/settings', { clear: true });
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
      await api('PUT', '/api/manager', {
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
    try { await api('POST', '/api/logout'); } catch (e) {}
    await load(true).catch(() => {});
    showScreen('checkin');
    toast('خرجت من حساب المدير');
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
    else { note.hidden = false; note.textContent = 'النسخة الخفيفة شغالة على الجهاز ده'; }
  }
  if (btn) btn.textContent = 'شغّل النسخة 3D';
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
    if (note) { note.hidden = false; note.textContent = 'النسخة 3D جاهزة في ' + (window.__madar3dMs / 1000).toFixed(1) + ' ثانية'; }
    const btn = document.getElementById('office3dToggle');
    if (btn) btn.textContent = 'النسخة الخفيفة 2D';
  } catch (e) { officeUse2d('build'); }
}

function office3dEnsure() {
  if (O3) { office3dSync(); return; }
  if (o3busy || o3forced2d) return;
  if (!officePref3d()) { officeUse2d('off'); return; }
  office3dOpen();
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
  const halfH = 2.98;
  const cam = new T.OrthographicCamera(-halfH * aspect, halfH * aspect, halfH, -halfH, 0.1, 100);
  cam.position.set(6.2, 6.8, 6.2);
  cam.lookAt(0, 0.15, 0);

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
         items: [], staffKey: '', raf: 0, t0: performance.now(), frame: 0 };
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
  const plate = new T.Mesh(new T.BoxGeometry(0.5, 0.025, 0.07), gold);
  plate.position.set(0, 0.79, 0.34); g.add(plate);
  const mon = new T.Mesh(new T.BoxGeometry(0.46, 0.31, 0.05), office3dMat(T, 0x2b3459, 0.45, 0.1));
  mon.position.set(0, 0.95, -0.2); mon.rotation.x = -0.1; mon.castShadow = true; g.add(mon);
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

function office3dPerson(T, color, girl) {
  const g = new T.Group();
  const bodyMat = office3dMat(T, color, 0.65, 0.03);
  const skinMat = office3dMat(T, 0xf0cba8, 0.85, 0);
  const hairMat = office3dMat(T, girl ? 0x2a1a12 : 0x262c44, 0.9, 0);
  const torso = new T.Mesh(new T.CylinderGeometry(0.15, 0.2, 0.44, 14), bodyMat);
  torso.position.y = 0.9; torso.castShadow = true; g.add(torso);
  if (girl) {
    const skirt = new T.Mesh(new T.ConeGeometry(0.26, 0.3, 16), bodyMat);
    skirt.position.y = 0.64; skirt.castShadow = true; g.add(skirt);
  }
  const head = new T.Mesh(new T.SphereGeometry(0.155, 18, 14), skinMat);
  head.position.y = 1.19; head.castShadow = true; g.add(head);
  const hair = new T.Mesh(new T.SphereGeometry(0.166, 18, 14, 0, Math.PI * 2, 0, Math.PI * 0.6), hairMat);
  hair.position.y = 1.2; hair.rotation.x = -0.12; g.add(hair);
  let pony = null;
  if (girl) {
    const cap = new T.Mesh(new T.CylinderGeometry(0.05, 0.03, 0.34, 10), hairMat);
    cap.position.set(0, 1.02, -0.16); cap.rotation.x = 0.22; g.add(cap);
    const bob = new T.Mesh(new T.SphereGeometry(0.07, 12, 10), hairMat);
    bob.position.set(0, 0.85, -0.2); g.add(bob);
    pony = cap;
  }
  const eyeMat = office3dMat(T, 0x1b2033, 0.4, 0);
  [[-0.055, 1.205, 0.14], [0.055, 1.205, 0.14]].forEach((p) => {
    const eye = new T.Mesh(new T.SphereGeometry(0.021, 8, 8), eyeMat);
    eye.position.set(p[0], p[1], p[2]); g.add(eye);
  });
  if (girl) {
    const bowL = new T.Mesh(new T.SphereGeometry(0.05, 10, 8), office3dMat(T, 0xe05d8a, 0.5, 0));
    bowL.position.set(-0.12, 1.3, 0.02); g.add(bowL);
    const bowR = bowL.clone(); bowR.position.x = 0.12; g.add(bowR);
  }
  const armGeo = new T.CylinderGeometry(0.045, 0.04, 0.32, 10);
  const armL = new T.Mesh(armGeo, skinMat);
  armL.position.set(-0.2, 0.9, 0.04); armL.rotation.z = 0.45; armL.rotation.x = -0.95; g.add(armL);
  const armR = new T.Mesh(armGeo, skinMat);
  armR.position.set(0.2, 0.9, 0.04); armR.rotation.z = -0.45; armR.rotation.x = -0.95; g.add(armR);
  g.userData.arms = [armL, armR];
  g.userData.pony = pony;
  g.userData.girl = !!girl;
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
    chair.position.set(x, 0, z - 0.78);
    O3.root.add(chair);
    const girl = i === 0;
    const person = office3dPerson(T, O3_COLORS[i % O3_COLORS.length], girl);
    person.position.set(x, -0.05, z - 0.26);
    person.rotation.y = 0;
    person.scale.setScalar(1.12);
    O3.root.add(person);
    const mark = new T.Mesh(new T.TorusGeometry(0.16, 0.028, 8, 22), office3dMat(T, 0xd64545, 0.5, 0.1));
    mark.rotation.x = -Math.PI / 2;
    mark.position.set(x, 0.81, z);
    O3.root.add(mark);
    O3.items.push({ id: s.id, desk: desk, chair: chair, person: person, mark: mark, baseZ: z - 0.78, status: '' });
  });
  O3.staffKey = staff.map((s) => s.id).join(',');
}

function office3dSync() {
  if (!O3 || !S) return;
  const staff = officeStaff();
  const key = staff.map((s) => s.id).join(',');
  if (key !== O3.staffKey) office3dLayout();
  const byId = officeRecords();
  const friday = weekdayOf(S.today) === 'الجمعة';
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
    if (!it.person || !it.person.visible) return;
    const p = it.person;
    p.position.y = Math.sin(t * 1.7 + i) * 0.012;
    p.rotation.y = Math.sin(t * 0.7 + i) * 0.06;
    const arms = p.userData.arms || [];
    if (it.status === 'in' && arms.length === 2) {
      const k = Math.sin(t * 9 + i * 1.7) * 0.1;
      arms[0].rotation.x = -0.95 + k;
      arms[1].rotation.x = -0.95 - k;
    }
    if (p.userData.girl) {
      p.rotation.z = Math.sin(t * 0.9 + i) * 0.02;
      if (p.userData.pony) p.userData.pony.rotation.z = Math.sin(t * 1.5 + i) * 0.14;
    }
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
  const halfH = 2.98;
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
  return { cls: 'absent', st: 'غايب', t: '' };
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
  const friday = weekdayOf(S.today) === 'الجمعة';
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
  }).join('') || '<p class="hint">مفيش موظفين فعّالين على المكتب.</p>';
  const now = document.getElementById('officeNow');
  if (now) now.textContent = String(typeof S.presentCount === 'number' ? S.presentCount : present);
  const tot = document.getElementById('officeTotal');
  if (tot) tot.textContent = String(staff.length);
  const d = document.getElementById('officeDate');
  if (d) d.textContent = fmtDay(S.today) + (friday ? ' · إجازة أسبوعية' : '');
  office3dSync();
}

function cinemaCards() {
  const box = document.getElementById('cinCards');
  if (!box || !S) return;
  const staff = (S.staff || []).filter((s) => s.active);
  const byId = {};
  (S.dayRecords || []).forEach((r) => { byId[r.staffId] = r; });
  const friday = weekdayOf(S.today) === 'الجمعة';
  box.innerHTML = staff.map((s, i) => {
    const r = byId[s.id];
    let cls = 'absent', st = 'غايب', t = '';
    if (r && r.in) {
      if (r.out) { cls = 'out'; st = 'انصرف'; t = cairoTime(r.out.at); }
      else { cls = 'in'; st = 'حاضر'; t = cairoTime(r.in.at); }
    } else if (friday) { cls = 'off'; st = 'إجازة'; }
    const initial = (s.name || '?').trim().charAt(0);
    const shift = s.workStart && s.workEnd ? `${s.workStart} – ${s.workEnd}` : '';
    return `<div class="cin-card ${cls}" style="animation-delay:${0.25 + i * 0.09}s">
      <div class="av">${esc(initial)}</div>
      <div class="nm">${esc(s.name)}</div>
      <div class="sh">${esc(shift)}</div>
      <div class="st">${st}${t ? ' · ' + t : ''}</div>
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
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    }
  } catch (e) {
    if (bt) bt.remove();
    opError('مش قادرين نفتح التطبيق: ' + e.message);
    setTimeout(() => location.reload(), 6000);
  }
}
