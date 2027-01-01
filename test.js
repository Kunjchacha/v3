// node test.js
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const V3 = require('./logic.js');

const set = (weight, reps) => ({ weight: String(weight), reps: String(reps) });
const W = 'weight x reps';
assert.strictEqual(V3.compare([], [set(40, 10)], W, 8), 'first');
assert.strictEqual(V3.compare([set(40, 10), set(40, 10), set(40, 9)], [set(40, 10), set(40, 10), set(40, 10)], W, 8), 'better');
assert.strictEqual(V3.compare([set(40, 10), set(40, 10), set(40, 10)], [set(42.5, 9), set(42.5, 8), set(42.5, 8)], W, 8), 'better');
assert.strictEqual(V3.compare([set(40, 10)], [set(40, 8)], W, 8), 'under');
assert.strictEqual(V3.compare([{ assistance: '30', reps: '8' }], [{ assistance: '25', reps: '8' }], 'assistance x reps', 6), 'better');
assert.strictEqual(V3.isBest([[set(40, 10)]], [set(42.5, 6)], W), true);

assert.strictEqual(V3.compare([{ assistance: '30', reps: '10' }], [{ assistance: '27.5', reps: '2' }], 'assistance x reps', 6), 'same');
const day = (date, status, extra) => Object.assign({ id: date, date, status }, extra);
const week = from => [0, 1, 2, 3, 4, 5].map(i => day(V3.addDays(from, i), 'Attended'));
// 2026-12-21 is a Monday; an unfinished current week does not break the streak.
assert.strictEqual(V3.dayName('2026-12-21'), 'Mon');
assert.strictEqual(V3.streak([...week('2026-12-07'), ...week('2026-12-14'), day('2026-12-21', 'Attended')], '2026-12-24', 6), 2);
assert.strictEqual(V3.week([day('2026-12-21', 'Not Well'), day('2026-12-22', 'Attended', { off_gym: '1' })], '2026-12-21', 6).target, 5);
assert.strictEqual(V3.week([day('2026-12-22', 'Attended', { off_gym: '1' })], '2026-12-21', 6).visits, 0);
assert.strictEqual(V3.cost([{ id: '2026-05-04', end: '2027-05-03', fee: '7500' }], week('2026-12-07')).each, 1250);

assert.deepStrictEqual([V3.cost([{ id: '2026-05-04', end: '2027-05-03', fee: '6000' }], week('2026-12-07')).toGo, V3.cost([{ id: '2026-05-04', end: '2027-05-03', fee: '400' }], week('2026-12-07')).toGo], [54, 0]);
const lifts = V3.strength([{ date: '2026-12-01', exercise_id: 'pull', assistance: '30', reps: '6', set: '1' }, { date: '2026-12-08', exercise_id: 'pull', assistance: '25', reps: '6', set: '1' }]);
assert.deepStrictEqual([lifts[0].best, lifts[0].latest, lifts[0].first], [25, 25, 30]);
assert.ok(fs.readFileSync(__dirname + '/sw.js', 'utf8').includes(`'v3-${/const VERSION = '(\d+)'/.exec(fs.readFileSync(__dirname + '/app.js', 'utf8'))[1]}'`), 'bump VERSION and CACHE together');

// Code.gs against a fake Sheet
const books = {};
function fakeSheet() {
  const cells = [];
  const range = (row, col, rows = 1, cols = 1) => {
    const r = new Proxy({
      setValues: v => { v.forEach((line, i) => line.forEach((x, j) => { (cells[row - 1 + i] = cells[row - 1 + i] || [])[col - 1 + j] = String(x); })); return r; },
      setValue: x => r.setValues([[x]]),
      getDisplayValues: () => Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (cells[row - 1 + i] || [])[col - 1 + j] || '')),
      clearContent: () => { for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) if (cells[row - 1 + i]) cells[row - 1 + i][col - 1 + j] = ''; return r; },
    }, { get: (t, k) => t[k] || (() => r) });
    return r;
  };
  const sheet = new Proxy({
    cells,
    getRange: (a, b, c, d) => range(a, b, c, d),
    getDataRange: () => range(1, 1, cells.length, cells[0].length),
    getLastRow: () => cells.length,
    getMaxRows: () => 1000,
    getCharts: () => [],
    getMaxColumns: () => 26,
    newChart: () => { const b = new Proxy({}, { get: () => () => b }); return b; },
  }, { get: (t, k) => t[k] || (() => {}) });
  return sheet;
}
const props = {};
const context = {
  V3, console, Charts: { ChartType: {}, ChartHiddenDimensionStrategy: {} }, Logger: { log() {} },
  SpreadsheetApp: { flush() {}, getActive: () => ({ setSpreadsheetTimeZone() {}, getSheets: () => Object.keys(books).map(n => Object.assign(books[n], { getName: () => n })), deleteSheet() {}, getSheetByName: n => books[n] || null, insertSheet: n => (books[n] = fakeSheet()) }) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] || null, setProperty: (k, v) => { props[k] = v; } }) },
  Utilities: { getUuid: () => 'u', formatDate: d => V3.iso(d) },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  ContentService: { MimeType: {}, createTextOutput: s => ({ setMimeType: () => s }) },
};
vm.createContext(context);
vm.runInContext(fs.readFileSync(__dirname + '/apps-script/Code.gs', 'utf8'), context);
context.setup();
const post = (changes, extra) => JSON.parse(context.doPost({ postData: { contents: JSON.stringify(Object.assign({ secret: 'uu', schema: 1, changes }, extra)) } }));

assert.strictEqual(post([], { secret: 'x' }).error, 'wrong secret');
assert.strictEqual(post([]).data.Routine.length, 49);
const row = { id: '2026-12-24', updatedAt: String(Date.now()), deleted: '', date: '2026-12-24', status: 'Attended', note: '=1+1' };
assert.strictEqual(post([{ tab: 'Days', row }]).results[0].status, 'applied');
let reply = post([{ tab: 'Days', row }]);
assert.strictEqual(reply.results[0].status, 'applied');
assert.strictEqual(reply.data.Days.length, 1);
assert.strictEqual(reply.data.Days[0].note, '=1+1');
assert.strictEqual(post([{ tab: 'Days', row: Object.assign({}, row, { updatedAt: '1000000000000' }) }]).results[0].status, 'stale');
assert.strictEqual(post([{ tab: 'Days', row: Object.assign({}, row, { evil: 'x' }) }]).results[0].status, 'rejected');
reply = post([{ tab: 'Days', row: { id: row.id, updatedAt: String(Date.now() + 1000), off_gym: '1' } }]);
assert.strictEqual(reply.data.Days[0].status, 'Attended'); // only supplied fields change

const outbox = [{ tab: 'Days', row: { id: 'a', updatedAt: '2' } }, { tab: 'Days', row: { id: 'b', updatedAt: '3' } }];
assert.deepStrictEqual(V3.settle(outbox, [{ tab: 'Days', id: 'a', updatedAt: '2', status: 'applied' }, { tab: 'Days', id: 'b', updatedAt: '1', status: 'applied' }]).done, ['Days|a']);
assert.strictEqual(books.Dashboard.cells[8][4], '0'); // off-gym day is not a visit
post([{ tab: 'Meals', row: { id: 'm1', updatedAt: String(Date.now()), date: '2026-12-24', kcal: '500', protein_g: '30' } }]);
assert.strictEqual(Object.keys(books).filter(n => n.startsWith('Backup ')).length, 1);
assert.strictEqual(V3.foodAverage([{ date: '2026-12-24', protein_g: '30', kcal: '500' }], [{ date: '2026-12-24', done: '1' }], '2026-12-24').protein, 30);
assert.strictEqual(V3.foodAverage([], [], '2026-12-24'), null);
assert.strictEqual(V3.marks({ Todos: [{ date: '2026-12-24', done_date: '' }, { date: '2026-12-23', done_date: '2026-12-24' }] }, '2026-12-24'), '');
// a row cleared by hand in the Sheet never reaches the phone
const days = books.Days.cells;
days.push(['', String(Date.now())]);
assert.ok(post([]).data.Days.every(d => d.id));
// a column added in a newer version appears by itself, and its values are kept
books.Routine.cells[0].pop(); // drop the last header (note)
assert.ok(!books.Routine.cells[0].includes('note'));
post([{ tab: 'Routine', row: { id: 'Mon|x', updatedAt: String(Date.now()), note: 'seat 4' } }]);
assert.strictEqual(post([]).data.Routine.find(r => r.id === 'Mon|x').note, 'seat 4');
assert.strictEqual(V3.summary([set(40, 10), set(40, 8)], W), '40 kg × 10, 8');
assert.strictEqual(V3.summary([set(40, 10), set(42.5, 8)], W), '40 kg × 10, 42.5 kg × 8');
assert.strictEqual(V3.summary([{ seconds: '30' }, { seconds: '45' }], 'seconds'), '30, 45 seconds');
// every seeded exercise and swap has a form tip
post([]).data.Routine.filter(r => r.name).forEach(r => [r.name, r.swap].filter(Boolean).forEach(n => assert.ok(V3.TIPS[V3.slug(n)], `no tip for ${n}`)));
// only tabs the phone lacks come back
let all = post([]);
assert.deepStrictEqual(Object.keys(post([], { revs: all.revs }).data), []);
let sent = post([{ tab: 'Days', row: { id: '2026-12-20', updatedAt: String(Date.now()), date: '2026-12-20', status: 'Lazy' } }], { revs: all.revs });
assert.deepStrictEqual(Object.keys(sent.data), []); // its own change is not sent back
assert.deepStrictEqual(Object.keys(post([], { revs: all.revs }).data), ['Days']); // another phone gets it
books.Weight.cells.push(['typed-by-hand', '1']); // a row added or removed by hand moves the last row
assert.deepStrictEqual(Object.keys(post([], { revs: sent.revs }).data), ['Weight']);
assert.ok(post([{ tab: 'Days', row: { id: '2026-12-20', updatedAt: '1000000000000' } }], { revs: post([]).revs }).data.Days, 'a stale change brings the newer row back');
// faults found in the January retest
const fee = (id, f) => ({ id, end: '2030-01-01', fee: f });
assert.strictEqual(V3.cost([fee('2026-05-04', '7,500'), fee('2027-05-04', '9000')], week('2026-12-07'), '2027-01-01').each, 1250);
assert.strictEqual(V3.cost([fee('2026-05-04', '')], [], '2027-01-01'), null);
assert.strictEqual(V3.weightAverage([{ date: '2026-12-31', kg: '74,5' }, { date: '2027-01-01', kg: '75' }], '2027-01-01'), 74.75);
assert.strictEqual(V3.week([], '2026-12-28', NaN).target, 6);
assert.strictEqual(V3.streak([...week('2026-12-21'), day('1/1/2027', 'Attended')], '2026-12-31', 6), 1);
assert.strictEqual(V3.strength([{ date: '2026-12-01', exercise_id: 'x', reps: '10', set: '1' }, { date: '2026-12-08', exercise_id: 'x', weight: '40', reps: '8', set: '1' }])[0].first, 40);
assert.doesNotThrow(() => V3.merge(null, [{ tab: 'constructor', row: { id: 'a' } }]));
assert.strictEqual(post([{ tab: 'constructor', row: { id: 'a', updatedAt: '1000000000000' } }]).results[0].status, 'rejected');
console.log('all checks passed');
