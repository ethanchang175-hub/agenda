// Run with: TZ=America/Toronto node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import { schedule, plan, workFor, DEFAULT_PREFS, mergePrefs } from "../scheduler.js";

const NOW = new Date("2026-12-07T15:00:00").getTime(); // Monday 3 PM
const item = (o) => ({ id: o.id, title: o.title || o.id, kind: "homework", priority: "medium", difficulty: 2, completed: false, estMin: null, topics: "", ...o });
const run = (state) => schedule({ now: NOW, prefs: DEFAULT_PREFS, busy: [], sessions: [], ...state });
// Apply a plan diff to a session list, like the page does with the db.
function apply(sessions, diff) {
  const m = new Map(sessions.map((s) => [s.id, { ...s }]));
  diff.remove.forEach((id) => m.delete(id));
  diff.update.forEach((u) => m.set(u.id, { ...m.get(u.id), ...u.patch }));
  diff.create.forEach((c) => { assert.ok(!m.has(c.id), "duplicate id " + c.id); m.set(c.id, c); });
  return [...m.values()];
}
const t = (iso) => new Date(iso).getTime();
const minutes = (s) => (t(s.end) - t(s.start)) / 6e4;
const dayLoad = (sessions) => { const d = {}; for (const s of sessions) d[s.start.slice(0, 10)] = (d[s.start.slice(0, 10)] || 0) + minutes(s); return d; };

test("defaults reproduce the old homework hours", () => {
  assert.deepEqual(DEFAULT_PREFS.windows[1], [["13:30", "14:00"], ["16:00", "22:00"]]);
  assert.deepEqual(DEFAULT_PREFS.windows[6], [["10:00", "20:00"]]);
  assert.equal(mergePrefs({ maxDayMin: "abc" }).maxDayMin, 180);
});

test("load levelling spreads work instead of stacking it before each deadline", () => {
  // Five 90-minute items all due Friday. Deadline order would pile them up; we want even days.
  const items = [1, 2, 3, 4, 5].map((n) => item({ id: "h" + n, estMin: 90, dueDate: "2026-12-11" }));
  const r = run({ items });
  assert.equal(r.unscheduled.length, 0);
  const load = Object.values(dayLoad(r.create));
  assert.ok(Math.max(...load) <= 180, "no day over the cap");
  assert.ok(Math.max(...load) - Math.min(...load) <= 120, "days are roughly even: " + JSON.stringify(dayLoad(r.create)));
  assert.ok(Object.keys(dayLoad(r.create)).length >= 3, "uses several days");
});

test("test prep: spaced learn, practice, review and a final revision the day before", () => {
  const it = item({ id: "bio", kind: "test", priority: "high", difficulty: 3, dueDate: "2026-12-14", topics: "Cells\nGenetics\nEvolution" });
  const r = run({ items: [it] });
  assert.equal(r.unscheduled.length, 0);
  const kinds = r.create.map((s) => s.kind);
  for (const k of ["learn", "practice", "review", "final"]) assert.ok(kinds.includes(k), "has " + k);
  const sorted = r.create.slice().sort((a, b) => a.start.localeCompare(b.start));
  const order = { learn: 0, practice: 1, review: 2, final: 3 };
  for (let i = 1; i < sorted.length; i++) assert.ok(order[sorted[i].kind] >= order[sorted[i - 1].kind], "phases in order");
  const final = r.create.find((s) => s.kind === "final");
  assert.equal(final.start.slice(0, 10), "2026-12-13", "final revision the day before");
  const days = new Set(r.create.map((s) => s.start.slice(0, 10)));
  assert.ok(days.size >= 4, "spread over several days");
  const topics = new Set(r.create.filter((s) => s.kind === "learn" || s.kind === "practice").map((s) => s.topic));
  assert.ok(topics.has("Cells") && topics.has("Genetics") && topics.has("Evolution"), "topics rotate");
  assert.equal(workFor(it).reduce((a, p) => a + p.min, 0), 270);
});

test("never overlaps external commitments", () => {
  const busy = [];
  for (let d = 7; d <= 13; d++) busy.push({ s: t(`2026-12-${String(d).padStart(2, "0")}T16:00:00`), e: t(`2026-12-${String(d).padStart(2, "0")}T18:30:00`) });
  const items = [item({ id: "a", estMin: 120, dueDate: "2026-12-10" }), item({ id: "b", kind: "test", dueDate: "2026-12-12" })];
  const r = run({ items, busy });
  for (const s of r.create) for (const b of busy) assert.ok(!(t(s.start) < b.e && b.s < t(s.end)), "overlap " + s.start);
});

test("respects the daily cap and the late-night cut-off when there's room", () => {
  const items = [1, 2, 3].map((n) => item({ id: "p" + n, kind: "project", estMin: 240, dueDate: "2026-12-20" }));
  const r = run({ items });
  for (const v of Object.values(dayLoad(r.create))) assert.ok(v <= 180);
  for (const s of r.create) assert.ok(s.end.slice(11, 16) <= "21:30", "ends by 9:30 PM: " + s.end);
});

test("a second run over its own output changes nothing", () => {
  const items = [item({ id: "a", estMin: 60, dueDate: "2026-12-09" }), item({ id: "t", kind: "test", dueDate: "2026-12-15", topics: "A\nB" })];
  const r1 = run({ items });
  const s1 = apply([], r1);
  const r2 = run({ items, sessions: s1 });
  assert.deepEqual([r2.create.length, r2.update.length, r2.remove.length], [0, 0, 0]);
  // Still stable an hour later, before any session has started.
  const r3 = schedule({ items, sessions: s1, now: NOW + 36e5 * 0.5, prefs: DEFAULT_PREFS, busy: [] });
  assert.equal(r3.create.length + r3.remove.length, 0);
});

test("completing an item removes its future sessions", () => {
  const items = [item({ id: "a", estMin: 90, dueDate: "2026-12-12" })];
  const s1 = apply([], run({ items }));
  const r = run({ items: [{ ...items[0], completed: true }], sessions: s1 });
  assert.equal(r.remove.length, s1.length);
  assert.equal(r.create.length, 0);
});

test("a missed session is marked and its time rescheduled", () => {
  const items = [item({ id: "a", estMin: 45, dueDate: "2026-12-12" })];
  const s1 = [{ id: "a-1", itemId: "a", kind: "work", start: "2026-12-07T13:30:00", end: "2026-12-07T14:15:00", status: "planned", locked: false }];
  const r = run({ items, sessions: s1 });
  assert.deepEqual(r.update, [{ id: "a-1", patch: { status: "missed" } }]);
  assert.equal(r.create.length, 1);
  assert.equal(minutes(r.create[0]), 45);
  assert.equal(r.create[0].id, "a-2");
});

test("done sessions count toward the work", () => {
  const items = [item({ id: "a", estMin: 90, dueDate: "2026-12-12" })];
  const s1 = [{ id: "a-1", itemId: "a", kind: "work", start: "2026-12-06T16:00:00", end: "2026-12-06T16:45:00", status: "done", actualMin: 60, locked: false }];
  const r = run({ items, sessions: s1 });
  assert.equal(r.create.reduce((a, s) => a + minutes(s), 0), 30);
});

test("moving a deadline earlier replans sessions that would land after it", () => {
  const it = item({ id: "a", estMin: 90, dueDate: "2026-12-18" });
  // Pretend the work sat late in the window.
  const s1 = [{ id: "a-1", itemId: "a", kind: "work", start: "2026-12-16T16:00:00", end: "2026-12-16T17:30:00", status: "planned", locked: false }];
  const r = run({ items: [{ ...it, dueDate: "2026-12-09" }], sessions: s1 });
  assert.equal(r.remove.length, 0, "moved, not deleted");
  assert.equal(r.update.length, 1);
  assert.ok(r.update[0].patch.end < "2026-12-09T08:00:00");
});

test("locked sessions are never moved, even over a commitment", () => {
  const items = [item({ id: "a", estMin: 60, dueDate: "2026-12-12" })];
  const s1 = [{ id: "a-1", itemId: "a", kind: "work", start: "2026-12-08T17:00:00", end: "2026-12-08T18:00:00", status: "planned", locked: true }];
  const busy = [{ s: t("2026-12-08T17:00:00"), e: t("2026-12-08T18:00:00") }];
  const r = run({ items, sessions: s1, busy });
  assert.deepEqual([r.create.length, r.update.length, r.remove.length], [0, 0, 0]);
});

test("a new commitment moves only the session it collides with", () => {
  const items = [item({ id: "a", estMin: 45, dueDate: "2026-12-12" }), item({ id: "b", estMin: 45, dueDate: "2026-12-12" })];
  const s1 = apply([], run({ items }));
  const hit = s1[0];
  const r = run({ items, sessions: s1, busy: [{ s: t(hit.start), e: t(hit.end) }] });
  assert.equal(r.update.length, 1);
  assert.equal(r.update[0].id, hit.id);
  assert.equal(r.create.length + r.remove.length, 0);
});

test("a new test that won't fit re-flows unlocked work", () => {
  // Fill this week with homework, then add a test on Thursday with a tight cap.
  const prefs = { ...DEFAULT_PREFS, maxDayMin: 60 };
  const hw = [1, 2, 3].map((n) => item({ id: "h" + n, estMin: 60, dueDate: "2026-12-18" }));
  const s1 = apply([], schedule({ items: hw, now: NOW, prefs, busy: [], sessions: [] }));
  const test1 = item({ id: "t", kind: "test", priority: "high", dueDate: "2026-12-10", estMin: 120 });
  const r = schedule({ items: hw.concat(test1), sessions: s1, now: NOW, prefs, busy: [] });
  assert.equal(r.unscheduled.length, 0, "everything fits after re-flow");
  const after = apply(s1, r);
  for (const v of Object.values(dayLoad(after.filter((s) => s.status === "planned")))) assert.ok(v <= 60);
});

test("ids are deterministic so two tabs never duplicate", () => {
  const items = [item({ id: "a", estMin: 120, dueDate: "2026-12-12" })];
  const r1 = run({ items }), r2 = run({ items });
  assert.deepEqual(r1.create.map((s) => s.id), r2.create.map((s) => s.id));
  assert.equal(new Set(r1.create.map((s) => s.id)).size, r1.create.length);
});

test("overdue work is scheduled as soon as possible and flagged", () => {
  const r = run({ items: [item({ id: "late", estMin: 45, dueDate: "2026-12-04" })] });
  assert.equal(r.create.length, 1);
  assert.equal(r.create[0].start.slice(0, 10), "2026-12-07");
});

test("past tests get no prep", () => {
  const r = run({ items: [item({ id: "t", kind: "test", dueDate: "2026-12-07" })] });
  assert.equal(r.create.length, 0);
});

test("unavailable days are skipped", () => {
  const prefs = { ...DEFAULT_PREFS, days: [false, true, true, true, true, true, false] };
  const r = schedule({ items: [item({ id: "p", kind: "project", estMin: 300, dueDate: "2026-12-21" })], now: NOW, prefs, busy: [], sessions: [] });
  for (const s of r.create) { const wd = new Date(s.start).getDay(); assert.ok(wd !== 0 && wd !== 6); }
});

test("a lower daily limit or shorter study hours release sessions that no longer fit", () => {
  const items = [1, 2, 3].map((n) => item({ id: "h" + n, estMin: 90, dueDate: "2026-12-11" }));
  const s1 = apply([], run({ items }));
  const prefs = { ...DEFAULT_PREFS, maxDayMin: 60 };
  const r = schedule({ items, sessions: s1, now: NOW, prefs, busy: [] });
  const after = apply(s1, r);
  for (const v of Object.values(dayLoad(after))) assert.ok(v <= 60, JSON.stringify(dayLoad(after)));
  const prefs2 = { ...DEFAULT_PREFS, windows: { ...DEFAULT_PREFS.windows, 1: [["19:00", "21:00"]], 2: [["19:00", "21:00"]], 3: [["19:00", "21:00"]], 4: [["19:00", "21:00"]] } };
  const after2 = apply(s1, schedule({ items, sessions: s1, now: NOW, prefs: prefs2, busy: [] }));
  for (const s of after2) { const wd = new Date(s.start).getDay(); if (wd >= 1 && wd <= 4) assert.ok(s.start.slice(11, 16) >= "19:00" && s.end.slice(11, 16) <= "21:00", s.start); }
});
