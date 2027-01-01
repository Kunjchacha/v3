/** @OnlyCurrentDoc */
// Deployed from git by .github/workflows/deploy.yml, together with logic.js.

const TARGET_DEFAULT = 6;

// Run once from the editor: authorises, makes the secret, the tabs, the routine and the Dashboard.
function setup() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SECRET')) props.setProperty('SECRET', Utilities.getUuid() + Utilities.getUuid());
  SpreadsheetApp.getActive().setSpreadsheetTimeZone('Asia/Kolkata');
  Object.keys(V3.TABS).forEach(tab_);
  if (tab_('Routine').getLastRow() < 2) seed_();
  refreshDashboard();
  Logger.log('Secret (copy into the app, nowhere else): ' + props.getProperty('SECRET'));
}

function header_(tab) { return ['id', 'updatedAt', 'deleted'].concat(V3.TABS[tab]); }

function tab_(tab) {
  const book = SpreadsheetApp.getActive();
  let sheet = book.getSheetByName(tab);
  if (!sheet) {
    sheet = book.insertSheet(tab);
    const head = header_(tab);
    sheet.getRange(1, 1, sheet.getMaxRows(), head.length).setNumberFormat('@'); // text stays text, "=1+1" included
    sheet.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

// Columns are found by their header, so they can be moved by hand.
function read_(tab) {
  const sheet = tab_(tab);
  const values = sheet.getDataRange().getDisplayValues();
  const head = values.shift();
  const missing = header_(tab).filter(h => head.indexOf(h) < 0); // columns added by a newer version
  if (missing.length) {
    const short = head.length + missing.length - sheet.getMaxColumns();
    if (short > 0) sheet.insertColumnsAfter(sheet.getMaxColumns(), short);
    sheet.getRange(1, head.length + 1, sheet.getMaxRows(), missing.length).setNumberFormat('@');
    sheet.getRange(1, head.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
    head.push(...missing);
    values.forEach(v => missing.forEach(() => v.push('')));
  }
  const rows = values.map(v => head.reduce((r, h, i) => { r[h] = v[i]; return r; }, {}));
  return { head, rows };
}

function write_(tab, incoming) {
  const sheet = tab_(tab);
  const { head, rows } = read_(tab);
  const at = new Map(rows.map((r, i) => [r.id, i]));
  const added = [];
  const results = incoming.map(row => {
    const i = at.get(row.id);
    const old = i === undefined ? null : i < rows.length ? rows[i] : added[i - rows.length];
    const result = status => ({ tab, id: row.id, updatedAt: row.updatedAt, status });
    if (old && Number(old.updatedAt) > Number(row.updatedAt)) return result('stale');
    if (old && old.updatedAt === row.updatedAt) return result('applied');
    const next = Object.assign({}, old, row); // only supplied fields change
    const values = head.map(h => next[h] === undefined ? '' : next[h]);
    if (i === undefined) { at.set(row.id, rows.length + added.length); added.push(next); }
    else if (i >= rows.length) added[i - rows.length] = next;
    else { sheet.getRange(i + 2, 1, 1, head.length).setNumberFormat('@').setValues([values]); rows[i] = next; }
    return result('applied');
  });
  if (added.length) {
    const start = sheet.getLastRow() + 1;
    const short = start + added.length - 1 - sheet.getMaxRows();
    if (short > 0) sheet.insertRowsAfter(sheet.getMaxRows(), short);
    sheet.getRange(start, 1, added.length, head.length).setNumberFormat('@')
      .setValues(added.map(r => head.map(h => r[h] === undefined ? '' : r[h])));
  }
  return results;
}

function valid_(change) {
  if (!change || !V3.TABS.hasOwnProperty(change.tab) || !change.row) return false;
  const row = change.row;
  const allowed = header_(change.tab);
  if (!Object.keys(row).every(k => allowed.indexOf(k) >= 0 && typeof row[k] === 'string' && row[k].length <= 200)) return false;
  return !!row.id && /^\d{13}$/.test(row.updatedAt) && Number(row.updatedAt) < Date.now() + 5 * 60000;
}

function reply_(body) {
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    const raw = e.postData.contents;
    if (raw.length > 300000) return reply_({ ok: false, error: 'too large' });
    const body = JSON.parse(raw);
    const secret = PropertiesService.getScriptProperties().getProperty('SECRET');
    if (!secret || body.secret !== secret) return reply_({ ok: false, error: 'wrong secret' });
    if (body.schema !== V3.SCHEMA) return reply_({ ok: false, error: 'app and script versions differ' });
    const changes = body.changes;
    if (!Array.isArray(changes) || changes.length > 500) return reply_({ ok: false, error: 'bad request' });
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      let results = [];
      // Each tab has a revision (writes counted, plus its last row, which catches rows deleted by hand).
      const props = PropertiesService.getScriptProperties();
      const counts = JSON.parse(props.getProperty('REV') || '{}');
      const rev = tab => (counts[tab] || 0) + '.' + tab_(tab).getLastRow();
      const has = body.revs || {};
      const stale = Object.keys(V3.TABS).filter(t => has[t] !== rev(t));
      const byTab = {};
      changes.forEach(c => {
        if (valid_(c)) (byTab[c.tab] = byTab[c.tab] || []).push(c.row);
        else results.push({ tab: String(c && c.tab), id: String(c && c.row && c.row.id), updatedAt: String(c && c.row && c.row.updatedAt), status: 'rejected' });
      });
      Object.keys(byTab).forEach(tab => { results = results.concat(write_(tab, byTab[tab])); });
      results.forEach(r => { if (r.status === 'stale' && stale.indexOf(r.tab) < 0) stale.push(r.tab); });
      Object.keys(byTab).forEach(tab => { counts[tab] = (counts[tab] || 0) + 1; });
      if (changes.length) props.setProperty('REV', JSON.stringify(counts));
      SpreadsheetApp.flush();
      const revs = {};
      Object.keys(V3.TABS).forEach(tab => { revs[tab] = rev(tab); });
      const rows = tab => read_(tab).rows.filter(r => r.id); // cleared rows are not data
      const data = {};
      // A dashboard problem must never fail a save.
      if (changes.length) {
        const all = {};
        Object.keys(V3.TABS).forEach(tab => { all[tab] = rows(tab); });
        stale.forEach(tab => { data[tab] = all[tab]; });
        try { backup_(all); } catch (err) { console.error(err); }
        try { refreshDashboard(all); } catch (err) { console.error(err); }
      } else stale.forEach(tab => { data[tab] = rows(tab); });
      return reply_({ ok: true, results, data, revs });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    console.error(err);
    return reply_({ ok: false, error: 'server error' });
  }
}

// A dated, hidden copy of all data once a week; the last 8 are kept.
function backup_(data) {
  const props = PropertiesService.getScriptProperties();
  const today = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
  if (props.getProperty('BACKUP') > V3.addDays(today, -7)) return;
  const rows = [];
  Object.keys(data).forEach(tab => data[tab].forEach(r => rows.push([tab, JSON.stringify(r)])));
  if (!rows.length) return;
  const book = SpreadsheetApp.getActive();
  const sheet = book.insertSheet('Backup ' + today, book.getSheets().length);
  if (rows.length > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), rows.length - sheet.getMaxRows());
  sheet.getRange(1, 1, rows.length, 2).setNumberFormat('@').setValues(rows);
  if (sheet.getMaxColumns() > 2) sheet.deleteColumns(3, sheet.getMaxColumns() - 2);
  sheet.hideSheet();
  props.setProperty('BACKUP', today);
  const old = book.getSheets().filter(s => /^Backup \d{4}-\d\d-\d\d$/.test(s.getName())).sort((a, b) => a.getName().localeCompare(b.getName()));
  old.slice(0, -8).forEach(s => book.deleteSheet(s));
}

// Hand edits get a newer updatedAt, so the phone takes them.
function onEdit(e) {
  const sheet = e.range.getSheet();
  const tab = sheet.getName();
  if (!V3.TABS[tab] || e.range.getRow() + e.range.getNumRows() <= 2) return;
  const head = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const col = name => head.indexOf(name) + 1;
  const props = PropertiesService.getScriptProperties();
  const counts = JSON.parse(props.getProperty('REV') || '{}');
  counts[tab] = (counts[tab] || 0) + 1; // so the phone fetches this tab again
  props.setProperty('REV', JSON.stringify(counts));
  for (let r = Math.max(2, e.range.getRow()); r < e.range.getRow() + e.range.getNumRows(); r++) {
    const value = name => sheet.getRange(r, col(name)).getDisplayValue();
    if (!['id'].concat(V3.TABS[tab]).some(value)) continue; // a cleared row stays empty
    sheet.getRange(r, col('updatedAt')).setValue(String(Date.now()));
    const id = sheet.getRange(r, col('id'));
    if (id.getDisplayValue()) continue;
    const own = { FoodDays: ['date'], Days: ['date'], Weight: ['date'], Routine: ['day', 'exercise_id'], Sets: ['date', 'routine_day', 'exercise_id', 'set'] }[tab];
    if (own && own.every(value)) id.setValue(own.map(value).join('|'));
    else if (['SavedMeals', 'Meals', 'Todos'].indexOf(tab) >= 0 && V3.TABS[tab].some(value)) id.setValue(Utilities.getUuid());
  }
  refreshDashboard();
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu('CoreStack').addItem('Refresh dashboard', 'refreshDashboard').addToUi();
}

const label_ = d => Number(d.slice(8)) + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(d.slice(5, 7)) - 1];
const COLOURS = { bg: '#0B0D10', card: '#15181D', text: '#F2F4F7', muted: '#9AA3AF', volt: '#D7FF3A', visit: '#A8CC2C', miss: '#C23B35', excused: '#5C7FD8', off: '#4A515E' };
const LAYOUT = '3'; // change when the Dashboard layout changes, so old content is cleared once

// One narrow column (A:G) that fits a phone. Chart data sits in hidden columns J:N.
function refreshDashboard(data) {
  if (!data) { data = {}; Object.keys(V3.TABS).forEach(tab => { data[tab] = read_(tab).rows.filter(r => r.id); }); }
  const today = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
  const setting = data.Settings.filter(s => s.id === 'target' && s.deleted !== '1')[0];
  const target = setting ? Number(setting.value) : TARGET_DEFAULT;
  const now = V3.week(data.Days, V3.monday(today), target);
  const cost = V3.cost(data.Memberships, data.Days, today);
  const strength = V3.strength(data.Sets);
  const props = PropertiesService.getScriptProperties();

  const book = SpreadsheetApp.getActive();
  const sheet = book.getSheetByName('Dashboard') || book.insertSheet('Dashboard', 0);
  const rebuild = props.getProperty('LAYOUT') !== LAYOUT;
  const rows = Math.max(80, 56 + strength.length);
  if (sheet.getMaxRows() < rows) sheet.insertRowsAfter(sheet.getMaxRows(), rows - sheet.getMaxRows());
  if (rebuild) {
    (sheet.getCharts() || []).forEach(c => sheet.removeChart(c));
    sheet.getRange(1, 1, sheet.getMaxRows(), sheet.getMaxColumns()).breakApart().clear();
    sheet.setColumnWidths(8, sheet.getMaxColumns() - 7, 100); // the old layout had wide columns here
  }
  sheet.getRange(1, 1, sheet.getMaxRows(), 14).clearContent().setBackground(COLOURS.bg).setFontColor(COLOURS.text).setFontFamily('Arial').setNumberFormat('@');
  const put = (row, col, values) => sheet.getRange(row, col, values.length, values[0].length).setValues(values);
  const line = (row, text, size, colour) => { put(row, 1, [[text]]); sheet.getRange(row, 1).setFontSize(size || 11).setFontColor(colour || COLOURS.text).setFontWeight(size > 14 ? 'bold' : 'normal'); };

  line(1, 'CoreStack', 22, COLOURS.volt);
  line(2, 'Updated ' + Utilities.formatDate(new Date(), 'Asia/Kolkata', 'd MMM, HH:mm'), 10, COLOURS.muted);
  const left = Math.max(0, now.target - now.visits);
  line(4, 'This week', 11, COLOURS.muted);
  line(5, now.visits + ' of ' + now.target + '  ' + '●'.repeat(now.visits) + '○'.repeat(left), 20);
  line(6, left ? left + (left === 1 ? ' visit' : ' visits') + ' to go' : 'Week target met', 11, COLOURS.muted);

  put(8, 1, [['Cost a visit', '', 'Week streak', '', 'All visits', '', '']]);
  put(9, 1, [[cost && cost.each !== null ? '₹' + Math.round(cost.each) : '—', '', String(V3.streak(data.Days, today, target)), '', String(V3.live(data.Days).filter(V3.isVisit).length), '', '']]);
  [[1, 2], [3, 2], [5, 3]].forEach(c => [8, 9].forEach(r => sheet.getRange(r, c[0], 1, c[1]).merge().setBackground(COLOURS.card).setHorizontalAlignment('center')));
  sheet.getRange(8, 1, 1, 7).setFontColor(COLOURS.muted).setFontSize(10);
  sheet.getRange(9, 1, 1, 7).setFontSize(20).setFontWeight('bold');
  if (cost) line(10, cost.toGo ? cost.toGo + ' more visits to reach ₹100 a visit' : '₹100 a visit beaten', 11, COLOURS.muted);

  // Month grid: fill shows status; W, D, C mark Workout, Diet and Content done.
  const first = today.slice(0, 8) + '01';
  line(12, Utilities.formatDate(V3.parse(first), 'Asia/Kolkata', 'MMMM yyyy'), 15);
  put(13, 1, [['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']]);
  sheet.getRange(13, 1, 1, 7).setFontColor(COLOURS.muted).setHorizontalAlignment('center');
  const days = new Map(V3.live(data.Days).map(d => [d.date, d]));
  const values = [], fills = [], inks = [];
  let day = V3.monday(first);
  for (let r = 0; r < 6; r++) {
    values.push([]); fills.push([]); inks.push([]);
    for (let c = 0; c < 7; c++, day = V3.addDays(day, 1)) {
      const mine = day.slice(0, 7) === first.slice(0, 7);
      const d = days.get(day);
      const status = mine && d ? d.status : '';
      const fill = !mine ? COLOURS.bg : !status ? COLOURS.card : V3.isVisit(d) ? COLOURS.visit : status === 'Lazy' ? COLOURS.miss
        : status === 'Weekly Off' || status === 'Attended' ? COLOURS.off : COLOURS.excused;
      const done = mine ? V3.marks(data, day) : '';
      values[r].push(mine ? Number(day.slice(8)) + (done ? ' ' + done : '') : '');
      fills[r].push(fill);
      inks[r].push(fill === COLOURS.visit || fill === COLOURS.excused ? COLOURS.bg : COLOURS.text);
    }
  }
  sheet.getRange(14, 1, 6, 7).setValues(values).setBackgrounds(fills).setFontColors(inks).setHorizontalAlignment('center').setFontSize(10);
  line(20, 'Green visit · red lazy · blue excused · grey off', 9, COLOURS.muted);

  const weeks = [];
  for (let i = 11; i >= 0; i--) {
    const start = V3.addDays(V3.monday(today), -7 * i);
    const w = V3.week(data.Days, start, target);
    weeks.push([label_(start), w.visits, w.target]);
  }
  sheet.getRange(1, 10, 13, 1).setNumberFormat('@'); // or Sheets guesses a year
  sheet.getRange(2, 11, 12, 2).setNumberFormat('0'); // charts need numbers
  put(1, 10, [['Week', 'Visits', 'Target']].concat(weeks));
  const from = V3.addDays(today, -89);
  const weights = V3.live(data.Weight).filter(w => w.date >= from).sort((a, b) => a.date.localeCompare(b.date)).map(w => [label_(w.date), Number(w.kg)]);
  sheet.getRange(2, 14, 90, 1).setNumberFormat('0.0');
  put(1, 13, [['Date', 'kg']].concat(weights.slice(-90)));

  const names = new Map(V3.live(data.Routine).reduce((all, r) => all.concat([[r.exercise_id, r.name]], r.swap ? [[V3.slug(r.swap), r.swap]] : []), []));
  if (strength.length) {
    line(54, 'Strength', 15);
    put(55, 1, [['Exercise', '', '', '', 'Last', 'Best', 'Since']].concat(strength.map(l => [
      names.get(l.id) || l.id.replace(/-/g, ' '), '', '', '', String(l.latest), String(l.best), label_(l.points[0].date)])));
    sheet.getRange(55, 1, 1, 7).setFontColor(COLOURS.muted);
  }

  const wanted = weights.length > 1 ? 2 : 1;
  if (rebuild || (sheet.getCharts() || []).length !== wanted) {
    (sheet.getCharts() || []).forEach(c => sheet.removeChart(c));
    sheet.setHiddenGridlines(true);
    sheet.setColumnWidths(1, 7, 52);
    const chart = (type, range, title, row, options) => {
      let b = sheet.newChart().setChartType(type).addRange(sheet.getRange(range)).setNumHeaders(1).setPosition(row, 1, 0, 0)
        .setHiddenDimensionStrategy(Charts.ChartHiddenDimensionStrategy.SHOW_BOTH)
        .setOption('title', title).setOption('width', 364).setOption('height', 260).setOption('backgroundColor', COLOURS.card)
        .setOption('titleTextStyle', { color: COLOURS.text }).setOption('legend', { position: 'none' })
        .setOption('hAxis', { textStyle: { color: COLOURS.muted } }).setOption('vAxis', { textStyle: { color: COLOURS.muted } })
        .setOption('colors', [COLOURS.volt, COLOURS.text]);
      Object.keys(options || {}).forEach(k => { b = b.setOption(k, options[k]); });
      sheet.insertChart(b.build());
    };
    chart(Charts.ChartType.COMBO, 'J1:L13', 'Visits each week (line is the target)', 22, { seriesType: 'bars', series: { 1: { type: 'line' } } });
    if (wanted === 2) chart(Charts.ChartType.LINE, 'M1:N91', 'Weight (kg), 90 days', 37);
    sheet.hideColumns(10, 5);
    props.setProperty('LAYOUT', LAYOUT);
  }
}

// Routine seed from requirements section 10: day, name, sets, reps, type, step, optional, swap.
function seed_() {
  const W = 'weight x reps', L = 'weight x reps per leg';
  const list = `
Mon,Incline dumbbell press,3,8-12,W,2
Mon,Lat pulldown,3,8-12,W,2.5
Mon,Flat dumbbell press,3,8-12,W,2,,Machine chest press
Mon,Seated cable row,3,10-12,W,2.5
Mon,Machine shoulder press,3,8-12,W,2.5
Mon,Dumbbell lateral raise,3,12-15,W,2
Mon,Rope triceps pushdown,3,10-15,W,2.5
Mon,Dumbbell biceps curl,2,10-12,W,2,,Hammer curl
Tue,Leg press,3,10-15,W,2.5
Tue,Goblet squat,3,10-12,W,2
Tue,Walking lunge,3,10,L,2
Tue,Leg extension,3,12-15,W,2.5
Tue,Seated leg curl,3,10-15,W,2.5
Tue,Standing calf raise,3,15-20,W,2.5
Tue,Hanging leg raise,3,10-15,reps
Tue,Cable crunch,3,12-15,W,2.5
Wed,Steps,1,6000-8000,steps
Wed,Mobility and stretching,1,10-15,minutes
Wed,Low plank,3,30-60,seconds
Wed,Cable crunch,3,12-15,W,2.5
Wed,Hard run,1,-,minutes,,1
Thu,Machine chest press,3,8-12,W,2.5
Thu,Alternate-grip lat pulldown,3,10-12,W,2.5
Thu,Incline dumbbell press,3,8-12,W,2
Thu,Chest-supported dumbbell row,3,10-12,W,2,,Single-arm dumbbell row
Thu,Pec deck fly,3,12-15,W,2.5,,Cable chest fly
Thu,Rear-delt fly,3,12-15,W,2.5
Thu,Face pull,2,15-20,W,2.5
Thu,Hammer curl,2,10-12,W,2
Thu,Assisted pull-up,3,6-10,assistance x reps,2.5,1
Thu,Dumbbell lateral raise,3,12-15,W,2,1
Thu,EZ bar curl,3,10-12,W,2.5,1
Thu,Overhead triceps extension,3,10-12,W,2.5,1
Fri,Seated shoulder press,3,8-12,W,2
Fri,Dumbbell lateral raise,4,12-15,W,2
Fri,Rear-delt fly,3,12-15,W,2.5
Fri,EZ bar curl,3,10-12,W,2.5,,Incline dumbbell curl
Fri,Hammer curl,3,10-12,W,2
Fri,Rope triceps pushdown,3,10-15,W,2.5
Fri,Overhead triceps extension,3,10-12,W,2.5
Fri,Hanging knee raise,3,10-15,reps
Sat,Romanian deadlift,3,8-12,W,2
Sat,Leg press,3,10-15,W,2.5
Sat,Reverse lunge,3,10,L,2
Sat,Leg curl,3,10-15,W,2.5
Sat,Hip thrust,3,10-12,W,2.5
Sat,Seated calf raise,4,15-20,W,2.5
Sat,Low plank,3,30-60,seconds
Sat,Cable crunch,3,12-15,W,2.5`.trim().split('\n');
  const stamp = String(Date.now());
  write_('Routine', list.map((line, i) => {
    const [day, name, sets, reps, type, step = '', optional = '', swap = ''] = line.split(',');
    const id = V3.slug(name);
    return { id: day + '|' + id, updatedAt: stamp, deleted: '', day, exercise_id: id, order: String(i + 1), name, sets, reps_range: reps,
      field_type: type === 'W' ? W : type === 'L' ? L : type, step, optional, swap };
  }));
}
