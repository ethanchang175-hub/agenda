// End-to-end check of the page against a fake window.claude.
// Run: node test/ui.spec.cjs [screenshotDir]
const { chromium } = require("playwright");
const http = require("http");
const fs = require("fs");
const path = require("path");
const assert = require("assert/strict");

const ROOT = path.join(__dirname, "..");
const OUT = process.argv[2] || path.join(ROOT, "test-shots");
fs.mkdirSync(OUT, { recursive: true });

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split("?")[0]) === "/" ? "index.html" : decodeURIComponent(req.url.split("?")[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": f.endsWith(".js") ? "text/javascript" : "text/html" });
  fs.createReadStream(f).pipe(res);
});

// The fake runtime. Runs in the page before any page script.
function fakeClaude(seed) {
  const pad = (n) => String(n).padStart(2, "0");
  const ymd = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  const iso = (d) => ymd(d) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":00";
  const day = (n, h, m) => { const d = new Date(); d.setDate(d.getDate() + n); d.setHours(h || 0, m || 0, 0, 0); return d; };
  const docs = new Map(); // path -> data
  const listeners = new Set();
  window.__docs = docs;
  window.__calls = [];
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const snapOf = (p) => { const d = docs.get(p); return { id: p.split("/").pop(), exists: !!d, data: () => (d ? Object.freeze(clone(d)) : undefined), metadata: { fromCache: false, hasPendingWrites: false } }; };
  const notify = () => listeners.forEach((l) => setTimeout(l, 0));
  function docRef(p) {
    return {
      id: p.split("/").pop(), path: p,
      get: async () => snapOf(p),
      set: async (data) => { docs.set(p, clone(data)); notify(); },
      update: async (data) => { if (!docs.has(p)) throw { code: "invalid_argument", message: "missing" }; docs.set(p, { ...docs.get(p), ...clone(data) }); notify(); },
      delete: async () => { docs.delete(p); notify(); },
      acquire: async ({ holder }) => { const d = docs.get(p) || {}; const now = Date.now(); if (d.__h && d.__h !== holder && d.__until > now) return { acquired: false }; docs.set(p, { ...d, __h: holder, __until: now + 60000 }); return { acquired: true, holder }; },
      onSnapshot: (next) => { const l = () => next(snapOf(p)); listeners.add(l); setTimeout(l, 0); return () => listeners.delete(l); },
      collection: (c) => colRef(p + "/" + c),
    };
  }
  let auto = 0;
  function colRef(c) {
    const q = () => [...docs.keys()].filter((k) => k.startsWith(c + "/") && k.split("/").length === c.split("/").length + 1).sort();
    return {
      path: c,
      doc: (id) => docRef(c + "/" + (id || "auto" + (++auto) + Math.random().toString(36).slice(2, 6))),
      add: async (data) => { const r = docRef(c + "/auto" + (++auto)); await r.set(data); return r; },
      onSnapshot: (next) => { const l = () => { const ds = q().map(snapOf); next({ docs: ds, size: ds.length, empty: !ds.length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: () => [] }); }; listeners.add(l); setTimeout(l, 0); return () => listeners.delete(l); },
      get: async () => { const ds = q().map(snapOf); return { docs: ds, size: ds.length, empty: !ds.length }; },
    };
  }
  // seed
  const items = {
    hw1: { title: "Chapter 4 questions", course: "Math", kind: "homework", priority: "medium", dueDate: ymd(day(2)), estMin: 60, completed: false, notes: "" },
    hw2: { title: "Lab write-up", course: "Science", kind: "assignment", priority: "high", dueDate: ymd(day(3)), estMin: 90, completed: false, notes: "" },
    proj: { title: "History poster", course: "History", kind: "project", priority: "medium", dueDate: ymd(day(9)), estMin: 240, completed: false, notes: "" },
    test1: { title: "Bio unit test", course: "Science", kind: "test", priority: "high", difficulty: 3, dueDate: ymd(day(6)), completed: false, notes: "", topics: "Cells\nGenetics\nEvolution" },
    late: { title: "Reading log", course: "English", kind: "homework", priority: "low", dueDate: ymd(day(-2)), estMin: 30, completed: false, notes: "" },
    blk: { title: "Spanish vocab", course: "Spanish", kind: "homework", priority: "medium", dueDate: ymd(day(4)), estMin: 30, completed: false, notes: "",
      blockId: "evt-block", blockStart: iso(day(1, 17)), blockEnd: iso(day(1, 17, 30)) },
    g1: { title: "Quiz 1", course: "Math", kind: "test", priority: "medium", dueDate: ymd(day(-20)), completed: true, completedAt: day(-20).toISOString(), score: 18, outOf: 20, gradedAt: day(-19).toISOString() },
    g2: { title: "Essay", course: "English", kind: "assignment", priority: "medium", dueDate: ymd(day(-12)), completed: true, completedAt: day(-12).toISOString(), score: 71, outOf: 100, gradedAt: day(-10).toISOString() },
    g3: { title: "Quiz 2", course: "Math", kind: "test", priority: "medium", dueDate: ymd(day(-5)), completed: true, completedAt: day(-5).toISOString(), score: 46, outOf: 50, gradedAt: day(-4).toISOString() },
  };
  if (!seed.empty) for (const [id, v] of Object.entries(items)) docs.set("items/" + id, v);
  if (!seed.empty) docs.set("sessions/hw1-old", { itemId: "g2", kind: "work", start: iso(day(-13, 16)), end: iso(day(-13, 17)), status: "done", actualMin: 55, locked: false, topic: "" });
  // calendar
  const events = [
    { id: "ext1", summary: "Soccer practice", start: { dateTime: iso(day(1, 16)) }, end: { dateTime: iso(day(1, 17, 30)) } },
    { id: "ext2", summary: "Dentist", start: { dateTime: iso(day(2, 16, 30)) }, end: { dateTime: iso(day(2, 17, 30)) } },
    { id: "evt-block", summary: "✏️ Spanish vocab", description: "Work block\nFrom Agenda", start: { dateTime: iso(day(1, 17)) }, end: { dateTime: iso(day(1, 17, 30)) } },
  ];
  window.__events = events;
  let ev = 0;
  const mcp = {
    callTool: async (server, tool, input) => {
      window.__calls.push({ server, tool, input });
      if (server === "Google Calendar") {
        if (tool === "list_calendars") return { payload: { calendars: [{ id: "primary", summary: "Me" }] } };
        if (tool === "list_events") return { payload: { events: events.slice() } };
        if (tool === "create_event") { const id = "new" + (++ev); events.push({ id, summary: input.summary, description: input.description, start: { dateTime: input.startTime }, end: { dateTime: input.endTime } }); return { payload: { id } }; }
        if (tool === "update_event") { const e = events.find((x) => x.id === input.eventId); if (!e) throw { code: "tool_error" }; if (input.startTime) e.start = { dateTime: input.startTime }; return { payload: { id: e.id } }; }
        if (tool === "delete_event") { const i = events.findIndex((x) => x.id === input.eventId); if (i < 0) throw { code: "tool_error" }; events.splice(i, 1); return { payload: {} }; }
      }
      if (server === "host:claude_browser") {
        if (tool === "preview_start") { window.__gradeUrl = input.url; return { payload: { tabId: "t1" } }; }
        if (tool === "get_page_text") { const id = (/course\/(\d+)\//.exec(window.__gradeUrl) || [])[1]; return { payload: { text: window.__gradePages[id] || "Grades\nNo grades yet" } }; }
      }
      throw { code: "server_not_connected" };
    },
  };
  // A Schoology-like grades page, and what Claude would copy out of it.
  window.__gradePages = {
    "8531363252": ["Mathematics 9 - MTH1W: Section 2", "Course Grade: 88.5%", "Term 1 88.5%", "Tests (50%) 86%", "Quiz 1 Due 11/14/26 18 / 20", "Unit 3 test Due 12/01/26 43 / 50",
      "Homework (20%) 95%", "Worksheet 4.2 Due 11/20/26 Missing", "Assignments (30%) 90%", "Lab report 27 / 30"].join("\n"),
    "8531363410": ["Science 9 - SNC1W", "Term 1", "Tests (60%) 78%", "Unit 1 test 39 / 50", "Labs (40%) 85%", "Lab 2 17 / 20"].join("\n"),
    "8531310610": ["English 9 - ENL1W", "Course Grade: 72.4%", "Term 1 72.4%", "Essays (100%) 72.4%", "Personal essay 36 / 50 Nice voice, watch run-ons."].join("\n"),
  };
  window.__gradeJson = { courses: [
    { short: "Math", name: "Mathematics 9 - MTH1W: Section 2", code: "MTH1W", grade: null, letter: "", periods: [{ name: "Term 1", grade: 88.5, letter: "",
      categories: [{ name: "Tests", weight: 50, grade: 86 }, { name: "Homework", weight: 20, grade: 95 }, { name: "Assignments", weight: 30, grade: 90 }],
      assignments: [{ title: "Quiz 1", category: "Tests", score: 18, outOf: 20, due: "2026-11-14", status: "graded", comment: "" },
        { title: "Unit 3 test", category: "Tests", score: 43, outOf: 50, due: "2026-12-01", status: "graded", comment: "" },
        { title: "Worksheet 4.2", category: "Homework", score: null, outOf: null, due: "2026-11-20", status: "missing", comment: "" },
        { title: "Lab report", category: "Assignments", score: 27, outOf: 30, due: "", status: "graded", comment: "" }] }] },
    { short: "Science", name: "Science 9 - SNC1W", code: "SNC1W", grade: 99.9, letter: "", periods: [{ name: "Term 1", grade: null, letter: "",
      categories: [{ name: "Tests", weight: 60, grade: 78 }, { name: "Labs", weight: 40, grade: 85 }],
      assignments: [{ title: "Unit 1 test", category: "Tests", score: 39, outOf: 50, due: "", status: "graded", comment: "" },
        { title: "Lab 2", category: "Labs", score: 17, outOf: 20, due: "", status: "graded", comment: "" }] }] },
    { short: "English", name: "English 9 - ENL1W", code: "ENL1W", grade: null, letter: "", periods: [{ name: "Term 1", grade: 72.4, letter: "",
      categories: [{ name: "Essays", weight: 100, grade: 72.4 }],
      assignments: [{ title: "Personal essay", category: "Essays", score: 36, outOf: 50, due: "", status: "graded", comment: "Nice voice, watch run-ons." }] }] },
  ] };
  const sample = async () => ({ text: "" });
  sample.json = async (prompt) => {
    window.__calls.push({ server: "sample", tool: "json", input: prompt.slice(0, 80) });
    if (/briefing/.test(prompt)) return { headline: "Bio test prep starts today", body: "You have study sessions lined up. Start with the lab write-up.", focus: ["Lab write-up", "Learn: Cells"] };
    if (/Schoology grades page/.test(prompt)) { const m = /grades page of one class, "([^"]+)"/.exec(prompt); const c = window.__gradeJson.courses.find((x) => x.short === (m && m[1])); return { courses: c ? [JSON.parse(JSON.stringify(c))] : [] }; }
    if (/weekly report/.test(prompt)) return { summary: "A steady week.", priorities: ["Bio unit test", "History poster", "Lab write-up"], advice: "Keep sessions short." };
    return [];
  };
  window.claude = { use: async (name) => ({ db: { doc: docRef, collection: colRef }, mcp, sample, user: { can: async () => true, id: async () => "me" } })[name] || null };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const browser = await chromium.launch();
  const results = [];
  const check = async (name, fn) => { try { await fn(); results.push(["PASS", name]); } catch (e) { results.push(["FAIL", name, e.message]); } };

  async function open(opts = {}, seed = {}) {
    const ctx = await browser.newContext({ viewport: opts.viewport || { width: 1440, height: 1000 }, colorScheme: opts.dark ? "dark" : "light", deviceScaleFactor: 1, reducedMotion: "reduce" });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => { if (m.type() === "error" && !/fonts\.g|jsdelivr|net::ERR/.test(m.text())) errors.push(m.text()); });
    await page.addInitScript(fakeClaude, seed);
    await page.addInitScript((e) => { window.seedEmpty = e; }, !!seed.empty);
    if (opts.tab) await page.addInitScript((t) => localStorage.setItem("agenda.tab", t), opts.tab);
    await page.goto(url);
    await page.waitForFunction(() => [...window.__docs.keys()].some((k) => k.startsWith("sessions/") && k !== "sessions/hw1-old"), null, { timeout: 15000 }).catch(() => {});
    await page.waitForFunction(() => seedEmpty || window.__calls.some((c) => c.tool === "create_event"), null, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2500); // planner debounce + calendar sync
    return { page, ctx, errors };
  }
  const sessions = (page) => page.evaluate(() => [...window.__docs.entries()].filter(([k]) => k.startsWith("sessions/")).map(([k, v]) => ({ id: k.slice(9), ...v })));

  const { page, ctx, errors } = await open();
  await check("no page errors on load", async () => assert.deepEqual(errors, []));
  await check("planner creates sessions for open work", async () => {
    const ss = await sessions(page);
    for (const id of ["hw1", "hw2", "proj", "test1", "late"]) assert.ok(ss.some((s) => s.itemId === id && s.status === "planned"), "sessions for " + id);
    assert.ok(!ss.some((s) => ["g1", "g2", "g3"].includes(s.itemId) && s.status === "planned"), "no sessions for finished work");
  });
  await check("test prep has every phase, final the day before", async () => {
    const ss = (await sessions(page)).filter((s) => s.itemId === "test1");
    for (const k of ["learn", "practice", "review", "final"]) assert.ok(ss.some((s) => s.kind === k), k);
    const due = await page.evaluate(() => window.__docs.get("items/test1").dueDate);
    const fin = ss.find((s) => s.kind === "final");
    const before = new Date(due + "T12:00:00"); before.setDate(before.getDate() - 1);
    assert.equal(fin.start.slice(0, 10), before.toISOString().slice(0, 10).replace(/.*/, (x) => { const d = before; return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }));
  });
  await check("sessions never overlap soccer or the dentist", async () => {
    const ev = await page.evaluate(() => window.__events.filter((e) => e.id.startsWith("ext")).map((e) => [e.start.dateTime, e.end.dateTime]));
    for (const s of await sessions(page)) if (!s.locked) for (const [a, b] of ev) assert.ok(!(s.start < b && a < s.end), s.id + " overlaps " + a);
  });
  await check("old work block migrated to a locked session with the same event", async () => {
    const it = await page.evaluate(() => window.__docs.get("items/blk"));
    assert.equal(it.blockId, null);
    const s = (await sessions(page)).find((x) => x.id === "blk-b");
    assert.ok(s && s.locked && s.gcalId === "evt-block", JSON.stringify(s));
  });
  await check("calendar writes: only busy, silent events; external events untouched", async () => {
    const calls = await page.evaluate(() => window.__calls.filter((c) => c.server === "Google Calendar" && /create|update|delete/.test(c.tool)));
    const creates = calls.filter((c) => c.tool === "create_event" && !c.input.allDay);
    assert.ok(creates.length > 0, "session events created");
    for (const c of creates) { assert.equal(c.input.availability, "AVAILABILITY_BUSY"); assert.equal(c.input.notificationLevel, "NONE"); assert.ok(/From Agenda/.test(c.input.description)); }
    for (const c of calls) assert.ok(!["ext1", "ext2"].includes(c.input.eventId), "touched " + c.input.eventId);
    const ss = await sessions(page), wk = Date.now() + 7 * 864e5;
    for (const s of ss) if (s.gcalId && s.id !== "blk-b") assert.ok(new Date(s.start).getTime() < wk, "only next 7 days on calendar");
  });
  await check("no duplicate events or sessions after a replan", async () => {
    const before = await page.evaluate(() => window.__events.length), s1 = (await sessions(page)).length;
    await page.click('#nav button[data-tab="calendar"]');
    await page.click("#replanBtn");
    await page.waitForTimeout(2500);
    assert.equal(await page.evaluate(() => window.__events.length), before);
    assert.equal((await sessions(page)).length, s1);
  });
  await page.screenshot({ path: path.join(OUT, "calendar-week-light.png"), fullPage: false });
  await check("dashboard shows the AI briefing and today's plan", async () => {
    await page.click('#nav button[data-tab="dashboard"]');
    await page.waitForTimeout(800);
    assert.equal(await page.textContent("#briefHead"), "Bio test prep starts today");
    assert.ok((await page.$$("#dashLoad svg rect.hit")).length === 14);
  });
  await page.screenshot({ path: path.join(OUT, "dashboard-light.png"), fullPage: true });
  await check("drag a session: it moves and gets pinned", async () => {
    await page.click('#nav button[data-tab="calendar"]');
    await page.waitForTimeout(500);
    const target = await page.$('.ev.sess.planned:not(.locked)');
    const sid = await target.getAttribute("data-sid");
    const before = (await sessions(page)).find((s) => s.id === sid);
    const b = await target.boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + 8);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + 8 + 30, { steps: 4 });
    await page.mouse.move(b.x + b.width / 2, b.y + 8 + 48, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(2500);
    const after = (await sessions(page)).find((s) => s.id === sid);
    assert.ok(after.locked, "locked");
    assert.notEqual(after.start, before.start);
    assert.equal((new Date(after.start) - new Date(before.start)) / 6e4, 60);
  });
  await check("session sheet opens with details", async () => {
    await page.click(".ev.sess.planned");
    await page.waitForSelector("#evDlg[open]");
    const txt = await page.textContent("#evFacts");
    assert.ok(/Subject/.test(txt) && /Due/.test(txt) && /Priority/.test(txt) && /Duration/.test(txt));
    await page.screenshot({ path: path.join(OUT, "session-sheet.png") });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
  });
  for (const v of ["day", "month", "list"]) {
    await page.click(`#calView button[data-v="${v}"]`);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(OUT, "calendar-" + v + ".png") });
  }
  await page.click('#calView button[data-v="week"]');
  await check("completing an item removes its future sessions and their events", async () => {
    await page.click('#nav button[data-tab="agenda"]');
    await page.click('#subnav button[data-view="upcoming"]');
    await page.waitForTimeout(500);
    const row = page.locator(".item", { hasText: "Lab write-up" });
    await row.locator(".check").click();
    await page.waitForTimeout(3000);
    const ss = (await sessions(page)).filter((s) => s.itemId === "hw2" && s.status === "planned");
    assert.equal(ss.length, 0);
    const left = await page.evaluate(() => window.__events.filter((e) => /Lab write-up/.test(e.summary) && !/📋/.test(e.summary)).length);
    assert.equal(left, 0, "session events deleted");
  });
  await page.screenshot({ path: path.join(OUT, "agenda-light.png") });
  await check("focus mode logs the session", async () => {
    await page.click('#nav button[data-tab="calendar"]');
    await page.waitForTimeout(400);
    await page.click(".ev.sess.planned");
    await page.waitForSelector("#evDlg[open]");
    const sid = await page.evaluate(() => document.querySelector("#evTitle").textContent);
    await page.click("#evFocus");
    await page.waitForSelector("#focus[open]");
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(OUT, "focus.png") });
    await page.click("#focusFinish");
    await page.waitForSelector("#focusAfter:not([hidden])");
    await page.waitForTimeout(600);
    const done = (await sessions(page)).filter((s) => s.status === "done" && s.id !== "hw1-old");
    assert.equal(done.length, 1, "one session done");
    assert.ok(done[0].actualMin >= 1);
    await page.click("#focusClose");
    await page.waitForTimeout(400);
    void sid;
  });
  await check("grades: copies Schoology, best class first, average on top", async () => {
    await page.click('#nav button[data-tab="grades"]');
    await page.waitForFunction(() => window.__docs.has("meta/gradebook"), null, { timeout: 60000 });
    await page.waitForTimeout(600);
    const names = await page.$$eval(".gcls .gcls-name h3", (h) => h.map((x) => x.textContent));
    assert.deepEqual(names.slice(0, 3), ["Math", "Science", "English"]);
    // 88.5, 80.8 (calculated), 72.4 => 80.6
    assert.equal((await page.textContent(".gb-big")).trim(), "80.6%");
  });
  await check("grades: a number that isn't on the page is dropped, never shown", async () => {
    const sci = await page.evaluate(() => window.__docs.get("gradebook/science"));
    assert.equal(sci.gradeSource, "calculated");
    assert.equal(sci.grade, 80.8);
    assert.ok(!/99\.9/.test(await page.textContent("#paneGrades")));
  });
  await check("grades: boosters list missing work and upcoming tests", async () => {
    const math = page.locator(".gcls", { hasText: "MTH1W" });
    assert.ok(/Worksheet 4\.2/.test(await math.locator(".boost").first().textContent()));
    const sci = page.locator(".gcls", { hasText: "SNC1W" });
    const t = await sci.locator(".boost").first().textContent();
    assert.ok(/Bio unit test/.test(t) && /≈ \+6\.6/.test(t), t);
  });
  await page.screenshot({ path: path.join(OUT, "grades-light.png"), fullPage: true });
  await check("grades: a second read shows what changed and keeps classes it missed", async () => {
    await page.evaluate(() => {
      const g = window.__gradePages; g["8531363252"] = g["8531363252"].replace("43 / 50", "47 / 50").replace(/88\.5%/g, "90.1%"); delete g["8531310610"];
      const j = window.__gradeJson; j.courses = j.courses.slice(0, 2);
      j.courses[0].periods[0].grade = 90.1; j.courses[0].periods[0].assignments[1].score = 47;
    });
    await page.click("#gbRefresh");
    await page.waitForFunction(() => window.__docs.get("meta/gradebook").first === false, null, { timeout: 60000 });
    await page.waitForTimeout(500);
    const chips = await page.textContent(".gb-chips");
    assert.ok(/88\.5% → 90\.1%/.test(chips) && /Unit 3 test 43\/50 → 47\/50/.test(chips), chips);
    assert.ok(await page.evaluate(() => window.__docs.has("gradebook/english")));
    assert.ok(/▲ 0\.5 since/.test(await page.textContent(".gb-sub")), await page.textContent(".gb-sub"));
    assert.ok(/not in the last read/.test(await page.locator(".gcls", { hasText: "ENL1W" }).textContent()));
  });
  await page.screenshot({ path: path.join(OUT, "grades-changed.png"), fullPage: true });
  await check("settings save to meta/prefs and replan", async () => {
    await page.click('#nav button[data-tab="settings"]');
    await page.waitForTimeout(400);
    await page.fill("#pMax", "120");
    await page.click("#prefsSave");
    await page.waitForTimeout(3000);
    const p = await page.evaluate(() => window.__docs.get("meta/prefs"));
    assert.equal(p.maxDayMin, 120);
    const load = {};
    for (const s of await sessions(page)) if (s.status === "planned" && !s.locked) load[s.start.slice(0, 10)] = (load[s.start.slice(0, 10)] || 0) + (new Date(s.end) - new Date(s.start)) / 6e4;
    const locked = {};
    for (const s of await sessions(page)) if (s.status === "planned" && s.locked) locked[s.start.slice(0, 10)] = (locked[s.start.slice(0, 10)] || 0) + (new Date(s.end) - new Date(s.start)) / 6e4;
    for (const [d, m] of Object.entries(load)) assert.ok(m + (locked[d] || 0) <= 120 || m <= 120, d + " " + m);
  });
  await page.screenshot({ path: path.join(OUT, "settings-light.png"), fullPage: true });
  await check("weekly report writes to reports/", async () => {
    await page.click('#nav button[data-tab="dashboard"]');
    await page.waitForTimeout(300);
    await page.click("text=Write this week’s report");
    await page.waitForTimeout(800);
    assert.ok([...(await page.evaluate(() => [...window.__docs.keys()]))].some((k) => k.startsWith("reports/")));
  });
  await check("no page errors after the whole tour", async () => assert.deepEqual(errors, []));
  await ctx.close();

  // Dark + phone
  for (const [name, opts] of [["dark", { dark: true }], ["phone", { viewport: { width: 390, height: 844 } }], ["phone-dark", { viewport: { width: 390, height: 844 }, dark: true }]]) {
    for (const t of ["dashboard", "calendar", "agenda", "grades"]) {
      const r = await open({ ...opts, tab: t });
      await check(name + " " + t + ": no errors, no sideways scroll", async () => {
        assert.deepEqual(r.errors, []);
        const over = await r.page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(over <= 1, "overflow " + over);
      });
      await r.page.screenshot({ path: path.join(OUT, t + "-" + name + ".png"), fullPage: t !== "calendar" });
      await r.ctx.close();
    }
  }
  // Empty planner
  const e = await open({}, { empty: true });
  await check("empty planner renders cleanly", async () => { assert.deepEqual(e.errors, []); assert.equal((await sessions(e.page)).length, 0); });
  await e.page.screenshot({ path: path.join(OUT, "dashboard-empty.png"), fullPage: true });
  await e.ctx.close();

  await browser.close(); server.close();
  for (const r of results) console.log(r.join("  "));
  const failed = results.filter((r) => r[0] === "FAIL").length;
  console.log(failed ? failed + " failed" : "all passed");
  process.exit(failed ? 1 : 0);
})();
