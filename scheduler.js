// Agenda scheduling engine. Pure functions, no DOM, no network.
// plan() takes the planner's current state and returns the smallest set of
// session changes that gets every open item's work onto the calendar.

export const DEFAULT_PREFS = {
  // Study windows per weekday (0 = Sunday), "HH:MM" pairs. These match the
  // homework hours the Agenda used before the scheduler existed.
  windows: {
    0: [["10:00", "20:00"]],
    1: [["13:30", "14:00"], ["16:00", "22:00"]],
    2: [["13:30", "14:00"], ["16:00", "22:00"]],
    3: [["13:30", "14:00"], ["16:00", "22:00"]],
    4: [["13:30", "14:00"], ["16:00", "22:00"]],
    5: [["13:30", "14:00"], ["16:00", "22:00"]],
    6: [["10:00", "20:00"]],
  },
  days: [true, true, true, true, true, true, true],
  maxDayMin: 180,     // study minutes per day, all sessions together
  sessionMin: 45,     // longest single session
  breakMin: 10,       // gap kept free after each session
  latestEnd: "21:30", // soft cut-off: used only when work won't fit earlier
  testPrepDays: 6,    // how far ahead of a test prep starts
  horizonDays: 21,    // how far ahead the planner looks
  gcalSessions: true,
  theme: "system",
};

const DAY = 864e5, MIN = 6e4, STEP = 15 * MIN, MIN_CHUNK = 20;
const DIFF = { 1: 0.75, 2: 1, 3: 1.5 };
const BASE = { homework: 30, assignment: 45, project: 120 };
const TEST_BASE = { low: 60, medium: 120, high: 180 };
const PRIO = { low: 0, medium: 1, high: 2 };
// Share of a test's prep budget per phase, in the order they happen.
const PHASES = [["learn", 0.4], ["practice", 0.3], ["review", 0.2], ["final", 0.1]];

const pad = (n) => String(n).padStart(2, "0");
export const ymd = (d) => { d = new Date(d); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };
export const localIso = (t) => { const d = new Date(t); return ymd(d) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":00"; };
const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const addDay = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
const at = (day, hhmm) => { const [h, m] = hhmm.split(":").map(Number); const d = new Date(day); d.setHours(h, m, 0, 0); return d.getTime(); };
const ms = (v) => (v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());
const overlaps = (a, b) => a.s < b.e && b.s < a.e;

export function mergePrefs(p) {
  const out = { ...DEFAULT_PREFS, ...(p || {}) };
  out.windows = { ...DEFAULT_PREFS.windows, ...((p && p.windows) || {}) };
  out.days = Array.isArray(p && p.days) && p.days.length === 7 ? p.days.map(Boolean) : DEFAULT_PREFS.days;
  for (const k of ["maxDayMin", "sessionMin", "breakMin", "testPrepDays", "horizonDays"]) {
    const n = Number(out[k]); out[k] = Number.isFinite(n) && n >= 0 ? n : DEFAULT_PREFS[k];
  }
  out.sessionMin = Math.max(MIN_CHUNK, out.sessionMin);
  if (!/^\d{1,2}:\d{2}$/.test(out.latestEnd || "")) out.latestEnd = DEFAULT_PREFS.latestEnd;
  return out;
}

// Minutes of work an item needs in total, split by session kind.
export function workFor(it, prefs) {
  const d = DIFF[it.difficulty] || 1;
  if (it.kind === "test") {
    const total = it.estMin || Math.round((TEST_BASE[it.priority] || 120) * d / 5) * 5;
    return PHASES.map(([kind, share]) => ({ kind, min: Math.max(kind === "final" ? 20 : 0, Math.round(total * share / 5) * 5) }))
      .filter((p) => p.min > 0);
  }
  const total = it.estMin || Math.round((BASE[it.kind] || 30) * d / 5) * 5;
  return [{ kind: "work", min: total }];
}

const sessMin = (s) => Math.round((ms(s.end) - ms(s.start)) / MIN);

/**
 * plan({ items, sessions, busy, prefs, now, dueAt })
 *  items     normalized Agenda items
 *  sessions  existing session docs ({id, itemId, kind, start, end, topic, status, locked, actualMin})
 *  busy      external commitments [{s, e}] (Date | ms | ISO); never overlapped
 *  dueAt     optional fn(item) -> deadline (ms); defaults to 8 AM on the due date
 * Returns { create: [session], update: [{id, patch}], remove: [id], unscheduled: [{itemId, min}], atRisk: Set<itemId> }
 */
export function plan(input) {
  const prefs = mergePrefs(input.prefs);
  const now = ms(input.now ?? Date.now());
  const items = (input.items || []).filter(Boolean);
  const byId = new Map(items.map((i) => [i.id, i]));
  const dueAt = input.dueAt || ((it) => at(new Date(it.dueDate + "T00:00:00"), "08:00"));
  const busy = (input.busy || []).map((b) => ({ s: ms(b.s), e: ms(b.e) })).filter((b) => b.e > b.s);
  const sessions = (input.sessions || []).map((s) => ({ ...s, _s: ms(s.start), _e: ms(s.end) }));

  const update = [], remove = [], keep = [];
  const deadline = new Map(items.map((i) => [i.id, ms(dueAt(i))]));

  // 1. Tidy what exists: past planned sessions are missed, sessions of finished
  //    or deleted work go, and anything no longer valid is released.
  for (const s of sessions) {
    const it = byId.get(s.itemId);
    if (s.status === "done" || s.status === "skipped") continue;
    if (s.status === "missed") { if (!it) remove.push(s.id); continue; }
    // planned
    if (s._e <= now) {
      if (!it) remove.push(s.id);
      else update.push({ id: s.id, patch: { status: "missed" } });
      continue;
    }
    if (!it || it.completed) { remove.push(s.id); continue; }
    const dl = deadline.get(it.id);
    if (it.kind === "test" && dl <= now) { remove.push(s.id); continue; }
    const running = s._s <= now;
    if (s.locked || running) { keep.push(s); continue; }
    if (input.release) { remove.push(s.id); continue; } // reflow: every unlocked future session is up for grabs
    const late = dl > now && s._e > dl;
    const wd = new Date(s._s).getDay();
    const dayOff = !prefs.days[wd] || !(prefs.windows[wd] || []).some(([a, b]) => s._s >= at(s._s, a) && s._e <= at(s._s, b));
    const clash = busy.some((b) => overlaps(b, { s: s._s, e: s._e }));
    const crowd = keep.some((k) => overlaps(k, { s: s._s, e: s._e }));
    if (late || dayOff || clash || crowd) { remove.push(s.id); continue; }
    keep.push(s);
  }

  // A lower daily limit releases the latest unlocked sessions on days now over it.
  const perDay = new Map();
  for (const s of sessions) if (s.status === "done") perDay.set(ymd(s._s), (perDay.get(ymd(s._s)) || 0) + sessMin(s));
  for (const s of keep) perDay.set(ymd(s._s), (perDay.get(ymd(s._s)) || 0) + sessMin(s));
  for (const [day, load] of perDay) {
    let over = load - prefs.maxDayMin;
    if (over <= 0) continue;
    const movable = keep.filter((s) => ymd(s._s) === day && !s.locked && s._s > now).sort((a, b) => b._s - a._s);
    for (const s of movable) {
      if (over <= 0) break;
      keep.splice(keep.indexOf(s), 1); remove.push(s.id); over -= sessMin(s);
    }
  }

  // 2. What each open item still needs, by session kind.
  const open = items.filter((i) => !i.completed && !(i.kind === "test" && deadline.get(i.id) <= now));
  const covered = new Map(); // itemId|kind -> minutes done or still planned
  for (const s of sessions) {
    if (s.status !== "done") continue;
    const k = s.itemId + "|" + s.kind;
    covered.set(k, (covered.get(k) || 0) + (Number.isFinite(s.actualMin) && s.actualMin > 0 ? s.actualMin : sessMin(s)));
  }
  for (const s of keep) {
    const k = s.itemId + "|" + s.kind;
    covered.set(k, (covered.get(k) || 0) + sessMin(s));
  }

  // 3. Free time: study windows minus commitments and kept sessions.
  const t0 = Math.ceil(now / STEP) * STEP;
  const today = dayStart(now);
  const horizon = Math.max(1, prefs.horizonDays);
  const days = [];
  for (let i = 0; i <= horizon; i++) {
    const d = addDay(today, i), wd = new Date(d).getDay();
    const wins = prefs.days[wd] ? (prefs.windows[wd] || []) : [];
    const soft = at(d, prefs.latestEnd);
    days.push({ i, d, key: ymd(d), wins: wins.map(([a, b]) => ({ s: Math.max(at(d, a), t0), e: at(d, b) })).filter((w) => w.e > w.s), soft, load: 0 });
  }
  const dayOf = (t) => Math.round((dayStart(t) - today) / DAY);
  const taken = busy.slice();
  for (const s of keep) taken.push({ s: s._s, e: s._e + prefs.breakMin * MIN });
  for (const s of sessions) {
    if (s.status !== "done") continue;
    const k = dayOf(s._s); if (days[k]) days[k].load += sessMin(s);
  }
  for (const s of keep) { const k = dayOf(s._s); if (days[k]) days[k].load += sessMin(s); }
  // Days with a test or project due count as heavier, so prep for other work avoids them.
  const dueOn = new Map();
  for (const it of open) if (it.kind === "test" || it.kind === "project") dueOn.set(it.dueDate, (dueOn.get(it.dueDate) || []).concat(it.id));

  function gaps(day, until, late) {
    const out = [];
    for (const w of day.wins) {
      const we = Math.min(w.e, until, late ? w.e : Math.max(day.soft, w.s));
      if (we <= w.s) continue;
      let cur = w.s;
      const hits = taken.filter((b) => b.e > w.s && b.s < we).sort((a, b) => a.s - b.s);
      for (const b of hits.concat([{ s: we, e: we }])) {
        if (b.s > cur) out.push({ s: cur, e: b.s });
        if (b.e > cur) cur = Math.ceil(b.e / (5 * MIN)) * 5 * MIN;
        if (cur >= we) break;
      }
    }
    return out;
  }

  // 4. Chunks to place, most constrained item first.
  const topicsOf = (it) => String(it.topics || "").split(/\n|;|,/).map((t) => t.trim()).filter(Boolean);
  const jobs = [];
  for (const it of open) {
    const dl = deadline.get(it.id), overdue = dl <= now;
    const lastT = overdue ? addDay(today, 3) + DAY : dl;
    const topics = topicsOf(it);
    let rr = 0;
    const chunks = [];
    for (const p of workFor(it, prefs)) {
      let left = p.min - (covered.get(it.id + "|" + p.kind) || 0);
      const size = p.kind === "final" ? Math.min(prefs.sessionMin, 30) : prefs.sessionMin;
      while (left >= 10) {
        let len = Math.min(size, left);
        if (left - len > 0 && left - len < MIN_CHUNK) len = left; // don't leave a crumb
        len = Math.max(MIN_CHUNK, Math.round(len / 5) * 5);
        let topic = "";
        if (it.kind === "test") {
          if ((p.kind === "learn" || p.kind === "practice") && topics.length) topic = topics[rr++ % topics.length];
          else if (p.kind === "review") topic = topics.length ? "All topics" : "";
          else if (p.kind === "final") topic = "Final revision";
        }
        chunks.push({ kind: p.kind, len, topic });
        left -= len;
      }
    }
    if (!chunks.length) continue;
    const firstDay = it.kind === "test" ? Math.max(0, dayOf(dl) - Math.max(1, prefs.testPrepDays)) : 0;
    jobs.push({ it, dl, lastT, overdue, chunks, firstDay, prio: PRIO[it.priority] ?? 1, diff: it.difficulty || 2 });
  }
  jobs.sort((a, b) => a.lastT - b.lastT || b.prio - a.prio || a.it.title.localeCompare(b.it.title));

  // Session ids: itemId-n, lowest free n. Two open tabs planning the same state pick the same ids.
  const used = new Set(sessions.map((s) => s.id));
  const nextId = (itemId) => { for (let n = 1; ; n++) { const id = itemId + "-" + n; if (!used.has(id)) { used.add(id); return id; } } };

  const create = [], unscheduled = [], atRisk = new Set();
  const placedDays = new Map(); // itemId -> [day index] (kept + new)
  for (const s of keep) { const k = dayOf(s._s); placedDays.set(s.itemId, (placedDays.get(s.itemId) || []).concat(k)); }

  for (const job of jobs) {
    const { it, chunks } = job;
    const lastDay = Math.min(horizon, dayOf(job.lastT - 1));
    const isTest = it.kind === "test", spread = isTest || it.kind === "project";
    let prevDay = -1;
    for (let c = 0; c < chunks.length; c++) {
      const ch = chunks[c];
      const remaining = chunks.length - c - 1;
      let lo = Math.max(job.firstDay, 0), hi = lastDay;
      if (isTest) {
        if (prevDay >= 0) lo = Math.max(lo, prevDay + 1);
        if (ch.kind === "final") lo = Math.max(lo, hi); // the last day before the test
        else if (hi - remaining >= lo) hi = hi - remaining; // leave a day for each later chunk
      }
      let placed = null;
      for (const late of [false, true]) {
        for (const partial of [false, true]) {
          placed = pick(job, ch, lo, hi, late, partial, spread);
          if (!placed && isTest && prevDay >= 0) placed = pick(job, ch, Math.max(job.firstDay, prevDay), lastDay, late, partial, false);
          if (!placed && isTest && ch.kind === "final") placed = pick(job, ch, job.firstDay, lastDay, late, partial, false);
          if (placed) break;
        }
        if (placed) break;
      }
      if (!placed) { unscheduled.push({ itemId: it.id, min: ch.len, kind: ch.kind }); atRisk.add(it.id); continue; }
      prevDay = placed.day;
      const len = Math.round((placed.e - placed.s) / MIN);
      if (len < ch.len) { // only part of it fit; put the rest back in the queue
        const rest = ch.len - len;
        if (rest >= 10) chunks.splice(c + 1, 0, { ...ch, len: Math.max(MIN_CHUNK, rest) });
      }
      const s = {
        id: nextId(it.id), itemId: it.id, kind: ch.kind, start: localIso(placed.s), end: localIso(placed.e),
        topic: ch.topic, status: "planned", locked: false,
      };
      create.push(s);
      taken.push({ s: placed.s, e: placed.e + prefs.breakMin * MIN });
      days[placed.day].load += len;
      placedDays.set(it.id, (placedDays.get(it.id) || []).concat(placed.day));
    }
  }

  // Best day for one chunk: the lightest day that still has room, leaning early
  // for risky work, away from days crowded with other assessments.
  function pick(job, ch, lo, hi, late, partial, spread) {
    let best = null;
    const span = Math.max(1, hi - lo);
    const lean = 0.12 + 0.08 * job.prio + 0.05 * (job.diff - 1) + (job.overdue ? 1 : 0);
    const mine = placedDays.get(job.it.id) || [];
    for (let k = Math.max(0, lo); k <= Math.min(hi, horizon); k++) {
      const day = days[k];
      const room = prefs.maxDayMin - day.load;
      if (room < (partial ? MIN_CHUNK : ch.len)) continue;
      const until = Math.min(job.lastT, addDay(day.d, 1));
      const g = gaps(day, until, late);
      let slot = null;
      for (const x of g) {
        const fit = Math.min(Math.floor((x.e - x.s) / (5 * MIN)) * 5, room);
        if (fit >= ch.len) { slot = { s: x.s, e: x.s + ch.len * MIN }; break; }
        if (partial && fit >= MIN_CHUNK && (!slot || fit * MIN > slot.e - slot.s)) slot = { s: x.s, e: x.s + fit * MIN };
      }
      if (!slot) continue;
      const after = (slot.e - slot.s) / MIN;
      let score = (day.load + after) / Math.max(60, prefs.maxDayMin);
      score += lean * ((k - lo) / span);
      if (spread && mine.includes(k)) score += 1;
      for (const [due, ids] of dueOn) {
        const dk = dayOf(new Date(due + "T12:00:00").getTime());
        if ((dk === k || dk === k + 1) && !ids.includes(job.it.id)) score += 0.2 * ids.length;
      }
      if (late && slot.e > day.soft) score += 0.5;
      if (!best || score < best.score - 1e-9) best = { day: k, s: slot.s, e: slot.e, score };
    }
    return best;
  }

  // A new session that replaces a released one of the same item and kind is a
  // move, not a delete plus create: the calendar event and its id survive.
  const gone = new Map(sessions.filter((s) => remove.includes(s.id) && byId.has(s.itemId)).map((s) => [s.id, s]));
  const finalCreate = [];
  for (const c of create) {
    const r = [...gone.values()].find((g) => g.itemId === c.itemId && g.kind === c.kind);
    if (!r) { finalCreate.push(c); continue; }
    gone.delete(r.id);
    remove.splice(remove.indexOf(r.id), 1);
    if (r.start === c.start && r.end === c.end && (r.topic || "") === c.topic) continue; // unchanged
    update.push({ id: r.id, patch: { start: c.start, end: c.end, topic: c.topic } });
  }
  return { create: finalCreate, update, remove, unscheduled, atRisk };
}

const unsched = (r) => r.unscheduled.reduce((a, u) => a + u.min, 0);
const churn = (r) => r.create.length + r.update.length + r.remove.length;

// The planner proper: plan around what's already scheduled, and only when some
// work won't fit, try re-flowing unlocked sessions. Keep whichever leaves less
// work unscheduled (ties go to the calmer plan).
export function schedule(input) {
  const a = plan(input);
  if (!a.unscheduled.length) return a;
  const b = plan({ ...input, release: true });
  return unsched(b) < unsched(a) || (unsched(b) === unsched(a) && churn(b) < churn(a)) ? b : a;
}

// Counts for a status line.
export function summarize(diff) {
  return { create: diff.create.length, update: diff.update.length, remove: diff.remove.length, unscheduled: diff.unscheduled.reduce((a, u) => a + u.min, 0) };
}
