'use strict';

/* مدار — الحضور والانصراف
   شاشة واحدة للموظف (اختار اسمك واضغط حاضر أو انصراف) وشاشة للمدير (اليوم،
   الشهر، الموظفون، موقع الشركة). كل حاجة الصفحة بترسمها بتيجي من /api/state. */

const MONTHS = ['يناير','فبراير','مارس','أبريل','مايو','يونيو','يوليو','أغسطس','سبتمبر','أكتوبر','نوفمبر','ديسمبر'];
const WEEKDAYS = ['الأحد','الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت'];

const $ = (id) => document.getElementById(id);

let S = null;              // آخر حالة جاية من السيرفر
let DAY = '';              // اليوم المختار
let MONTH = '';            // الشهر المختار
let AVIEW = 'today';       // today | month | staff | place | account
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
  if (r.outside) return '<span class="tag out">خارج النطاق</span>';
  return '<span class="tag inside">داخل النطاق</span>';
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
/* LAST بيتذكر آخر تسجيل من نفس المتصفح، عشان الشخص يشوف وقته على طول بعد
   الضغط. مفيش أي بيانات عن حد تاني بتتنزل على الشاشة المفتوحة. */
const LAST = {};

/* الكود الشخصي بيتحفظ على الموبايل بعد أول تسجيل ناجح، فالموظف بيكتبه مرة
   واحدة بس. السيرفر بيشوفه ويتحقق منه في كل تسجيل. */
function savedCode(id) { return localStorage.getItem('madar.code.' + id) || ''; }
function saveCode(id, code) { if (code) localStorage.setItem('madar.code.' + id, code); }

function renderCheckin() {
  const sel = $('who');
  const people = S.people || [];
  const remembered = sel.value || localStorage.getItem('madar.staff') || '';
  sel.innerHTML = people.length
    ? people.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')
    : `<option value="">لا يوجد موظفون في القائمة</option>`;
  if (remembered && people.some((p) => p.id === remembered)) sel.value = remembered;
  else if (people.length) sel.value = people[0].id;

  $('codeWrap').hidden = !people.length;
  if (people.length) {
    const known = savedCode(sel.value);
    $('codeInput').value = known;
    $('codeHint').textContent = known
      ? 'الكود محفوظ على الموبايل ده. لو غيّرته من المدير، اكتب الجديد هنا.'
      : 'اكتب الكود اللي المدير اداه لك. بيتطلب أول مرة على كل موبايل.';
  }
  const st = $('myState');
  const last = LAST[sel.value];
  if (!people.length) {
    st.className = 'mystate warn';
    st.textContent = 'القايمة فاضية. سجّل اسمك من تحت الأول.';
  } else if (last) {
    st.className = 'mystate ' + (last.cls || '');
    st.textContent = last.text;
  } else {
    st.className = 'mystate';
    st.textContent = 'اضغط حاضر لما توصل، وانصراف لما تمشي';
  }
  $('joinCard').hidden = false;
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
  if (!S) return;
  const id = $('who').value;
  if (!id) { opError('اختار اسمك الأول، ولو مش في القائمة راجع المدير'); return; }
  const code = $('codeInput').value.trim();
  if (!code) { opError('اكتب الكود الشخصي اللي المدير اداه لك'); $('codeInput').focus(); return; }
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
    const body = { lat: coords.latitude, lon: coords.longitude, acc: coords.accuracy || 0, code };
    const saved = await api('POST', `/api/mark/${id}/${kind}`, body);
    saveCode(id, code);
    const parts = [];
    if (saved && saved.in) parts.push(`حضور ${cairoTime(saved.in.at)}`);
    if (saved && saved.out) parts.push(`انصراف ${cairoTime(saved.out.at)}`);
    LAST[id] = {
      cls: saved && saved.outside ? 'warn' : 'ok',
      text: (kind === 'in' ? 'تم تسجيل حضورك' : 'تم تسجيل انصرافك') +
        (parts.length ? ` — ${parts.join(' · ')}` : '') +
        (saved && saved.outside ? ' — أنت خارج نطاق الشركة' : ''),
    };
    await load(true);
    toast(saved && saved.outside ? 'تم التسجيل، بس أنت خارج نطاق الشركة' : (kind === 'in' ? 'تم تسجيل حضورك' : 'تم تسجيل انصرافك'));
  } catch (e) {
    if (e.status === 409) {
      LAST[id] = { cls: 'warn', text: e.message };
      await load(true).catch(() => {});
    } else {
      $('myState').className = 'mystate warn';
      $('myState').textContent = 'ما اتسجلش حاجة';
      opError(e.message);
    }
  } finally {
    btn.dataset.busy = '';
    btn.disabled = false;
    other.disabled = false;
    if (LAST[id]) { $('myState').className = 'mystate ' + (LAST[id].cls || ''); $('myState').textContent = LAST[id].text; }
  }
}

/* ------------------------------ the manager screen ------------------------------ */
function staffById() {
  const map = {};
  (S.staff || []).forEach((s) => { map[s.id] = s; });
  return map;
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
    const sub = [hours, dist].filter(Boolean).join(' · ');
    return `<tr>
      <td><b class="nm">${esc(s.name)}</b>${s.active ? '' : ' <span class="off">(موقوف)</span>'}${sub ? `<span class="sub">${sub}</span>` : ''}</td>
      <td class="num">${inT || '<span class="muted-cell">—</span>'}</td>
      <td class="num">${outT || '<span class="muted-cell">—</span>'}</td>
      <td>${placeCell(r)}</td>
      <td class="acts">${r ? mapLink(r) : ''}${r ? `<button class="btn link danger" data-del="${esc(r.id)}" type="button">حذف</button>` : ''}</td>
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
  $('monthBody').innerHTML = rows.length
    ? rows.map((r) => `<tr>
        <td>${esc(r.staff.name)}${r.staff.active ? '' : ' <span class="off">(موقوف)</span>'}</td>
        <td class="num">${r.days}</td>
        <td class="num">${r.absent}</td>
        <td class="num">${r.avg || '<span class="muted-cell">—</span>'}</td>
        <td class="num">${r.total ? `${Math.floor(r.total / 60)} س ${pad(r.total % 60)} د` : '<span class="muted-cell">—</span>'}</td>
      </tr>`).join('')
    : `<tr><td colspan="5" class="muted-cell">مفيش موظفين في القايمة.</td></tr>`;

  const recs = (S.monthRecords || []).slice().sort((a, b) => (a.day === b.day ? String(a.staff).localeCompare(String(b.staff), 'ar') : (a.day < b.day ? -1 : 1)));
  $('monthDetailBody').innerHTML = recs.length
    ? recs.map((r) => {
        const hours = hoursText(r.in && r.in.at, r.out && r.out.at);
        return `<tr>
        <td><b class="nm">${dayShort(r.day)}</b><span class="sub">${weekdayOf(r.day)}</span></td>
        <td>${esc(r.staff)}${hours ? `<span class="sub">${hours}</span>` : ''}</td>
        <td class="num">${r.in ? cairoTime(r.in.at) : '<span class="muted-cell">—</span>'}</td>
        <td class="num">${r.out ? cairoTime(r.out.at) : '<span class="muted-cell">—</span>'}</td>
        <td>${placeCell(r)}</td>
      </tr>`;
      }).join('')
    : `<tr><td colspan="5" class="muted-cell">مفيش تسجيلات في الشهر ده.</td></tr>`;
}

function renderStaffAdmin() {
  const staff = S.staff || [];
  $('staffBody').innerHTML = staff.length
    ? staff.map((s) => `<tr>
        <td>${esc(s.name)}</td>
        <td class="num">${s.phone ? esc(s.phone) : '<span class="muted-cell">—</span>'}</td>
        <td>${s.hasCode ? '<span class="on">متظبط</span>' : '<span class="off">مش متظبط</span>'}</td>
        <td>${s.active ? '<span class="on">على القايمة</span>' : '<span class="off">موقوف</span>'}</td>
        <td class="acts"><button class="btn link" data-edit="${esc(s.id)}" type="button">تعديل</button>
            <button class="btn link" data-code="${esc(s.id)}" type="button">كود جديد</button>
            <button class="btn link danger" data-staffdel="${esc(s.id)}" type="button">حذف</button></td>
      </tr>`).join('')
    : `<tr><td colspan="5" class="muted-cell">مفيش موظفين لسه. اضغط «+ موظف جديد».</td></tr>`;
}

function renderPlace() {
  const s = S.settings || { set: false };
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
  $('view-today').hidden = AVIEW !== 'today';
  $('view-month').hidden = AVIEW !== 'month';
  $('view-staff').hidden = AVIEW !== 'staff';
  $('view-place').hidden = AVIEW !== 'place';
  $('view-account').hidden = AVIEW !== 'account';
  if (AVIEW === 'today') renderTodayAdmin();
  if (AVIEW === 'month') renderMonthAdmin();
  if (AVIEW === 'staff') renderStaffAdmin();
  if (AVIEW === 'place') renderPlace();
  if (AVIEW === 'account') renderAccount();
}

function render() {
  if (!S) return;
  renderCheckin();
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
  if (kind === 'month') {
    head.innerHTML = `<b>تقرير حضور شهر ${MONTHS[Number(MONTH.slice(5, 7)) - 1]} ${MONTH.slice(0, 4)}</b><span>مدار — طُبع ${fmtDay(S.today)} الساعة ${now}</span>`;
  } else {
    head.innerHTML = `<b>تقرير حضور يوم ${fmtDay(S.day)}</b><span>مدار — طُبع ${fmtDay(S.today)} الساعة ${now}</span>`;
  }
  window.print();
}

/* ------------------------------ employee self-registration ------------------------------ */
function openJoin() {
  $('joinError').hidden = true;
  $('joinForm').reset();
  $('joinOverlay').hidden = false;
  setTimeout(() => $('jName').focus(), 40);
}
function closeJoin() { $('joinOverlay').hidden = true; }

async function submitJoin(e) {
  e.preventDefault();
  const err = (m) => { $('joinError').textContent = m; $('joinError').hidden = false; };
  const name = $('jName').value.trim();
  const phone = $('jPhone').value.trim();
  const code = $('jCode').value.trim();
  if (name.length < 3) return err('اكتب اسمك زي ما هو عند المدير');
  if (phone.replace(/\D/g, '').length < 7) return err('اكتب رقم موبايل صحيح');
  if (!code) return err('اكتب الكود الشخصي اللي المدير اداه لك');
  const btn = e.target.querySelector('button[type=submit]');
  if (btn) btn.disabled = true;
  try {
    const saved = await api('POST', '/api/join', { name, phone, code });
    localStorage.setItem('madar.staff', saved.id);
    saveCode(saved.id, code);
    closeJoin();
    await load(true);
    const sel = $('who');
    if (sel) sel.value = saved.id;
    renderCheckin();
    toast('تم تسجيل اسمك — اضغط حاضر');
  } catch (er) {
    err(er.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ------------------------------ staff form ------------------------------ */
function openStaff(s) {
  editingStaff = s ? s.id : null;
  $('staffTitle').textContent = s ? 'تعديل بيانات الموظف' : 'موظف جديد';
  $('sName').value = s ? s.name : '';
  $('sPhone').value = s ? s.phone || '' : '';
  $('sCode').value = '';
  $('sCodeWrap').hidden = !!s;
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
  const body = { name: $('sName').value.trim(), phone: $('sPhone').value.trim() };
  if (body.name.length < 3) return err('اكتب الاسم الكامل');
  if (body.phone.replace(/\D/g, '').length < 7) return err('اكتب رقم موبايل صحيح');
  if (!editingStaff) body.code = $('sCode').value.trim();
  try {
    if (editingStaff) {
      body.active = $('sActive').checked;
      await api('PUT', `/api/staff/${editingStaff}`, body);
      toast('تم حفظ التعديل');
    } else {
      const res = await api('POST', '/api/staff', body);
      toast('تمت إضافة الموظف');
      showCode((res.staff && res.staff.name) || body.name, res.code);
    }
    closeStaff();
    await load(true);
  } catch (er) {
    err(er.message);
  }
}

/* ------------------------------ the code the manager hands out ------------------------------ */
function showCode(name, code) {
  $('codeWho').textContent = `الموظف: ${name}`;
  $('codeValue').textContent = code || '—';
  $('codeOverlay').hidden = false;
  $('btnCopyCode').onclick = async () => {
    try {
      await navigator.clipboard.writeText(code || '');
      toast('تم نسخ الكود');
    } catch (e) {
      toast('انسخه من فوق بإيدك');
    }
  };
  $('btnPrintCode').onclick = () => {
    const slip = $('codeSlip');
    slip.innerHTML = `<b>مدار — كود الحضور</b><i>${esc(name)}</i><strong>${esc(code || '')}</strong>` +
      `<i>اكتب الكود ده في التطبيق أول مرة على موبايلك، وبعدها بيتحفظ.</i>`;
    document.body.classList.add('printing-code');
    const done = () => { document.body.classList.remove('printing-code'); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    window.print();
    setTimeout(done, 3000);
  };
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
  $('who').addEventListener('change', (e) => {
    localStorage.setItem('madar.staff', e.target.value);
    renderCheckin();
  });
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
  $('btnDayPrint').addEventListener('click', () => printReport('day'));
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
    const rc = e.target.closest('button[data-code]');
    if (rc) {
      const st = staffById()[rc.dataset.code];
      if (!st) return;
      if (!confirm(`كود جديد لـ «${st.name}»؟ الكود القديم هيبقى مش صالح.`)) return;
      try {
        const res = await api('POST', `/api/staff/${st.id}/code`, {});
        showCode(st.name, res.code);
        await load(true);
      } catch (er) {
        opError('لم يتم توليد الكود: ' + er.message);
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
    if (!isFinite(lat) || !isFinite(lon)) {
      $('settingsError').textContent = 'اكتب خط العرض وخط الطول، أو اضغط «خد موقعي الحالي»';
      $('settingsError').hidden = false;
      return;
    }
    btn.disabled = true;
    try {
      await api('PUT', '/api/settings', { lat, lon, radius });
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

  $('btnJoin').addEventListener('click', openJoin);
  $('joinClose').addEventListener('click', closeJoin);
  $('joinCancel').addEventListener('click', closeJoin);
  $('joinForm').addEventListener('submit', submitJoin);
  $('joinOverlay').addEventListener('click', (e) => { if (e.target === $('joinOverlay')) closeJoin(); });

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
    if (!$('joinOverlay').hidden) closeJoin();
    if (!$('staffOverlay').hidden) closeStaff();
    if (!$('loginOverlay').hidden) closeLogin();
    if (!$('setupOverlay').hidden) closeSetup();
  });

  initInstall();
  boot();
});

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
