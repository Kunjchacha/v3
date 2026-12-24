const $ = id => document.getElementById(id);

// ---- storage: 'kv' holds setup, the Sheet's copy and local choices; 'outbox' holds unsent changes
const db = new Promise((ok, no) => {
  const r = indexedDB.open('v3', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('outbox'); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
async function run(store, mode, fn) {
  const t = (await db).transaction(store, mode);
  const r = fn(t.objectStore(store));
  return new Promise((ok, no) => { t.oncomplete = () => ok(r && r.result); t.onerror = t.onabort = () => no(t.error); });
}
const get = key => run('kv', 'readonly', s => s.get(key));
const put = (key, value) => run('kv', 'readwrite', s => s.put(value, key));

let setup, snapshot, local, outbox = [], data = V3.merge(null, []);
let screen = 'home', workDate, routineDay, month, message = '', lastStamp = 0;
const drafts = {};

const today = () => V3.iso(new Date());
let foodDate, openedOn, mealDraft = {};
const rows = tab => V3.live(data[tab]);
const find = (tab, id) => rows(tab).find(r => r.id === id);
const target = () => Number(find('Settings', 'target')?.value || 6);
const pretty = (d, options) => V3.parse(d).toLocaleDateString('en-GB', options || { weekday: 'short', day: 'numeric', month: 'short' });
const refresh = () => { data = V3.merge(snapshot, outbox); };

async function save(tab, id, fields) {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  const old = outbox.find(c => V3.key(c) === `${tab}|${id}`);
  const change = { tab, row: { ...old?.row, deleted: '', ...fields, id, updatedAt: String(lastStamp) } };
  await run('outbox', 'readwrite', s => s.put(change, V3.key(change)));
  outbox = outbox.filter(c => c !== old).concat(change);
  refresh();
  clearTimeout(save.timer);
  save.timer = setTimeout(sync, 2000);
}

// ---- sync
let busy = false, again = false;
async function sync() {
  if (!setup) return;
  if (busy) { again = true; return; }
  busy = true;
  message = 'Saving…';
  status();
  try {
    const changes = outbox.filter(c => !c.rejected).slice(0, 500);
    // text/plain keeps this a simple request: Apps Script cannot answer a CORS preflight
    const res = await fetch(setup.url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ secret: setup.secret, schema: V3.SCHEMA, changes }), signal: AbortSignal.timeout?.(45000) });
    const reply = await res.json();
    if (!reply.ok) throw new Error(reply.error);
    const { done, rejected } = V3.settle(outbox, reply.results);
    for (const c of outbox.filter(c => rejected.includes(V3.key(c)))) {
      c.rejected = true;
      await run('outbox', 'readwrite', s => s.put(c, V3.key(c)));
    }
    // Checked and deleted in one transaction, so a save made meanwhile is never dropped.
    const sent = new Map(changes.map(c => [V3.key(c), c.row.updatedAt]));
    await run('outbox', 'readwrite', s => { done.forEach(k => { s.get(k).onsuccess = e => { if (e.target.result?.row.updatedAt === sent.get(k)) s.delete(k); }; }); });
    outbox = outbox.filter(c => !(done.includes(V3.key(c)) && c.row.updatedAt === sent.get(V3.key(c))));
    if (changes.length === 500) again = true; // a long import goes in batches
    snapshot = reply.data;
    await put('snapshot', snapshot);
    refresh();
    message = '';
  } catch (e) {
    message = ['TypeError', 'TimeoutError', 'AbortError'].includes(e.name) ? 'offline' : `Not saved yet (${e.message})`;
  }
  busy = false;
  // Rebuilding the screen would close the keyboard, so wait if a field has focus.
  if (typing()) status(); else render();
  if (again) { again = false; sync(); }
}

// A redraw would close the keyboard or wipe a half-filled form.
const typing = () => document.activeElement?.matches('input,select') ||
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
const muted = text => h('p', { class: 'muted' }, text);

function ring(done, total) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 64 64');
  svg.setAttribute('class', 'ring');
  svg.setAttribute('aria-hidden', 'true');
  const n = Math.max(1, total), length = 2 * Math.PI * 27, gap = n > 1 ? 4 : 0;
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
const fieldsFor = type => type === 'reps' || type === 'seconds' || type === 'steps' || type === 'minutes' ? [type]
  : [type.startsWith('assistance') ? 'assistance' : 'weight', 'reps'];
const unit = { weight: 'kg', assistance: 'assist kg', reps: 'reps', seconds: 'seconds', steps: 'steps', minutes: 'minutes' };
const low = range => parseInt(range, 10) || 0;

function chosen(ex) {
  const swapId = ex.swap && V3.slug(ex.swap);
  const swapped = swapId && (local.swap[`${workDate}|${ex.id}`] ?? rows('Sets').some(s => s.date === workDate && s.routine_day === ex.day && s.exercise_id === swapId));
  return swapped ? { id: swapId, name: ex.swap } : { id: ex.exercise_id, name: ex.name };
}
const setsOn = (date, day, id) => rows('Sets').filter(s => s.date === date && s.routine_day === day && s.exercise_id === id).sort((a, b) => a.set - b.set);

function verdict(date, day, id, type, range, step) {
  const current = setsOn(date, day, id);
  const earlier = V3.sessions(data.Sets, id, date, day);
  const prev = earlier.at(-1) || [];
  const result = V3.compare(prev, current, type, low(range));
  if (result === 'first') return 'First log, starting point saved';
  const first = rows('Sets').map(s => s.date).sort()[0];
  const settled = first && date >= V3.addDays(first, 28);
  const gap = Math.round((V3.parse(date) - V3.parse(prev[0].date)) / 864e5);
  let text = { better: 'Better than last time', same: 'Same as last time', under: 'A bit under last time' }[result];
  if (result === 'under' && gap > 14) text = 'Welcome back';
  if (settled && V3.isBest(V3.sessions(data.Sets, id, date), current, type)) text = 'New best';
  const main = fieldsFor(type)[0];
  const sum = (sets, f) => sets.reduce((t, s) => t + (Number(s[f]) || 0), 0);
  const top = sets => (main === 'assistance' ? Math.min : Math.max)(...sets.map(s => Number(s[main]) || 0));
  const n = Math.min(prev.length, current.length);
  const counted = sets => sum(sets.slice(0, n).filter(s => main !== 'weight' || Number(s.weight) === top(prev)), 'reps');
  const reps = counted(current) - counted(prev);
  const signed = n => `${n > 0 ? '+' : ''}${Math.round(n * 10) / 10}`;
  let change;
  if (main === 'weight' || main === 'assistance') change = top(current) !== top(prev) ? `${signed(top(current) - top(prev))} ${unit[main]}` : reps ? `${signed(reps)} reps at ${top(prev)} kg` : '';
  else change = sum(current, main) !== sum(prev, main) ? `${signed(sum(current, main) - sum(prev, main))} ${unit[main]}` : '';
  const notes = [change && `${change} since ${pretty(prev[0].date)}`,
    current.length < prev.length && `${prev.length - current.length} set fewer`,
    prev[0].routine_day !== day && `compared with ${prev[0].routine_day}`];
  const high = Number(String(range).split('-')[1]);
  if (settled && main === 'weight' && Number(step) && high && current.every(s => Number(s.reps) >= high)) notes.push(`try +${step} kg next time`);
  return [text, ...notes.filter(Boolean)].join(' · ');
}

function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}

async function markDay(fields) {
  const d = find('Days', workDate);
  await save('Days', workDate, { date: workDate, status: d?.status || '', status_source: d?.status_source || '', off_gym: d?.off_gym || '', ...fields });
}

async function tick(ex, pick, numbers, fields) {
  const wasDone = setsOn(workDate, ex.day, pick.id).length;
  const key = n => `${workDate}|${ex.day}|${pick.id}|${n}`;
  const ready = [];
  let above = find('Sets', key(numbers[0] - 1));
  for (const n of numbers) {
    const values = Object.fromEntries(fields.map(f => [f, drafts[key(n)][f] || above?.[f] || '']));
    if (!fields.every(f => values[f] !== '' && Number(values[f]) >= 0)) return toast(`Fill in set ${n} first`);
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
  render();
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
  const last = V3.sessions(data.Sets, pick.id, workDate, ex.day).at(-1);
  const head = h('div', { class: 'row' },
    h('div', { class: 'grow' }, h('h2', null, pick.name),
      h('small', null, `${ex.sets} × ${ex.reps_range}${type.includes('per leg') ? ' per leg' : ''}${ex.optional ? ' · optional' : ''}${type.startsWith('weight') && /dumbbell|lunge/i.test(pick.name) ? ' · per hand' : ''}`)),
    ex.swap ? button('Swap', async () => { local.swap[skipKey] = pick.id === ex.exercise_id; await put('local', local); render(); }) : null,
    button(local.skip[skipKey] ? 'Unskip' : 'Skip', async () => { local.skip[skipKey] = !local.skip[skipKey]; await put('local', local); render(); }));
  if (local.skip[skipKey]) return card(head, muted('Skipped today'));

  const lines = [];
  for (let n = 1; n <= Number(ex.sets); n++) {
    const id = `${workDate}|${ex.day}|${pick.id}|${n}`;
    const saved = find('Sets', id);
    const before = last?.[n - 1] || last?.at(-1) || find('Sets', `${workDate}|${ex.day}|${pick.id}|${n - 1}`);
    const values = drafts[id] = Object.fromEntries(fields.map(f => [f, (saved ? saved[f] : local.drafts[id]?.[f] ?? before?.[f]) || '']));
    lines.push(h('div', { class: 'set' },
      h('small', null, String(n)),
      fields.map(f => h('input', { inputmode: f === 'weight' || f === 'assistance' ? 'decimal' : 'numeric', value: values[f], placeholder: unit[f], 'aria-label': `${pick.name} set ${n} ${unit[f]}`,
        onfocus: e => e.target.select(),
        oninput: e => { values[f] = e.target.value.trim().replace(',', '.'); if (!saved) { local.drafts[id] = values; put('local', local); } },
        onchange: e => {
          if (!saved) return;
          if (values[f] !== '' && Number(values[f]) >= 0) { e.target.defaultValue = e.target.value; save('Sets', id, { ...values }); }
          else { values[f] = saved[f]; e.target.value = saved[f]; toast('Enter a number'); }
        } })),
      button('✓', () => saved ? untick(id) : tick(ex, pick, [n], fields), { 'aria-pressed': String(!!saved), 'aria-label': `${pick.name} set ${n} done` })));
    lines.at(-1).style.setProperty('--n', fields.length);
  }
  const missing = lines.map((_, i) => i + 1).filter(n => !find('Sets', `${workDate}|${ex.day}|${pick.id}|${n}`));
  return card(head,
    h('small', null, `${fields.map(f => unit[f]).join(' · ')}${last ? ` · last ${pretty(last[0].date)}` : ''}`),
    h('div', { class: 'sets' }, lines),
    missing.length ? button('Tick all sets', () => tick(ex, pick, missing, fields)) : muted(`${done.length} sets done · ${verdict(workDate, ex.day, pick.id, type, ex.reps_range, ex.step)}`));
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
  return Object.entries(count).map(([k, v]) => `${v} ${k.toLowerCase()}`).join(' · ');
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
  return Object.keys(count).sort((a, b) => count[b] - count[a])[0] || V3.dayName(date);
}
const handled = (date, e) => local.skip[`${date}|${e.id}`] || setsOn(date, e.day, chosen(e).id).length >= Number(e.sets);

function openWorkout(date) {
  workDate = date; // fixed here, so logging past midnight does not split the workout
  routineDay = dayDone(date);
  screen = 'workout';
  render();
  scrollTo(0, 0);
}

// ---- diet, content, charts, import
const goal = id => Number(find('Settings', id)?.value || { protein: 120, kcal: 2150 }[id]);
const proteinParts = date => Math.min(5, Math.floor(5 * V3.foodTotals(data.Meals, date).protein / goal('protein')));
const round1 = n => String(Math.round(n * 10) / 10);

function openDiet(date) {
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
      svg('rect', { class: 'bar', x: n * w + 2, y: y(i.value), width: w - 4, height: Math.max(0, 110 - y(i.value)), rx: 3 }),
      i.goal ? svg('line', { class: 'goal', x1: n * w + 1, x2: (n + 1) * w - 1, y1: y(i.goal), y2: y(i.goal) }) : null,
      n % 3 === 2 ? svg('text', { x: n === items.length - 1 ? 320 : n * w + w / 2, y: 124, 'text-anchor': n === items.length - 1 ? 'end' : 'middle' }, i.label) : null,
      n === items.length - 1 ? svg('text', { x: n * w + w / 2, y: y(Math.max(i.value, i.goal || 0)) - 4, 'text-anchor': 'middle' }, String(i.value)) : null,
      svg('rect', { x: n * w, y: 0, width: w, height: 128, fill: 'transparent', onclick: () => toast(`${i.label}: ${i.value}${i.goal !== undefined ? ` of ${i.goal}` : ''}`) }),
    ]));
  return card(h('h2', null, title), chart);
}

function lineChart(title, points, unitName) {
  if (!points.length) return card(h('h2', null, title), muted('Nothing logged yet'));
  const values = points.map(p => p.value), min = Math.min(...values), max = Math.max(...values);
  const x = i => points.length === 1 ? 160 : 8 + 304 * i / (points.length - 1);
  const y = v => max === min ? 60 : 96 - 72 * (v - min) / (max - min);
  const chart = svg('svg', { viewBox: '0 0 320 128', class: 'chart', role: 'img', 'aria-label': `${title}: ${points.map(p => `${p.label} ${p.value} ${unitName}`).join(', ')}` },
    svg('polyline', { class: 'trace', points: values.map((v, i) => `${x(i)},${y(v)}`).join(' ') }),
    ...points.flatMap((p, i) => [svg('circle', { class: 'dot', cx: x(i), cy: y(p.value), r: 5 }),
      svg('circle', { cx: x(i), cy: y(p.value), r: 16, fill: 'transparent', onclick: () => toast(`${p.label}: ${p.value} ${unitName}`) })]),
    points.length > 1 ? svg('text', { x: 8, y: 124 }, points[0].label) : null,
    svg('text', { x: 312, y: 124, 'text-anchor': 'end' }, points.at(-1).label),
    svg('text', { x: 312, y: 14, 'text-anchor': 'end' }, `latest ${values.at(-1)} ${unitName}${min === max ? '' : ` · range ${min}–${max}`}`));
  return card(h('h2', null, title), chart);
}

async function importFile(input) {
  const file = input.files[0];
  if (!file) return;
  let changes;
  try {
    changes = JSON.parse(await file.text()).changes;
    if (!changes.every(c => V3.TABS[c.tab] && c.row.id && c.row.updatedAt)) throw new Error();
  } catch (e) { return toast('That is not a V3 history file'); }
  const known = new Set(Object.keys(V3.TABS).flatMap(t => data[t].map(r => `${t}|${r.id}`)));
  const added = changes.filter(c => !known.has(V3.key(c)));
  await run('outbox', 'readwrite', s => { added.forEach(c => s.put(c, V3.key(c))); });
  outbox = outbox.concat(added);
  refresh();
  input.blur();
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
    if (!installed) return ['V3', [card(h('h2', null, 'Install first'), muted('Tap Share, then Add to Home Screen, and open V3 from its icon. Set-up is saved only there.'))]];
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
    const now = today(), weekNow = V3.week(data.Days, V3.monday(now), target());
    const cost = V3.cost(data.Memberships, data.Days);
    const average = V3.weightAverage(data.Weight, now);
    workDate = now;
    const list = exercises(dayDone(now)).filter(e => !e.optional);
    const exDone = list.filter(e => handled(now, e)).length;
    const stat = (label, value, note) => card(h('small', null, label), h('p', { class: 'big' }, value), note ? h('small', null, note) : null);
    const content = contentToday();
    const tile = (name, note, done, total, onclick) => button([ring(done, total), h('strong', null, name), h('small', null, note)], onclick);

    // One blank past day is asked about per day, from the cut-over date.
    const cutover = find('Settings', 'cutover')?.value;
    let blank;
    if (cutover && local.asked !== now) for (let d = cutover; d < now; d = V3.addDays(d, 1)) if (!find('Days', d)?.status) { blank = d; break; }

    const kg = h('input', { inputmode: 'decimal', placeholder: 'Today’s weight, kg', 'aria-label': 'Today’s weight in kg', value: find('Weight', now)?.kg || '' });
    const strip = h('div', { class: 'strip' }, [-6, -5, -4, -3, -2, -1, 0].map(n => V3.addDays(now, n)).map(d => dayCell(d, `${V3.dayName(d)[0]} ${V3.parse(d).getDate()}`, () => openWorkout(d))));
    return [pretty(now), [
      strip,
      blank ? card(h('h2', null, `What happened on ${pretty(blank)}?`), h('select', { 'aria-label': 'Day status', onchange: async e => {
        if (!e.target.value) return; e.target.blur(); workDate = blank; await markDay({ status: e.target.value, status_source: 'manual' }); local.asked = now; await put('local', local); render();
      } }, ['', ...V3.STATUSES].map(s => h('option', { value: s }, s || 'Choose')))) : null,
      h('div', { class: 'tiles' },
        tile('Workout', list.length ? `${exDone} of ${list.length}` : 'Rest day', exDone, list.length, () => openWorkout(now)),
        tile('Diet', `${Math.round(V3.foodTotals(data.Meals, now).protein)} g protein`, proteinParts(now), 5, () => openDiet(now)),
        tile('Content', content.total ? `${content.done} of ${content.total}` : 'Nothing due', content.done, content.total, () => { screen = 'content'; render(); scrollTo(0, 0); })),
      h('div', { class: 'stats' },
        stat('This week', `${weekNow.visits}/${weekNow.target}`, 'visits'),
        stat('Streak', String(V3.streak(data.Days, now, target())), 'weeks'),
        stat('Cost/visit', cost?.each != null ? `₹${Math.round(cost.each)}` : '—', cost?.each != null ? (cost.each <= 100 ? 'beats ₹100' : 'above ₹100') : '')),
      card(h('div', { class: 'row' }, h('div', { class: 'grow' }, kg), button('Save weight', async () => {
        const value = kg.value.trim().replace(',', '.');
        if (!(Number(value) >= 30 && Number(value) <= 250)) return toast('Enter a weight in kg');
        kg.blur(); kg.defaultValue = kg.value; await save('Weight', now, { date: now, kg: value }); toast('Weight saved'); render();
      })), muted(average ? `7-day average ${average.toFixed(1)} kg` : 'Weigh in on 3 or more mornings a week')),
    ]];
  },

  workout() {
    const d = find('Days', workDate);
    const list = exercises(routineDay);
    const main = list.filter(e => !e.optional);
    const count = main.filter(e => handled(workDate, e)).length;
    const line = weekLine();
    return [pretty(workDate), [
      card(
        h('label', null, 'Routine', h('select', { onchange: e => { e.target.blur(); routineDay = e.target.value; render(); } },
          V3.DAYS.map(x => h('option', { value: x, selected: x === routineDay }, x === 'Sun' ? 'Sunday (rest)' : x)))),
        statusSelect(),
        button('Not at the gym (home or hotel)', async () => { await markDay({ off_gym: d?.off_gym === '1' ? '' : '1' }); render(); }, { 'aria-pressed': String(d?.off_gym === '1') })),
      main.length ? muted(count === main.length || local.finished[workDate] ? 'Workout finished' : `${count} of ${main.length} exercises`) : muted('No exercises for this day'),
      workDate < today() ? card(h('div', { class: 'row' }, h('div', { class: 'grow' }, weightField(workDate)), button('Diet for this day', () => openDiet(workDate)))) : null,
      ...list.map(exerciseCard),
      line ? card(h('small', null, 'This week'), h('p', null, line)) : null,
      list.length ? button('Finish', async () => { local.finished[workDate] = true; await put('local', local); screen = 'home'; render(); scrollTo(0, 0); }, { class: 'primary' }) : null,
    ]];
  },

  calendar() {
    month = month || today().slice(0, 7) + '-01';
    const shift = n => { const d = V3.parse(month); d.setMonth(d.getMonth() + n); month = V3.iso(d); render(); };
    const cells = [];
    for (let i = 0; i < (V3.parse(month).getDay() + 6) % 7; i++) cells.push(h('span'));
    for (let d = month; d.slice(0, 7) === month.slice(0, 7); d = V3.addDays(d, 1)) cells.push(dayCell(d, String(V3.parse(d).getDate()), () => openWorkout(d)));
    return [pretty(month, { month: 'long', year: 'numeric' }), [
      h('div', { class: 'row' }, button('‹ Earlier', () => shift(-1)), h('span', { class: 'grow' }), button('Later ›', () => shift(1))),
      card(h('div', { class: 'grid' }, ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(x => h('small', null, x)), cells)),
      muted('Green visit · red lazy · blue unwell, away or closed · grey rest or not at the gym. W workout, D diet day done, C content done. Tap a day to view or fill it in.'),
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
    const number = field => Number(field.value.trim().replace(',', '.'));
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
    } }, h('h2', null, 'New meal'), name, h('div', { class: 'row' }, qty, per), h('div', { class: 'row' }, kcal, protein),
      h('label', { class: 'row' }, keep, 'Save for one-tap repeats'), h('button', { class: 'primary' }, 'Add meal'));
    return ['Diet', [
      h('label', null, 'Day', h('input', { type: 'date', value: foodDate, max: today(), onchange: e => { if (e.target.value && e.target.value <= today()) { foodDate = e.target.value; e.target.blur(); render(); } } })),
      card(h('div', { class: 'row' }, ring(proteinParts(foodDate), 5), h('div', { class: 'grow' },
        h('p', { class: 'big' }, `${Math.round(sum.protein)} / ${goal('protein')} g`), muted(`protein · ${Math.round(sum.kcal)} of ${goal('kcal')} kcal`))),
        button(closed ? 'Day done ✓' : 'Day done', async () => { await save('FoodDays', foodDate, { date: foodDate, done: closed ? '' : '1' }); render(); }, { 'aria-pressed': String(closed) })),
      meals.length ? card(...meals.map(m => h('div', { class: 'row' }, h('div', { class: 'grow' }, h('p', null, m.name), h('small', null, `${m.qty} ${m.unit} · ${m.kcal} kcal · ${m.protein_g} g`)),
        button('Remove', async () => { await save('Meals', m.id, { deleted: '1' }); render(); })))) : muted('Nothing logged for this day'),
      rows('SavedMeals').length ? card(h('h2', null, 'Saved meals'), ...rows('SavedMeals').sort((a, b) => a.name.localeCompare(b.name)).map(m => {
        const count = input('decimal', 'Quantity', { value: '1' });
        return h('div', { class: 'row' }, h('div', { class: 'grow' }, h('p', null, m.name), h('small', null, `per ${m.portion || 'portion'}: ${m.kcal} kcal · ${m.protein_g} g`)),
          h('div', { class: 'qty' }, count),
          button('Add', () => { const n = number(count); if (!(n > 0)) return toast('Enter a quantity'); count.blur(); addMeal(m.name, n, m.portion, n * m.kcal, n * m.protein_g); }, { 'aria-label': `Add ${m.name}` }));
      })) : null,
      form,
    ]];
  },

  content() {
    const now = today();
    const task = h('input', { placeholder: 'What needs doing?', 'aria-label': 'Task', maxlength: '200' });
    const when = h('input', { type: 'date', value: now, 'aria-label': 'Date' });
    const all = rows('Todos').sort((a, b) => a.date.localeCompare(b.date));
    const line = t => h('div', { class: 'row' },
      button('✓', async () => { await save('Todos', t.id, { done_date: t.done_date ? '' : now }); render(); }, { 'aria-pressed': String(!!t.done_date), 'aria-label': `${t.task} done` }),
      h('div', { class: 'grow' }, h('p', { class: t.done_date ? 'done' : '' }, t.task), h('small', null, `${pretty(t.date)}${!t.done_date && t.date < now ? ' · carried over' : ''}`)),
      button('Remove', async () => { await save('Todos', t.id, { deleted: '1' }); render(); }));
    const group = (title, list) => list.length ? card(h('h2', null, title), ...list.map(line)) : null;
    return ['Content', [
      h('form', { class: 'card', onsubmit: async e => {
        e.preventDefault();
        if (!task.value.trim() || !when.value) return toast('Write a task and pick a date');
        document.activeElement.blur();
        const entry = { date: when.value, task: task.value.trim(), done_date: '' };
        e.target.reset();
        await save('Todos', crypto.randomUUID(), entry);
        render();
      } }, task, when, h('button', { class: 'primary' }, 'Add')),
      group('To do', all.filter(t => !t.done_date && t.date <= now)),
      group('Coming up', all.filter(t => !t.done_date && t.date > now)),
      group('Done in the last 7 days', all.filter(t => t.done_date && t.done_date >= V3.addDays(now, -6)).reverse()),
    ]];
  },

  dashboard() {
    const now = today(), start = V3.monday(now);
    const weekNow = V3.week(data.Days, start, target());
    const cost = V3.cost(data.Memberships, data.Days);
    const average = V3.weightAverage(data.Weight, now);
    const food = V3.foodAverage(data.Meals, data.FoodDays, now);
    const stat = (label, value, note) => card(h('small', null, label), h('p', { class: 'big' }, value), h('small', null, note));
    const weeks = Array.from({ length: 12 }, (_, i) => V3.addDays(start, -7 * (11 - i)));
    const label = d => pretty(d, { day: 'numeric', month: 'short' });
    const heat = [];
    for (let d = weeks[0]; d <= V3.addDays(start, 6); d = V3.addDays(d, 1)) heat.push(h('span', { class: d > now ? '' : dayClass(find('Days', d)), title: `${label(d)} ${find('Days', d)?.status || ''}` }));
    const names = new Map(rows('Routine').flatMap(r => [[r.exercise_id, r.name], ...(r.swap ? [[V3.slug(r.swap), r.swap]] : [])]));
    const ids = [...new Set(rows('Sets').map(s => s.exercise_id))].sort();
    const picked = ids.includes(screens.exercise) ? screens.exercise : ids[0];
    const sample = rows('Sets').find(s => s.exercise_id === picked) || {};
    const measure = ['weight', 'assistance', 'seconds', 'reps', 'steps', 'minutes'].find(f => sample[f]) || 'reps';
    const best = measure === 'assistance' ? Math.min : Math.max;
    const strength = picked ? V3.sessions(data.Sets, picked, '9999').map(sets => ({ label: label(sets[0].date), value: best(...sets.map(s => Number(s[measure]) || 0)) })) : [];
    return ['Dashboard', [
      h('div', { class: 'stats' },
        stat('This week', `${weekNow.visits}/${weekNow.target}`, 'visits'),
        stat('Streak', String(V3.streak(data.Days, now, target())), 'weeks'),
        stat('Cost/visit', cost?.each != null ? `₹${Math.round(cost.each)}` : '—', cost?.each != null ? (cost.each <= 100 ? 'beats ₹100' : 'above ₹100') : 'no visits'),
        stat('All visits', String(rows('Days').filter(V3.isVisit).length), 'since start'),
        stat('Weight', average ? average.toFixed(1) : '—', 'kg, 7-day'),
        stat('Protein', food ? String(Math.round(food.protein)) : '—', food ? `g · ${Math.round(food.kcal)} kcal` : 'no full days')),
      barChart('Visits each week', weeks.map(w => { const v = V3.week(data.Days, w, target()); return { label: label(w), value: v.visits, goal: rows('Days').some(d => d.date <= V3.addDays(w, 6)) ? v.target : 0 }; })),
      muted('The white line is that week’s target.'),
      card(h('h2', null, 'Last 12 weeks'), h('div', { class: 'heat', role: 'img', 'aria-label': 'Attendance heatmap, Monday at the top; open Calendar for each day' }, heat), muted('Green visit · red lazy · blue excused · grey off')),
      lineChart('Weight, 90 days', rows('Weight').filter(w => w.date >= V3.addDays(now, -89)).sort((a, b) => a.date.localeCompare(b.date)).map(w => ({ label: label(w.date), value: Number(w.kg) })), 'kg'),
      barChart('Sets each week', weeks.map(w => ({ label: label(w), value: rows('Sets').filter(s => s.date >= w && s.date <= V3.addDays(w, 6)).length }))),
      picked ? card(h('h2', null, 'Strength'), h('select', { 'aria-label': 'Exercise', onchange: e => { screens.exercise = e.target.value; e.target.blur(); render(); } },
        ids.map(id => h('option', { value: id, selected: id === picked }, names.get(id) || id)))) : null,
      picked ? lineChart(`${measure === 'assistance' ? 'Least assistance' : 'Best set'}: ${names.get(picked) || picked}`, strength, unit[measure]) : null,
    ]];
  },

  settings() {
    const input = h('input', { inputmode: 'numeric', value: String(target()), 'aria-label': 'Weekly visit target' });
    const rejected = outbox.filter(c => c.rejected);
    return ['Settings', [
      card(h('h2', null, 'Weekly visit target'), h('div', { class: 'row' }, h('div', { class: 'grow' }, input), button('Save', async () => {
        const n = Number(input.value);
        if (!(Number.isInteger(n) && n >= 1 && n <= 6)) return toast('Choose 1 to 6');
        input.blur(); input.defaultValue = input.value; await save('Settings', 'target', { value: String(n) }); toast('Saved'); render();
      }))),
      card(h('h2', null, 'Daily targets'), ...[['protein', 'Protein, g (120 or more)', 120], ['kcal', 'Calories, kcal (1,700 or more)', 1700]].map(([id, label, min]) => {
        const field = h('input', { inputmode: 'numeric', value: String(goal(id)) });
        return h('div', { class: 'row' }, h('div', { class: 'grow' }, h('label', null, label, field)), button('Save', async () => {
          if (!(Number(field.value) >= min)) return toast(`At least ${min}`);
          field.blur(); field.defaultValue = field.value; await save('Settings', id, { value: String(Number(field.value)) }); toast('Saved'); render();
        }));
      })),
      card(h('h2', null, 'Import v2 history'), h('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'History file', onchange: e => importFile(e.target) }), muted('Once only. Adds what is missing and never overwrites.')),
      card(button('Sync now', sync, { class: 'primary' }), button('Export a copy', () => {
        const file = new File([JSON.stringify({ data, unsent: outbox }, null, 1)], `v3-export-${today()}.json`, { type: 'application/json' });
        if (navigator.canShare?.({ files: [file] })) return navigator.share({ files: [file] }).catch(() => {});
        h('a', { href: URL.createObjectURL(file), download: file.name }).click();
      })),
      rejected.length ? card(h('h2', null, 'Rejected changes'), rejected.map(c => muted(`${c.tab}: ${c.row.id}`)), muted('Check the phone’s date and time, then edit the entry again.')) : null,
    ]];
  },
};

function render() {
  if (!setup) screen = 'setup';
  const [title, children] = screens[screen]();
  $('title').textContent = title;
  $('main').replaceChildren(...children.filter(Boolean));
  $('tabs').hidden = screen === 'setup';
  $('tabs').replaceChildren(...[['home', 'Home'], ['calendar', 'Calendar'], ['dashboard', 'Dashboard'], ['settings', 'Settings']].map(([id, label]) =>
    button(label, () => { screen = id; render(); scrollTo(0, 0); }, { 'aria-pressed': String(screen === id) })));
  status();
}

addEventListener('online', sync);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (screen === 'diet' && openedOn !== today()) openDiet(today());
  sync();
});
if (navigator.serviceWorker) {
  const had = navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then(r => document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && r.update().catch(() => {})));
  navigator.serviceWorker.addEventListener('controllerchange', () => had && !typing() && location.reload());
}
navigator.storage?.persist?.();

(async () => {
  [setup, snapshot, local] = await Promise.all([get('setup'), get('snapshot'), get('local')]);
  local = { swap: {}, skip: {}, finished: {}, drafts: {}, ...local };
  outbox = await run('outbox', 'readonly', s => s.getAll());
  refresh();
  render();
  sync();
})();
