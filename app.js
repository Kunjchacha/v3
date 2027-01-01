const $ = id => document.getElementById(id);
const VERSION = '12'; // same number as CACHE in sw.js

// ---- errors are kept (no entry contents) for the report in Settings
let errors = [];
try { errors = JSON.parse(localStorage.errors || '[]'); } catch (e) { /* start empty */ }
function note(text) {
  errors = errors.concat(`${new Date().toISOString()} ${String(text).replace(/https?:\S+/g, 'link')}`.slice(0, 200)).slice(-20);
  try { localStorage.errors = JSON.stringify(errors); } catch (e) { /* storage full or blocked */ }
}
addEventListener('error', e => note(e.message));
addEventListener('unhandledrejection', e => note(e.reason?.message || e.reason));

// ---- storage: 'kv' holds setup, the Sheet's copy and local choices; 'outbox' holds unsent changes
let conn;
const open = () => conn || (conn = new Promise((ok, no) => {
  const r = indexedDB.open('v3', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('outbox'); };
  r.onsuccess = () => { r.result.onclose = r.result.onversionchange = () => { r.result.close(); conn = null; }; ok(r.result); };
  r.onerror = () => no(r.error);
}));
// iOS can drop the connection while the app is in the background, so one retry on a fresh one.
async function run(store, mode, fn, retried) {
  try {
    const t = (await open()).transaction(store, mode);
    const r = fn(t.objectStore(store));
    return await new Promise((ok, no) => { t.oncomplete = () => ok(r && r.result); t.onerror = t.onabort = () => no(t.error || new Error('storage stopped')); });
  } catch (e) {
    conn = null;
    if (!retried) return run(store, mode, fn, true);
    throw e;
  }
}
const get = key => run('kv', 'readonly', s => s.get(key));
const put = (key, value) => run('kv', 'readwrite', s => s.put(value, key));

let setup, snapshot, local, outbox = [], data = V3.merge(null, []);
let screen = 'home', workDate, routineDay, month, message = '', lastStamp = 0;
const drafts = {};

const today = () => V3.iso(new Date());
let foodDate, openedOn, mealDraft = {}, taskDraft = '';
const rows = tab => V3.live(data[tab]);
const find = (tab, id) => rows(tab).find(r => r.id === id);
const target = () => Number(find('Settings', 'target')?.value || 6);
const pretty = (d, options) => V3.parse(d).toLocaleDateString('en-GB', options || { weekday: 'short', day: 'numeric', month: 'short' });
const refresh = () => { data = V3.merge(snapshot, outbox); };

async function save(tab, id, fields) {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  const old = outbox.find(c => V3.key(c) === `${tab}|${id}`);
  const change = { tab, row: { ...old?.row, deleted: '', ...fields, id, updatedAt: String(lastStamp) } };
  try {
    await run('outbox', 'readwrite', s => s.put(change, V3.key(change)));
  } catch (e) {
    note(`save failed: ${e.message}`);
    toast('That did NOT save. Close the app, open it again and retry.');
    throw e;
  }
  outbox = outbox.filter(c => c !== old).concat(change);
  refresh();
  clearTimeout(save.timer);
  save.timer = setTimeout(sync, 2000);
}

// ---- sync
let busy = false, again = false, againFull = false;
async function sync(full) { // full: fetch every tab again (the Sync now button)
  if (!setup) return;
  if (busy) { again = true; againFull = againFull || full === true; return; }
  busy = true;
  message = 'Saving…';
  status();
  let same = false;
  try {
    if (full === true) for (const c of outbox.filter(c => c.rejected)) { delete c.rejected; await run('outbox', 'readwrite', s => s.put(c, V3.key(c))); }
    const changes = outbox.filter(c => !c.rejected).slice(0, 500);
    // text/plain keeps this a simple request: Apps Script cannot answer a CORS preflight
    const res = await fetch(setup.url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ secret: setup.secret, schema: V3.SCHEMA, changes, revs: full === true ? undefined : snapshot?.revs }), signal: AbortSignal.timeout?.(45000) });
    const reply = await res.json().catch(() => { throw new Error('the Sheet script did not answer properly'); });
    if (!reply.ok) throw new Error(reply.error);
    const { done, rejected } = V3.settle(outbox, reply.results);
    if (reply.results.some(r => r.status === 'stale')) toast('A newer edit in the Sheet replaced a change from this phone');
    for (const c of outbox.filter(c => rejected.includes(V3.key(c)))) {
      c.rejected = true;
      await run('outbox', 'readwrite', s => s.put(c, V3.key(c)));
    }
    // Checked and deleted in one transaction, so a save made meanwhile is never dropped.
    const sent = new Map(changes.map(c => [V3.key(c), c.row.updatedAt]));
    await run('outbox', 'readwrite', s => { done.forEach(k => { s.get(k).onsuccess = e => { if (e.target.result?.row.updatedAt === sent.get(k)) s.delete(k); }; }); });
    outbox = outbox.filter(c => !(done.includes(V3.key(c)) && c.row.updatedAt === sent.get(V3.key(c))));
    if (changes.length === 500) again = true; // a long import goes in batches
    const before = JSON.stringify(data);
    if (reply.revs) { // tabs left out of the reply are unchanged apart from what was just sent
      const mine = V3.merge(snapshot, changes.filter(c => done.includes(V3.key(c))));
      snapshot = { revs: reply.revs };
      Object.keys(V3.TABS).forEach(t => { snapshot[t] = reply.data[t] || mine[t]; });
    } else snapshot = reply.data; // an older script sends everything
    await put('snapshot', snapshot);
    refresh();
    same = JSON.stringify(data) === before;
    message = '';
    local.synced = Date.now();
    await put('local', local);
  } catch (e) {
    note(`sync: ${e.name} ${e.message}`);
    message = ['TypeError', 'TimeoutError', 'AbortError'].includes(e.name) ? 'offline' : `Not saved yet (${e.message})`;
  }
  busy = false;
  // Rebuilding the screen would close the keyboard, so wait if a field has focus.
  if (typing() || (same && screen !== 'settings')) status(); else render(); // no change, no flicker
  if (again) { const next = againFull; again = againFull = false; sync(next); }
}

// A redraw would close the keyboard or wipe a half-filled form.
const typing = () => document.activeElement?.matches('input,select') || !!document.querySelector('#main form[data-dirty]') ||
  [...document.querySelectorAll('#main input:not([type=checkbox]):not([type=file])')].some(i => i.value !== i.defaultValue);

function status() {
  const waiting = outbox.filter(c => !c.rejected).length;
  const rejected = outbox.length - waiting;
  const offline = message === 'offline' ? `Offline · ${waiting} saved on this phone` : message;
  $('sync').textContent = [offline || (waiting ? `${waiting} waiting to be saved` : 'All saved'), rejected ? `${rejected} rejected (see Settings)` : ''].filter(Boolean).join(' · ');
}

// ---- drawing
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  Object.entries(props || {}).forEach(([k, v]) => {
    if (k.startsWith('on')) el[k] = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  });
  el.append(...children.flat().filter(c => c !== null && c !== false && c !== undefined));
  return el;
}
const button = (label, onclick, props) => h('button', { type: 'button', onclick, ...props }, label);
const card = (...children) => h('div', { class: 'card' }, ...children);
// the one thing that leads a screen
const lead = (label, value, ...more) => h('div', { class: 'card lime' }, h('small', null, label), h('p', { class: 'big' }, value), ...more);
// what one tap on minus or plus changes
const stepFor = (ex, f) => ({ weight: Number(ex.step) || 2.5, assistance: Number(ex.step) || 2.5, reps: 1, seconds: 5, steps: 500, minutes: 1 })[f];
const muted = text => h('p', { class: 'muted' }, text);

function ring(done, total) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 64 64');
  svg.setAttribute('class', 'ring');
  svg.setAttribute('aria-hidden', 'true');
  const n = Math.max(1, total), length = 2 * Math.PI * 27, gap = n > 1 ? Math.min(4, length / n / 3) : 0;
  for (let i = 0; i < n; i++) {
    const c = document.createElementNS(ns, 'circle');
    Object.entries({ cx: 32, cy: 32, r: 27, class: i < done ? 'on' : '', 'stroke-dasharray': `${length / n - gap} ${length}`, 'stroke-dashoffset': -i * length / n }).forEach(([k, v]) => c.setAttribute(k, v));
    svg.append(c);
  }
  return svg;
}

const dayClass = d => !d || !d.status ? '' : V3.isVisit(d) ? 'visit' : d.status === 'Lazy' ? 'miss'
  : d.status === 'Attended' || d.status === 'Weekly Off' ? 'off' : 'excused';
const worked = date => rows('Sets').some(s => s.date === date);

// Colour shows status; letters show which tiles were done.
function dayCell(date, label, onclick) {
  const d = find('Days', date);
  const words = [pretty(date), d?.status, d?.off_gym === '1' ? 'not at the gym' : '', ...[...V3.marks(data, date)].map(m => ({ W: 'workout done', D: 'diet done', C: 'content done' })[m])].filter(Boolean).join(', ');
  return button([h('span', null, label), h('span', { class: 'marks', 'aria-hidden': 'true' }, V3.marks(data, date))], onclick,
    { class: dayClass(d), 'aria-label': words, 'aria-current': date === today() ? 'date' : false, disabled: date > today() });
}

// ---- workout
const exercises = day => rows('Routine').filter(r => r.day === day).sort((a, b) => a.order - b.order);
const dayList = (date, day) => data.Routine.filter(r => r.day === day && (r.deleted !== '1' || setsOn(date, day, r.exercise_id).length)).sort((a, b) => a.order - b.order);
// earlier sessions, ignoring ones logged in a different way (weight, seconds and so on)
const history = (id, date, day, type) => V3.sessions(data.Sets.filter(s => s[fieldsFor(type)[0]]), id, date, day);
const fieldsFor = type => type === 'reps' || type === 'seconds' || type === 'steps' || type === 'minutes' ? [type]
  : [type.startsWith('assistance') ? 'assistance' : 'weight', 'reps'];
const unit = { weight: 'kg', assistance: 'assist kg', reps: 'reps', seconds: 'seconds', steps: 'steps', minutes: 'minutes' };
const low = range => parseInt(range, 10) || 0;
const amount = v => /^(\d{1,6}(\.\d*)?|\.\d+)$/.test(v) && Number(v) <= 100000;

function chosen(ex) {
  const swapId = ex.swap && V3.slug(ex.swap);
  const swapped = swapId && (local.swap[`${workDate}|${ex.id}`] ?? rows('Sets').some(s => s.date === workDate && s.routine_day === ex.day && s.exercise_id === swapId));
  return swapped ? { id: swapId, name: ex.swap } : { id: ex.exercise_id, name: ex.name };
}
const setsOn = (date, day, id) => rows('Sets').filter(s => s.date === date && s.routine_day === day && s.exercise_id === id).sort((a, b) => a.set - b.set);

function verdict(date, day, id, type, range, step) {
  const current = setsOn(date, day, id);
  const earlier = history(id, date, day, type);
  const prev = earlier.at(-1) || [];
  const result = V3.compare(prev, current, type, low(range));
  if (result === 'first') return 'First log, starting point saved';
  const first = rows('Sets').map(s => s.date).sort()[0];
  const settled = first && date >= V3.addDays(first, 28);
  const gap = Math.round((V3.parse(date) - V3.parse(prev[0].date)) / 864e5);
  let text = { better: 'Better than last time', same: 'Same as last time', under: 'A bit under last time' }[result];
  if (result === 'under' && gap > 14) text = 'Welcome back';
  if (settled && V3.isBest(history(id, date, undefined, type), current, type)) text = 'New best';
  const main = fieldsFor(type)[0];
  const sum = (sets, f) => sets.reduce((t, s) => t + (Number(s[f]) || 0), 0);
  const top = sets => (main === 'assistance' ? Math.min : Math.max)(...sets.map(s => Number(s[main]) || 0));
  const n = Math.min(prev.length, current.length);
  const counted = sets => sum(sets.slice(0, n).filter(s => main !== 'weight' || Number(s.weight) === top(prev)), 'reps');
  const reps = counted(current) - counted(prev);
  const signed = n => `${n > 0 ? '+' : ''}${Math.round(n * 10) / 10}`;
  let change;
  if (main === 'weight' || main === 'assistance') change = top(current) !== top(prev) ? `${signed(top(current) - top(prev))} ${unit[main]}` : reps ? `${signed(reps)} reps at ${top(prev)} ${unit[main]}` : '';
  else change = sum(current, main) !== sum(prev, main) ? `${signed(sum(current, main) - sum(prev, main))} ${unit[main]}` : '';
  const notes = [change && `${change} since ${pretty(prev[0].date)}`,
    current.length < prev.length && `${prev.length - current.length} set fewer`,
    prev[0].routine_day !== day && `compared with ${prev[0].routine_day}`];
  const high = Number(String(range).split('-')[1]);
  if (settled && main === 'weight' && Number(step) && high && current.every(s => Number(s.reps) >= high)) notes.push(`try +${step} kg next time`);
  return [text, ...notes.filter(Boolean)].join(' · ');
}

function toast(text, action, run) {
  $('toast').replaceChildren(h('span', { class: 'grow' }, text), ...(action ? [button(action, () => { $('toast').hidden = true; run(); })] : []));
  $('toast').hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { $('toast').hidden = true; }, action ? 6000 : 3500);
}

async function remove(tab, id) {
  await save(tab, id, { deleted: '1' });
  render();
  toast('Removed', 'Undo', async () => { await save(tab, id, { deleted: '' }); render(); });
}

const opened = new Set(); // which folded sections are open, so a redraw keeps them
const fold = (id, props, summary, ...children) => h('details', { ...props, 'data-id': id, open: opened.has(id), ontoggle: e => { e.target.open ? opened.add(id) : opened.delete(id); } }, h('summary', null, summary), ...children);
const bar = (value, max, label) => h('progress', { value: String(Math.min(value, max)), max: String(Math.max(1, max)), 'aria-label': label });

async function markDay(fields) {
  const d = find('Days', workDate);
  await save('Days', workDate, { date: workDate, status: d?.status || '', status_source: d?.status_source || '', off_gym: d?.off_gym || '', ...fields });
}

const restSeconds = ex => (ex.rest === undefined || ex.rest === '' ? (ex.field_type === 'steps' || ex.field_type === 'minutes' ? 0 : 90) : Number(ex.rest));
// The exercise to go to next when this one is paired with the one after it.
function partner(ex) {
  const list = exercises(ex.day).filter(e => !e.optional === !ex.optional);
  let i = list.findIndex(e => e.id === ex.id);
  while (i >= 0 && list[i].superset === '1' && list[i + 1]) if (!handled(workDate, list[++i])) return list[i];
  return null;
}

let wake, asking;
async function awake(on) { // iOS 18.4 or later in a Home Screen app; elsewhere the screen sleeps as before
  try {
    if (on && !wake && !asking && document.visibilityState === 'visible') {
      asking = true;
      wake = await navigator.wakeLock?.request('screen');
      wake?.addEventListener('release', () => { wake = null; });
    } else if (!on && wake) { const held = wake; wake = null; await held.release(); }
  } catch (e) { note(`wake lock: ${e.name}`); }
  asking = false;
}

// Counted from a saved end time, so it stays right after the screen locks.
function drawRest() {
  const r = local?.rest;
  const left = r ? Math.ceil((r.until - Date.now()) / 1000) : 0;
  const gone = !r || left < -120;
  $('rest').hidden = gone;
  awake(!gone && left > 0);
  document.body.classList.toggle('timing', !gone);
  if (gone) { clearInterval(drawRest.timer); drawRest.timer = null; return; }
  $('restLeft').textContent = left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : '';
  const over = left > 0 ? '' : 'Rest over. Next set.';
  if ($('restOver').textContent !== over) { $('restOver').textContent = over; if (over) navigator.vibrate?.(200); }
}
async function setRest(rest) {
  local.rest = rest;
  if (rest && !drawRest.timer) drawRest.timer = setInterval(drawRest, 500);
  drawRest();
  await put('local', local);
}
$('restMore').onclick = () => setRest({ until: Math.max(Date.now(), local.rest.until) + 30000 });
$('restSkip').onclick = () => setRest(null);

async function tick(ex, pick, numbers, fields) {
  const wasDone = setsOn(workDate, ex.day, pick.id).length;
  const key = n => `${workDate}|${ex.day}|${pick.id}|${n}`;
  const ready = [];
  let above = find('Sets', key(numbers[0] - 1));
  for (const n of numbers) {
    const values = Object.fromEntries(fields.map(f => [f, drafts[key(n)][f] || above?.[f] || '']));
    if (!fields.every(f => amount(values[f]))) return toast(`Fill in set ${n} first`);
    ready.push([n, values]);
    above = values;
  }
  for (const [n, values] of ready) {
    await save('Sets', key(n), { date: workDate, routine_day: ex.day, exercise_id: pick.id, set: String(n), ...values });
    delete local.drafts[key(n)];
  }
  await put('local', local);
  if (!find('Days', workDate)?.status) await markDay({ status: 'Attended', status_source: 'auto' });
  if (wasDone < Number(ex.sets) && setsOn(workDate, ex.day, pick.id).length >= Number(ex.sets)) toast(`${pick.name}: ${verdict(workDate, ex.day, pick.id, ex.field_type, ex.reps_range, ex.step)}`);
  const next = partner(ex);
  const list = exercises(ex.day).filter(e => !e.optional === !ex.optional);
  let first = list.findIndex(e => e.id === ex.id);
  while (list[first - 1]?.superset === '1') first--;
  const back = !next && list.slice(first, list.findIndex(e => e.id === ex.id)).find(e => !handled(workDate, e));
  if (workDate === today() && !next && restSeconds(ex)) await setRest({ until: Date.now() + restSeconds(ex) * 1000 });
  render();
  // a finished card folds up: keep it in view so the next exercise is where the eye is
  document.querySelector(`[data-id="${workDate}|${((numbers.length === 1 && (next || back)) || ex).id}"]`)?.scrollIntoView({ block: 'nearest' });
}

async function untick(id) {
  const old = find('Sets', id);
  local.drafts[id] = Object.fromEntries(['weight', 'reps', 'seconds', 'assistance', 'steps', 'minutes'].filter(f => old[f]).map(f => [f, old[f]]));
  await put('local', local);
  await save('Sets', id, { deleted: '1' });
  const d = find('Days', workDate);
  if (!worked(workDate) && d?.status_source === 'auto') await markDay({ status: '', status_source: '' });
  render();
}

function exerciseCard(ex) {
  const pick = chosen(ex), type = ex.field_type, fields = fieldsFor(type);
  const skipKey = `${workDate}|${ex.id}`;
  const done = setsOn(workDate, ex.day, pick.id);
  const last = history(pick.id, workDate, ex.day, type).at(-1);
  const tip = (pick.id === ex.exercise_id && ex.tip) || V3.TIPS[pick.id];
  const head = h('div', { class: 'row' },
    h('div', { class: 'grow' }, h('h2', null, pick.name),
      h('small', null, `${ex.sets} × ${ex.reps_range}${type.includes('per leg') ? ' per leg' : ''}${ex.optional ? ' · optional' : ''}${type.startsWith('weight') && /dumbbell|lunge/i.test(pick.name) ? ' · per hand' : ''}`), tip ? h('small', { class: 'tip' }, tip) : null),
    ex.swap ? button('Swap', async () => { local.swap[skipKey] = pick.id === ex.exercise_id; await put('local', local); render(); }, { 'aria-label': `Swap ${pick.name}` }) : null,
    button(local.skip[skipKey] ? 'Unskip' : 'Skip', async () => { local.skip[skipKey] = !local.skip[skipKey]; await put('local', local); render(); }, { 'aria-label': `${local.skip[skipKey] ? 'Unskip' : 'Skip'} ${pick.name}` }));
  if (local.skip[skipKey]) return h('div', { class: 'card', 'data-id': skipKey }, head, muted('Skipped today'));

  const lines = [];
  let current = false;
  for (let n = 1; n <= Number(ex.sets); n++) {
    const id = `${workDate}|${ex.day}|${pick.id}|${n}`;
    const saved = find('Sets', id);
    const before = last?.[n - 1] || last?.at(-1) || find('Sets', `${workDate}|${ex.day}|${pick.id}|${n - 1}`);
    // a load changed today wins over last time's for the sets below it
    const above = find('Sets', `${workDate}|${ex.day}|${pick.id}|${n - 1}`);
    const carried = f => (f === 'weight' || f === 'assistance') && above && above[f] !== last?.[n - 2]?.[f] ? above[f] : before?.[f];
    const values = drafts[id] = Object.fromEntries(fields.map(f => [f, (saved ? saved[f] : local.drafts[id]?.[f] ?? carried(f)) || '']));
    const inputs = fields.map(f => h('input', { inputmode: f === 'weight' || f === 'assistance' ? 'decimal' : 'numeric', value: values[f], placeholder: unit[f], 'aria-label': `${pick.name} set ${n} ${unit[f]}`,
      onfocus: e => e.target.select(),
      oninput: e => { e.target.closest('.set').classList.remove('copied'); values[f] = (f === 'steps' ? e.target.value.replace(/,(?=\d{3}\b)/g, '') : e.target.value).trim().replace(',', '.'); if (!saved) { local.drafts[id] = values; put('local', local); } },
      onchange: e => {
        if (!saved) return;
        if (amount(values[f])) { e.target.defaultValue = e.target.value; save('Sets', id, { ...values }); }
        else { values[f] = e.target.value = find('Sets', id)[f]; toast('Enter a number'); }
      } }));
    const kind = saved || local.drafts[id] ? 'set' : 'set copied';
    const done = () => saved ? untick(id) : tick(ex, pick, [n], fields);
    const props = { 'aria-pressed': String(!!saved), 'aria-label': `${pick.name} set ${n} done` };
    if (!saved && !current) {
      current = true;
      const nudge = (f, input, by) => {
        const next = String(Math.min(100000, Math.max(0, Math.round(((Number(values[f]) || 0) + by) * 100) / 100)));
        values[f] = input.value = input.defaultValue = next;
        input.closest('.set').classList.remove('copied');
        local.drafts[id] = values;
        put('local', local);
      };
      lines.push(h('div', { class: `${kind} now` },
        fields.map((f, k) => h('div', { class: 'step' }, h('small', null, unit[f].replace('assist ', '')),
          button('−', () => nudge(f, inputs[k], -stepFor(ex, f)), { 'aria-label': `Less ${unit[f]}, ${pick.name} set ${n}` }),
          inputs[k],
          button('+', () => nudge(f, inputs[k], stepFor(ex, f)), { 'aria-label': `More ${unit[f]}, ${pick.name} set ${n}` }))),
        button(`Done set ${n}`, done, { ...props, class: 'primary' })));
    } else lines.push(h('div', { class: kind }, h('small', null, String(n)), inputs, button('✓', done, props)));
    lines.at(-1).style.setProperty('--n', fields.length);
  }
  const units = h('div', { class: 'units' }, h('small'), fields.map(f => h('small', null, unit[f])), h('small'));
  units.style.setProperty('--n', fields.length);
  const missing = lines.map((_, i) => i + 1).filter(n => !find('Sets', `${workDate}|${ex.day}|${pick.id}|${n}`));
  const note = pick.id !== ex.exercise_id ? null : fold(`note|${ex.id}`, {}, ex.note ? `Note: ${ex.note}` : 'Add a note',
    h('input', { value: ex.note || '', maxlength: '200', placeholder: 'e.g. seat 4, wide grip', 'aria-label': `${pick.name} note`,
      onchange: async e => { opened.delete(`note|${ex.id}`); e.target.blur(); await save('Routine', ex.id, { note: e.target.value.trim() }); render(); } }));
  const body = [
    note,
    last ? h('p', { class: 'last' }, `Last: ${V3.summary(last, type)} · ${pretty(last[0].date)}`) : null,
    h('div', { class: 'sets' }, lines[0].classList.contains('now') ? [lines[0], lines.length > 1 && units, ...lines.slice(1)] : [units, ...lines])];
  if (missing.length) return h('div', { class: 'card', 'data-id': skipKey }, head, ...body, button('Tick all sets', () => tick(ex, pick, missing, fields)));
  return fold(`${workDate}|${ex.id}`, { class: 'card finished' },
    [h('strong', null, `✓ ${pick.name}`), h('small', null, `${done.length} sets done · ${verdict(workDate, ex.day, pick.id, type, ex.reps_range, ex.step)}`)], head, ...body);
}

// Cards for a list, with paired exercises boxed together.
function cards(list) {
  const out = [];
  let group = [];
  list.forEach((ex, i) => {
    group.push(exerciseCard(ex));
    if (ex.superset === '1' && i < list.length - 1) return;
    out.push(group.length > 1 ? h('div', { class: 'superset' }, h('small', null, 'Superset: one set of each, then rest'), group) : group[0]);
    group = [];
  });
  return out;
}

function weekLine() {
  const start = V3.monday(workDate);
  const seen = new Map(rows('Sets').filter(s => s.date >= start && s.date <= V3.addDays(start, 6)).map(s => [`${s.date}|${s.routine_day}|${s.exercise_id}`, s]));
  const count = {};
  seen.forEach(s => {
    const ex = rows('Routine').find(r => r.day === s.routine_day && (r.exercise_id === s.exercise_id || V3.slug(r.swap || '') === s.exercise_id));
    if (!ex) return;
    const v = verdict(s.date, s.routine_day, s.exercise_id, ex.field_type, ex.reps_range).split(/,| · /)[0].replace(' than last time', '').replace(' as last time', '').replace(' last time', '');
    count[v] = (count[v] || 0) + 1;
  });
  const words = { 'First log': 'first time', Better: 'better', Same: 'same', 'A bit under': 'a bit under', 'New best': 'new best', 'Welcome back': 'after a break' };
  return Object.entries(count).map(([k, v]) => `${words[k] || k}: ${v}`).join(' · ');
}

const statusSelect = () => {
  const d = find('Days', workDate);
  return h('label', null, 'Day status', h('select', { onchange: async e => { e.target.blur(); await markDay({ status: e.target.value, status_source: e.target.value ? 'manual' : '' }); render(); } },
    ['', ...V3.STATUSES].map(s => h('option', { value: s, selected: (d?.status || '') === s }, s || 'Not set'))));
};

// The routine with most sets logged that day, otherwise the weekday's own.
function dayDone(date) {
  const count = {};
  rows('Sets').filter(s => s.date === date).forEach(s => { count[s.routine_day] = (count[s.routine_day] || 0) + 1; });
  return Object.keys(count).sort((a, b) => count[b] - count[a])[0] || local.routine[date] || V3.dayName(date);
}
const handled = (date, e) => local.skip[`${date}|${e.id}`] || setsOn(date, e.day, chosen(e).id).length >= Number(e.sets);

let wasToday, fromCalendar;
function openWorkout(date) {
  fromCalendar = screen === 'calendar';
  workDate = date; // fixed here, so logging past midnight does not split the workout
  wasToday = date === today();
  routineDay = dayDone(date);
  screen = 'workout';
  render();
  scrollTo(0, 0);
}

// ---- routine editor
const TYPES = ['weight x reps', 'weight x reps per leg', 'assistance x reps', 'reps', 'seconds', 'steps', 'minutes'];
let editDay, cameFrom = 'settings', routineDraft = {};
function openRoutine(day) { if (screen !== 'routine') cameFrom = screen; editDay = day; screen = 'routine'; render(); scrollTo(0, 0); }

async function move(list, i, by) {
  const a = list[i], b = list[i + by];
  await save('Routine', a.id, { order: b.order });
  await save('Routine', b.id, { order: a.order });
  render();
}

function exerciseForm(ex, i, list) {
  const v = { ...ex, ...routineDraft[ex.id] };
  const input = (key, extra) => h('input', { value: v[key] || '', maxlength: '200', ...extra });
  const field = (text, el) => h('label', { class: 'grow' }, text, el);
  const tick = (text, on) => { const box = h('input', { type: 'checkbox', checked: on }); return [box, h('label', { class: 'row' }, box, text)]; };
  const name = input('name'), sets = input('sets', { inputmode: 'numeric' }), reps = input('reps_range'), step = input('step', { inputmode: 'decimal' });
  const rest = input('rest', { inputmode: 'numeric', placeholder: String(restSeconds({ ...ex, rest: '' })) }), swap = input('swap'), tip = input('tip', { placeholder: V3.TIPS[ex.exercise_id] || '' });
  const type = h('select', null, TYPES.map(t => h('option', { value: t, selected: v.field_type === t }, t)));
  const [optional, optionalRow] = tick('Optional', v.optional === '1');
  const [paired, pairedRow] = tick('Superset with the next exercise', v.superset === '1');
  const value = el => el.value.trim();
  const typed = () => ({ name: name.value, sets: sets.value, reps_range: reps.value, step: step.value, rest: rest.value, swap: swap.value, tip: tip.value,
    field_type: type.value, optional: optional.checked ? '1' : '', superset: paired.checked ? '1' : '' });
  return fold(`edit|${ex.id}`, { class: 'card' }, [h('strong', null, ex.name), h('small', null, `${ex.sets} × ${ex.reps_range}${ex.superset === '1' ? ' · superset' : ''}${ex.optional ? ' · optional' : ''}`)],
    h('form', { 'data-dirty': routineDraft[ex.id] ? '1' : null, oninput: e => { routineDraft[ex.id] = typed(); e.currentTarget.dataset.dirty = '1'; }, onsubmit: async e => {
      e.preventDefault();
      const n = Number(value(sets)), r = value(rest), s = value(step).replace(',', '.');
      if (!value(name)) return toast('Give it a name');
      if (!(Number.isInteger(n) && n >= 1 && n <= 10)) return toast('Sets: 1 to 10');
      if (r && !(Number(r) >= 0 && Number(r) <= 600)) return toast('Rest: 0 to 600 seconds');
      if (s && !(Number(s) >= 0)) return toast('Step: a number of kg');
      delete e.currentTarget.dataset.dirty;
      delete routineDraft[ex.id];
      document.activeElement.blur();
      await save('Routine', ex.id, { day: ex.day, exercise_id: ex.exercise_id, order: ex.order, name: value(name), sets: String(n), reps_range: value(reps), field_type: type.value,
        step: s, rest: r, optional: optional.checked ? '1' : '', superset: paired.checked ? '1' : '', swap: value(swap), tip: value(tip) });
      opened.delete(`edit|${ex.id}`);
      render();
      toast('Saved');
    } },
    field('Name', name), h('div', { class: 'row' }, field('Sets', sets), field('Reps or time', reps)), field('Logged as', type),
    h('div', { class: 'row' }, field('Rest, seconds (0 = off)', rest), field('Weight step, kg', step)), field('Swap option', swap), field('Form tip', tip), optionalRow, pairedRow,
    h('button', { class: 'primary' }, 'Save'),
    h('div', { class: 'choices' }, button('Move up', () => move(list, i, -1), { disabled: i === 0 }), button('Move down', () => move(list, i, 1), { disabled: i === list.length - 1 }), button('Remove', () => remove('Routine', ex.id)))));
}

// ---- diet, content, charts, import
const goal = id => Number(find('Settings', id)?.value || { protein: 120, kcal: 2150 }[id]);
const proteinParts = date => Math.min(5, Math.floor(5 * V3.foodTotals(data.Meals, date).protein / goal('protein')));
const round1 = n => String(Math.round(n * 10) / 10);

const resting = d => !!d?.status && d.status !== 'Attended';
const weekdayName = day => ({ Sun: 'Sunday', Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday' })[day];

function weekCard(now) {
  const w = V3.week(data.Days, V3.monday(now), target());
  const left = Math.max(0, w.target - w.visits);
  const streak = V3.streak(data.Days, now, target());
  const dots = h('div', { class: 'dots', role: 'img', 'aria-label': `${w.visits} of ${w.target} visits` },
    Array.from({ length: Math.max(w.target, w.visits) }, (_, i) => h('span', { class: i < w.visits ? 'on' : '' })));
  return h('div', { class: 'card lime' },
    h('div', { class: 'row' }, h('div', { class: 'grow' }, h('small', null, 'Visits this week'), h('p', { class: 'big' }, `${w.visits} of ${w.target}`)),
      streak ? h('span', { class: 'tag' }, `${streak}-week streak`) : null),
    dots,
    muted(!w.target ? 'No target this week' : left ? `${left} ${left === 1 ? 'visit' : 'visits'} to go` : 'Week target met'));
}

let dietFrom;
function openDiet(date) {
  dietFrom = screen;
  foodDate = date;
  openedOn = today();
  screen = 'diet';
  render();
  scrollTo(0, 0);
}

function contentToday() {
  const now = today();
  const done = rows('Todos').filter(t => t.done_date === now).length;
  return { done, total: done + rows('Todos').filter(t => !t.done_date && t.date <= now).length };
}

async function addMeal(name, qty, unitName, kcal, protein) {
  await save('Meals', crypto.randomUUID(), { date: foodDate, name, qty: String(qty), unit: unitName, kcal: round1(kcal), protein_g: round1(protein) });
  toast(`${name} added`);
  render();
}

function svg(tag, attrs, ...children) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs || {}).forEach(([k, v]) => k.startsWith('on') ? (el[k] = v) : el.setAttribute(k, v));
  el.append(...children.filter(Boolean));
  return el;
}

// One series each, so no legend; the title names it and a tap gives the figure.
function barChart(title, items) {
  const max = Math.max(1, ...items.map(i => Math.max(i.value, i.goal || 0)));
  const w = 320 / items.length, y = v => 110 - 92 * v / max;
  const chart = svg('svg', { viewBox: '0 0 320 128', class: 'chart', role: 'img', 'aria-label': `${title}: ${items.map(i => `${i.label} ${i.value}`).join(', ')}` },
    ...items.flatMap((i, n) => [
      svg('rect', { class: n === items.length - 1 ? 'bar current' : 'bar', x: n * w + 2, y: y(i.value), width: w - 4, height: Math.max(0, 110 - y(i.value)), rx: 3 }),
      i.goal ? svg('line', { class: 'goal', x1: n * w + 1, x2: (n + 1) * w - 1, y1: y(i.goal), y2: y(i.goal) }) : null,
      svg('text', { x: n * w + w / 2, y: 124, 'text-anchor': 'middle' }, n === items.length - 1 ? 'now' : i.label.split(' ')[0]),
      i.value ? svg('text', { x: n * w + w / 2, y: y(Math.max(i.value, i.goal || 0)) - 4, 'text-anchor': 'middle' }, String(i.value)) : null,
      svg('rect', { x: n * w, y: 0, width: w, height: 128, fill: 'transparent', onclick: () => toast(`${i.label}: ${i.value}${i.goal !== undefined ? ` of ${i.goal}` : ''}`) }),
    ]));
  return card(h('h2', null, title), items.some(i => i.value) ? chart : muted('No visits in these weeks yet'));
}

// Points are placed by date, so a gap in logging looks like a gap.
function lineChart(title, points, unitName) {
  if (points.length < 2) return card(h('h2', null, title), muted(points.length ? `${points[0].value} ${unitName} on ${points[0].label}. A trend appears after the next entry.` : 'Nothing logged yet'));
  const values = points.map(p => p.value), min = Math.min(...values), max = Math.max(...values);
  const t = p => V3.parse(p.date).getTime(), t0 = t(points[0]), span = t(points.at(-1)) - t0 || 1;
  const x = p => 40 + 270 * (t(p) - t0) / span;
  const y = v => max === min ? 60 : 96 - 72 * (v - min) / (max - min);
  const chart = svg('svg', { viewBox: '0 0 320 128', class: 'chart', role: 'img', 'aria-label': `${title}: ${points.map(p => `${p.label} ${p.value} ${unitName}`).join(', ')}` },
    ...(max === min ? [min] : [min, max]).flatMap(v => [svg('line', { class: 'axis', x1: 40, x2: 312, y1: y(v), y2: y(v) }), svg('text', { x: 34, y: y(v) + 4, 'text-anchor': 'end' }, round1(v))]),
    svg('polyline', { class: 'trace', points: points.map(p => `${x(p)},${y(p.value)}`).join(' ') }),
    ...points.flatMap(p => [svg('circle', { class: 'dot', cx: x(p), cy: y(p.value), r: 4 }),
      svg('circle', { cx: x(p), cy: y(p.value), r: 14, fill: 'transparent', onclick: () => toast(`${p.label}: ${round1(p.value)} ${unitName}`) })]),
    svg('text', { x: 40, y: 124 }, points[0].label),
    svg('text', { x: 312, y: 124, 'text-anchor': 'end' }, points.at(-1).label));
  return card(h('h2', null, title), muted(`Latest ${round1(values.at(-1))} ${unitName}`), chart);
}

const legend = () => h('div', { class: 'legend' }, [['visit', 'Visit'], ['miss', 'Lazy'], ['excused', 'Excused'], ['off', 'Off'], ['blank', 'Not logged']].map(([c, t]) => h('span', null, h('i', { class: c }), t)));

// 26 weeks, one column each, Monday at the top.
function heatmap(now) {
  const start = V3.addDays(V3.monday(now), -7 * 25);
  const cells = [];
  let month = '';
  for (let week = 0; week < 26; week++) {
    const first = V3.addDays(start, week * 7);
    const name = pretty(V3.addDays(first, 6), { month: 'short' });
    const crowded = week === 0 && pretty(V3.addDays(first, 13), { month: 'short' }) !== name;
    if (name !== month && week < 25 && !crowded) { month = name; cells.push(svg('text', { x: week * 12, y: 9 }, name)); }
    for (let i = 0; i < 7; i++) {
      const d = V3.addDays(first, i);
      if (d > now) continue;
      const day = find('Days', d);
      cells.push(svg('rect', { class: dayClass(day) || 'blank', x: week * 12, y: 14 + i * 12, width: 10, height: 10, rx: 2, onclick: () => toast(`${pretty(d)}: ${day?.status || 'not logged'}`) }));
    }
  }
  return card(h('h2', null, 'Last 26 weeks'), svg('svg', { viewBox: '0 0 312 98', class: 'chart heat', role: 'img', 'aria-label': 'Attendance heatmap; open Calendar for each day' }, ...cells), legend());
}

async function importFile(input) {
  const file = input.files[0];
  if (!file) return;
  let changes;
  try {
    changes = JSON.parse(await file.text()).changes;
    if (!changes.every(c => V3.TABS.hasOwnProperty(c.tab) && c.row.id && c.row.updatedAt)) throw new Error();
  } catch (e) { return toast('That is not a history file'); }
  const known = new Set(Object.keys(V3.TABS).flatMap(t => data[t].map(r => `${t}|${r.id}`)));
  const added = changes.filter(c => !known.has(V3.key(c)));
  await run('outbox', 'readwrite', s => { added.forEach(c => s.put(c, V3.key(c))); });
  outbox = outbox.concat(added);
  refresh();
  input.blur();
  local.imported = true;
  await put('local', local);
  toast(`Rows added: ${added.length}`);
  render();
  sync();
}

function weightField(date) {
  return h('input', { inputmode: 'decimal', placeholder: 'Weight, kg', 'aria-label': `Weight in kg, ${pretty(date)}`, value: find('Weight', date)?.kg || '',
    onchange: async e => {
      const value = e.target.value.trim().replace(',', '.');
      if (!(Number(value) >= 30 && Number(value) <= 250)) return toast('Enter a weight in kg');
      e.target.defaultValue = e.target.value;
      await save('Weight', date, { date, kg: value });
      toast('Weight saved');
    } });
}

// ---- screens
const screens = {
  setup() {
    const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone || ['localhost', '127.0.0.1'].includes(location.hostname);
    if (!installed) return ['CoreStack', [muted('Stack your days.'), card(h('h2', null, 'Install first'), muted('Tap Share, then Add to Home Screen, and open CoreStack from its icon. Set-up is saved only there.'))]];
    const url = h('input', { type: 'url', autocomplete: 'off', required: true });
    const secret = h('input', { type: 'password', autocomplete: 'off', required: true });
    const form = h('form', { class: 'card', onsubmit: async e => {
      e.preventDefault();
      if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url.value.trim())) return toast('That is not an Apps Script /exec address');
      setup = { url: url.value.trim(), secret: secret.value.trim() };
      await sync();
      if (snapshot) { await put('setup', setup); screen = 'home'; render(); }
      else { setup = null; toast(message || 'Could not connect'); }
    } }, h('label', null, 'Web app address', url), h('label', null, 'Secret', secret), h('button', { class: 'primary' }, 'Connect'), muted('Needs signal. Downloads your routine and history.'));
    return ['Set up', [form]];
  },

  home() {
    const now = today();
    workDate = now;
    const day = find('Days', now);
    const rest = resting(day);
    const routine = dayDone(now);
    const list = exercises(routine).filter(e => !e.optional);
    const exDone = list.filter(e => handled(now, e)).length;
    const finished = local.finished[now] || (list.length > 0 && exDone === list.length);
    const content = contentToday();
    const closed = find('FoodDays', now)?.done === '1';
    const weighed = find('Weight', now);
    const left = [!rest && list.length && !finished && 'workout', !closed && 'close diet', content.total > content.done && `${content.total - content.done} ${content.total - content.done === 1 ? 'task' : 'tasks'}`, !weighed && 'weigh-in'].filter(Boolean);
    const tile = (name, note, done, total, onclick) => button([ring(done, total), h('strong', null, name), h('small', null, note)], onclick);

    // One blank past day is asked about per day, from the cut-over date.
    const cutover = find('Settings', 'cutover')?.value;
    let blank;
    if (cutover && local.asked !== now) for (let d = cutover; d < now; d = V3.addDays(d, 1)) if (!find('Days', d)?.status) { blank = d; break; }

    const answer = async status => { workDate = blank; await markDay({ status, status_source: 'manual' }); local.asked = now; await put('local', local); render(); };
    const average = V3.weightAverage(data.Weight, now);
    const kg = h('input', { inputmode: 'decimal', placeholder: 'Today’s weight, kg', 'aria-label': 'Today’s weight in kg', value: weighed?.kg || '' });
    kg.onchange = async () => {
      const value = kg.value.trim().replace(',', '.');
      if (!(Number(value) >= 30 && Number(value) <= 250)) return;
      kg.defaultValue = kg.value; await save('Weight', now, { date: now, kg: value }); toast('Weight saved');
    };
    const week = V3.week(data.Days, V3.monday(now), target());
    const streak = V3.streak(data.Days, now, target());
    const cost = V3.cost(data.Memberships, data.Days);
    const slabs = Math.max(week.target, week.visits);
    const strip = h('div', { class: 'strip' }, [-6, -5, -4, -3, -2, -1, 0].map(n => V3.addDays(now, n)).map(d => dayCell(d, `${V3.dayName(d)[0]} ${V3.parse(d).getDate()}`, () => openWorkout(d))));
    strip.childNodes.forEach((cell, n) => { const d = V3.addDays(now, n - 6); if (!find('Days', d)?.status) cell.classList.add('blank'); });
    const next = rest || !list.length ? null
      : button(finished ? 'View today’s workout' : exDone || worked(now) ? `Resume workout · ${exDone} of ${list.length}` : `Start ${weekdayName(routine)} workout`, () => openWorkout(now), { class: finished ? 'wide' : 'primary wide' });
    return [pretty(now), [
      h('section', { class: 'card lime hero' },
        h('div', { class: 'row' },
          h('div', { class: 'grow' }, h('small', null, week.target ? 'Visits this week' : 'Visits, no target this week'), h('p', { class: 'big' }, `${week.visits} of ${week.target}`),
            streak ? muted(`${streak}-week streak`) : null),
          h('div', { class: 'stack', role: 'img', 'aria-label': `${week.visits} of ${week.target} visits` },
            Array.from({ length: slabs }, (_, i) => { const slab = h('span', { class: i < week.visits ? 'on' : '' }); slab.style.width = `${100 - 48 * i / Math.max(1, slabs - 1)}%`; return slab; }))),
        h('p', { class: 'lead' }, left.length ? `Left today: ${left.join(' · ')}` : 'All done for today', rest ? ` (marked ${day.status})` : !list.length ? ' (rest day)' : ''),
        next),
      blank ? card(h('h2', null, `What happened on ${pretty(blank)}?`),
        h('div', { class: 'choices' }, (V3.dayName(blank) === 'Sun' ? ['Weekly Off', 'Attended', 'Lazy'] : ['Attended', 'Lazy', 'Weekly Off']).map(s => button(s, () => answer(s)))),
        h('select', { 'aria-label': 'Day status', onchange: e => { if (e.target.value) { e.target.blur(); answer(e.target.value); } } }, ['', ...V3.STATUSES].map(s => h('option', { value: s }, s || 'Something else…')))) : null,
      h('div', { class: 'tiles' },
        tile('Workout', rest ? day.status : list.length ? `${exDone} of ${list.length}` : 'Rest day', rest ? 0 : exDone, rest ? 0 : list.length, () => openWorkout(now)),
        tile('Diet', closed ? 'Day done' : `${Math.round(V3.foodTotals(data.Meals, now).protein)} g protein`, closed ? 5 : proteinParts(now), 5, () => openDiet(now)),
        tile('Content', content.total ? `${content.done} of ${content.total}` : 'Nothing due', content.done, content.total, () => { screen = 'content'; render(); scrollTo(0, 0); })),
      card(strip, cost && cost.each != null ? muted(cost.toGo ? `₹${Math.round(cost.each)} a visit · ${cost.toGo} more to reach ₹100` : `₹${Math.round(cost.each)} a visit · you beat ₹100`) : null),
      card(h('div', { class: 'row' }, h('div', { class: 'grow' }, kg), button('Save weight', async () => {
        const value = kg.value.trim().replace(',', '.');
        if (!(Number(value) >= 30 && Number(value) <= 250)) return toast('Enter a weight in kg');
        kg.blur(); kg.defaultValue = kg.value; await save('Weight', now, { date: now, kg: value }); toast('Weight saved'); render();
      })), muted(average ? `7-day average ${average.toFixed(1)} kg` : 'Weigh in on 3 or more mornings a week')),
    ]];
  },

  workout() {
    const d = find('Days', workDate);
    const list = dayList(workDate, routineDay);
    const main = list.filter(e => !e.optional);
    const count = main.filter(e => handled(workDate, e)).length;
    const line = weekLine();
    return [pretty(workDate), [
      workDate < today() ? h('div', { class: 'card lime' }, h('h2', null, d?.status ? `Marked ${d.status}` : 'What happened this day?'),
        h('div', { class: 'choices' }, V3.STATUSES.map(s => button(s, async () => { await markDay({ status: s, status_source: 'manual' }); render(); }, { class: d?.status === s && dayClass(d), 'aria-pressed': String(d?.status === s) })))) : null,
      main.length ? h('div', { class: workDate < today() ? 'progress' : 'progress lime' }, h('small', null, count === main.length ? 'All exercises done' : 'Exercises done'), h('p', { class: 'big' }, `${count} of ${main.length}`), bar(count, main.length, 'Workout progress')) : muted('No exercises for this day'),
      resting(d) && workDate === today() ? muted(`Marked ${d.status}. Ticking a set keeps that; change it under Day options.`) : null,
      list.length ? muted(`${weekdayName(routineDay)} · ${main.length} exercises${list.length > main.length ? ` + ${list.length - main.length} optional` : ''}`) : null,
      ...cards(main),
      list.length > main.length ? fold('optional', {}, `Optional exercises (${list.length - main.length})`, ...cards(list.filter(e => e.optional))) : null,
      fold('options', { class: 'card' }, 'Day options: routine, status, off-gym',
        h('label', null, 'Routine', h('select', { onchange: async e => { e.target.blur(); routineDay = local.routine[workDate] = e.target.value; await put('local', local); render(); } },
          V3.DAYS.map(x => h('option', { value: x, selected: x === routineDay }, x === 'Sun' ? 'Sunday (rest)' : weekdayName(x))))),
        statusSelect(),
        button('Edit this routine', () => openRoutine(routineDay)),
        button('Not at the gym (home or hotel)', async () => { await markDay({ off_gym: d?.off_gym === '1' ? '' : '1' }); render(); }, { 'aria-pressed': String(d?.off_gym === '1') })),
      workDate < today() ? card(h('div', { class: 'row' }, h('div', { class: 'grow' }, weightField(workDate)), button('Diet for this day', () => openDiet(workDate)))) : null,
      line ? card(h('small', null, 'This week'), h('p', null, line)) : null,
      list.length ? button('Finish workout', async () => { local.finished[workDate] = true; await setRest(null); screen = 'summary'; render(); scrollTo(0, 0); }, { class: 'primary' }) : null,
    ]];
  },

  routine() {
    const list = exercises(editDay);
    const name = h('input', { placeholder: 'New exercise name', 'aria-label': 'New exercise name', maxlength: '100' });
    return ['Edit routine', [
      h('label', null, 'Day', h('select', { onchange: e => { e.target.blur(); openRoutine(e.target.value); } }, V3.DAYS.map(x => h('option', { value: x, selected: x === editDay }, weekdayName(x))))),
      ...(list.length ? list.map(exerciseForm) : [muted('No exercises for this day')]),
      h('form', { class: 'card', onsubmit: async e => {
        e.preventDefault();
        const text = name.value.trim(), base = V3.slug(text);
        if (!base) return toast('Write the exercise name');
        if (exercises(editDay).some(x => x.name.toLowerCase() === text.toLowerCase())) return toast('Already in this day');
        let slug = base, n = 1;
        while (find('Routine', `${editDay}|${slug}`)) slug = `${base}-${++n}`;
        const id = `${editDay}|${slug}`;
        const order = String(Math.max(0, ...rows('Routine').map(r => Number(r.order) || 0)) + 1);
        name.value = name.defaultValue = '';
        name.blur();
        await save('Routine', id, { day: editDay, exercise_id: slug, order, name: text, sets: '3', reps_range: '8-12', field_type: TYPES[0], step: '2.5', rest: '', optional: '', superset: '', swap: '', tip: '' });
        opened.add(`edit|${id}`);
        render();
      } }, h('h2', null, 'Add an exercise'), name, h('button', { class: 'primary' }, 'Add')),
      muted('Renaming keeps that exercise’s history. To change to a different exercise, remove it and add the new one.'),
    ]];
  },

  summary() {
    const done = dayList(workDate, routineDay).map(ex => ({ ex, pick: chosen(ex) })).filter(x => setsOn(workDate, x.ex.day, x.pick.id).length);
    const sets = rows('Sets').filter(s => s.date === workDate).length;
    return ['Workout summary', [
      h('div', { class: 'stats two' }, card(h('small', null, 'Exercises'), h('p', { class: 'big' }, String(done.length))), card(h('small', null, 'Sets'), h('p', { class: 'big' }, String(sets)))),
      done.length ? card(...done.map(({ ex, pick }) => h('div', null, h('p', null, pick.name), h('small', null, verdict(workDate, ex.day, pick.id, ex.field_type, ex.reps_range, ex.step))))) : muted('No sets ticked yet'),
      weekCard(today()),
      button('Done', () => { screen = 'home'; render(); scrollTo(0, 0); }, { class: 'primary' }),
      button('Back to the workout', () => { screen = 'workout'; render(); }),
    ]];
  },

  calendar() {
    month = month || today().slice(0, 7) + '-01';
    const shift = n => { const d = V3.parse(month); d.setMonth(d.getMonth() + n); month = V3.iso(d); render(); };
    const cells = [];
    for (let i = 0; i < (V3.parse(month).getDay() + 6) % 7; i++) cells.push(h('span'));
    for (let d = month; d.slice(0, 7) === month.slice(0, 7); d = V3.addDays(d, 1)) {
      const cell = dayCell(d, String(V3.parse(d).getDate()), () => openWorkout(d));
      if (d <= today() && !find('Days', d)?.status) cell.classList.add('blank');
      cells.push(cell);
    }
    const inMonth = rows('Days').filter(d => d.date.slice(0, 7) === month.slice(0, 7));
    const visits = inMonth.filter(V3.isVisit).length, lazy = inMonth.filter(d => d.status === 'Lazy').length;
    return [pretty(month, { month: 'long', year: 'numeric' }), [
      lead(`Visits in ${pretty(month, { month: 'long' })}`, String(visits), muted(`${lazy} lazy`)),
      h('div', { class: 'row' }, button('‹ Earlier', () => shift(-1)), h('span', { class: 'grow' }), button('Later ›', () => shift(1))),
      card(h('div', { class: 'grid' }, ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(x => h('small', null, x)), cells)),
      legend(),
      muted('W workout, D diet day done, C content done. Tap a day to view or fill it in.'),
    ]];
  },

  diet() {
    const sum = V3.foodTotals(data.Meals, foodDate);
    const meals = rows('Meals').filter(m => m.date === foodDate);
    const closed = find('FoodDays', foodDate)?.done === '1';
    const input = (type, placeholder, extra) => h('input', { inputmode: type, placeholder, 'aria-label': placeholder, maxlength: '100', ...extra });
    const kept = (id, type, placeholder, first = '') => input(type, placeholder, { value: mealDraft[id] ?? first, oninput: e => { mealDraft[id] = e.target.value; } });
    const name = kept('name', 'text', 'Meal, e.g. dal'), qty = kept('qty', 'decimal', 'Quantity', '1'), per = kept('unit', 'text', 'Unit, e.g. roti');
    const kcal = kept('kcal', 'decimal', 'Total kcal'), protein = kept('protein', 'decimal', 'Total protein, g');
    const keep = h('input', { type: 'checkbox', checked: true });
    const field = (text, el) => h('label', { class: 'grow' }, text, el);
    const number = field => Number((field === kcal || field === protein ? field.value.replace(/,(?=\d{3}\b)/g, '') : field.value).trim().replace(',', '.'));
    const form = h('form', { class: 'card', onsubmit: async e => {
      e.preventDefault();
      const n = number(qty), k = number(kcal), p = number(protein), meal = name.value.trim();
      if (!meal || !(n > 0) || !(k >= 0) || !(p >= 0) || !kcal.value || !protein.value) return toast('Fill in name, quantity, kcal and protein');
      if (keep.checked) {
        const old = rows('SavedMeals').find(m => m.name.toLowerCase() === meal.toLowerCase());
        await save('SavedMeals', old?.id || crypto.randomUUID(), { name: meal, portion: per.value.trim(), kcal: round1(k / n), protein_g: round1(p / n) });
      }
      document.activeElement.blur();
      mealDraft = {};
      form.reset();
      await addMeal(meal, n, per.value.trim(), k, p);
    } }, h('h2', null, 'New meal'), field('Meal', name), h('div', { class: 'row' }, field('Quantity', qty), field('Unit', per)), h('div', { class: 'row' }, field('Total kcal', kcal), field('Protein, g', protein)),
      h('label', { class: 'row' }, keep, 'Save for one-tap repeats'), h('button', { class: 'primary' }, 'Add meal'));
    return ['Diet', [
      h('label', null, 'Day', h('input', { type: 'date', value: foodDate, max: today(), onchange: e => { if (e.target.value && e.target.value <= today()) { foodDate = e.target.value; e.target.blur(); render(); } } })),
      lead('Protein', `${Math.round(sum.protein)} of ${goal('protein')} g`, bar(sum.protein, goal('protein'), 'Protein against target'),
        muted(`${Math.round(sum.kcal)} of ${goal('kcal')} kcal`), bar(sum.kcal, goal('kcal'), 'Calories against target'),
        button(closed ? 'Day done ✓' : 'Day done', async () => { await save('FoodDays', foodDate, { date: foodDate, done: closed ? '' : '1' }); render(); }, { 'aria-pressed': String(closed) })),
      meals.length ? card(...meals.map(m => h('div', { class: 'row' }, h('div', { class: 'grow' }, h('p', null, m.name), h('small', null, `${m.qty} ${m.unit} · ${m.kcal} kcal · ${m.protein_g} g`)),
        button('Remove', () => remove('Meals', m.id))))) : muted('Nothing logged for this day'),
      rows('SavedMeals').length ? card(h('h2', null, 'Saved meals'), ...rows('SavedMeals').sort((a, b) => a.name.localeCompare(b.name)).map(m => {
        const count = input('decimal', 'Quantity', { value: '1' });
        return h('div', { class: 'row' }, h('div', { class: 'grow' }, h('p', null, m.name), h('small', null, `per ${m.portion || 'portion'}: ${m.kcal} kcal · ${m.protein_g} g`)),
          h('div', { class: 'qty' }, count),
          button('Add', () => { const n = number(count); if (!(n > 0)) return toast('Enter a quantity'); count.blur(); addMeal(m.name, n, m.portion, n * m.kcal, n * m.protein_g); }, { 'aria-label': `Add ${m.name}` }));
      })) : null,
      rows('SavedMeals').length ? fold('newmeal', {}, 'Add a new meal', form) : form,
    ]];
  },

  content() {
    const now = today();
    const task = h('input', { placeholder: 'What needs doing?', 'aria-label': 'Task', maxlength: '200', value: taskDraft, oninput: e => { taskDraft = e.target.value; } });
    const when = h('input', { type: 'date', value: now, 'aria-label': 'Date' });
    const all = rows('Todos').sort((a, b) => a.date.localeCompare(b.date));
    const line = t => h('div', { class: 'row' },
      button('✓', async () => { await save('Todos', t.id, { done_date: t.done_date ? '' : now }); render(); }, { class: 'check', 'aria-pressed': String(!!t.done_date), 'aria-label': `${t.task} done` }),
      h('div', { class: 'grow' }, h('p', { class: t.done_date ? 'done' : '' }, t.task), h('small', null, `${pretty(t.date)}${!t.done_date && t.date < now ? ' · carried over' : ''}`)),
      button('Remove', () => remove('Todos', t.id)));
    const group = (title, list) => list.length ? card(h('h2', null, title), ...list.map(line)) : null;
    const open = all.filter(t => !t.done_date && t.date <= now);
    return ['Content', [
      lead('Tasks left today', String(open.length)),
      group('To do', open) || card(muted('Nothing to do today')),
      h('form', { class: 'card', onsubmit: async e => {
        e.preventDefault();
        if (!task.value.trim() || !when.value) return toast('Write a task and pick a date');
        document.activeElement.blur();
        const entry = { date: when.value, task: task.value.trim(), done_date: '' };
        const sent = e.target;
        await save('Todos', crypto.randomUUID(), entry);
        taskDraft = '';
        sent.reset();
        task.value = task.defaultValue = '';
        render();
      } }, task, when, h('button', { class: 'primary' }, 'Add')),
      group('Coming up', all.filter(t => !t.done_date && t.date > now)),
      group('Done in the last 7 days', all.filter(t => t.done_date && t.done_date >= V3.addDays(now, -6)).reverse()),
    ]];
  },

  dashboard() {
    const now = today(), start = V3.monday(now);
    const cost = V3.cost(data.Memberships, data.Days);
    const average = V3.weightAverage(data.Weight, now);
    const food = V3.foodAverage(data.Meals, data.FoodDays, now);
    const stat = (label, value, note) => card(h('small', null, label), h('p', { class: 'big' }, value), h('small', null, note));
    const weeks = Array.from({ length: 12 }, (_, i) => V3.addDays(start, -7 * (11 - i)));
    const label = d => pretty(d, { day: 'numeric', month: 'short' });
    const firstDay = rows('Days').map(d => d.date).sort()[0];
    // Full weeks only, so a part-week never drags the average down.
    const average4 = from => Array.from({ length: 4 }, (_, i) => V3.week(data.Days, V3.addDays(start, -7 * (from + i)), target()).visits).reduce((a, b) => a + b, 0) / 4;
    const tracked = firstDay ? Math.floor((V3.parse(start) - V3.parse(V3.monday(firstDay))) / 6048e5) - (V3.dayName(firstDay) === 'Mon' ? 0 : 1) : 0;
    const names = new Map(data.Routine.flatMap(r => [[r.exercise_id, r.name], ...(r.swap ? [[V3.slug(r.swap), r.swap]] : [])]));
    const lines = V3.strength(data.Sets);
    const recent = [...lines].sort((a, b) => b.points.at(-1).date.localeCompare(a.points.at(-1).date));
    const picked = lines.find(l => l.id === screens.exercise) || recent[0];
    const row = l => button([
      h('span', null, names.get(l.id) || l.id),
      h('small', null, `${l.latest} ${unit[l.measure]} · best ${l.best}${l.latest !== l.first ? ` · ${l.latest > l.first ? '+' : ''}${Math.round((l.latest - l.first) * 10) / 10} since start` : ''}`)],
      () => { screens.exercise = l.id; render(); }, { class: 'line', 'aria-pressed': String(l === picked) });
    const days = cost && cost.end >= now ? Math.round((V3.parse(cost.end) - V3.parse(now)) / 864e5) : null;
    return ['Dashboard', [
      weekCard(now),
      cost ? card(h('h2', null, 'Membership value'),
        h('p', { class: 'big' }, cost.each != null ? `₹${Math.round(cost.each)} a visit` : 'No visits yet'),
        bar(cost.visits, cost.goal, 'Visits towards ₹100 each'),
        muted(cost.toGo ? `${cost.visits} of ${cost.goal} visits to reach ₹100 each` : `${cost.visits} visits. ₹100 beaten`),
        days != null && cost.toGo && Math.ceil(cost.toGo / Math.max(1, Math.ceil(days / 7))) <= target() ? muted(`About ${Math.ceil(cost.toGo / Math.max(1, Math.ceil(days / 7)))} ${Math.ceil(cost.toGo / Math.max(1, Math.ceil(days / 7))) === 1 ? 'visit' : 'visits'} a week gets you there`) : null,
        days != null ? muted(`${days} ${days === 1 ? 'day' : 'days'} left, to ${pretty(cost.end, { day: 'numeric', month: 'short', year: 'numeric' })}`) : muted('Membership has ended')) : null,
      h('div', { class: 'stats' },
        stat('This month', String(rows('Days').filter(d => V3.isVisit(d) && d.date.slice(0, 7) === now.slice(0, 7)).length), 'visits'),
        stat('Weight', average ? average.toFixed(1) : '—', 'kg, 7-day'),
        stat('Protein', food ? String(Math.round(food.protein)) : '—', food ? `of ${goal('protein')} g` : 'close a day')),
      card(h('h2', null, 'Consistency'),
        tracked >= 4 ? muted(`${average4(1).toFixed(1)} visits a week over the last 4 full weeks${tracked >= 8 ? `, ${average4(5).toFixed(1)} in the 4 before` : ''}`) : muted('A 4-week average appears after 4 full weeks'),
        ...barChart('Visits each week', weeks.map(w => { const v = V3.week(data.Days, w, target()); return { label: label(w), value: v.visits, goal: firstDay && firstDay <= V3.addDays(w, 6) ? v.target : 0 }; })).childNodes,
        h('small', null, `${rows('Days').filter(V3.isVisit).length} visits in all · bars are labelled by week start · the line is the target`)),
      picked ? lineChart(`${picked.measure === 'assistance' ? 'Least assistance' : 'Best set'}: ${names.get(picked.id) || picked.id}`, picked.points.map(p => ({ ...p, label: label(p.date) })), unit[picked.measure]) : null,
      picked ? card(h('h2', null, 'Strength'), ...recent.slice(0, 5).map(row), recent.length > 5 ? fold('lifts', {}, `All exercises (${recent.length})`, ...recent.slice(5).map(row)) : null)
        : card(h('h2', null, 'Strength'), muted('Appears after your first logged workout')),
      lineChart('Weight, 90 days', rows('Weight').filter(w => w.date >= V3.addDays(now, -89)).sort((a, b) => a.date.localeCompare(b.date)).map(w => ({ date: w.date, label: label(w.date), value: Number(w.kg) })), 'kg'),
      heatmap(now),
    ]];
  },

  settings() {
    const input = h('input', { inputmode: 'numeric', value: String(target()), 'aria-label': 'Weekly visit target' });
    const rejected = outbox.filter(c => c.rejected);
    return ['Settings', [
      card(h('h2', null, 'Your routine'), muted('Exercises, sets, rest time, tips and supersets.'), button('Edit routine', () => openRoutine(V3.dayName(today())))),
      card(h('h2', null, 'Weekly visit target'), h('div', { class: 'row' }, h('div', { class: 'grow' }, input), button('Save', async () => {
        const n = Number(input.value);
        if (!(Number.isInteger(n) && n >= 1 && n <= 6)) return toast('Choose 1 to 6');
        input.blur(); input.defaultValue = input.value; await save('Settings', 'target', { value: String(n) }); toast('Saved'); render();
      }))),
      card(h('h2', null, 'Daily targets'), ...[['protein', 'Protein, g (120 or more)', 120], ['kcal', 'Calories, kcal (1,700 or more)', 1700]].map(([id, label, min]) => {
        const field = h('input', { inputmode: 'numeric', value: String(goal(id)) });
        return h('div', { class: 'row' }, h('div', { class: 'grow' }, h('label', null, label, field)), button('Save', async () => {
          if (!(Number(field.value) >= min && Number(field.value) <= 10000)) return toast(`Enter ${min} to 10000`);
          field.blur(); field.defaultValue = field.value; await save('Settings', id, { value: String(Number(field.value)) }); toast('Saved'); render();
        }));
      })),
      card(h('h2', null, 'Your data'), muted(local.synced ? `Last saved to the Sheet ${new Date(local.synced).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · ${outbox.length} waiting` : 'Not saved to the Sheet yet'),
        button('Sync now', () => sync(true)), button('Export a copy', () => {
        const file = new File([JSON.stringify({ data, unsent: outbox }, null, 1)], `corestack-export-${today()}.json`, { type: 'application/json' });
        if (navigator.canShare?.({ files: [file] })) return navigator.share({ files: [file] }).catch(() => {});
        h('a', { href: URL.createObjectURL(file), download: file.name }).click();
      })),
      local.imported ? null : fold('import', { class: 'card' }, 'Import v2 history', h('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'History file', onchange: e => importFile(e.target) }), muted('Once only. Adds what is missing and never overwrites.')),
      card(h('h2', null, `CoreStack, version ${VERSION}`), button('Share a report', report), muted('App and phone details and recent errors. No entries, address or secret.')),
      rejected.length ? card(h('h2', null, 'Rejected changes'), rejected.map(c => muted(`${c.tab}: ${c.row.id}`)), muted('Check the phone’s date and time, then edit the entry again.')) : null,
    ]];
  },
};

// Diagnostics for fixing a fault: deliberately holds no entries, address or secret.
function report() {
  const probe = h('div', { class: 'probe' });
  document.body.append(probe);
  const insets = getComputedStyle(probe);
  const info = { version: VERSION, when: new Date().toISOString(), device: navigator.userAgent, standalone: !!navigator.standalone,
    viewport: `${innerWidth}x${innerHeight}`, safe: `${insets.paddingTop} ${insets.paddingBottom}`, online: navigator.onLine,
    worker: !!navigator.serviceWorker?.controller, waiting: outbox.filter(c => !c.rejected).length, rejected: outbox.filter(c => c.rejected).length, synced: local.synced || null, errors };
  probe.remove();
  const file = new File([JSON.stringify(info, null, 1)], `corestack-report-${today()}.json`, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) return navigator.share({ files: [file] }).catch(() => {});
  h('a', { href: URL.createObjectURL(file), download: file.name }).click();
}

const ICONS = { home: 'M3 11l9-8 9 8v10h-6v-6H9v6H3z', calendar: 'M4 5h16v16H4zM4 10h16M8 3v4M16 3v4', dashboard: 'M5 20V11M12 20V4M19 20v-6', settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M16 4v6M8 14v6' };

const backTo = () => screen === 'routine' ? cameFrom : screen === 'diet' && dietFrom === 'workout' ? 'workout'
  : ['workout', 'summary'].includes(screen) && fromCalendar ? 'calendar' : 'home';
let drawnOn, drawnScreen;
function render() {
  if (!setup) screen = 'setup';
  const was = document.activeElement?.closest?.('button');
  const name = b => b.getAttribute('aria-label') || b.textContent;
  const [title, children] = screens[screen]();
  $('title').textContent = title;
  document.body.classList.toggle('home', screen === 'home');
  const inner = ['workout', 'diet', 'content', 'summary', 'routine'].includes(screen);
  $('back').hidden = !inner;
  $('back').textContent = { home: '‹ Home', calendar: '‹ Calendar' }[backTo()] || '‹ Back';
  $('main').replaceChildren(...children.filter(Boolean));
  $('tabs').hidden = screen === 'setup';
  $('tabs').replaceChildren(...[['home', 'Home'], ['calendar', 'Calendar'], ['dashboard', 'Dashboard'], ['settings', 'Settings']].map(([id, label]) =>
    button([svg('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, svg('path', { d: ICONS[id] })), label], () => { screen = id; render(); scrollTo(0, 0); }, { 'aria-current': screen === id || (id === 'home' && inner) ? 'page' : false })));
  if (was) (drawnScreen !== screen ? $('title') : [...document.querySelectorAll('button')].find(b => name(b) === name(was)))?.focus({ preventScroll: true });
  drawnScreen = screen;
  drawnOn = today();
  status();
}

let tapped = {};
document.addEventListener('click', e => {
  const b = e.target.closest?.('form button:not([type=button]), button[aria-label$=" done"]');
  if (!b) return;
  const what = `${b.closest('[data-id]')?.dataset.id}|${b.getAttribute('aria-label') || b.textContent}`; // same button, even after a redraw
  if (what === tapped.what && e.timeStamp - tapped.at < 500) { e.preventDefault(); e.stopPropagation(); return; }
  tapped = { what, at: e.timeStamp };
}, true);
addEventListener('touchstart', () => {}, { passive: true }); // iOS shows :active only with a touch listener
$('back').onclick = () => { screen = backTo(); render(); scrollTo(0, 0); };
addEventListener('online', () => sync());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (screen === 'diet' && openedOn !== today()) openDiet(today());
  else if (!['workout', 'summary'].includes(screen) && drawnOn !== today()) render();
  if (['workout', 'summary'].includes(screen) && wasToday && workDate !== today() && new Date().getHours() >= 4) { screen = 'home'; render(); }
  sync();
});
if (navigator.serviceWorker) {
  const had = navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then(r => document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && r.update().catch(() => {})));
  navigator.serviceWorker.addEventListener('controllerchange', () => had && screen === 'home' && !typing() && location.reload());
}
navigator.storage?.persist?.();

(async () => {
  try {
    [setup, snapshot, local] = await Promise.all([get('setup'), get('snapshot'), get('local')]);
    local = { swap: {}, skip: {}, finished: {}, drafts: {}, routine: {}, ...local };
    outbox = await run('outbox', 'readonly', s => s.getAll());
  } catch (e) {
    note(`start: ${e.message}`);
    $('main').replaceChildren(card(h('h2', null, 'Could not open your saved data'), muted('Nothing has been deleted. Close the app and open it again.'), button('Try again', () => location.reload(), { class: 'primary' })));
    return;
  }
  if (local.version !== VERSION) { // a newer script may accept what an older one refused
    for (const c of outbox.filter(c => c.rejected)) { delete c.rejected; await run('outbox', 'readwrite', s => s.put(c, V3.key(c))); }
    local.version = VERSION;
    await put('local', local);
  }
  refresh();
  render();
  if (local.rest) setRest(local.rest);
  sync();
})();
