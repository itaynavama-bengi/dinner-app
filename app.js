/* =========================================================
   אפליקציית ניהול ארוחה – הקוד הראשי
   ---------------------------------------------------------
   איך זה עובד, בקצרה:
   1. כל המידע על האירוע (מנות, קניות, אורחים...) נמצא בקובץ אחד: data.json
   2. הקובץ הזה שמור במאגר פרטי ב-GitHub (מעין תיקייה בענן).
   3. האפליקציה קוראת אותו כשהיא נפתחת, ושומרת אותו מחדש אחרי כל שינוי.
   4. עותק נשמר גם בטלפון עצמו, כך שאפשר לעבוד גם בלי אינטרנט.
   5. Claude קורא את אותו קובץ מ-GitHub, ולכן תמיד מעודכן.
   ========================================================= */

'use strict';

// ---------- מצב האפליקציה (המשתנים המרכזיים) ----------
let S = null;               // כל הנתונים של האירוע (התוכן של data.json)
let sha = null;             // "טביעת אצבע" של הגרסה האחרונה ב-GitHub – כדי לא לדרוס שינויים של אחרים
let pending = [];           // שינויים שעוד לא נשמרו ב-GitHub
let changeNotes = [];       // תיאור קצר של השינויים, לשמירה בהיסטוריה
let syncing = false;
let syncTimer = null;
let tab = 'home';           // המסך הנוכחי
let sub = {};               // מצב פנימי של כל מסך (למשל: סינון "רק חסר")
let syncState = 'local';    // local / ok / pending / error

const KEYS = { cfg: 'dinner.cfg', cache: 'dinner.cache', timers: 'dinner.timers', theme: 'dinner.theme', ui: 'dinner.ui' };

// קריאה וכתיבה לזיכרון של הדפדפן, בלי לקרוס אם הוא חסום
function lsGet(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* אין מה לעשות */ }
}

let cfg = lsGet(KEYS.cfg, { owner: '', repo: '', path: 'data.json', branch: 'main', token: '' });
const hasRemote = () => !!(cfg.owner && cfg.repo && cfg.token);

// =========================================================
// חלק 1: שמירה וטעינה מ-GitHub
// =========================================================

// GitHub שומר קבצים בקידוד base64. שתי הפונקציות האלה ממירות טקסט עברי הלוך וחזור.
function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function fromBase64(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function apiUrl() {
  return `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${cfg.path || 'data.json'}`;
}
function apiHeaders() {
  return { Authorization: 'Bearer ' + cfg.token, Accept: 'application/vnd.github+json' };
}

// מוריד את הגרסה העדכנית מ-GitHub
async function remoteLoad() {
  const res = await fetch(apiUrl() + '?ref=' + encodeURIComponent(cfg.branch || 'main') + '&t=' + Date.now(), { headers: apiHeaders(), cache: 'no-store' });
  if (!res.ok) throw new Error('GitHub החזיר שגיאה ' + res.status);
  const j = await res.json();
  const data = JSON.parse(fromBase64(j.content));
  upgrade(data);
  return { data, sha: j.sha };
}

// שומר את הגרסה הנוכחית ב-GitHub
async function remoteSave(message) {
  const body = {
    message: message,
    content: toBase64(JSON.stringify(S, null, 1)),
    branch: cfg.branch || 'main',
  };
  if (sha) body.sha = sha;
  const res = await fetch(apiUrl(), { method: 'PUT', headers: { ...apiHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 409 || res.status === 422) { const e = new Error('conflict'); e.conflict = true; throw e; }
  if (!res.ok) throw new Error('GitHub החזיר שגיאה ' + res.status);
  const j = await res.json();
  sha = j.content.sha;
}

// שומר עותק בטלפון עצמו
function saveCache() {
  lsSet(KEYS.cache, { state: S, sha: sha, dirty: pending.length > 0 });
}

/* כל שינוי באפליקציה עובר דרך הפונקציה הזו.
   fn = פעולה שמשנה את הנתונים. note = תיאור קצר לשמירה בהיסטוריה.
   השינוי נשמר מיד בטלפון, ואחרי שנייה וחצי נשלח ל-GitHub. */
function change(fn, note, quiet) {
  fn(S);
  pending.push(fn);
  if (note) changeNotes.push(note);
  saveCache();
  if (!quiet) render(); // quiet = בלי לבנות את המסך מחדש (כדי לא לאבד את השדה שמקלידים בו)
  scheduleSync();
}

function scheduleSync() {
  if (!hasRemote()) { setSync('local'); return; }
  setSync('pending');
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, 1500);
}

async function sync() {
  if (S && S._placeholder) { pending = []; return; } // שלד ריק – לא שולחים
  // רשת ביטחון: לעולם לא שולחים ל-GitHub קובץ בלי מנות ובלי קניות (כנראה שלד ריק)
  if (!(S.dishes || []).length && !(S.shopping || []).length) {
    pending = []; setSync('error');
    toast('לא נשמר: הנתונים במכשיר נראים ריקים. לחץ "חבר ובדוק" בהגדרות כדי לטעון מ-GitHub.');
    return;
  }
  if (!hasRemote() || syncing || pending.length === 0) return;
  syncing = true;
  const sending = pending.slice();
  const notes = changeNotes.splice(0);
  const msg = 'עדכון מהאפליקציה: ' + (notes.slice(-3).join('; ') || 'שינויים');
  try {
    try {
      await remoteSave(msg);
    } catch (e) {
      if (!e.conflict) throw e;
      // מישהו אחר (או Claude) שמר בינתיים גרסה חדשה.
      // טוענים אותה, ומפעילים עליה מחדש את השינויים שלנו – כך אף אחד לא נדרס.
      const r = await remoteLoad();
      S = r.data; sha = r.sha;
      pending.forEach(f => f(S));
      await remoteSave(msg);
      render();
    }
    pending = pending.slice(sending.length);
    saveCache();
    setSync(pending.length ? 'pending' : 'ok');
  } catch (e) {
    changeNotes.unshift(...notes);
    setSync('error');
    toast('לא הצלחתי לשמור ב-GitHub. השינוי שמור בטלפון וינסה שוב.');
    syncTimer = setTimeout(sync, 20000);
  } finally {
    syncing = false;
    if (pending.length) scheduleSync();
  }
}

// בדיקה כל דקה: האם מישהו אחר עדכן? (בת הזוג, Claude, מחשב אחר)
async function poll() {
  if (!hasRemote() || syncing || pending.length || document.hidden) return;
  const a = document.activeElement;
  if (a && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) return; // לא מפריעים באמצע הקלדה
  try {
    const r = await remoteLoad();
    if (r.sha !== sha) { S = r.data; sha = r.sha; saveCache(); render(); toast('התקבל עדכון חדש'); }
    setSync('ok');
  } catch (e) { setSync('error'); }
}

// סמלי הסנכרון: ענן עם וי = הכול שמור ב-GitHub; ענן עם חץ = שומר; ענן עם ! = שגיאה; טלפון = שמור רק במכשיר
const SYNC_ICONS = {
  ok: '<path d="M7 18h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.2 9.2 4.5 4.5 0 0 0 7 18z"/><path d="m9.5 13.6 1.9 1.9 3.4-3.8"/>',
  pending: '<path d="M7 18h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.2 9.2 4.5 4.5 0 0 0 7 18z"/><path d="M12 16v-4.5m0 0-2 2m2-2 2 2"/>',
  error: '<path d="M7 18h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.2 9.2 4.5 4.5 0 0 0 7 18z"/><path d="M12 11v2.6M12 15.6v.1"/>',
  local: '<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 17.5h2"/>',
};
function setSync(state) {
  syncState = state;
  const b = document.getElementById('syncBtn');
  b.className = 'sync ' + (state === 'ok' ? '' : state);
  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${SYNC_ICONS[state] || SYNC_ICONS.ok}</svg>`;
  b.title = { ok: 'מסונכרן עם GitHub', pending: 'שומר…', error: 'שגיאת סנכרון – לחץ לנסות שוב', local: 'שמור רק במכשיר הזה' }[state];
}

// =========================================================
// חלק 2: כלי עזר קטנים
// =========================================================

// מונע מטקסט שהוקלד להפוך לקוד בדף (אבטחה בסיסית)
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const uid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), 2600);
}

function openSheet(html) {
  document.getElementById('sheetBody').innerHTML = html;
  document.getElementById('sheet').classList.remove('hidden');
  hydratePhotos();
}
function closeSheet() {
  // אם סוגרים כרטיס אורח בלי ללחוץ "שמור" – שומרים בכל זאת, כדי שלא ילך לאיבוד
  const s = sub.sheet;
  if (s && s.type === 'guest' && !document.getElementById('sheet').classList.contains('hidden')) {
    const nameEl = document.getElementById('g-name');
    if (nameEl && nameEl.value.trim()) { sub.sheet = null; actions.saveGuest({ dataset: { id: s.id || '' } }, true); }
  }
  document.getElementById('sheet').classList.add('hidden'); sub.sheet = null;
}

// ----- תאריכים -----
function todayMid() { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }
function eventDate() { return S.event.date ? new Date(S.event.date + 'T00:00:00') : null; }
function daysToEvent() { const d = eventDate(); return d ? Math.round((d - todayMid()) / 86400000) : null; }
function addDays(date, n) { const d = new Date(date); d.setDate(d.getDate() + n); return d; }
function fmtDate(d) { return d.toLocaleDateString('he-IL', { weekday: 'short', day: 'numeric', month: 'numeric' }); }
function fmtLongDate(d) { return d.toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }); }
function daysLabel(n) {
  const map = { 30: 'חודש לפני', 21: '3 שבועות לפני', 14: 'שבועיים לפני', 7: 'שבוע לפני', 2: 'יומיים לפני', 1: 'יום לפני', 0: 'ביום האירוח', '-1': 'יום אחרי' };
  if (map[n] !== undefined) return map[n];
  return n > 0 ? n + ' ימים לפני' : (-n) + ' ימים אחרי';
}
// לו"ז היום: כל שעה שמורה כ"דקות ביחס לשעת ההגעה", כך שאם מזיזים את ההגעה – הכול זז איתה
function arrivalMin() { const [h, m] = (S.event.arrival || '19:30').split(':').map(Number); return h * 60 + m; }
function slotTime(t) { const m = arrivalMin() + t; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); }

// ----- מיזוג נתוני האירוע לתוך תבנית הודעה -----
function fillTemplate(text, guest) {
  const d = eventDate();
  const vals = {
    'תאריך': d ? fmtLongDate(d) : '[תאריך]',
    'שעה': S.event.arrival || '[שעה]',
    'כתובת': S.event.address || '[כתובת]',
    'מחיר': S.event.price || '[מחיר]',
    'אישור עד': S.event.rsvpBy ? fmtDate(new Date(S.event.rsvpBy + 'T00:00:00')) : '[תאריך]',
    'אמצעי תשלום': S.event.payMethod || 'ביט',
    'קישור לסקר': S.event.surveyUrl || '[קישור]',
    'שם': guest ? guest.name.split(' ')[0] : '',
  };
  return text.replace(/\{([^}]+)\}/g, (all, k) => (vals[k] !== undefined ? vals[k] : all)).replace(/היי ,/g, 'היי,').replace(/היי !/g, 'היי!');
}
// מספר טלפון ישראלי לפורמט של וואטסאפ (050... → 97250...)
function waPhone(p) {
  let n = String(p || '').replace(/\D/g, '');
  if (n.startsWith('0')) n = '972' + n.slice(1);
  return n;
}
function waLink(phone, text) {
  return 'https://wa.me/' + (phone ? waPhone(phone) : '') + '?text=' + encodeURIComponent(text);
}

// ----- תרגום טקסט מהמסמך (Markdown) לתצוגה יפה -----
function inline(s) {
  return esc(s)
    .replace(/\\([~\[\]\\])/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\\$/, '<br>');
}
function md(text) {
  const lines = String(text || '').split('\n');
  let out = '', list = null, table = [];
  const closeList = () => { if (list) { out += `</${list}>`; list = null; } };
  const flushTable = () => {
    if (!table.length) return;
    let rows = table.filter(r => !/^\|\s*-+/.test(r)).map(r => r.replace(/^\||\|$/g, '').split('|').map(c => c.trim()));
    // טבלאות שנכתבו "הפוך" (העמודה "מנה" בסוף) – מסדרים שהמנה תהיה ראשונה מימין
    if (rows[0] && rows[0][rows[0].length - 1] === 'מנה') rows = rows.map(r => r.slice().reverse());
    out += '<div class="tbl"><table>' + rows.map((r, i) => '<tr>' + r.map(c => i === 0 ? `<th>${inline(c)}</th>` : `<td>${inline(c)}</td>`).join('') + '</tr>').join('') + '</table></div>';
    table = [];
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.startsWith('|')) { closeList(); table.push(line); continue; }
    flushTable();
    let m;
    if (!line.trim()) { closeList(); continue; }
    if (line === '---') { closeList(); out += '<hr>'; continue; }
    if ((m = line.match(/^#{2,4}\s+(.*)/))) { closeList(); out += `<h3>${inline(m[1])}</h3>`; continue; }
    if ((m = line.match(/^\s*-\s+(\[ \]\s*)?(.*)/))) { if (list !== 'ul') { closeList(); out += '<ul>'; list = 'ul'; } out += `<li>${inline(m[2])}</li>`; continue; }
    if ((m = line.match(/^\s*\d+\.\s+(.*)/))) { if (list !== 'ol') { closeList(); out += '<ol>'; list = 'ol'; } out += `<li>${inline(m[1])}</li>`; continue; }
    closeList();
    out += `<p>${inline(line)}</p>`;
  }
  flushTable(); closeList();
  return out;
}

// =========================================================
// חלק 3: חישובים (מדדים, התראות)
// =========================================================

const SKILL = { unset: 'טרם סומן', trial: 'בניסוי', chef: 'ברמת שף' };
const PREP = { todo: 'לא התחיל', doing: 'בתהליך', ready: 'מוכן', frozen: 'במקפיא', dayof: 'נעשה ביום' };
const GUEST_STATUS = { invited: 'הוזמן', yes: 'מגיע', maybe: 'אולי', no: 'לא מגיע' };
// רשימת השתייה לבחירה בכרטיס האורח (אפשר לבחור כמה)
const DRINKS = ['יין לבן', 'יין אדום', 'ערק', 'בירה', 'שתייה קלה'];
// אורחים ישנים שנשמרו עם שתייה כטקסט חופשי – הופכים לרשימה
const drinksOf = g => (Array.isArray(g.drinks) ? g.drinks : DRINKS.filter(x => String(g.drinks || '').includes(x)));

// מילים שמזהות אלרגיה בתשובות של אורח
const ALLERGY_WORDS = {
  'גלוטן': ['גלוטן', 'צליאק', 'קמח'],
  'שומשום': ['שומשום', 'טחינה'],
  'צנוברים': ['צנובר'],
  'דגים': ['דג'],
  'ביצים': ['ביצ'],
  'אגוזים': ['אגוז', 'פקאן'],
  'בוטנים': ['בוטנ'],
  'קוקוס': ['קוקוס'],
};

function stats() {
  const dishes = S.dishes;
  const allItems = S.shopping.flatMap(c => c.items);
  const going = S.guests.filter(g => g.status === 'yes');
  return {
    chef: dishes.filter(d => d.skill === 'chef').length, dishes: dishes.length,
    prepDone: S.prepTasks.filter(t => t.done).length, prepAll: S.prepTasks.length,
    have: allItems.filter(i => i.have).length, items: allItems.length,
    going: going.length, paid: going.filter(g => g.paid).length,
    answered: going.filter(g => g.answered).length,
  };
}

// לכל אורח שמגיע: אילו מנות מכילות משהו שהוא אלרגי אליו
function allergyAlerts() {
  const alerts = [];
  for (const g of S.guests.filter(g => g.status !== 'no')) {
    const text = (g.allergies || '').toLowerCase();
    const hit = new Set();
    for (const [allergen, words] of Object.entries(ALLERGY_WORDS)) {
      if (text && words.some(w => text.includes(w))) hit.add(allergen);
    }
    if (g.fish === 'לא') hit.add('דגים');
    if (!hit.size) continue;
    const dishes = S.dishes.filter(d => d.allergens.some(a => hit.has(a)));
    if (dishes.length) alerts.push({ guest: g, allergens: [...hit], dishes });
  }
  return alerts;
}

function taskDue(t) { const d = eventDate(); return d ? addDays(d, -t.days) : null; }

// =========================================================
// חלק 4: המסכים
// =========================================================

function render() {
  if (!S) return;
  document.getElementById('eventName').textContent = S.event.name;
  const d = eventDate();
  document.getElementById('eventSub').textContent =
    (d ? d.toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: 'numeric' }) + ' · ' + S.event.arrival : 'תאריך עוד לא נקבע') + ' · ' + S.event.diners + ' סועדים';
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  const views = { home: viewHome, prep: viewPrep, dishes: viewDishes, shop: viewShop, guests: viewGuests, more: viewMore };
  document.getElementById('view').innerHTML = views[tab]();
  hydratePhotos();
  if (sub.sheet) renderSheet();
  if (sub.dayof) renderDayOf();
}

// ---------- מסך הבית ----------
function viewHome() {
  const st = stats();
  const n = daysToEvent();
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  const near = n !== null && n <= 2 && n >= 0;   // יומיים לפני האירוע ועד היום עצמו
  let html = '';

  // תמונת הפתיחה, ועליה הספירה לאחור
  let big, line;
  if (n === null) { big = 'התאריך עוד לא נקבע'; line = `<button class="btn ghost small" data-act="goto" data-to="settings">לקביעת תאריך</button>`; }
  else if (n > 0) { big = `עוד ${n} ימים`; line = `${esc(eventDate().toLocaleDateString('he-IL', { day: 'numeric', month: 'long', year: 'numeric' }))} · ${esc(S.event.arrival)}`; }
  else if (n === 0) { big = 'היום זה קורה! 🎉'; line = `הגעה ב-${esc(S.event.arrival)}`; }
  else { big = `האירוע היה לפני ${-n} ימים`; line = 'זה הזמן לאסוף משוב'; }
  html += `<div class="hero-photo">
    <img src="banner.jpg" alt="אוכל שעושה שמח">
    <div class="hero-text"><div class="big">${big}</div><div class="line">${line}</div></div>
    ${near ? '' : `<button class="hero-dayof" data-act="dayof" title="מצב יום האירוח">⏱️ יום האירוח</button>`}
  </div>`;
  // קרוב לאירוע – הכפתור הגדול חוזר
  if (near) html += `<button class="btn hero block" data-act="dayof" style="margin-bottom:14px">⏱️ מצב יום האירוח</button>`;

  // התראות אלרגיה
  for (const a of allergyAlerts()) {
    html += `<div class="card alert"><b>⚠️ ${esc(a.guest.name)}: ${esc(a.allergens.join(', '))}</b><div class="muted">מנות לבדוק: ${a.dishes.map(d => esc(d.name)).join(' · ')}</div></div>`;
  }

  // משימות קרובות – הדבר הראשון שצריך לראות
  const open = S.prepTasks.filter(t => !t.done).sort((a, b) => b.days - a.days);
  // משימות שמועדן עבר או שמגיע בשבוע הקרוב. אם אין כאלה – 3 המשימות הבאות בתור
  let upcoming = n === null ? [] : open.filter(t => t.days >= n - 7);
  let title = 'מה עכשיו (השבוע הקרוב)';
  if (!upcoming.length) { upcoming = open.slice(0, 3); title = 'הבא בתור'; }
  html += `<h3 class="first">${title}</h3><div class="card">`;
  if (!upcoming.length) html += `<div class="empty">כל ההכנות הושלמו 👌</div>`;
  for (const t of upcoming.slice(0, 8)) html += taskRow(t);
  html += `</div>`;

  html += `<div class="stats">
    <div class="stat"><b>${st.chef}/${st.dishes}</b><span>מנות ברמת שף</span><div class="bar"><i style="width:${pct(st.chef, st.dishes)}%"></i></div></div>
    <div class="stat"><b>${st.prepDone}/${st.prepAll}</b><span>הכנות הושלמו</span><div class="bar"><i style="width:${pct(st.prepDone, st.prepAll)}%"></i></div></div>
    <div class="stat"><b>${st.have}/${st.items}</b><span>מצרכים שיש</span><div class="bar"><i style="width:${pct(st.have, st.items)}%"></i></div></div>
  </div>`;

  // יומן הערות: כמה הערות עוד לא טופלו
  const newNotes = (S.journal || []).filter(j => j.status !== 'done').length;
  html += `<div class="card row" data-act="goto" data-to="journal" style="cursor:pointer">
    <div class="box-ico">📝</div>
    <div class="grow"><b>יומן הערות ותובנות</b><div class="muted">${newNotes ? newNotes + ' הערות מחכות ל-Claude' : 'כותבים כאן כל מה שעולה – Claude יעבור על זה בשיחה הבאה'}</div></div><span>‹</span></div>`;

  // דף הערב וכלי אוכל
  const tw = twCount();
  html += `<div class="card row" data-act="goto" data-to="evening" style="cursor:pointer">
    <div class="box-ico">📋</div>
    <div class="grow"><b>דף הערב</b><div class="muted">מהלך הערב שלב אחרי שלב, ואיך כל צלחת אמורה להיראות</div></div><span>‹</span></div>`;
  html += `<div class="card row" data-act="goto" data-to="tableware" style="cursor:pointer">
    <div class="box-ico">🍽️</div>
    <div class="grow"><b>כלי אוכל</b><div class="muted">${tw.all ? `${tw.have} יש · ${tw.missing} חסרים · ${tw.unknown} לא בדקתי` : 'רשימת הכלים שצריך לערב'}</div></div><span>‹</span></div>`;

  html += `<div class="card row" data-act="tab" data-to="guests" style="cursor:pointer">
    <div class="box-ico">👥</div>
    <div class="grow"><b>אורחים</b><div class="muted">${st.going} מגיעים מתוך ${S.event.diners} מקומות · ${st.paid} שילמו · ${st.answered} ענו על השאלון</div></div><span>‹</span></div>`;

  // מה חסר
  const notChef = S.dishes.filter(d => d.skill !== 'chef');
  const missing = S.shopping.flatMap(c => c.items).filter(i => !i.have).length;
  html += `<h3>מה חסר</h3><div class="card">`;
  html += `<div class="check" data-act="tab" data-to="dishes"><div class="box">🍳</div><div class="label">${notChef.length} מנות עוד לא ברמת שף<div class="meta">${notChef.slice(0, 6).map(d => esc(d.name)).join(' · ')}${notChef.length > 6 ? '…' : ''}</div></div></div>`;
  html += `<div class="check" data-act="shopMissing"><div class="box">🛒</div><div class="label">${missing} פריטים לקנות</div></div>`;
  const noRecipe = S.dishes.filter(d => !d.recipe);
  if (noRecipe.length) html += `<div class="check" data-act="tab" data-to="dishes"><div class="box">📝</div><div class="label">${noRecipe.length} מתכונים פתוחים</div></div>`;
  html += `</div>`;
  return html;
}

function taskRow(t) {
  const due = taskDue(t);
  const late = due && !t.done && due < todayMid();
  const dish = t.dish ? S.dishes.find(d => d.id === t.dish) : null;
  return `<div class="check ${t.done ? 'on' : ''}" data-act="toggleTask" data-id="${t.id}">
    <div class="box">${t.done ? '✓' : ''}</div>
    <div class="label">${esc(t.title)}
      <div class="meta">${esc(daysLabel(t.days))}${due ? ' · ' + fmtDate(due) : ''}${dish ? ' · ' + esc(dish.name) : ''} ${late ? '<span class="tag bad">באיחור</span>' : ''}</div></div>
    <button class="btn ghost small" data-act="editTask" data-id="${t.id}">✎</button>
  </div>`;
}

// ---------- מסך הכנות (לו"ז אחורה + יום האירוח) ----------
function viewPrep() {
  const mode = sub.prep || 'ahead';
  let html = `<h2>הכנות ולו"ז</h2>
  <div class="seg"><button class="btn small ${mode === 'ahead' ? '' : 'ghost'}" data-act="sub" data-k="prep" data-v="ahead">הכנה מראש</button>
  <button class="btn small ${mode === 'day' ? '' : 'ghost'}" data-act="sub" data-k="prep" data-v="day">יום האירוח</button></div>`;

  if (mode === 'ahead') {
    if (!S.event.date) html += `<div class="card muted">💡 התאריך עוד לא נקבע, ולכן מוצג רק "כמה ימים לפני". אחרי שתקבע תאריך יופיעו תאריכים אמיתיים.</div>`;
    // כפתור להסתרת משימות שכבר הושלמו (הבחירה נשמרת בדפדפן, גם אחרי רענון)
    const hideDone = lsGet('dinner.prepHideDone', true);
    const doneCount = S.prepTasks.filter(t => t.done).length;
    html += `<button class="btn ghost small" data-act="togglePrepDone" style="margin-bottom:10px">${hideDone ? `👁️ הצג משימות שהושלמו (${doneCount})` : '🙈 הסתר משימות שהושלמו'}</button>`;
    const groups = {};
    S.prepTasks.forEach(t => (groups[t.days] = groups[t.days] || []).push(t));
    Object.keys(groups).map(Number).sort((a, b) => b - a).forEach(days => {
      const due = S.event.date ? addDays(eventDate(), -days) : null;
      const list = groups[days];
      const shown = hideDone ? list.filter(t => !t.done) : list;   // מה שמוצג בפועל
      if (!shown.length) return;                                     // קבוצה שכולה הושלמה – לא מציגים אותה
      html += `<h3>${esc(daysLabel(days))}${due ? ' · ' + fmtDate(due) : ''} <span class="muted">(${list.filter(t => t.done).length}/${list.length})</span></h3><div class="card">`;
      shown.forEach(t => (html += taskRow(t)));
      html += `</div>`;
    });
    if (hideDone && doneCount === S.prepTasks.length && doneCount) html += `<div class="card muted">🎉 כל המשימות הושלמו!</div>`;
    html += `<button class="btn ghost block" data-act="editTask" data-id="">+ משימה חדשה</button>`;
  } else {
    html += `<div class="card muted">השעות מחושבות לפי הגעה ב-${esc(S.event.arrival)}. שינוי שעת ההגעה בהגדרות מזיז את כל הלו"ז.</div>`;
    html += `<button class="btn block" data-act="dayof" style="margin-bottom:12px">⏱️ פתח מצב יום האירוח (מסך מלא)</button>`;
    html += `<div class="card">`;
    S.timeline.slice().sort((a, b) => a.t - b.t).forEach(s => {
      html += `<div class="check ${s.done ? 'on' : ''}" data-act="toggleSlot" data-id="${s.id}"><div class="box">${s.done ? '✓' : ''}</div>
        <div class="label"><b>${slotTime(s.t)}</b> ${esc(s.text)}<div class="meta">${esc(s.who)}${s.res ? ' · ' + esc(s.res) : ''}${s.timer ? ' · ⏱ ' + s.timer + ' דק\'' : ''}</div></div>
        <button class="btn ghost small" data-act="editSlot" data-id="${s.id}">✎</button></div>`;
    });
    html += `</div><button class="btn ghost block" data-act="editSlot" data-id="">+ שלב חדש בלו"ז</button>`;
  }
  return html;
}

// ---------- מסך מנות ----------
function viewDishes() {
  let html = `<h2>מנות</h2>`;
  if (S.event.diners !== 12) html += `<div class="card muted">💡 הכמויות בכרטיסים מחושבות ל-12 סועדים. ל-${S.event.diners} סועדים יש להכפיל פי ${(S.event.diners / 12).toFixed(2)}.</div>`;
  let course = null;
  S.dishes.slice().sort((a, b) => a.order - b.order).forEach(d => {
    if (d.course !== course) { if (course !== null) html += `</div>`; course = d.course; html += `<h3>${esc(course)}</h3><div class="card">`; }
    // מצב אחד ברור לכל מנה: מתכון פתוח (אדום) → בניסוי (צהוב) → ברמת שף (ירוק)
    const [cls, label] = !d.recipe ? ['bad', 'מתכון פתוח'] : d.skill === 'chef' ? ['ok', 'ברמת שף'] : d.skill === 'trial' ? ['warn', 'בניסוי'] : ['', 'טרם נוסה'];
    html += `<div class="check dish-row" data-act="dish" data-id="${d.id}"><span class="dot ${cls}" aria-hidden="true"></span><div class="label"><b>${esc(d.name)}</b>
      <div class="meta">${esc(d.when)} · הכנה: ${esc(PREP[d.prep] || '')}</div></div>
      <span class="tag ${cls}">${label}</span><span>‹</span></div>`;
  });
  html += `</div>`;
  return html;
}

function sheetDish(id) {
  const d = S.dishes.find(x => x.id === id);
  if (!d) return '';
  const chips = (field, legend) => Object.entries(legend).map(([k, v]) =>
    `<button class="chip ${String(d[field]) === k ? 'on' : ''}" data-act="dishSet" data-id="${d.id}" data-f="${field}" data-v="${k}">${v}</button>`).join('');
  return `<h2>${esc(d.name)}</h2><div class="muted">${esc(d.course)} · ${esc(d.serving)} · ${esc(d.when)}</div>
    <h3>מתכון</h3><div class="chips">${chips('recipe', { true: 'סגור', false: 'פתוח' })}</div>
    <h3>רמה</h3><div class="chips">${chips('skill', SKILL)}</div>
    <h3>הכנה</h3><div class="chips">${chips('prep', PREP)}</div>
    ${d.insights.length ? `<h3>💡 תובנות מהניסויים</h3><div class="card md"><ul>${d.insights.map(i => `<li>${inline(i)}</li>`).join('')}</ul></div>` : ''}
    <h3>🍽️ איך הצלחת נראית</h3>
    <div class="card">${d.plating ? `<div class="ev-plating">${esc(d.plating)}</div>` : '<div class="muted">עוד אין הסבר.</div>'}
      ${(d.photos || []).length ? `<div class="photos">${d.photos.map(p => photoThumb(p)).join('')}</div>` : ''}
      <button class="btn ghost small" style="margin-top:8px" data-act="plating" data-id="${d.id}">✎ הסבר ותמונות</button></div>
    <h3>הערות שלי</h3>
    <textarea data-field="dishNote" data-id="${d.id}" placeholder="מה למדתי בניסוי האחרון…">${esc(d.note)}</textarea>
    <div class="row" style="margin-top:8px"><button class="btn ghost small" data-act="addInsight" data-id="${d.id}">העבר הערה לתובנות קבועות</button></div>
    <h3>כרטיס מתכון (ל-12 סועדים)</h3>
    <div class="card md">${d.card ? md(d.card) : '<div class="empty">אין כרטיס</div>'}</div>
    <a class="btn ghost block" style="display:block;text-align:center;text-decoration:none;line-height:28px" href="${esc(S.event.recipesSite)}" target="_blank" rel="noopener">לאתר המתכונים שלי ↗</a>`;
}

// ---------- מסך קניות ----------
function viewShop() {
  const onlyMissing = sub.shop !== 'all';
  const all = S.shopping.flatMap(c => c.items);
  let html = `<div class="section-title"><h2>קניות</h2><span class="muted">${all.filter(i => i.have).length}/${all.length} יש</span></div>
  <div class="seg"><button class="btn small ${onlyMissing ? '' : 'ghost'}" data-act="sub" data-k="shop" data-v="missing">רק מה שחסר</button>
  <button class="btn small ${onlyMissing ? 'ghost' : ''}" data-act="sub" data-k="shop" data-v="all">הכול</button></div>`;
  S.shopping.slice().sort((a, b) => a.order - b.order).forEach(c => {
    const items = onlyMissing ? c.items.filter(i => !i.have) : c.items;
    html += `<h3>${esc(c.title)} <span class="muted">(${c.items.filter(i => i.have).length}/${c.items.length})</span></h3><div class="card">`;
    if (!items.length) html += `<div class="muted" style="padding:6px">הכול יש ✓</div>`;
    items.forEach(i => {
      html += `<div class="check ${i.have ? 'on' : ''}" data-act="toggleItem" data-cat="${c.id}" data-id="${i.id}"><div class="box">${i.have ? '✓' : ''}</div><div class="label">${esc(i.name)}</div>
      <button class="btn ghost small" data-act="editItem" data-cat="${c.id}" data-id="${i.id}">✎</button></div>`;
    });
    html += `<div class="row" style="margin-top:8px"><input type="text" id="new-${c.id}" placeholder="פריט חדש…"><button class="btn small" data-act="addItem" data-cat="${c.id}">הוסף</button></div></div>`;
  });
  html += `<button class="btn ghost block" data-act="copyShop">📋 העתק רשימת חוסרים (לשליחה בוואטסאפ)</button>`;
  return html;
}

// ---------- מסך אורחים ----------
function viewGuests() {
  const st = stats();
  const invited = S.guests.length;
  let html = `<div class="section-title"><h2>אורחים</h2><button class="btn small" data-act="guest" data-id="">+ אורח</button></div>
  <div class="stats">
    <div class="stat"><b>${st.going}/${S.event.diners}</b><span>מגיעים</span></div>
    <div class="stat"><b>${st.paid}/${st.going}</b><span>שילמו</span></div>
    <div class="stat"><b>${st.answered}/${st.going}</b><span>ענו לשאלון</span></div>
  </div>`;
  if (!invited) html += `<div class="card empty">עוד אין אורחים ברשימה.<br>לחץ "+ אורח" כדי להוסיף את הראשון.</div>`;
  const order = { yes: 0, maybe: 1, invited: 2, no: 3 };
  S.guests.slice().sort((a, b) => order[a.status] - order[b.status]).forEach(g => {
    const cls = { yes: 'ok', maybe: 'warn', invited: '', no: 'bad' }[g.status];
    html += `<div class="card check" data-act="guest" data-id="${g.id}"><div class="label"><b>${esc(g.name)}</b>
      <div class="chips" style="margin-top:4px"><span class="tag ${cls}">${GUEST_STATUS[g.status]}</span>
      ${g.status === 'yes' ? `<span class="tag ${g.paid ? 'ok' : 'bad'}">${g.paid ? 'שילם' : 'לא שילם'}</span><span class="tag ${g.answered ? 'ok' : ''}">${g.answered ? 'ענה לשאלון' : 'בלי שאלון'}</span>` : ''}
      ${g.allergies ? `<span class="tag bad">${esc(g.allergies)}</span>` : ''}
      ${drinksOf(g).map(x => `<span class="tag">${esc(x)}</span>`).join('')}</div></div><span>‹</span></div>`;
  });
  // סיכום שתייה של מי שמגיע – עוזר להחליט כמה לקנות
  const goingList = S.guests.filter(g => g.status === 'yes');
  if (goingList.length) {
    html += `<h3>מה שותים</h3><div class="card"><div class="chips">${DRINKS.map(x => {
      const n = goingList.filter(g => drinksOf(g).includes(x)).length;
      return `<span class="tag ${n ? 'ok' : ''}" style="font-size:14px;padding:4px 12px">${x}: ${n}</span>`;
    }).join('')}</div></div>`;
  }
  html += `<h3>הודעה לכולם</h3><div class="card"><div class="muted" style="margin-bottom:8px">פותח וואטסאפ עם ההודעה מוכנה – בוחרים קבוצה או איש קשר ושולחים.</div><div class="chips">
    ${S.messages.map(m => `<a class="chip" href="${waLink('', fillTemplate(m.text))}" target="_blank" rel="noopener">${esc(m.title)}</a>`).join('')}</div></div>`;
  return html;
}

function sheetGuest(id) {
  const g = S.guests.find(x => x.id === id) || { id: '', name: '', phone: '', status: 'invited', paid: false, amount: '', answered: false, allergies: '', dislikes: '', fish: '', spicy: '', drinks: '', notes: '' };
  const opt = (field, list) => list.map(v => `<option ${g[field] === v ? 'selected' : ''}>${v}</option>`).join('');
  return `<h2>${g.id ? esc(g.name) : 'אורח חדש'}</h2>
  <label class="field"><span>שם</span><input type="text" id="g-name" value="${esc(g.name)}"></label>
  <label class="field"><span>טלפון</span><input type="tel" id="g-phone" value="${esc(g.phone)}" placeholder="050-0000000"></label>
  <label class="field"><span>סטטוס</span><select id="g-status">${Object.entries(GUEST_STATUS).map(([k, v]) => `<option value="${k}" ${g.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
  <div class="row"><label class="field grow"><span>שילם?</span><select id="g-paid"><option value="0">לא</option><option value="1" ${g.paid ? 'selected' : ''}>כן</option></select></label>
  <label class="field grow"><span>סכום ששולם (₪)</span><input type="number" id="g-amount" value="${esc(g.amount)}" placeholder="${S.event.price}"></label></div>
  <h3>שאלון</h3>
  <label class="field"><span>ענה על השאלון?</span><select id="g-answered"><option value="0">לא</option><option value="1" ${g.answered ? 'selected' : ''}>כן</option></select></label>
  <label class="field"><span>1. אלרגיות</span><input type="text" id="g-allergies" value="${esc(g.allergies)}" placeholder="למשל: שומשום, בוטנים"></label>
  <label class="field"><span>2. לא אוכל / לא אוהב</span><input type="text" id="g-dislikes" value="${esc(g.dislikes)}"></label>
  <div class="row"><label class="field grow"><span>3. אוכל דג?</span><select id="g-fish"><option></option>${opt('fish', ['כן', 'לא'])}</select></label>
  <label class="field grow"><span>4. חריף</span><select id="g-spicy"><option></option>${opt('spicy', ['אוהב', 'במידה', 'בכלל לא'])}</select></label></div>
  <label class="field"><span>5. שתייה (אפשר לבחור כמה)</span></label>
  <div class="chips" id="g-drinks" style="margin:-6px 0 14px">${DRINKS.map(x => `<button type="button" class="chip ${drinksOf(g).includes(x) ? 'on' : ''}" data-act="toggleChip" data-v="${x}">${x}</button>`).join('')}</div>
  <label class="field"><span>6. הערות</span><textarea id="g-notes">${esc(g.notes)}</textarea></label>
  <button class="btn block" data-act="saveGuest" data-id="${g.id}">שמור</button>
  ${g.id ? `<h3>שליחת הודעה ל${esc(g.name.split(' ')[0])}</h3><div class="chips">
    ${S.messages.map(m => `<a class="chip" href="${waLink(g.phone, fillTemplate(m.text, g))}" target="_blank" rel="noopener">💬 ${esc(m.title)}</a>`).join('')}</div>
    <div style="margin-top:20px"><button class="btn danger small" data-act="delGuest" data-id="${g.id}">מחק אורח</button></div>` : ''}`;
}

// ---------- מסך "עוד" ----------
function viewMore() {
  const page = sub.more || 'menu';
  const back = `<button class="btn ghost small" data-act="sub" data-k="more" data-v="menu" style="margin-bottom:8px">→ חזרה</button>`;
  if (page === 'menu') {
    const items = [['evening', '📋', 'דף הערב (מהלך הערב וצלחות)'], ['tableware', '🍽️', 'כלי אוכל: מה יש ומה חסר'], ['journal', '📝', 'יומן הערות ותובנות'], ['costs', '💰', 'עלויות ותקציב'], ['messages', '💬', 'תבניות הודעות'], ['docs', '📄', 'מסמכי הארוחה'], ['feedback', '⭐', 'משוב וסיכום'], ['settings', '⚙️', 'הגדרות וסנכרון']];
    return `<h2>עוד</h2><div class="card">${items.map(([k, i, t]) => `<div class="check" data-act="sub" data-k="more" data-v="${k}"><div class="box">${i}</div><div class="label">${t}</div><span>‹</span></div>`).join('')}</div>`;
  }
  if (page === 'evening') return back + viewEvening();
  if (page === 'tableware') return back + viewTableware();
  if (page === 'journal') return back + viewJournal();
  if (page === 'costs') return back + viewCosts();
  if (page === 'messages') return back + viewMessages();
  if (page === 'docs') return back + `<h2>מסמכי הארוחה</h2><div class="card">${S.docs.map(d => `<div class="check" data-act="doc" data-id="${d.id}"><div class="label">${esc(d.title)}</div><span>‹</span></div>`).join('')}</div>`;
  if (page === 'feedback') return back + viewFeedback();
  if (page === 'settings') return back + viewSettings();
  return '';
}

// ---------- יומן הערות ותובנות ----------
/* כל הערה נשמרת ב-data.json תחת journal, ונשלחת ל-GitHub כמו כל השאר.
   כשאיתי חוזר לשיחה, Claude קורא את ההערות החדשות, מציע שינויים לאישור,
   ואחרי הביצוע מסמן "טופל" וכותב ב-reply מה נעשה. */
let journalDraft = lsGet('dinner.journalDraft', '');   // טיוטה שלא נשמרה עדיין – נשארת גם אם יוצאים מהמסך
function viewJournal() {
  const list = (S.journal || []).slice().sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  const waiting = list.filter(j => j.status !== 'done').length;
  let html = `<h2>יומן הערות ותובנות</h2>
  <div class="card">
    <label class="field"><span>מה עלה לך? (תובנה מניסיון, רעיון, משהו לקנות, שינוי במתכון…)</span>
    <textarea id="j-text" style="min-height:120px" placeholder="למשל: המלבי יצא רך מדי, לנסות 100 ג' קורנפלור">${esc(journalDraft)}</textarea></label>
    <label class="field"><span>קשור למנה (לא חובה)</span><select id="j-dish"><option value="">—</option>${S.dishes.map(d => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select></label>
    <button class="btn block" data-act="addJournal">💾 שמור הערה</button>
    <div class="muted" style="margin-top:8px">ההערות נשמרות ב-GitHub. בשיחה הבאה עם Claude הוא יעבור עליהן, יציע שינויים לאישורך, ויסמן כל הערה שטופלה.</div>
  </div>`;
  html += `<h3>${list.length ? `כל ההערות (${waiting} מחכות)` : 'עוד אין הערות'}</h3>`;
  for (const j of list) {
    const dish = j.dish ? S.dishes.find(d => d.id === j.dish) : null;
    const when = j.at ? new Date(j.at).toLocaleString('he-IL', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    html += `<div class="card journal">
      <div class="row" style="margin-bottom:6px"><span class="tag ${j.status === 'done' ? 'ok' : 'warn'}">${j.status === 'done' ? '✅ טופל' : '🟡 מחכה'}</span>
        <span class="muted grow">${esc(when)}${dish ? ' · ' + esc(dish.name) : ''}</span>
        ${j.status !== 'done' ? `<button class="btn ghost small" data-act="delJournal" data-id="${j.id}">🗑️</button>` : ''}</div>
      <div class="jtext">${esc(j.text)}</div>
      ${j.reply ? `<div class="jreply"><b>Claude:</b> ${esc(j.reply)}</div>` : ''}
    </div>`;
  }
  return html;
}

/* קבלות: כל שורה מקבלה (תאריך, חנות, מה נקנה, סעיף, סכום) נשמרת ב-data.json תחת receipts.
   "בפועל" של סעיף = סכום הקבלות שלו. סעיף בלי קבלות נשאר עם הסכום שהוקלד בו ידנית. */
const receiptsOf = id => (S.receipts || []).filter(r => r.line === id);
function lineActual(l) {
  const rs = receiptsOf(l.id);
  if (rs.length) return rs.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  return l.actual === null || l.actual === '' || l.actual === undefined ? null : Number(l.actual);
}
function viewReceipts(income, f) {
  const all = (S.budget || []).reduce((s, l) => s + (lineActual(l) || 0), 0);
  const list = [...(S.receipts || [])].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const rTotal = list.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const lineName = id => { const l = S.budget.find(x => x.id === id); return l ? l.title.split(/[:(–,]/)[0].trim() : '—'; };
  const day = d => d ? d.split('-').reverse().slice(0, 2).map(Number).join('.') : '';
  const short = t => t.length > 34 ? t.slice(0, 33) + '…' : t;
  let html = `<h3>🧾 קבלות</h3>
  <div class="card"><div class="row" style="justify-content:space-between"><span>הוצא עד עכשיו (ארוחה + ציוד)</span><b class="money">${f(all)} ₪</b></div>
    <div class="row" style="justify-content:space-between"><span>הכנסה צפויה</span><b class="money">${f(income)} ₪</b></div>
    <div class="row" style="justify-content:space-between"><span><b>נשאר</b></span><b class="money">${f(income - all)} ₪</b></div></div>
  <div class="card">`;
  if (list.length) {
    html += `<table class="table-simple"><tr><th>תאריך</th><th>מה ואיפה</th><th>סעיף</th><th>₪</th><th></th></tr>`;
    list.forEach(r => { html += `<tr><td>${esc(day(r.date))}</td><td>${esc(r.what || '')}${r.store ? `<div class="muted">${esc(r.store)}</div>` : ''}</td>
      <td class="muted">${esc(lineName(r.line))}</td><td class="money">${f(Number(r.amount) || 0)}</td>
      <td><button class="btn ghost small" data-act="delReceipt" data-id="${r.id}">🗑️</button></td></tr>`; });
    html += `<tr class="total"><td colspan="3"><b>סה"כ קבלות (${list.length})</b></td><td class="money"><b>${f(rTotal)}</b></td><td></td></tr></table>`;
  } else html += `<div class="muted">עוד אין קבלות. צלם קבלה ושלח ל-Claude, או הוסף כאן.</div>`;
  const today = new Date().toISOString().slice(0, 10);
  html += `<div style="margin-top:10px">
    <div class="row"><label class="field grow"><span>תאריך</span><input type="date" id="r-date" value="${today}"></label>
      <label class="field grow"><span>סכום (₪)</span><input type="number" id="r-amount" step="0.01" inputmode="decimal"></label></div>
    <div class="row"><label class="field grow"><span>מה נקנה</span><input type="text" id="r-what" placeholder="למשל: אונטריב"></label>
      <label class="field grow"><span>חנות</span><input type="text" id="r-store" placeholder="לא חובה"></label></div>
    <label class="field"><span>סעיף</span><select id="r-line">${(S.budget || []).map(l => `<option value="${l.id}">${esc((l.oneTime ? 'ציוד: ' : '') + short(l.title))}</option>`).join('')}</select></label>
    <button class="btn small" data-act="addReceipt">הוסף קבלה</button></div></div>`;
  return html;
}

function viewCosts() {
  // סעיפים רגילים של הארוחה, וסעיפי "ציוד חד-פעמי" (oneTime) שנשארים לארוחות הבאות – לא נכנסים לעלות לסועד
  const dinner = S.budget.filter(l => !l.oneTime), equip = S.budget.filter(l => l.oneTime);
  const sumOf = (list, f) => list.reduce((s, l) => s + (Number(l[f]) || 0), 0);
  const actualOf = list => list.reduce((s, l) => s + (lineActual(l) === null ? 0 : lineActual(l)), 0);
  const low = sumOf(dinner, 'low'), high = sumOf(dinner, 'high');
  const actual = actualOf(dinner);
  const filled = dinner.filter(l => lineActual(l) !== null).length;
  const going = S.guests.filter(g => g.status === 'yes');
  const payers = Number(S.event.payers) || 0;
  const expectedIncome = payers * (Number(S.event.price) || 0);
  const received = going.filter(g => g.paid).reduce((s, g) => s + (Number(g.amount) || Number(S.event.price) || 0), 0);
  const costNow = filled ? actual : high;
  const f = n => Math.round(n).toLocaleString('he-IL');
  let html = `<h2>עלויות ותקציב</h2>
  <div class="stats">
    <div class="stat"><b class="money">${f(low)}–${f(high)}</b><span>הערכה (₪)</span></div>
    <div class="stat"><b class="money">${f(actual)}</b><span>בפועל (${filled}/${dinner.length})</span></div>
    <div class="stat"><b class="money">${f(expectedIncome - costNow)}</b><span>רווח צפוי</span></div>
  </div>
  <div class="card">
    <div class="row"><label class="field grow"><span>מחיר לסועד (₪)</span><input type="number" data-field="event" data-k="price" value="${esc(S.event.price)}"></label>
    <label class="field grow"><span>מספר משלמים</span><input type="number" data-field="event" data-k="payers" value="${esc(S.event.payers)}"></label></div>
    <div class="muted">הכנסה צפויה: <b class="money">${f(expectedIncome)} ₪</b> · התקבל בפועל: <b class="money">${f(received)} ₪</b><br>
    עלות לסועד משלם (= המחיר המינימלי בלי הפסד): <b class="money">${payers ? f(costNow / payers) : '—'} ₪</b></div>
  </div>
  ${viewReceipts(expectedIncome, f)}
  <h3>סעיפים</h3><div class="card"><table class="table-simple"><tr><th>סעיף</th><th>הערכה</th><th>בפועל</th></tr>`;
  const rowOf = l => { const n = receiptsOf(l.id).length; return `<tr><td>${esc(l.title)}</td><td class="money">${l.low === l.high ? f(l.low) : f(l.low) + '–' + f(l.high)}</td>
      <td>${n ? `<b class="money">${f(lineActual(l))}</b><div class="muted">${n === 1 ? 'מקבלה אחת' : 'מ-' + n + ' קבלות'}</div>`
        : `<input type="number" data-field="actual" data-id="${l.id}" value="${l.actual === null ? '' : esc(l.actual)}" placeholder="—">`}</td></tr>`; };
  const range = (a, b) => (a === b ? f(a) : f(a) + '–' + f(b));
  const totalRow = (a, b, act) => `<tr class="total"><td><b>סה"כ</b></td><td class="money"><b>${range(a, b)}</b></td><td class="money"><b>${f(act)}</b></td></tr>`;
  dinner.forEach(l => { html += rowOf(l); });
  html += totalRow(low, high, actual);
  html += `</table><div class="row" style="margin-top:10px"><input type="text" id="new-budget" placeholder="סעיף חדש…"><button class="btn small" data-act="addBudget">הוסף</button></div></div>`;

  // ציוד חד-פעמי: השקעה שנשארת לארוחות הבאות
  const eLow = sumOf(equip, 'low'), eHigh = sumOf(equip, 'high'), eActual = actualOf(equip);
  const eFilled = equip.filter(l => l.actual !== null && l.actual !== '').length;
  const eNow = eFilled ? eActual : eHigh;
  html += `<h3>ציוד חד-פעמי (השקעה)</h3>
  <div class="card muted">כלים שקונים פעם אחת ונשארים לארוחות הבאות. לא נכנסים לעלות לסועד.<br>
    הערכה: <b class="money">${f(eLow)}–${f(eHigh)} ₪</b> · בפועל: <b class="money">${f(eActual)} ₪</b> (${eFilled}/${equip.length})<br>
    רווח הארוחה הזו אחרי קניית הציוד: <b class="money">${f(expectedIncome - costNow - eNow)} ₪</b></div>
  <div class="card"><table class="table-simple"><tr><th>פריט</th><th>הערכה</th><th>בפועל</th></tr>`;
  equip.forEach(l => { html += rowOf(l); });
  html += totalRow(eLow, eHigh, eActual);
  html += `</table><div class="row" style="margin-top:10px"><input type="text" id="new-equip" placeholder="פריט ציוד חדש…"><button class="btn small" data-act="addEquip">הוסף</button></div></div>`;

  // סיכום כולל: ארוחה + ציוד, הערכה מול בפועל, והכנסה
  html += `<h3>סיכום כולל</h3><div class="card"><table class="table-simple">
    <tr><th></th><th>הערכה</th><th>בפועל</th></tr>
    <tr><td>עלות הארוחה</td><td class="money">${range(low, high)}</td><td class="money">${f(actual)}</td></tr>
    <tr><td>ציוד חד-פעמי</td><td class="money">${range(eLow, eHigh)}</td><td class="money">${f(eActual)}</td></tr>
    <tr class="total"><td><b>סה"כ הוצאות</b></td><td class="money"><b>${range(low + eLow, high + eHigh)}</b></td><td class="money"><b>${f(actual + eActual)}</b></td></tr>
    <tr><td>הכנסה</td><td class="money">${f(expectedIncome)}</td><td class="money">${f(received)}</td></tr>
    <tr class="total"><td><b>נשאר בכיס</b></td><td class="money"><b>${f(expectedIncome - high - eHigh)} עד ${f(expectedIncome - low - eLow)}</b></td><td class="money"><b>${f(received - actual - eActual)}</b></td></tr>
  </table><div class="muted" style="margin-top:8px">"בפועל" = מה שרשמת עד עכשיו בהוצאות, ומה שהאורחים כבר שילמו.</div></div>`;
  return html;
}

function viewMessages() {
  let html = `<h2>תבניות הודעות</h2><div class="card muted">מילים בסוגריים מסולסלים, כמו {תאריך} או {שם}, מתמלאות לבד מתוך פרטי האירוע והאורח.</div>`;
  S.messages.forEach(m => {
    html += `<h3>${esc(m.title)}</h3><div class="card"><textarea data-field="msg" data-id="${m.id}" style="min-height:160px">${esc(m.text)}</textarea>
    <div class="row wrap" style="margin-top:8px"><button class="btn ghost small" data-act="copyMsg" data-id="${m.id}">📋 העתק</button>
    <a class="btn wa small" style="text-decoration:none;line-height:22px" href="${waLink('', fillTemplate(m.text))}" target="_blank" rel="noopener">💬 פתח בוואטסאפ</a></div></div>`;
  });
  return html;
}

function viewFeedback() {
  return `<h2>משוב וסיכום</h2>
  <div class="card"><b>סקר אנונימי (Tally)</b><div class="muted" style="margin:4px 0 10px">25 שאלות. שולחים יום אחרי הארוחה.</div>
  <div class="row wrap"><a class="btn small" style="text-decoration:none;line-height:22px" href="${esc(S.event.surveyUrl)}" target="_blank" rel="noopener">פתח את הסקר</a>
  <a class="btn ghost small" style="text-decoration:none;line-height:22px" href="${esc(S.event.surveyEditUrl)}" target="_blank" rel="noopener">תוצאות ועריכה ב-Tally</a>
  <a class="btn wa small" style="text-decoration:none;line-height:22px" href="${waLink('', fillTemplate((S.messages.find(m => m.id === 'm5') || {}).text || ''))}" target="_blank" rel="noopener">💬 שלח לאורחים</a></div></div>
  <h3>מה למדתי לפעם הבאה</h3>
  <textarea data-field="feedback" data-k="notes" style="min-height:180px" placeholder="מה עבד, מה לשנות, מה האורחים אמרו…">${esc(S.feedback.notes)}</textarea>`;
}

function viewSettings() {
  const e = S.event;
  const theme = lsGet(KEYS.theme, 'auto');
  const fld = (k, label, type = 'text') => `<label class="field"><span>${label}</span><input type="${type}" data-field="event" data-k="${k}" value="${esc(e[k])}"></label>`;
  return `<h2>הגדרות</h2>
  <h3>פרטי האירוע</h3><div class="card">
    ${fld('name', 'שם האירוע')}
    <div class="row">${fld('date', 'תאריך', 'date')}${fld('arrival', 'שעת הגעה', 'time')}</div>
    <div class="row">${fld('diners', 'סועדים', 'number')}${fld('helpers', 'עוזרים', 'number')}${fld('stations', 'תחנות', 'number')}</div>
    ${fld('address', 'כתובת')}
    <div class="row">${fld('rsvpBy', 'אישור הגעה עד', 'date')}${fld('payMethod', 'אמצעי תשלום')}</div>
    ${fld('kosher', 'כשרות')}
    ${fld('surveyUrl', 'קישור לסקר', 'url')}
  </div>
  <h3>תצוגה</h3><div class="card"><div class="chips">
    ${[['auto', 'לפי הטלפון'], ['light', 'בהיר'], ['dark', 'כהה']].map(([k, v]) => `<button class="chip ${theme === k ? 'on' : ''}" data-act="theme" data-v="${k}">${v}</button>`).join('')}</div></div>
  <h3>סנכרון עם GitHub</h3><div class="card">
    <div class="muted" style="margin-bottom:10px">כאן מחברים את האפליקציה למאגר הפרטי שבו נשמר קובץ הנתונים. ממלאים פעם אחת בכל מכשיר.
    הסיסמה המיוחדת (Token) נשמרת רק במכשיר הזה ולא נשלחת לשום מקום חוץ מ-GitHub.</div>
    <label class="field"><span>שם המשתמש ב-GitHub</span><input type="text" id="c-owner" value="${esc(cfg.owner)}" placeholder="itaynavama-bengi" autocapitalize="off"></label>
    <label class="field"><span>שם המאגר הפרטי</span><input type="text" id="c-repo" value="${esc(cfg.repo)}" placeholder="dinner-data" autocapitalize="off"></label>
    <label class="field"><span>Token (מפתח גישה)</span><input type="password" id="c-token" value="${esc(cfg.token)}" placeholder="github_pat_…" autocomplete="off"></label>
    <div class="row wrap"><button class="btn" data-act="connect">חבר ובדוק</button>${hasRemote() ? `<button class="btn ghost" data-act="disconnect">נתק</button>` : ''}</div>
    <div class="muted" style="margin-top:8px">מצב: ${{ ok: '✅ מסונכרן', pending: '⏳ שומר…', error: '⚠️ שגיאה', local: '📱 שמור רק במכשיר הזה' }[syncState]}</div>
  </div>
  <h3>גיבוי</h3><div class="card row wrap">
    <button class="btn ghost" data-act="export">⬇️ הורד גיבוי</button>
    <label class="btn ghost" style="display:inline-flex;align-items:center">⬆️ טען מגיבוי<input type="file" accept=".json" id="importFile" hidden></label>
  </div>`;
}

// ---------- דף הערב: איך כל הערב מתנהל, שלב אחרי שלב ----------
/* הנתונים: S.evening.stages = שלבי הערב (שם, שעה ביחס להגעה, מנות, הערה, קבוצת כלים).
   לכל מנה: plating = הסבר איך הצלחת אמורה להיראות, photos = תמונות שצילמת מראש.
   הצעדים מהלו"ז של יום האירוח משויכים לבד לשלב לפי השעה שלהם. */
function eveningStages() {
  return ((S.evening && S.evening.stages) || []).slice().sort((a, b) => a.t - b.t);
}

function viewEvening() {
  const stages = eveningStages();
  const who = sub.evWho || 'הכול';
  const slots = (S.timeline || []).slice().sort((a, b) => a.t - b.t);
  let html = `<div class="section-title"><h2>דף הערב</h2><button class="btn ghost small no-print" data-act="printEvening">🖨️ הדפסה</button></div>
  <div class="card muted ev-intro">מה קורה בכל שלב, ומה יוצא לשולחן. ליד כל מנה: איך הצלחת אמורה להיראות, ותמונות שצילמת מראש.
  <span class="no-print">לחיצה על ✎ ליד מנה מוסיפה הסבר ותמונות.</span></div>
  <div class="seg no-print">${['הכול', 'איתי', 'ילדים'].map(w => `<button class="btn small ${who === w ? '' : 'ghost'}" data-act="sub" data-k="evWho" data-v="${w}">${w}</button>`).join('')}</div>`;
  if (!stages.length) html += `<div class="card empty">עוד אין שלבים לערב.<br>לחץ "+ שלב חדש" כדי להוסיף את הראשון.</div>`;

  stages.forEach((st, idx) => {
    const next = stages[idx + 1];
    // צעדי הלו"ז ששעתם בין תחילת השלב הזה לתחילת השלב הבא
    const mine = slots.filter(s => s.t >= st.t && (!next || s.t < next.t))
      .filter(s => who === 'הכול' || s.who === who || s.who === 'כולם');
    const dishes = (st.dishes || []).map(id => S.dishes.find(d => d.id === id)).filter(Boolean);
    const tw = st.cat ? (S.tableware || []).filter(i => i.cat === st.cat) : [];
    html += `<section class="ev-stage">
      <div class="ev-head"><span class="ev-time">${slotTime(st.t)}</span><h3 class="grow">${esc(st.title)}</h3>
        <button class="btn ghost small no-print" data-act="editStage" data-id="${st.id}">✎</button></div>`;
    if (st.note) html += `<div class="card md ev-note">${md(st.note)}</div>`;
    if (mine.length) {
      html += `<div class="card ev-steps">`;
      mine.forEach(s => {
        html += `<div class="check ${s.done ? 'on' : ''}" data-act="toggleSlot" data-id="${s.id}"><div class="box">${s.done ? '✓' : ''}</div>
          <div class="label"><b>${slotTime(s.t)}</b> ${esc(s.text)}<div class="meta">${esc(s.who)}${s.res ? ' · ' + esc(s.res) : ''}</div></div></div>`;
      });
      html += `</div>`;
    }
    dishes.forEach(d => { html += evDishCard(d); });
    if (tw.length) {
      html += `<div class="ev-tw"><span class="muted">כלים לשלב הזה:</span> ${tw.map(i => {
        const [cls] = TW_STATE[twState(i)];
        return `<span class="tag ${cls}">${esc(i.name)}${twNeed(i) ? ' ×' + twNeed(i) : ''}</span>`;
      }).join(' ')}</div>`;
    }
    html += `</section>`;
  });
  const early = slots.filter(s => stages.length && s.t < stages[0].t).length;
  if (early) html += `<div class="muted no-print" style="margin:4px 4px 12px">עוד ${early} צעדים מוקדמים יותר ביום נמצאים במסך "הכנות" ← "יום האירוח".</div>`;
  html += `<button class="btn ghost block no-print" data-act="editStage" data-id="">+ שלב חדש</button>`;
  return html;
}

// כרטיס של מנה אחת בדף הערב: איך מגישים + תמונות
function evDishCard(d) {
  const photos = d.photos || [];
  return `<div class="card ev-dish">
    <div class="row"><div class="grow"><b>${esc(d.name)}</b> <span class="tag">${esc(d.serving || '')}</span></div>
      <button class="btn ghost small no-print" data-act="plating" data-id="${d.id}">✎</button></div>
    ${d.plating ? `<div class="ev-plating">${esc(d.plating)}</div>` : `<div class="muted no-print">עוד אין הסבר איך הצלחת נראית.</div>`}
    ${photos.length ? `<div class="photos">${photos.map(p => photoThumb(p)).join('')}</div>` : ''}
  </div>`;
}

function photoThumb(p) {
  return `<figure class="photo" data-act="viewPhoto" data-path="${esc(p.path)}"><img data-photo="${esc(p.path)}" alt="${esc(p.caption || 'תמונה של הצלחת')}">${p.caption ? `<figcaption>${esc(p.caption)}</figcaption>` : ''}</figure>`;
}

// חלון עריכה: הסבר ותמונות למנה
function sheetPlating(id) {
  const d = S.dishes.find(x => x.id === id);
  if (!d) return '';
  const photos = d.photos || [];
  return `<h2>${esc(d.name)}</h2><div class="muted">${esc(d.course)} · ${esc(d.serving || '')}</div>
    <h3>איך הצלחת אמורה להיראות</h3>
    <textarea data-field="dishPlating" data-id="${d.id}" style="min-height:120px" placeholder="למשל: נבטים כמצע, הדג עור למעלה, פס ממרח לימון בצד, סומק מעל">${esc(d.plating || '')}</textarea>
    <h3>תמונות</h3>
    ${photos.length ? `<div class="photos edit">${photos.map(p => `<div class="photo-edit">${photoThumb(p)}
      <input type="text" data-field="photoCap" data-dish="${d.id}" data-id="${p.id}" value="${esc(p.caption || '')}" placeholder="כיתוב (לא חובה)">
      <button class="btn ghost small" data-act="delPhoto" data-dish="${d.id}" data-id="${p.id}">🗑️ מחק</button></div>`).join('')}</div>` : `<div class="muted" style="margin-bottom:10px">עוד אין תמונות. צלם את הצלחת כשאתה מכין אותה בניסוי, והיא תופיע כאן ובדף הערב.</div>`}
    <label class="btn block" style="display:flex;align-items:center;justify-content:center;cursor:pointer">📷 הוסף תמונה<input type="file" accept="image/*" multiple id="photoFile" data-dish="${d.id}" hidden></label>
    <div class="muted" style="margin-top:8px">התמונות נשמרות במאגר הפרטי שלך ב-GitHub, מוקטנות כדי שייטענו מהר, ונשמר מהן עותק גם בטלפון כדי שיופיעו גם בלי אינטרנט.</div>`;
}

// חלון עריכה: שלב בערב
function sheetStage(id) {
  const st = ((S.evening && S.evening.stages) || []).find(x => x.id === id) || { id: '', t: 0, title: '', note: '', dishes: [], cat: '' };
  const cats = twCats();
  return `<h2>${st.id ? 'עריכת שלב' : 'שלב חדש'}</h2>
  <label class="field"><span>שם השלב</span><input type="text" id="st-title" value="${esc(st.title)}" placeholder="למשל: ראשונות"></label>
  <label class="field"><span>מתי מתחיל</span><input type="time" id="st-time" value="${slotTime(st.t)}"></label>
  <label class="field"><span>מה חשוב לזכור בשלב הזה (לא חובה)</span><textarea id="st-note" placeholder="למשל: הבת מפנה את צלחות הדג לפני המרק">${esc(st.note)}</textarea></label>
  <label class="field"><span>מנות שיוצאות בשלב הזה</span></label>
  <div class="chips" id="st-dishes" style="margin:-6px 0 14px">${S.dishes.slice().sort((a, b) => a.order - b.order).map(d => `<button type="button" class="chip ${(st.dishes || []).includes(d.id) ? 'on' : ''}" data-act="toggleChip" data-v="${d.id}">${esc(d.name)}</button>`).join('')}</div>
  <label class="field"><span>כלי אוכל להציג בשלב הזה</span><select id="st-cat"><option value="">—</option>${cats.map(c => `<option ${st.cat === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
  <button class="btn block" data-act="saveStage" data-id="${st.id}">שמור</button>
  ${st.id ? `<div style="margin-top:16px"><button class="btn danger small" data-act="delStage" data-id="${st.id}">מחק שלב</button></div>` : ''}`;
}

// ---------- תמונות של צלחות ----------
/* כל תמונה נשמרת כקובץ בתיקייה photos במאגר הנתונים הפרטי (לא בתוך data.json),
   ו-data.json שומר רק את הנתיב שלה. בטלפון נשמר עותק, כדי שהתמונות יופיעו גם בלי אינטרנט. */
const PHOTO_CACHE = 'dinner-photos';
const photoUrls = {};      // נתיב → כתובת תמונה שכבר נטענה

function repoFileUrl(path) {
  return `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
}
const photoKey = path => new Request(location.href.split('#')[0].replace(/[^/]*$/, '') + '__photo/' + encodeURIComponent(path));

async function photoBlob(path) {
  try { const c = await caches.open(PHOTO_CACHE); const r = await c.match(photoKey(path)); if (r) return await r.blob(); } catch (e) {}
  if (!hasRemote()) return null;
  const res = await fetch(repoFileUrl(path) + '?ref=' + encodeURIComponent(cfg.branch || 'main'), { headers: { ...apiHeaders(), Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' });
  if (!res.ok) return null;
  const blob = await res.blob();
  try { const c = await caches.open(PHOTO_CACHE); await c.put(photoKey(path), new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } })); } catch (e) {}
  return blob;
}

// ממלא את כל התמונות שעל המסך (אחרי כל ציור של מסך או חלון)
function hydratePhotos() {
  document.querySelectorAll('img[data-photo]:not([src])').forEach(async img => {
    const path = img.dataset.photo;
    if (!photoUrls[path]) {
      const blob = await photoBlob(path).catch(() => null);
      if (!blob) { img.closest('.photo') && img.closest('.photo').classList.add('missing'); return; }
      photoUrls[path] = URL.createObjectURL(blob);
    }
    img.src = photoUrls[path];
  });
}

// מקטין תמונה מהמצלמה (שיכולה להיות 5MB ויותר) לגודל סביר לפני השמירה
async function shrinkImage(file, max = 1600) {
  let src;
  try { src = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch (e) {
    src = await new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = bad; im.src = URL.createObjectURL(file); });
  }
  const w = src.width, h = src.height, k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.82));
}
function blobToBase64(blob) {
  return new Promise((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = bad; r.readAsDataURL(blob); });
}

async function addPhotos(files, dishId) {
  if (!files || !files.length) return;
  if (!hasRemote()) return toast('כדי לשמור תמונות צריך חיבור ל-GitHub (בהגדרות)');
  const d = S.dishes.find(x => x.id === dishId); if (!d) return;
  for (const file of files) {
    try {
      toast('מעלה תמונה…');
      const blob = await shrinkImage(file);
      const path = `photos/${dishId}-${Date.now().toString(36)}.jpg`;
      const res = await fetch(repoFileUrl(path), {
        method: 'PUT', headers: { ...apiHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'תמונה ל' + d.name, content: await blobToBase64(blob), branch: cfg.branch || 'main' }),
      });
      if (!res.ok) throw new Error('GitHub החזיר שגיאה ' + res.status);
      photoUrls[path] = URL.createObjectURL(blob);
      try { const c = await caches.open(PHOTO_CACHE); await c.put(photoKey(path), new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } })); } catch (e) {}
      change(s => { const x = s.dishes.find(q => q.id === dishId); if (!x.photos) x.photos = []; x.photos.push({ id: uid('ph'), path, caption: '' }); }, 'תמונה ל' + d.name);
      toast('התמונה נשמרה ✓');
    } catch (e) { toast('לא הצלחתי לשמור את התמונה: ' + e.message); }
  }
}

// מחיקה: מורידים מהרשימה, ומנסים למחוק גם את הקובץ (אם לא מצליחים – הוא פשוט נשאר במאגר)
async function deletePhotoFile(path) {
  if (!hasRemote()) return;
  try {
    const r = await fetch(repoFileUrl(path) + '?ref=' + encodeURIComponent(cfg.branch || 'main'), { headers: apiHeaders(), cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json();
    await fetch(repoFileUrl(path), { method: 'DELETE', headers: { ...apiHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'מחיקת תמונה', sha: j.sha, branch: cfg.branch || 'main' }) });
    const c = await caches.open(PHOTO_CACHE); await c.delete(photoKey(path));
  } catch (e) {}
}

// תצוגת תמונה במסך מלא
function showPhoto(path) {
  let el = document.getElementById('photoView');
  if (!el) { el = document.createElement('div'); el.id = 'photoView'; el.className = 'photo-view'; document.body.appendChild(el); el.addEventListener('click', () => el.remove()); }
  el.innerHTML = `<img data-photo="${esc(path)}" alt=""><div class="muted">לחיצה סוגרת</div>`;
  hydratePhotos();
}

// ---------- כלי אוכל: מה יש ומה חסר ----------
/* כל פריט: name, cat (קבוצה), need, per, owned (כמה יש לי, ריק = עוד לא בדקתי), note
   per: '' = need הוא המספר הכולל; 'guest' = need לכל סועד; 'station' = need לכל תחנה.
   כך כשמשנים בהגדרות את מספר הסועדים או התחנות, הכמויות מתעדכנות לבד. */
const TW_CATS = ['פתיחה', 'ראשונות', 'עיקריות', 'קינוח ותה', 'כוסות', 'סכו"ם', 'מטבח ואפייה', 'שונות'];
const TW_STATE = { have: ['ok', 'יש'], partial: ['warn', 'חסר חלק'], missing: ['bad', 'אין'], unknown: ['', 'לא בדקתי'] };
function twCats() {
  const extra = (S.tableware || []).map(i => i.cat).filter(c => c && !TW_CATS.includes(c));
  return [...TW_CATS, ...new Set(extra)];
}
const TW_PER = { '': 'מספר קבוע', guest: 'לכל סועד', station: 'לכל תחנה' };
function twNeed(i) {
  const n = Number(i.need) || 0;
  if (!n) return 0;
  if (i.per === 'guest') return n * (Number(S.event.diners) || 0);
  if (i.per === 'station') return n * (Number(S.event.stations) || 0);
  return n;
}
function twNeedText(i) {
  const need = twNeed(i);
  if (!need) return 'כמה צריך? (ב-✎)';
  if (i.per === 'guest') return `צריך ${need}` + (Number(i.need) > 1 ? ` (${i.need} לכל סועד)` : ' (אחד לכל סועד)');
  if (i.per === 'station') return `צריך ${need}` + (Number(i.need) > 1 ? ` (${i.need} לכל תחנה)` : ' (אחד לכל תחנה)');
  return `צריך ${need}`;
}
/* rent = הצעת מחיר להשכרה לפריט: { from: שם הספק, qty: כמה בהצעה, price: מחיר ליחידה לפני מע"מ }.
   הצעה היא לא הזמנה: היא לא משנה את "יש לי", רק מראה מה מכוסה בהצעה ובכמה. */
const VAT = 0.18;
function twRent(i) { return i.rent && Number(i.rent.qty) > 0 ? i.rent : null; }
function twRentText(i) {
  const r = twRent(i); if (!r) return '';
  return `${r.from || 'הצעת השכרה'}: ${r.qty} × ${r.price} ₪ לפני מע"מ`;
}
function twCoveredByRent(i) { const r = twRent(i); return !!r && Number(r.qty) >= (twMissing(i) ?? twNeed(i)); }
function twRentTotals() {
  const by = {};
  // still = רק הכמות שעוד חסרה (אחרי מה שכבר יש לך), כדי לראות כמה באמת צריך מההצעה
  const still = {};
  (S.tableware || []).forEach(i => {
    const r = twRent(i); if (!r) return; const k = r.from || 'הצעת השכרה', p = Number(r.price) || 0;
    by[k] = (by[k] || 0) + Number(r.qty) * p;
    const left = twUnknown(i) ? Number(r.qty) : Math.min(Number(r.qty), twMissing(i) || 0);
    still[k] = (still[k] || 0) + left * p;
  });
  const g = n => Math.round(n * (1 + VAT) * 100) / 100;
  return Object.entries(by).map(([from, net]) => ({ from, net, gross: g(net), stillGross: g(still[from] || 0) }));
}
function twUnknown(i) { return i.owned === null || i.owned === undefined || i.owned === ''; }
function twMissing(i) { return twUnknown(i) ? null : Math.max(0, twNeed(i) - (Number(i.owned) || 0)); }
function twState(i) {
  if (twUnknown(i)) return 'unknown';
  const own = Number(i.owned) || 0, need = twNeed(i);
  if (need) return own >= need ? 'have' : own > 0 ? 'partial' : 'missing';
  return own > 0 ? 'have' : 'missing';
}
function twCount() {
  const list = S.tableware || [];
  const by = k => list.filter(i => twState(i) === k).length;
  const units = list.reduce((a, i) => a + (twMissing(i) || 0), 0);
  return { all: list.length, have: by('have'), missing: by('missing') + by('partial'), unknown: by('unknown'), units };
}

function viewTableware() {
  const list = S.tableware || [];
  const onlyMissing = sub.tw === 'missing';
  const n = twCount();
  let html = `<div class="section-title"><h2>כלי אוכל</h2><span class="muted">${n.have}/${n.all} יש</span></div>
  <div class="stats">
    <div class="stat"><b>${n.have}</b><span>יש</span></div>
    <div class="stat"><b>${n.missing}</b><span>חסר</span></div>
    <div class="stat"><b>${n.unknown}</b><span>לא בדקתי</span></div>
  </div>
  <div class="seg"><button class="btn small ${onlyMissing ? 'ghost' : ''}" data-act="sub" data-k="tw" data-v="all">הכול</button>
  <button class="btn small ${onlyMissing ? '' : 'ghost'}" data-act="sub" data-k="tw" data-v="missing">רק מה שחסר או לא נבדק</button></div>
  <div class="card muted">ליד כל פריט רשום כמה צריך. בתיבה "יש לי" כותבים כמה יש לך, והאפליקציה מחשבת כמה חסר. הכמויות "לכל סועד" ו"לכל תחנה" מחושבות לפי ${esc(S.event.diners)} סועדים ו-${esc(S.event.stations)} תחנות שבהגדרות. ב-✎ משנים שם, כמות או הערה.${n.units ? `<div style="margin-top:6px"><b>סה"כ חסרות ${n.units} יחידות.</b></div>` : ''}</div>`;
  const rt = twRentTotals();
  if (rt.length) {
    const f = n => n.toLocaleString('he-IL', { maximumFractionDigits: 2 });
    const stillAll = rt.reduce((a, t) => a + t.stillGross, 0), all = rt.reduce((a, t) => a + t.gross, 0);
    html += `<div class="card">${rt.map(t => `<b>${esc(t.from)}:</b> ${f(t.net)} ₪ לפני מע"מ, ${f(t.gross)} ₪ כולל מע"מ${t.stillGross < t.gross ? ` · <b>בלי מה שכבר יש לך: ${f(t.stillGross)} ₪</b>` : ''}`).join('<br>')}
      ${rt.length > 1 ? `<br><b>סה"כ השכרה: ${f(all)} ₪ כולל מע"מ${stillAll < all ? `, ובלי מה שכבר יש לך: ${f(stillAll)} ₪` : ''}</b>` : ''}<br><span class="muted">עוד לא הוזמן.</span></div>`;
  }
  const open = list.filter(i => twState(i) !== 'have' && !twCoveredByRent(i));
  if (list.some(twRent)) html += `<div class="card"><b>חסר ולא נמצא בהצעה (${open.length}):</b> ${open.length ? open.map(i => esc(i.name) + (twNeed(i) ? ` (${twMissing(i) ?? twNeed(i)})` : '')).join(' · ') : 'הכול מכוסה ✓'}</div>`;
  twCats().forEach((cat, ci) => {
    const all = list.filter(i => i.cat === cat);
    const items = onlyMissing ? all.filter(i => twState(i) !== 'have') : all;
    html += `<h3>${esc(cat)} <span class="muted">(${all.filter(i => twState(i) === 'have').length}/${all.length})</span></h3><div class="card">`;
    if (!items.length) html += `<div class="muted" style="padding:6px">${all.length ? 'הכול יש ✓' : 'עוד אין פריטים'}</div>`;
    items.forEach(i => {
      const stt = twState(i), [cls, label] = TW_STATE[stt];
      const miss = twMissing(i);
      const inRent = stt !== 'have' && twCoveredByRent(i);
      const tagText = inRent ? 'בהצעה' : stt === 'partial' || (stt === 'missing' && miss) ? `חסרים ${miss}` : label;
      const tagCls = inRent ? 'warn' : cls;
      html += `<div class="check tw-row ${stt === 'have' ? 'on' : ''}"><button class="box" data-act="toggleTw" data-id="${i.id}" aria-label="סמן שיש הכול">${stt === 'have' ? '✓' : ''}</button>
        <div class="label">${esc(i.name)}<div class="meta">${esc(twNeedText(i))}${twRent(i) ? ' · ' + esc(twRentText(i)) : ''}${i.note ? ' · ' + esc(i.note) : ''}</div>
          <span class="tag ${tagCls}">${esc(tagText)}</span></div>
        <label class="tw-own"><span>יש לי</span><input type="number" min="0" inputmode="numeric" data-field="twOwned" data-id="${i.id}" value="${twUnknown(i) ? '' : esc(i.owned)}" placeholder="?"></label>
        <button class="btn ghost small" data-act="editTw" data-id="${i.id}">✎</button></div>`;
    });
    html += `<div class="row" style="margin-top:8px"><input type="text" id="tw-new-${ci}" placeholder="פריט חדש…"><button class="btn small" data-act="addTw" data-ci="${ci}">הוסף</button></div></div>`;
  });
  html += `<button class="btn ghost block" data-act="copyTw">📋 העתק רשימת חוסרים (לשליחה בוואטסאפ)</button>`;
  return html;
}

/* אחרי הקלדה בתיבה "יש לי": מעדכנים רק את השורה הזו, ואת שאר המסך כשיוצאים מהרשימה */
function twRefreshRow(input) {
  const i = (S.tableware || []).find(x => x.id === input.dataset.id), row = input.closest('.tw-row');
  if (!i || !row) return;
  const stt = twState(i), [cls, label] = TW_STATE[stt], miss = twMissing(i);
  row.classList.toggle('on', stt === 'have');
  row.querySelector('.box').textContent = stt === 'have' ? '✓' : '';
  const tag = row.querySelector('.tag');
  const inRent = stt !== 'have' && twCoveredByRent(i);
  tag.className = 'tag ' + (inRent ? 'warn' : cls);
  tag.textContent = inRent ? 'בהצעה' : stt === 'partial' || (stt === 'missing' && miss) ? `חסרים ${miss}` : label;
  twDirty = true;
}
let twDirty = false;
document.addEventListener('focusout', e => {
  if (e.target.dataset && e.target.dataset.field === 'twOwned')
    setTimeout(() => {
      const a = document.activeElement;
      if (twDirty && !(a && a.dataset && a.dataset.field === 'twOwned')) { twDirty = false; render(); }
    }, 50);
});

function sheetTw(id) {
  const i = (S.tableware || []).find(x => x.id === id);
  if (!i) return '';
  return `<h2>עריכת כלי</h2>
  <label class="field"><span>שם</span><input type="text" id="tw-name" value="${esc(i.name)}"></label>
  <label class="field"><span>קבוצה</span><select id="tw-cat">${twCats().map(c => `<option ${i.cat === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
  <div class="row"><label class="field grow"><span>כמה צריך</span><input type="number" min="0" id="tw-need" value="${i.need ?? ''}"></label>
  <label class="field grow"><span>איך לחשב</span><select id="tw-per">${Object.entries(TW_PER).map(([k, v]) => `<option value="${k}" ${(i.per || '') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label></div>
  <div class="muted" style="margin:-4px 0 10px">"לכל סועד" מכפיל ב-${esc(S.event.diners)} סועדים, "לכל תחנה" מכפיל ב-${esc(S.event.stations)} תחנות.</div>
  <label class="field"><span>כמה יש לי (ריק = לא בדקתי)</span><input type="number" min="0" id="tw-owned" value="${i.owned ?? ''}"></label>
  <label class="field"><span>הערה (איפה זה, ממי לשאול, מה לקנות…)</span><input type="text" id="tw-note" value="${esc(i.note || '')}"></label>
  <div class="row"><label class="field grow"><span>הצעת השכרה: ממי</span><input type="text" id="tw-rfrom" value="${esc((i.rent && i.rent.from) || '')}"></label>
  <label class="field grow"><span>כמה בהצעה</span><input type="number" min="0" id="tw-rqty" value="${i.rent ? esc(i.rent.qty ?? '') : ''}"></label>
  <label class="field grow"><span>₪ ליחידה לפני מע"מ</span><input type="number" min="0" step="0.5" id="tw-rprice" value="${i.rent ? esc(i.rent.price ?? '') : ''}"></label></div>
  <button class="btn block" data-act="saveTw" data-id="${i.id}">שמור</button>
  <div style="margin-top:16px"><button class="btn danger small" data-act="delTw" data-id="${i.id}">מחק פריט</button></div>`;
}

// ---------- חלונות קופצים ----------
function renderSheet() {
  const s = sub.sheet;
  let html = '';
  if (s.type === 'dish') html = sheetDish(s.id);
  if (s.type === 'guest') html = sheetGuest(s.id);
  if (s.type === 'doc') { const d = S.docs.find(x => x.id === s.id); html = `<h2>${esc(d.title)}</h2><div class="md">${md(d.body)}</div>`; }
  if (s.type === 'task') html = sheetTask(s.id);
  if (s.type === 'slot') html = sheetSlot(s.id);
  if (s.type === 'item') html = sheetItem(s.cat, s.id);
  if (s.type === 'plating') html = sheetPlating(s.id);
  if (s.type === 'stage') html = sheetStage(s.id);
  if (s.type === 'tw') html = sheetTw(s.id);
  // לא מציירים מחדש אם המשתמש באמצע הקלדה בחלון
  const a = document.activeElement;
  if (a && a.closest && a.closest('#sheet') && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) return;
  openSheet(html);
}

function sheetTask(id) {
  const t = S.prepTasks.find(x => x.id === id) || { id: '', title: '', days: 1, dish: '' };
  return `<h2>${t.id ? 'עריכת משימה' : 'משימה חדשה'}</h2>
  <label class="field"><span>מה עושים</span><input type="text" id="t-title" value="${esc(t.title)}"></label>
  <label class="field"><span>כמה ימים לפני האירוע (0 = ביום עצמו, 1- = יום אחרי)</span><input type="number" id="t-days" value="${t.days}"></label>
  <label class="field"><span>קשור למנה</span><select id="t-dish"><option value="">—</option>${S.dishes.map(d => `<option value="${d.id}" ${t.dish === d.id ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}</select></label>
  <button class="btn block" data-act="saveTask" data-id="${t.id}">שמור</button>
  ${t.id ? `<div style="margin-top:16px"><button class="btn danger small" data-act="delTask" data-id="${t.id}">מחק משימה</button></div>` : ''}`;
}

function sheetSlot(id) {
  const s = S.timeline.find(x => x.id === id) || { id: '', t: 0, text: '', res: '', who: 'איתי', timer: 0 };
  return `<h2>${s.id ? 'עריכת שלב' : 'שלב חדש'}</h2>
  <label class="field"><span>שעה</span><input type="time" id="s-time" value="${slotTime(s.t)}"></label>
  <label class="field"><span>מה עושים</span><textarea id="s-text">${esc(s.text)}</textarea></label>
  <div class="row"><label class="field grow"><span>מי</span><select id="s-who">${['איתי', 'ילדים', 'כולם'].map(w => `<option ${s.who === w ? 'selected' : ''}>${w}</option>`).join('')}</select></label>
  <label class="field grow"><span>טיימר (דקות)</span><input type="number" id="s-timer" value="${s.timer || ''}"></label></div>
  <label class="field"><span>משאב תפוס (תנור / כיריים / נינג'ה)</span><input type="text" id="s-res" value="${esc(s.res)}"></label>
  <button class="btn block" data-act="saveSlot" data-id="${s.id}">שמור</button>
  ${s.id ? `<div style="margin-top:16px"><button class="btn danger small" data-act="delSlot" data-id="${s.id}">מחק שלב</button></div>` : ''}`;
}

function sheetItem(cat, id) {
  const c = S.shopping.find(x => x.id === cat);
  const i = c.items.find(x => x.id === id);
  return `<h2>עריכת פריט</h2>
  <label class="field"><span>שם וכמות</span><input type="text" id="i-name" value="${esc(i.name)}"></label>
  <button class="btn block" data-act="saveItem" data-cat="${cat}" data-id="${id}">שמור</button>
  <div style="margin-top:16px"><button class="btn danger small" data-act="delItem" data-cat="${cat}" data-id="${id}">מחק פריט</button></div>`;
}

// =========================================================
// חלק 5: מצב יום האירוח (מסך מלא, שעון, טיימרים)
// =========================================================

let timers = lsGet(KEYS.timers, []);   // טיימרים פעילים: { id, label, end }
let dayofTick = null;
let wakeLock = null;

function openDayOf() {
  sub.dayof = true;
  let el = document.getElementById('dayof');
  if (!el) { el = document.createElement('div'); el.id = 'dayof'; el.className = 'dayof'; document.body.appendChild(el); }
  renderDayOf();
  clearInterval(dayofTick);
  dayofTick = setInterval(tickDayOf, 1000);
  // מונע מהמסך להיכבות בזמן הבישול (אם הדפדפן תומך)
  try { navigator.wakeLock && navigator.wakeLock.request('screen').then(l => (wakeLock = l)).catch(() => {}); } catch (e) {}
}
function closeDayOf() {
  sub.dayof = false;
  const el = document.getElementById('dayof'); if (el) el.remove();
  const tb = document.getElementById('timersBar'); if (tb) tb.remove();
  clearInterval(dayofTick);
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

function nowMin() { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); }

function renderDayOf() {
  const el = document.getElementById('dayof'); if (!el) return;
  const isToday = daysToEvent() === 0;
  const slots = S.timeline.slice().sort((a, b) => a.t - b.t);
  const who = sub.who || 'הכול';
  // "עכשיו" = השלב האחרון שהשעה שלו כבר הגיעה. אם זה לא יום האירוח – השלב הראשון שלא סומן
  let nowId = null;
  if (isToday) { const nm = nowMin() - arrivalMin(); slots.forEach(s => { if (s.t <= nm) nowId = s.id; }); }
  if (!nowId) { const f = slots.find(s => !s.done); nowId = f && f.id; }
  const nowIdx = slots.findIndex(s => s.id === nowId);

  let html = `<div class="row" style="margin-bottom:12px"><div class="grow"><div class="clock" id="dClock"></div>
    <div class="muted">${isToday ? 'יום האירוח · הגעה ' + esc(S.event.arrival) : 'תצוגה מקדימה (היום זה לא יום האירוח)'}</div></div>
    <button class="btn ghost" data-act="dayofEvening">📋 דף הערב</button>
    <button class="btn ghost" data-act="closeDayof">✕ סגור</button></div>
    <div class="seg">${['הכול', 'איתי', 'ילדים'].map(w => `<button class="btn small ${who === w ? '' : 'ghost'}" data-act="who" data-v="${w}">${w}</button>`).join('')}</div>`;

  slots.forEach((s, idx) => {
    if (who !== 'הכול' && s.who !== who && s.who !== 'כולם') return;
    const cls = s.done ? 'done' : s.id === nowId ? 'now' : idx < nowIdx ? 'past' : '';
    html += `<div class="card slot ${cls}"><div class="row">
      <div class="time">${slotTime(s.t)}</div>
      <div class="grow"><div class="text">${s.id === nowId ? '<span class="tag warn">עכשיו</span> ' : idx === nowIdx + 1 ? '<span class="tag">הבא</span> ' : ''}${esc(s.text)}</div>
      <div class="chips" style="margin-top:6px"><span class="tag">${esc(s.who)}</span>${s.res ? `<span class="tag">${esc(s.res)}</span>` : ''}</div></div></div>
      <div class="row" style="margin-top:10px">
        <button class="btn ${s.done ? 'ghost' : ''} grow" data-act="toggleSlot" data-id="${s.id}">${s.done ? '↺ בטל סימון' : '✓ בוצע'}</button>
        ${s.timer ? `<button class="btn ghost" data-act="startTimer" data-label="${esc(s.text.slice(0, 24))}" data-min="${s.timer}">⏱ ${s.timer} דק'</button>` : ''}
      </div></div>`;
  });
  el.innerHTML = html;

  let tb = document.getElementById('timersBar');
  if (!tb) { tb = document.createElement('div'); tb.id = 'timersBar'; tb.className = 'timers'; document.body.appendChild(tb); }
  tickDayOf();
}

function tickDayOf() {
  const c = document.getElementById('dClock');
  if (c) c.textContent = new Date().toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
  const tb = document.getElementById('timersBar'); if (!tb) return;
  const now = Date.now();
  let html = `<button class="btn small" data-act="startTimer" data-label="" data-min="">+ טיימר</button>`;
  timers.forEach(t => {
    const left = Math.round((t.end - now) / 1000);
    if (left <= 0 && !t.rang) { t.rang = true; lsSet(KEYS.timers, timers); beep(); }
    const mm = Math.floor(Math.abs(left) / 60), ss = String(Math.abs(left) % 60).padStart(2, '0');
    html += `<div class="timer ${left <= 0 ? 'ring' : ''}" data-act="stopTimer" data-id="${t.id}"><b>${left <= 0 ? '⏰ ' : ''}${mm}:${ss}</b> <span>${esc(t.label)}</span> ✕</div>`;
  });
  tb.innerHTML = html;
  if (timers.some(t => t.end - now <= 0 && t.end - now > -60000) && now % 5000 < 1000) beep();
}

// צפצוף קצר + רטט כשהטיימר נגמר
function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.25, 0.5].forEach(t => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.3, ctx.currentTime + t); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.2);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.2);
    });
  } catch (e) {}
  try { navigator.vibrate && navigator.vibrate([300, 150, 300]); } catch (e) {}
}

// =========================================================
// חלק 6: מה קורה כשלוחצים על דברים
// =========================================================

const val = id => (document.getElementById(id) || {}).value;

const actions = {
  tab: el => { tab = el.dataset.to; closeSheet(); render(); window.scrollTo(0, 0); },
  goto: el => { tab = 'more'; sub.more = el.dataset.to; render(); },
  sub: el => { sub[el.dataset.k] = el.dataset.v; render(); window.scrollTo(0, 0); },
  togglePrepDone: () => { lsSet('dinner.prepHideDone', !lsGet('dinner.prepHideDone', true)); render(); },
  shopMissing: () => { tab = 'shop'; sub.shop = 'missing'; render(); },
  dayof: () => openDayOf(),
  closeDayof: () => closeDayOf(),
  who: el => { sub.who = el.dataset.v; renderDayOf(); },

  // משימות
  toggleTask: el => change(s => { const t = s.prepTasks.find(x => x.id === el.dataset.id); if (t) t.done = !t.done; }, 'משימה'),
  editTask: el => { sub.sheet = { type: 'task', id: el.dataset.id }; renderSheet(); },
  saveTask: el => {
    const id = el.dataset.id || uid('p'); const title = val('t-title').trim(); if (!title) return toast('צריך לכתוב מה עושים');
    const days = Number(val('t-days')) || 0, dish = val('t-dish') || null;
    change(s => { let t = s.prepTasks.find(x => x.id === id); if (!t) { t = { id, done: false, kind: 'cook' }; s.prepTasks.push(t); } Object.assign(t, { title, days, dish }); }, 'משימה: ' + title);
    closeSheet(); render();
  },
  delTask: el => { if (!confirm('למחוק את המשימה?')) return; change(s => { s.prepTasks = s.prepTasks.filter(x => x.id !== el.dataset.id); }, 'מחיקת משימה'); closeSheet(); render(); },

  // לו"ז יום האירוח
  toggleSlot: el => change(s => { const t = s.timeline.find(x => x.id === el.dataset.id); if (t) t.done = !t.done; }, 'לו"ז'),
  editSlot: el => { sub.sheet = { type: 'slot', id: el.dataset.id }; renderSheet(); },
  saveSlot: el => {
    const id = el.dataset.id || uid('t'); const text = val('s-text').trim(); if (!text) return toast('צריך לכתוב מה עושים');
    const [h, m] = (val('s-time') || '19:30').split(':').map(Number);
    const t = h * 60 + m - arrivalMin();
    const data = { t, text, who: val('s-who'), timer: Number(val('s-timer')) || 0, res: val('s-res') };
    change(s => { let x = s.timeline.find(q => q.id === id); if (!x) { x = { id, done: false }; s.timeline.push(x); } Object.assign(x, data); }, 'לו"ז: ' + text.slice(0, 30));
    closeSheet(); render();
  },
  delSlot: el => { if (!confirm('למחוק את השלב?')) return; change(s => { s.timeline = s.timeline.filter(x => x.id !== el.dataset.id); }, 'מחיקת שלב'); closeSheet(); render(); },
  startTimer: el => {
    let min = Number(el.dataset.min), label = el.dataset.label;
    if (!min) { const a = prompt('כמה דקות?', '10'); min = Number(a); if (!min) return; label = prompt('על מה הטיימר?', '') || 'טיימר'; }
    timers.push({ id: uid('tm'), label, end: Date.now() + min * 60000 });
    lsSet(KEYS.timers, timers); tickDayOf(); toast('טיימר ' + min + ' דקות הופעל');
  },
  stopTimer: el => { timers = timers.filter(t => t.id !== el.dataset.id); lsSet(KEYS.timers, timers); tickDayOf(); },

  // מנות
  dish: el => { sub.sheet = { type: 'dish', id: el.dataset.id }; renderSheet(); },
  dishSet: el => {
    const { id, f, v } = el.dataset;
    change(s => { const d = s.dishes.find(x => x.id === id); d[f] = f === 'recipe' ? v === 'true' : v; }, 'סטטוס מנה');
  },
  addInsight: el => {
    const d = S.dishes.find(x => x.id === el.dataset.id); const note = (d.note || '').trim();
    if (!note) return toast('קודם כתוב הערה');
    change(s => { const x = s.dishes.find(q => q.id === d.id); x.insights.push(note); x.note = ''; }, 'תובנה ל' + d.name);
  },

  // קניות
  toggleItem: el => change(s => { const i = s.shopping.find(c => c.id === el.dataset.cat).items.find(x => x.id === el.dataset.id); i.have = !i.have; }, 'קניות'),
  addItem: el => {
    const input = document.getElementById('new-' + el.dataset.cat); const name = input.value.trim(); if (!name) return;
    change(s => s.shopping.find(c => c.id === el.dataset.cat).items.push({ id: uid('s'), name, have: false, price: null }), 'פריט: ' + name);
  },
  editItem: el => { sub.sheet = { type: 'item', cat: el.dataset.cat, id: el.dataset.id }; renderSheet(); },
  saveItem: el => { const name = val('i-name').trim(); if (!name) return; change(s => { s.shopping.find(c => c.id === el.dataset.cat).items.find(x => x.id === el.dataset.id).name = name; }, 'פריט: ' + name); closeSheet(); render(); },
  delItem: el => { if (!confirm('למחוק את הפריט?')) return; change(s => { const c = s.shopping.find(c => c.id === el.dataset.cat); c.items = c.items.filter(x => x.id !== el.dataset.id); }, 'מחיקת פריט'); closeSheet(); render(); },
  copyShop: () => {
    const text = S.shopping.map(c => { const m = c.items.filter(i => !i.have); return m.length ? `*${c.title}*\n` + m.map(i => '• ' + i.name).join('\n') : ''; }).filter(Boolean).join('\n\n');
    copy('רשימת קניות – ' + S.event.name + '\n\n' + text);
  },

  // אורחים
  guest: el => { sub.sheet = { type: 'guest', id: el.dataset.id }; renderSheet(); },
  // closing = true כשהשמירה קורית אוטומטית בזמן סגירת החלון
  saveGuest: (el, closing) => {
    const id = el.dataset.id || uid('g'); const name = val('g-name').trim(); if (!name) return toast('צריך שם');
    const g = {
      name, phone: val('g-phone').trim(), status: val('g-status'), paid: val('g-paid') === '1', amount: val('g-amount'),
      answered: val('g-answered') === '1', allergies: val('g-allergies').trim(), dislikes: val('g-dislikes').trim(),
      fish: val('g-fish'), spicy: val('g-spicy'), notes: val('g-notes').trim(),
      drinks: [...document.querySelectorAll('#g-drinks .chip.on')].map(b => b.dataset.v),
    };
    // אם שום דבר לא השתנה – אין מה לשמור
    const old = S.guests.find(q => q.id === id);
    const same = old && Object.keys(g).every(k => JSON.stringify(old[k] ?? '') === JSON.stringify(g[k] ?? ''));
    if (!same) change(s => { let x = s.guests.find(q => q.id === id); if (!x) { x = { id }; s.guests.push(x); } Object.assign(x, g); }, 'אורח: ' + name);
    if (closing) { if (!same) toast('נשמר: ' + name); return; }
    sub.sheet = { type: 'guest', id }; toast('נשמר'); renderSheet();
  },
  // בחירה/ביטול של אפשרות בטופס (נשמר רק כשלוחצים "שמור")
  toggleChip: el => el.classList.toggle('on'),
  delGuest: el => { if (!confirm('למחוק את האורח?')) return; change(s => { s.guests = s.guests.filter(x => x.id !== el.dataset.id); }, 'מחיקת אורח'); closeSheet(); render(); },

  // יומן
  addJournal: () => {
    const text = (val('j-text') || '').trim(); if (!text) return toast('צריך לכתוב משהו');
    const dish = val('j-dish') || null;
    change(s => { if (!s.journal) s.journal = []; s.journal.push({ id: uid('j'), at: new Date().toISOString(), text, dish, status: 'new', reply: '' }); }, 'יומן: הערה חדשה');
    journalDraft = ''; lsSet('dinner.journalDraft', ''); toast('נשמר ✓'); render();
  },
  delJournal: el => { if (!confirm('למחוק את ההערה?')) return; change(s => { s.journal = (s.journal || []).filter(x => x.id !== el.dataset.id); }, 'יומן: מחיקה'); render(); },

  // דף הערב
  printEvening: () => window.print(),
  dayofEvening: () => { closeDayOf(); tab = 'more'; sub.more = 'evening'; render(); window.scrollTo(0, 0); },
  plating: el => { sub.sheet = { type: 'plating', id: el.dataset.id }; renderSheet(); },
  viewPhoto: el => showPhoto(el.dataset.path),
  delPhoto: el => {
    if (!confirm('למחוק את התמונה?')) return;
    const d = S.dishes.find(x => x.id === el.dataset.dish); const p = (d.photos || []).find(x => x.id === el.dataset.id); if (!p) return;
    change(s => { const x = s.dishes.find(q => q.id === d.id); x.photos = (x.photos || []).filter(q => q.id !== p.id); }, 'מחיקת תמונה');
    deletePhotoFile(p.path);
  },
  editStage: el => { sub.sheet = { type: 'stage', id: el.dataset.id }; renderSheet(); },
  saveStage: el => {
    const id = el.dataset.id || uid('st'); const title = val('st-title').trim(); if (!title) return toast('צריך שם לשלב');
    const [h, m] = (val('st-time') || S.event.arrival || '19:00').split(':').map(Number);
    const data = { title, t: h * 60 + m - arrivalMin(), note: val('st-note').trim(), cat: val('st-cat') || '',
      dishes: [...document.querySelectorAll('#st-dishes .chip.on')].map(b => b.dataset.v) };
    change(s => {
      if (!s.evening) s.evening = { stages: [] };
      let x = s.evening.stages.find(q => q.id === id); if (!x) { x = { id }; s.evening.stages.push(x); }
      Object.assign(x, data);
    }, 'דף הערב: ' + title);
    closeSheet(); render();
  },
  delStage: el => { if (!confirm('למחוק את השלב? המנות עצמן לא יימחקו.')) return; change(s => { s.evening.stages = s.evening.stages.filter(x => x.id !== el.dataset.id); }, 'דף הערב: מחיקת שלב'); closeSheet(); render(); },

  // כלי אוכל
  toggleTw: el => change(s => {
    const i = (s.tableware || []).find(x => x.id === el.dataset.id); if (!i) return;
    i.owned = twState(i) === 'have' ? 0 : (twNeed(i) || 1);
  }, 'כלי אוכל'),
  addTw: el => {
    const cat = twCats()[Number(el.dataset.ci)]; const input = document.getElementById('tw-new-' + el.dataset.ci);
    const name = input.value.trim(); if (!name) return;
    change(s => { if (!s.tableware) s.tableware = []; s.tableware.push({ id: uid('tw'), cat, name, need: null, per: '', owned: null, note: '' }); }, 'כלי: ' + name);
  },
  editTw: el => { sub.sheet = { type: 'tw', id: el.dataset.id }; renderSheet(); },
  saveTw: el => {
    const name = val('tw-name').trim(); if (!name) return toast('צריך שם');
    const num = v => (v === '' || v === undefined ? null : Math.max(0, Number(v) || 0));
    const rq = num(val('tw-rqty'));
    const rent = rq ? { from: val('tw-rfrom').trim(), qty: rq, price: Math.max(0, Number(val('tw-rprice')) || 0) } : null;
    const data = { name, cat: val('tw-cat'), need: num(val('tw-need')), per: val('tw-per') || '', owned: num(val('tw-owned')), note: val('tw-note').trim(), rent };
    change(s => { Object.assign(s.tableware.find(x => x.id === el.dataset.id), data); }, 'כלי: ' + name);
    closeSheet(); render();
  },
  delTw: el => { if (!confirm('למחוק את הפריט?')) return; change(s => { s.tableware = s.tableware.filter(x => x.id !== el.dataset.id); }, 'מחיקת כלי'); closeSheet(); render(); },
  copyTw: () => {
    const text = twCats().map(c => {
      const m = (S.tableware || []).filter(i => i.cat === c && twState(i) !== 'have');
      return m.length ? `*${c}*\n` + m.map(i => '• ' + i.name + (twNeed(i) ? ` (${twUnknown(i) ? 'צריך ' + twNeed(i) : 'חסרים ' + twMissing(i)})` : '') + (twUnknown(i) ? ' – לבדוק' : '')).join('\n') : '';
    }).filter(Boolean).join('\n\n');
    copy('כלי אוכל שחסרים – ' + S.event.name + '\n\n' + (text || 'הכול יש ✓'));
  },

  // עוד
  doc: el => { sub.sheet = { type: 'doc', id: el.dataset.id }; renderSheet(); },
  copyMsg: el => copy(fillTemplate(S.messages.find(m => m.id === el.dataset.id).text)),
  addEquip: () => { const t = val('new-equip').trim(); if (!t) return; change(s => s.budget.push({ id: uid('e'), title: t, low: 0, high: 0, actual: null, oneTime: true }), 'ציוד: ' + t); },
  addReceipt: () => {
    const amount = Number(val('r-amount')); if (!amount) return toast('צריך סכום');
    const r = { id: uid('r'), date: val('r-date') || new Date().toISOString().slice(0, 10), what: (val('r-what') || '').trim(), store: (val('r-store') || '').trim(), line: val('r-line'), amount };
    change(s => { if (!Array.isArray(s.receipts)) s.receipts = []; s.receipts.push(r); }, 'קבלה: ' + (r.what || r.amount));
  },
  delReceipt: el => { if (!confirm('למחוק את הקבלה?')) return; const id = el.dataset.id; change(s => { s.receipts = (s.receipts || []).filter(x => x.id !== id); }, 'מחיקת קבלה'); },
  addBudget: () => { const t = val('new-budget').trim(); if (!t) return; change(s => s.budget.push({ id: uid('b'), title: t, low: 0, high: 0, actual: null }), 'סעיף: ' + t); },
  theme: el => { lsSet(KEYS.theme, el.dataset.v); applyTheme(); render(); },
  connect: async () => {
    cfg = { ...cfg, owner: val('c-owner').trim(), repo: val('c-repo').trim(), token: val('c-token').trim() };
    if (!hasRemote()) return toast('צריך למלא את שלושת השדות');
    try {
      toast('בודק חיבור…');
      const r = await remoteLoad();
      lsSet(KEYS.cfg, cfg);
      if (!S._placeholder && pending.length && confirm('יש במכשיר הזה שינויים שעוד לא נשמרו. לשמור אותם ב-GitHub? (ביטול = לטעון את הגרסה מ-GitHub)')) {
        sha = r.sha; scheduleSync();
      } else { S = r.data; sha = r.sha; pending = []; saveCache(); setSync('ok'); }
      toast('מחובר ✓'); render();
    } catch (e) {
      // אם הקובץ עוד לא קיים במאגר – יוצרים אותו מהנתונים שבמכשיר
      if (String(e.message).includes('404') && confirm('המאגר נמצא אבל אין בו עדיין data.json. ליצור אותו מהנתונים שבמכשיר?')) {
        lsSet(KEYS.cfg, cfg); sha = null; pending.push(() => {}); changeNotes.push('יצירת קובץ הנתונים'); scheduleSync(); render();
      } else toast('החיבור נכשל: ' + e.message);
    }
  },
  disconnect: () => { if (!confirm('לנתק את הסנכרון במכשיר הזה? הנתונים יישארו במכשיר.')) return; cfg = { ...cfg, token: '' }; lsSet(KEYS.cfg, cfg); setSync('local'); render(); },
  export: () => {
    const blob = new Blob([JSON.stringify(S, null, 1)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = 'dinner-backup-' + new Date().toISOString().slice(0, 10) + '.json'; a.click();
  },
};

function copy(text) {
  (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(() => toast('הועתק ✓')).catch(() => prompt('העתק מכאן:', text));
}

// לחיצה על כל דבר עם data-act מפעילה את הפעולה המתאימה מהרשימה למעלה
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  // כפתור קטן בתוך שורה לחיצה – לא להפעיל גם את השורה
  e.stopPropagation();
  const fn = actions[el.dataset.act];
  if (fn) { e.preventDefault(); fn(el); }
});

// טיוטת היומן נשמרת תוך כדי הקלדה, כדי שלא תלך לאיבוד
document.addEventListener('input', e => {
  if (e.target.id === 'j-text') { journalDraft = e.target.value; lsSet('dinner.journalDraft', journalDraft); }
});

// שינוי בשדה טקסט (נשמר כשיוצאים מהשדה)
document.addEventListener('change', e => {
  const el = e.target;
  if (el.id === 'importFile') return importFile(el.files[0]);
  if (el.id === 'photoFile') { const files = [...el.files]; el.value = ''; return addPhotos(files, el.dataset.dish); }
  const f = el.dataset.field; if (!f) return;
  const v = el.value;
  if (f === 'event') {
    const k = el.dataset.k;
    const num = ['diners', 'helpers', 'stations', 'price', 'payers'].includes(k);
    change(s => { s.event[k] = num ? Number(v) : v; }, 'פרטי אירוע: ' + k);
  }
  if (f === 'dishPlating') change(s => { s.dishes.find(d => d.id === el.dataset.id).plating = v; }, 'הסבר צלחת');
  if (f === 'photoCap') change(s => { const p = (s.dishes.find(d => d.id === el.dataset.dish).photos || []).find(x => x.id === el.dataset.id); if (p) p.caption = v; }, 'כיתוב לתמונה');
  if (f === 'dishNote') change(s => { s.dishes.find(d => d.id === el.dataset.id).note = v; }, 'הערה למנה');
  if (f === 'actual') change(s => { s.budget.find(l => l.id === el.dataset.id).actual = v === '' ? null : Number(v); }, 'הוצאה בפועל');
  if (f === 'msg') change(s => { s.messages.find(m => m.id === el.dataset.id).text = v; }, 'תבנית הודעה');
  if (f === 'feedback') change(s => { s.feedback[el.dataset.k] = v; }, 'משוב');
  if (f === 'twOwned') {
    const id = el.dataset.id, owned = v === '' ? null : Math.max(0, Math.floor(Number(v) || 0));
    change(s => { const i = (s.tableware || []).find(x => x.id === id); if (i) i.owned = owned; }, 'כלי אוכל: כמה יש', true);
    twRefreshRow(el);
  }
});

function importFile(file) {
  if (!file) return;
  const r = new FileReader();
  r.onload = () => {
    try {
      const data = JSON.parse(r.result);
      if (!data.dishes || !data.event) throw new Error();
      if (!confirm('לטעון את הגיבוי? הוא יחליף את הנתונים הנוכחיים.')) return;
      change(s => { Object.keys(s).forEach(k => delete s[k]); Object.assign(s, JSON.parse(r.result)); }, 'טעינת גיבוי');
      toast('הגיבוי נטען ✓');
    } catch (e) { toast('הקובץ לא נראה כמו גיבוי של האפליקציה'); }
  };
  r.readAsText(file);
}

document.getElementById('tabs').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  tab = b.dataset.tab; if (tab === 'more') sub.more = 'menu';
  closeSheet(); render(); window.scrollTo(0, 0);
});
document.getElementById('sheetClose').addEventListener('click', () => closeSheet());
document.getElementById('sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSheet(); });
document.getElementById('syncBtn').addEventListener('click', () => {
  if (!hasRemote()) { tab = 'more'; sub.more = 'settings'; render(); return; }
  if (pending.length) sync(); else poll().then(() => toast('בדקתי – הכול מעודכן'));
});

function applyTheme() {
  const t = lsGet(KEYS.theme, 'auto');
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
}

// =========================================================
// חלק 7: הפעלה
// =========================================================

/* שדרוגי נתונים: כל שינוי שאני מכניס לנתונים (למשל מחיר חדש) נכתב כאן כ"שלב",
   ומוחל רק על השדות שהוא נוגע בהם. אורחים, סימונים והערות שלך לא נמחקים לעולם.
   מחזיר true אם משהו השתנה. */
function upgrade(s) {
  if (!s || !s.event) return false;
  const from = s.rev || 1;
  if (from < 2) {
    s.event.price = 280;
    s.event.payers = 12;
    const m2 = (s.messages || []).find(m => m.id === 'm2');
    if (m2) m2.text = m2.text.replace('יין אדום, יין לבן, ערק, או בלי אלכוהול.', 'יין לבן, יין אדום, ערק, בירה, או שתייה קלה (אפשר כמה).');
    (s.guests || []).forEach(g => { if (!Array.isArray(g.drinks)) g.drinks = drinksOf(g); });
  }
  if (from < 3) {
    // דף הערב וכלי אוכל: שדות חדשים. התוכן עצמו (שלבים, הסברי הגשה, רשימת כלים) נמצא בקובץ הנתונים הפרטי
    if (!s.evening) s.evening = { stages: [] };
    (s.dishes || []).forEach(d => {
      if (d.plating === undefined) d.plating = '';
      if (!Array.isArray(d.photos)) d.photos = [];
    });
    if (!Array.isArray(s.tableware)) s.tableware = [];
  }
  if (from < 4) {
    // קבלות: רשימת הוצאות מקבלות
    if (!Array.isArray(s.receipts)) s.receipts = [];
  }
  s.rev = Math.max(from, 4);
  return from < 4;
}


async function init() {
  applyTheme();
  const cache = lsGet(KEYS.cache, null);
  if (cache && cache.state) {
    S = cache.state; sha = cache.sha;
    // אם נשארו שינויים שלא נשמרו מהפעם הקודמת – נסמן אותם לשמירה
    if (cache.dirty) { pending.push(() => {}); changeNotes.push('שינויים שנשמרו במכשיר'); }
    render();
  }
  if (hasRemote()) {
    try {
      const r = await remoteLoad();
      if (S && S._placeholder) {
        S = r.data; sha = r.sha; pending = []; saveCache();
      } else if (pending.length && cache && cache.sha === r.sha) {
        scheduleSync(); // השינויים המקומיים שלנו חדשים יותר – שולחים
      } else if (pending.length) {
        // גם במכשיר וגם ב-GitHub יש שינויים. GitHub מנצח, אבל שומרים גיבוי של המקומי.
        lsSet('dinner.localBackup', S);
        S = r.data; sha = r.sha; pending = []; saveCache();
        toast('נטענה הגרסה מ-GitHub. הגרסה המקומית נשמרה בגיבוי.');
      } else { S = r.data; sha = r.sha; saveCache(); }
      setSync(pending.length ? 'pending' : 'ok');
    } catch (e) {
      setSync('error');
      if (!S) { document.getElementById('view').innerHTML = `<div class="card">לא הצלחתי לטעון מ-GitHub (${esc(e.message)}). בדוק חיבור לאינטרנט.</div>`; return; }
      toast('אין חיבור ל-GitHub – עובד מהעותק שבמכשיר');
    }
  } else if (!S) {
    // אין סנכרון ואין עותק – מנסים קובץ נתונים שנמצא ליד האפליקציה (למחשב המקומי)
    try {
      const res = await fetch('data.json', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      S = await res.json(); saveCache();
    } catch (e) {
      document.getElementById('view').innerHTML = `<h2>ברוך הבא 👋</h2><div class="card">כדי להתחיל, חבר את האפליקציה למאגר הנתונים ב-GitHub.</div>`;
      // _placeholder = שלד ריק זמני עד שמתחברים. הוא אף פעם לא נשמר ב-GitHub
      S = { _placeholder: true, event: { name: 'ניהול ארוחה', arrival: '19:30', diners: 12 }, dishes: [], shopping: [], prepTasks: [], timeline: [], guests: [], budget: [], messages: [], docs: [], feedback: {} };
      tab = 'more'; sub.more = 'settings';
    }
    setSync('local');
  } else setSync('local');
  // עדכונים שאני (Claude) עושה בנתונים מוחלים על הנתונים הקיימים – בלי למחוק שום דבר שהזנת
  if (upgrade(S)) { saveCache(); if (hasRemote()) { pending.push(() => {}); changeNotes.push('שדרוג נתונים'); scheduleSync(); } }
  render();
  setInterval(poll, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  window.addEventListener('online', () => { if (pending.length) sync(); });
}

// רישום "עובד הרקע" – מה שמאפשר להתקין את האפליקציה ולפתוח אותה גם בלי אינטרנט
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
