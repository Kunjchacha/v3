// Rules shared by the app, the Apps Script (pasted as a second file) and test.js.
var V3 = (function () {
  const SCHEMA = 1;
  const TABS = {
    Settings: ['value'],
    Memberships: ['end', 'fee'],
    Routine: ['day', 'exercise_id', 'order', 'name', 'sets', 'reps_range', 'field_type', 'step', 'optional', 'swap'],
    Days: ['date', 'status', 'status_source', 'off_gym', 'note'],
    Sets: ['date', 'routine_day', 'exercise_id', 'set', 'weight', 'reps', 'seconds', 'assistance', 'steps', 'minutes'],
    Weight: ['date', 'kg'],
    SavedMeals: ['name', 'portion', 'kcal', 'protein_g'],
    Meals: ['date', 'name', 'qty', 'unit', 'kcal', 'protein_g'],
    FoodDays: ['date', 'done'],
    Todos: ['date', 'task', 'done_date'],
  };
  const STATUSES = ['Attended', 'Lazy', 'Not Well', 'Out of Town', 'Gym Closed - Holiday', 'Weekly Off'];
  const EXCUSED = ['Not Well', 'Out of Town', 'Gym Closed - Holiday'];
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const pad = n => String(n).padStart(2, '0');
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d, 12); };
  const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d); };
  const dayName = s => DAYS[parse(s).getDay()];
  const monday = s => addDays(s, -((parse(s).getDay() + 6) % 7));
  const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const live = rows => (rows || []).filter(r => r.deleted !== '1');

  const isVisit = d => d.status === 'Attended' && d.off_gym !== '1';

  function week(days, start, target) {
    const end = addDays(start, 6);
    const inWeek = live(days).filter(d => d.date >= start && d.date <= end);
    const excused = inWeek.filter(d => EXCUSED.includes(d.status) && dayName(d.date) !== 'Sun').length;
    return { start, visits: inWeek.filter(isVisit).length, target: Math.min(target, Math.max(0, 6 - excused)) };
  }

  // The current week counts once met and never breaks the streak; a zero-target week neither adds nor breaks.
  function streak(days, today, target) {
    const first = live(days).map(d => d.date).sort()[0];
    if (!first) return 0;
    const now = week(days, monday(today), target);
    let count = now.target && now.visits >= now.target ? 1 : 0;
    for (let start = addDays(monday(today), -7); start >= monday(first); start = addDays(start, -7)) {
      const w = week(days, start, target);
      if (!w.target) continue;
      if (w.visits < w.target) break;
      count++;
    }
    return count;
  }

  function cost(memberships, days) {
    const m = live(memberships).sort((a, b) => a.id.localeCompare(b.id)).pop();
    if (!m) return null;
    const visits = live(days).filter(d => isVisit(d) && d.date >= m.id && d.date <= m.end).length;
    const goal = Math.ceil(Number(m.fee) / 100); // visits that bring one visit down to ₹100
    return { visits, each: visits ? Number(m.fee) / visits : null, goal, toGo: Math.max(0, goal - visits), end: m.end };
  }

  // One line per logged exercise: its measure, latest, best and first session value.
  function strength(sets) {
    const ids = [...new Set(live(sets).map(s => s.exercise_id))].sort();
    return ids.map(id => {
      const all = sessions(sets, id, '9999');
      const measure = ['weight', 'assistance', 'seconds', 'reps', 'steps', 'minutes'].find(f => all.some(x => x.some(s => s[f]))) || 'reps';
      const pick = measure === 'assistance' ? Math.min : Math.max;
      const points = all.map(x => ({ date: x[0].date, value: pick(...x.map(s => num(s[measure]))) }));
      return { id, measure, points, latest: points[points.length - 1].value, first: points[0].value, best: pick(...points.map(p => p.value)) };
    });
  }

  const num = v => Number(v) || 0;
  const total = (sets, f) => sets.reduce((t, s) => t + num(s[f]), 0);
  const top = (sets, f) => Math.max(...sets.map(s => num(s[f])));
  const oneRepMax = sets => Math.max(...sets.map(s => num(s.weight) * (1 + num(s.reps) / 30)));
  const sign = d => (d > 0 ? 'better' : d < 0 ? 'under' : 'same');

  // prev and cur are the ticked sets of one exercise; low is the bottom of the rep range.
  function compare(prev, cur, type, low) {
    if (!prev.length) return 'first';
    const n = Math.min(prev.length, cur.length);
    const a = prev.slice(0, n), b = cur.slice(0, n);
    if (type === 'reps' || type === 'seconds' || type === 'steps' || type === 'minutes') return sign(total(b, type) - total(a, type));
    if (type.startsWith('assistance')) {
      const x = Math.min(...a.map(s => num(s.assistance))), y = Math.min(...b.map(s => num(s.assistance)));
      if (x === y) return sign(total(b, 'reps') - total(a, 'reps'));
      if (y > x) return 'under';
      return b.every(s => num(s.reps) >= low) ? 'better' : 'same';
    }
    const x = top(a, 'weight'), y = top(b, 'weight');
    if (x === y) {
      const at = sets => total(sets.filter(s => num(s.weight) === x), 'reps');
      return sign(at(b) - at(a));
    }
    if (y > x && b.every(s => num(s.reps) >= low)) return 'better';
    const change = oneRepMax(b) / (oneRepMax(a) || 1) - 1;
    return Math.abs(change) <= 0.025 ? 'same' : sign(change);
  }

  // sessions: earlier arrays of sets for the same exercise.
  function isBest(sessions, cur, type) {
    if (!sessions.length) return false;
    if (type.startsWith('assistance')) {
      const min = sets => Math.min(...sets.map(s => num(s.assistance)));
      return min(cur) < Math.min(...sessions.map(min));
    }
    const score = sets => type === 'reps' ? total(sets, 'reps') : type.startsWith('weight') ? top(sets, 'weight') : top(sets, type);
    return score(cur) > Math.max(...sessions.map(score));
  }

  // Earlier sessions of one exercise, oldest first, the same routine day preferred.
  function sessions(sets, exerciseId, before, routineDay) {
    const all = live(sets).filter(s => s.exercise_id === exerciseId && s.date < before);
    const sameDay = all.filter(s => s.routine_day === routineDay);
    const by = {};
    (sameDay.length ? sameDay : all).forEach(s => (by[s.date] = by[s.date] || []).push(s));
    return Object.keys(by).sort().map(d => by[d].sort((a, b) => num(a.set) - num(b.set)));
  }

  function weightAverage(weights, today) {
    const from = addDays(today, -6);
    const week = live(weights).filter(w => w.date >= from && w.date <= today);
    return week.length ? total(week, 'kg') / week.length : null;
  }

  const foodTotals = (meals, date) => {
    const list = live(meals).filter(m => m.date === date);
    return { kcal: total(list, 'kcal'), protein: total(list, 'protein_g') };
  };

  // Only days closed with "Day done" count, over the last 7 days.
  function foodAverage(meals, foodDays, today) {
    const from = addDays(today, -6);
    const days = live(foodDays).filter(d => d.done === '1' && d.date >= from && d.date <= today).map(d => foodTotals(meals, d.date));
    return days.length ? { days: days.length, kcal: total(days, 'kcal') / days.length, protein: total(days, 'protein') / days.length } : null;
  }

  // Which of the three tiles were done on a date.
  function marks(data, date) {
    const todos = live(data.Todos);
    return [
      live(data.Sets).some(s => s.date === date) ? 'W' : '',
      live(data.FoodDays).some(d => d.date === date && d.done === '1') ? 'D' : '',
      todos.some(t => t.done_date === date) && !todos.some(t => t.date === date && !t.done_date) ? 'C' : '',
    ].join('');
  }

  const key = c => `${c.tab}|${c.row.id}`;

  // What the screens show: the Sheet's copy with unsent changes laid over it.
  function merge(snapshot, outbox) {
    const out = {};
    Object.keys(TABS).forEach(t => { out[t] = new Map(((snapshot && snapshot[t]) || []).map(r => [r.id, r])); });
    outbox.forEach(c => out[c.tab].set(c.row.id, Object.assign({}, out[c.tab].get(c.row.id), c.row)));
    Object.keys(out).forEach(t => { out[t] = [...out[t].values()]; });
    return out;
  }

  // Which unsent changes the reply settles; only an exact id and updatedAt match counts.
  function settle(outbox, results) {
    const status = new Map(results.map(r => [`${r.tab}|${r.id}|${r.updatedAt}`, r.status]));
    const done = [], rejected = [];
    outbox.forEach(c => {
      const s = status.get(`${key(c)}|${c.row.updatedAt}`);
      if (s === 'applied' || s === 'stale') done.push(key(c));
      if (s === 'rejected') rejected.push(key(c));
    });
    return { done, rejected };
  }

  return { SCHEMA, TABS, STATUSES, DAYS, iso, parse, addDays, dayName, monday, slug, live, isVisit, week, streak, cost, compare, isBest, sessions, strength, weightAverage, foodTotals, foodAverage, marks, key, merge, settle };
})();
if (typeof module !== 'undefined') module.exports = V3;
