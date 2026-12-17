/* Tests for schedule.js: the calendar model and page. */
const { fakeBrowser, FakeServer, clone } = require("./focus-fakes.js");

global.browser = fakeBrowser();
require("../common.js");
require("../strictness.js");
require("../accountability.js");
require("../schedule.js");

const Sch = window.Schedule;
const F = window.Focus;
const S = window.FocusStrictness;
const WK = [false, true, true, true, true, true, false];
const ALL = [true, true, true, true, true, true, true];
const one = (d) => [0, 1, 2, 3, 4, 5, 6].map((k) => k === d);

// Hans's two older multi-day sets.
const legacy = () => ({
	numSets: "2", matchSubdomains: true,
	setName1: "Work hours", sites1: "max.com youtube.com", times1: "0900-1800", days1: WK, limitMins1: "", limitPeriod1: "", conjMode1: false,
	setName2: "Evening", sites2: "max.com youtube.com", times2: "1700-2100", days2: ALL, limitMins2: "30", limitPeriod2: "86400", conjMode2: true,
	allowOverride1: true, allowOverride2: true, // as pairing leaves them
});

// The same rules in the per-day layout.
function perDay() {
	const m = Sch.read(legacy());
	Sch.convert(m, 1);
	Sch.convert(m, 2);
	return { ...legacy(), ...Sch.write(m, legacy()) };
}

describe("times", () => {
	it("formats clock times", () => {
		expect([0, 540, 570, 720, 1080, 1440].map(Sch.clock)).toEqual(["12am", "9am", "9:30am", "12pm", "6pm", "12am"]);
		expect(Sch.formatTimes([[600, 660], [540, 610], [1200, 1440]])).toBe("0900-1100,2000-2400");
	});
	it("subtracts intervals", () => {
		expect(Sch.subtract([[540, 1080]], [[540, 900]])).toEqual([[900, 1080]]);
		expect(Sch.subtract([[540, 1080]], [[600, 660], [700, 720]])).toEqual([[540, 600], [660, 700], [720, 1080]]);
		expect(Sch.subtract([[540, 600]], [[0, 1440]])).toEqual([]);
		expect(Sch.subtract([[540, 600]], [])).toEqual([[540, 600]]);
	});
	it("cleans pasted sites", () => {
		expect(Sch.cleanSites("https://youtube.com/\nmax.com, hbomax.com  ")).toBe("youtube.com max.com hbomax.com");
	});
});

describe("read", () => {
	it("shows multi-day sets as older rules", () => {
		const m = Sch.read(legacy());
		expect(m.rules).toEqual([]);
		expect(m.legacy.map((l) => [l.set, l.name, l.kind])).toEqual([[1, "Work hours", "block"], [2, "Evening", "budget"]]);
	});

	it("groups per-day sets into rules by name", () => {
		const m = Sch.read(perDay());
		expect(m.legacy).toEqual([]);
		expect(m.rules.map((r) => r.name)).toEqual(["Work hours", "Evening"]);
		const [work, evening] = m.rules;
		expect(work.days[1].block).toEqual([[540, 1080]]);
		expect(work.days[0].block).toEqual([]);
		expect(evening.days[0].budget).toEqual([[1020, 1260]]);
		expect(evening.mins).toBe(30);
		expect(work.slots.block.filter(Boolean)).toHaveLength(5);
		expect(evening.slots.budget.filter(Boolean)).toHaveLength(7);
	});

	it("treats odd sets as older rules", () => {
		const st = perDay();
		const set = st.numSets;
		const cases = [
			{ [`days${set}`]: st[`days${set}`].map((on, k) => on || k === 2) }, // its own day plus Tuesday
			{ [`disable${set}`]: true },
			{ [`limitPeriod${set}`]: "604800" }, // weekly budget
			{ [`conjMode${set}`]: false }, // budget without windows semantics
			{ [`setName${set}`]: "Something else" },
		];
		for (const c of cases) expect(Sch.read({ ...st, ...c }).legacy.map((l) => l.set)).toEqual([+set]);
		// A duplicate (same rule, day and kind) or different sites is older too.
		const dup = { ...st, numSets: String(+set + 1), [`setName${+set + 1}`]: st[`setName${set}`], [`sites${+set + 1}`]: st[`sites${set}`], [`days${+set + 1}`]: st[`days${set}`], [`times${+set + 1}`]: "0100-0200", [`limitMins${+set + 1}`]: st[`limitMins${set}`], [`limitPeriod${+set + 1}`]: "86400", [`conjMode${+set + 1}`]: true };
		expect(Sch.read(dup).legacy.map((l) => l.set)).toEqual([+set + 1]);
		expect(Sch.read({ ...st, [`sites${set}`]: "other.com" }).legacy.map((l) => l.set)).toEqual([+set]);
	});

	it("skips empty slots", () => {
		expect(Sch.read({ numSets: "3", sites1: "", sites2: "  ", setName3: "x" })).toEqual({ rules: [], legacy: [], removed: [] });
	});
});

describe("convert", () => {
	it("splits multi-day sets into one set per day, reusing no slot in the same save", () => {
		const st = legacy();
		const m = Sch.read(st);
		expect(Sch.convert(m, 1)).toBe(true);
		expect(Sch.convert(m, 2)).toBe(true);
		const w = Sch.write(m, st);
		expect(w.numSets).toBe("14");
		expect(w.sites1).toBe("");
		expect(w.sites2).toBe("");
		expect(w.setName3).toBe("Work hours · Mon");
		expect(w.days3).toEqual(one(1));
		expect(w.times3).toBe("0900-1800");
		expect(w.conjMode3).toBe(false);
		const fri = Object.keys(w).find((k) => w[k] === "Evening · Fri").replace("setName", "");
		expect(w[`limitMins${fri}`]).toBe("30");
		expect(w[`limitPeriod${fri}`]).toBe("86400");
		expect(w[`conjMode${fri}`]).toBe(true);
		expect(w[`allowOverride${fri}`]).toBe(true);
	});

	it("needs approval once, because days leave the old sets", () => {
		const st = legacy();
		const after = perDay();
		const reasons = S.compare(F.rules(st), F.rules(after));
		expect(reasons.length).toBeGreaterThan(0);
		expect(reasons.every((r) => [1, 2].includes(r.set))).toBe(true);
	});

	it("maps the other legacy shapes, or refuses", () => {
		const mixed = { set: 1, kind: "budget", conj: false, period: "86400", periods: [[540, 600]], days: ALL, mins: "20", disabled: false };
		expect(Sch.legacyWindows(mixed)).toEqual({ block: [[540, 600]], budget: [[0, 1440]] });
		expect(Sch.legacyWindows({ ...mixed, period: "3600" })).toBeNull();
		expect(Sch.legacyWindows({ ...mixed, disabled: true })).toBeNull();
		const m = { rules: [], legacy: [{ ...mixed, name: "x", sites: "a.com", disabled: true }], removed: [] };
		expect(Sch.convert(m, 1)).toBe(false);
	});

	it("merges into an existing rule with the same name and sites", () => {
		const st = { ...legacy(), setName2: "Work hours", sites2: legacy().sites1 };
		const m = Sch.read(st);
		Sch.convert(m, 1);
		Sch.convert(m, 2);
		expect(m.rules).toHaveLength(1);
		expect(m.rules[0].days[1]).toEqual({ block: [[540, 1080]], budget: [[1020, 1260]] });
	});
});

describe("write", () => {
	it("round-trips: an unchanged model writes nothing", () => {
		const st = perDay();
		expect(Sch.write(Sch.read(st), st)).toEqual({});
	});

	it("edits only the day touched, and the comparator sees exactly that", () => {
		const st = perDay();
		const m = Sch.read(st);
		const work = m.rules[0];
		Sch.edit.setWindow(work, 5, "block", 0, 540, 1140); // Friday until 7pm
		let w = Sch.write(clone(m), st);
		expect(Object.keys(w)).toEqual([`times${work.slots.block[5]}`]);
		expect(S.compare(F.rules(st), F.rules({ ...st, ...w }))).toEqual([]); // longer: stricter

		Sch.edit.setWindow(work, 5, "block", 0, 540, 900); // Friday until 3pm
		w = Sch.write(clone(m), st);
		const reasons = S.compare(F.rules(st), F.rules({ ...st, ...w }));
		expect(reasons.map((r) => [r.set, r.option])).toEqual([[work.slots.block[5], "times"]]);
	});

	it("adding a day or a rule is not lenient", () => {
		const st = perDay();
		const m = Sch.read(st);
		Sch.edit.copyDay(m.rules[0], 1, [6]); // Saturday too
		const r = Sch.edit.addRule(m, "News");
		r.sites = "news.example";
		Sch.edit.addWindow(r, 3, "block", 600, 660);
		const w = Sch.write(m, st);
		expect(w.numSets).toBeUndefined(); // the two slots the conversion freed are reused
		expect(w.setName1).toBe("Work hours · Sat");
		expect(w.setName2).toBe("News · Wed");
		expect(S.compare(F.rules(st), F.rules({ ...st, ...w }))).toEqual([]);
	});

	it("reuses empty slots, then grows numSets, and stops at MAX_SETS", () => {
		const st = { numSets: "3", sites1: "", sites2: "a.com", setName2: "Old", days2: ALL, times2: "0100-0200", sites3: "" };
		const m = Sch.read(st);
		const r = Sch.edit.addRule(m, "R");
		r.sites = "x.com";
		for (let d = 0; d < 7; d++) Sch.edit.addWindow(r, d, "block", 60, 120);
		const w = Sch.write(clone(m), st);
		expect(w.setName1).toBe("R · Sun");
		expect(w.setName3).toBe("R · Mon");
		expect(w.setName4).toBe("R · Tue");
		expect(w.numSets).toBe("8");
		// Defaults are written for a fresh slot, so stale values can't leak in.
		expect(w.delaySecs4).toBe("60");

		for (let k = 0; k < 4; k++) {
			const more = Sch.edit.addRule(m, "More");
			more.sites = "y.com";
			for (let d = 0; d < 7; d++) Sch.edit.addWindow(more, d, "block", 60, 120);
		}
		expect(() => Sch.write(clone(m), st)).toThrow(/at most 30/);
	});

	it("freeing a day or deleting a rule empties its slots (lenient)", () => {
		const st = perDay();
		const m = Sch.read(st);
		const work = m.rules[0];
		const mon = work.slots.block[1];
		Sch.edit.removeWindow(work, 1, "block", 0);
		let w = Sch.write(clone(m), st);
		expect(w[`sites${mon}`]).toBe("");
		expect(S.compare(F.rules(st), F.rules({ ...st, ...w })).length).toBeGreaterThan(0);

		Sch.edit.deleteRule(m, m.rules[1]);
		w = Sch.write(clone(m), st);
		expect(Object.keys(w).filter((k) => /^sites\d+$/.test(k) && w[k] === "")).toHaveLength(8);
	});

	it("a freed slot isn't reused by a new day in the same save", () => {
		const st = perDay();
		const m = Sch.read(st);
		const work = m.rules[0];
		const mon = work.slots.block[1];
		Sch.edit.removeWindow(work, 1, "block", 0);
		Sch.edit.addWindow(work, 6, "block", 600, 700);
		const w = Sch.write(m, st);
		expect(work.slots.block[6]).not.toBe(mon);
		expect(work.slots.block[6]).toBe(1); // an empty slot from before this save
		expect(w[`sites${mon}`]).toBe("");
	});

	it("changing sites or the budget updates every set of the rule", () => {
		const st = perDay();
		const m = Sch.read(st);
		m.rules[1].mins = 20;
		m.rules[1].sites = "max.com youtube.com hbomax.com";
		const w = Sch.write(m, st);
		const evening = m.rules[1].slots.budget;
		for (const set of evening) {
			expect(w[`limitMins${set}`]).toBe("20");
			expect(w[`sites${set}`]).toBe("max.com youtube.com hbomax.com");
		}
		expect(S.compare(F.rules(st), F.rules({ ...st, ...w }))).toEqual([]);
	});
});

describe("edits and views", () => {
	it("merges overlapping windows and switches kinds", () => {
		const m = Sch.read(perDay());
		const work = m.rules[0];
		Sch.edit.addWindow(work, 1, "block", 1000, 1200);
		expect(work.days[1].block).toEqual([[540, 1200]]);
		Sch.edit.changeKind(work, 1, "block", 0);
		expect(work.days[1].block).toEqual([]);
		expect(work.days[1].budget).toEqual([[540, 1200]]);
		Sch.edit.setWindow(work, 1, "budget", 0, 600, 600); // empty: removes
		expect(work.days[1].budget).toEqual([]);
	});

	it("lays overlapping windows out in lanes", () => {
		const items = Sch.dayItems(Sch.read(perDay()), 1);
		expect(items.map((i) => [i.rule.name, i.kind, i.lane])).toEqual([["Work hours", "block", 0], ["Evening", "budget", 1]]);
		expect(Sch.dayItems(Sch.read(legacy()), 1)).toEqual([]); // older sets aren't drawn
	});

	it("ghosts show what the approved schedule covered and the new one doesn't", () => {
		const approved = Sch.read(perDay());
		const m = Sch.read(perDay());
		Sch.edit.setWindow(m.rules[0], 5, "block", 0, 540, 900);
		expect(Sch.ghosts(m, approved, 5).map((g) => [g.s, g.e])).toEqual([[900, 1080]]);
		expect(Sch.ghosts(m, approved, 4)).toEqual([]);
		Sch.edit.deleteRule(m, m.rules[1]);
		expect(Sch.ghosts(m, approved, 0).map((g) => [g.rule.name, g.s, g.e])).toEqual([["Evening", 1020, 1260]]);
	});

	it("summarises rules in words", () => {
		const m = Sch.read(perDay());
		expect(Sch.summary(m.rules[0])).toBe("Blocked weekdays 9am–6pm");
		expect(Sch.summary(m.rules[1])).toBe("30 min a day, every day 5pm–9pm");
		Sch.edit.setWindow(m.rules[0], 5, "block", 0, 540, 900);
		expect(Sch.summary(m.rules[0])).toBe("Blocked weekdays, varies");
		const r = Sch.edit.addRule(m);
		expect(Sch.summary(r)).toBe("No times yet");
		Sch.edit.addWindow(r, 6, "block", 60, 120);
		Sch.edit.addWindow(r, 0, "block", 60, 120);
		expect(Sch.summary(r)).toBe("Blocked weekends 1am–2am");
		Sch.edit.addWindow(r, 2, "block", 60, 120);
		expect(Sch.summary(r)).toBe("Blocked Tue Sat Sun 1am–2am");
	});

	it("describes loosening in plain words", () => {
		const before = F.rules(perDay());
		const m = Sch.read(perDay());
		Sch.edit.setWindow(m.rules[0], 5, "block", 0, 540, 900);
		m.rules[1].mins = 45;
		const after = F.rules({ ...perDay(), ...Sch.write(m, perDay()) });
		const texts = S.compare(before, after).map((r) => Sch.describe(r, before, after));
		expect(texts).toContain("Work hours, Fri: blocked 9am–6pm → 9am–3pm");
		expect(texts).toContain("Evening, Sun: time budget 30 → 45 min");
		expect(Sch.describe({ set: 0, option: "matchSubdomains", text: "changes matchSubdomains" }, before, after)).toBe("Changes matchSubdomains");
		expect(Sch.describe({ set: 0, option: "numSets", text: "x" }, before, after)).toBe("Removes rules");
		expect(Sch.describe({ set: 3, option: "days", text: "x" }, before, after)).toBe("Work hours, Mon: removes days");
		expect(Sch.describe({ set: 3, option: "sites", text: "stops blocking a.com" }, before, after)).toBe("Work hours, Mon: stops blocking a.com");
		expect(Sch.describe({ set: 3, option: "allowOverride", text: "changes allowOverride" }, before, after)).toBe("Work hours, Mon: changes allowOverride");
	});
});

// --- page ------------------------------------------------------------------

describe("page", () => {
	let b;
	let srv;
	const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
	const $ = (sel) => document.querySelector(sel);
	const pointer = (el, type, y, extra = {}) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY: y, ...extra }));

	async function open(st = perDay(), paired = true, before = () => {}) {
		global.browser = b = fakeBrowser();
		srv = new FakeServer();
		global.fetch = srv.fetch;
		global.FOCUS_SERVER = "https://srv.test";
		F._reset();
		srv.seed(F.rules(st));
		before(srv);
		await b.storage.local.set(st);
		if (paired) await b.storage.local.set({ focusToken: "tok1", focusApproved: { ...srv.latest } });
		document.body.innerHTML = '<div id="schedule"></div>';
		await Sch.init(document.getElementById("schedule"));
		await flush();
	}

	it("lists rules and draws their windows", async () => {
		await open();
		expect([...document.querySelectorAll(".sch-rule strong")].map((e) => e.textContent)).toEqual(["Work hours", "Evening"]);
		expect(document.querySelectorAll(".sch-block.block")).toHaveLength(5);
		expect(document.querySelectorAll(".sch-block.budget")).toHaveLength(7);
		expect($(".sch-head").textContent).toContain("version 1");
		expect($(".f-chip").textContent).toBe("Connected");
		expect($(".sch-savebar")).toBeNull();
	});

	it("offers one switch for older sets, and switching asks for approval", async () => {
		await open(legacy());
		expect(document.querySelectorAll(".sch-block")).toHaveLength(0);
		expect($(".sch-switch").textContent).toContain("2 sets use the older layout");
		expect($(".sch-switch").textContent).toContain("Work hours, Evening");
		$('[data-act="convert-all"]').click();
		expect($(".sch-switch")).toBeNull();
		expect(document.querySelectorAll(".sch-block")).toHaveLength(12);
		expect($(".sch-savebar.loose")).not.toBeNull();
		expect($('[data-act="save"]').textContent).toBe("Request approval…");
		$('[data-act="save"]').click();
		await flush();
		expect(document.querySelector(".focus-dialog").textContent).toContain("Work hours: stops blocking max.com, youtube.com");
		expect(document.querySelector(".focus-dialog").textContent).toContain("Work hours: blocked 9am–6pm → none");
		$("#focusSend").click();
		await flush();
		expect(srv.requests).toHaveLength(1);
		expect(b.storage.local.data.sites1).toBe("max.com youtube.com"); // nothing saved
	});

	it("mentions sets that can only be changed in Advanced", async () => {
		await open({ ...legacy(), disable1: true });
		expect($(".sch-switch").textContent).toContain("only be changed in Advanced");
		$('[data-act="convert-all"]').click();
		expect($(".sch-switch").textContent).toContain("1 set uses the older layout");
	});

	it("drawing on a day adds a window to the selected rule; tightening saves straight away", async () => {
		await open();
		$('[data-act="select-rule"][data-ri="0"]').click();
		const sat = document.querySelector('.sch-col[data-d="6"]');
		pointer(sat, "pointerdown", 300); // 10am at 30px/hour
		pointer(window, "pointermove", 420); // 2pm
		pointer(window, "pointerup", 420);
		await flush();
		expect(Sch._state().model.rules[0].days[6].block).toEqual([[600, 840]]);
		expect($(".sch-savebar").textContent).toContain("only tighten");
		$('[data-act="save"]').click();
		await flush();
		const st = b.storage.local.data;
		const sat6 = Object.keys(st).find((k) => st[k] === "Work hours · Sat");
		expect(st[sat6.replace("setName", "times")]).toBe("1000-1400");
		expect(st[sat6.replace("setName", "blockRE")]).toBeTruthy();
		expect(srv.latest.version).toBe(2);
		expect($(".sch-savebar")).toBeNull();
	});

	it("drawing with nothing selected makes a new rule and asks for sites", async () => {
		await open();
		$('[data-act="draw"][data-kind="budget"]').click();
		const tue = document.querySelector('.sch-col[data-d="2"]');
		pointer(tue, "pointerdown", 600);
		pointer(window, "pointermove", 540); // dragging upwards
		pointer(window, "pointerup", 540);
		await flush();
		const r = Sch._state().model.rules[2];
		expect(r.name).toBe("New rule");
		expect(r.days[2].budget).toEqual([[1080, 1200]]);
		$('[data-act="save"]').click();
		await flush();
		expect(document.querySelector(".focus-dialog").textContent).toContain("Add at least one site");
		$("#schSites").value = "reddit.com";
		$("#schSites").dispatchEvent(new Event("change"));
		$("#schName").value = "Reddit";
		$("#schName").dispatchEvent(new Event("change"));
		$("#schMins").value = "15";
		$("#schMins").dispatchEvent(new Event("change"));
		expect(Sch._state().model.rules[2]).toMatchObject({ name: "Reddit", sites: "reddit.com", mins: 15 });
	});

	it("dragging a window's edge shortens it, shows the ghost and needs approval", async () => {
		await open();
		const fri = document.querySelector('.sch-block.block[data-d="5"]');
		const edge = fri.querySelector('[data-edge="e"]');
		pointer(edge, "pointerdown", 540); // bottom edge at 6pm
		pointer(window, "pointermove", 450); // 3pm
		pointer(window, "pointerup", 450);
		await flush();
		expect(Sch._state().model.rules[0].days[5].block).toEqual([[540, 900]]);
		expect(document.querySelectorAll(".sch-ghost")).toHaveLength(1);
		expect($(".sch-savebar").textContent).toContain("Work hours, Fri: blocked 9am–6pm → 9am–3pm");
		$('[data-act="discard"]').click();
		await flush();
		expect(Sch._state().model.rules[0].days[5].block).toEqual([[540, 1080]]);
	});

	it("dragging a window's body moves it; clicking selects it", async () => {
		await open();
		const mon = document.querySelector('.sch-block.block[data-d="1"]');
		pointer(mon.querySelector(".sch-label"), "pointerdown", 300);
		pointer(window, "pointermove", 330);
		pointer(window, "pointerup", 330);
		await flush();
		expect(Sch._state().model.rules[0].days[1].block).toEqual([[600, 1140]]);
		const tue = document.querySelector('.sch-block.block[data-d="2"]');
		pointer(tue, "pointerdown", 300);
		pointer(window, "pointerup", 300);
		await flush();
		expect(Sch._state().sel).toMatchObject({ ri: 0, d: 2, kind: "block", i: 0 });
		expect([...document.querySelectorAll(".sch-panel h2")].map((h) => h.textContent)).toContain("Tuesday");
	});

	it("the window editor sets times, kind, copies days and removes", async () => {
		await open();
		Object.assign(Sch._state(), { sel: { ri: 0, d: 1, kind: "block", i: 0 }, selRule: 0 });
		Sch._render();
		$("#schEnd").value = "1200";
		$("#schEnd").dispatchEvent(new Event("change"));
		expect(Sch._state().model.rules[0].days[1].block).toEqual([[540, 1200]]);
		$('[data-act="copy"][data-d="6"]').click();
		expect(Sch._state().model.rules[0].days[6].block).toEqual([[540, 1200]]);
		$('[data-act="copy-weekdays"]').click();
		expect(Sch._state().model.rules[0].days[5].block).toEqual([[540, 1200]]);
		$('[data-act="copy-all"]').click();
		expect(Sch._state().model.rules[0].days[0].block).toEqual([[540, 1200]]);
		document.querySelectorAll('[data-act="kind"]')[1].click();
		expect(Sch._state().model.rules[0].days[1]).toMatchObject({ block: [], budget: [[540, 1200]] });
		$('[data-act="remove-window"]').click();
		expect(Sch._state().model.rules[0].days[1].budget).toEqual([]);
		expect(Sch._state().sel).toBeNull();
	});

	it("Delete removes the selected window; Done deselects; delete-rule removes the rule", async () => {
		await open();
		Object.assign(Sch._state(), { sel: { ri: 1, d: 0, kind: "budget", i: 0 }, selRule: 1 });
		Sch._render();
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" }));
		expect(Sch._state().model.rules[1].days[0].budget).toEqual([]);
		Object.assign(Sch._state(), { sel: { ri: 1, d: 1, kind: "budget", i: 0 }, selRule: 1 });
		Sch._render();
		$('[data-act="deselect"]').click();
		expect(Sch._state().sel).toBeNull();
		$('[data-act="delete-rule"]').click();
		expect(Sch._state().model.rules.map((r) => r.name)).toEqual(["Work hours"]);
		$('[data-act="add-rule"]').click();
		expect(Sch._state().model.rules.map((r) => r.name)).toEqual(["Work hours", "New rule"]);
	});

	it("shows pending requests and server trouble", async () => {
		await open(perDay(), true, (server) => server.requests.push({ id: 1, kind: "override", status: "pending", minutes: 15, note: "episode" }));
		expect($(".sch-banner").textContent).toContain("15 more minutes");
		srv.offline = true;
		document.body.innerHTML = '<div id="schedule"></div>';
		await Sch.init(document.getElementById("schedule"));
		await flush();
		expect($(".f-chip").textContent).toBe("Server unreachable");
	});

	it("pairs from the calendar when unpaired", async () => {
		await open(perDay(), false);
		srv.versions = [];
		expect($(".sch-pair")).not.toBeNull();
		$("#focusCode").value = "ABCD2345";
		$('[data-act="pair"]').click();
		await flush();
		expect(b.storage.local.data.focusToken).toBe("tok1");
		expect($(".sch-pair")).toBeNull();
	});

	it("reports a failed pairing", async () => {
		await open(perDay(), false);
		srv.offline = true;
		$('[data-act="pair"]').click();
		await flush();
		expect(document.querySelector(".focus-dialog").textContent).toContain("Pairing failed");
	});

	it("too many sets shows an error instead of Save", async () => {
		await open();
		const m = Sch._state().model;
		for (let k = 0; k < 3; k++) {
			const r = Sch.edit.addRule(m, "More");
			r.sites = "y.com";
			for (let d = 0; d < 7; d++) Sch.edit.addWindow(r, d, "block", 60, 120);
		}
		Sch._render();
		expect($(".sch-savebar").textContent).toContain("at most 30");
		expect($('[data-act="save"]')).toBeNull();
	});

	it("reloads when storage changes elsewhere and nothing is unsaved", async () => {
		await open();
		const st = b.storage.local.data;
		const mon = Object.keys(st).find((k) => st[k] === "Work hours · Mon").replace("setName", "times");
		await b.storage.local.set({ [mon]: "0800-1800" });
		await flush();
		expect(Sch._state().model.rules[0].days[1].block).toEqual([[480, 1080]]);
	});
});
