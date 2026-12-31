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
  if (AVIEW === 'office') renderOffice();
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

function renderOffice() {
  const box = document.getElementById('officePlan');
  if (!box || !S) return;
  const staff = (S.staff || []).filter((s) => s.active);
  const byId = {};
  (S.dayRecords || []).forEach((r) => { byId[r.staffId] = r; });
  const friday = weekdayOf(S.today) === 'الجمعة';
  let present = 0;
  box.innerHTML = staff.map((s, i) => {
    const r = byId[s.id];
    let cls = 'absent', st = 'غايب', t = '';
    if (r && r.in) {
      if (r.out) { cls = 'out'; st = 'انصرف'; t = cairoTime(r.out.at); }
      else { cls = 'in'; st = 'حاضر'; t = cairoTime(r.in.at); present++; }
    } else if (friday) { cls = 'off'; st = 'إجازة'; }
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
