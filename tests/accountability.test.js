/* Tests for accountability.js against an in-memory browser.storage and a
 * fake server. */
const { fakeBrowser, FakeServer, clone } = require("./focus-fakes.js");

global.browser = fakeBrowser();
require("../common.js");
require("../strictness.js");
require("../accountability.js");

const F = window.Focus;
const DAYS = [false, true, true, true, true, true, false];

// A LeechBlock storage snapshot with two block sets.
function storage(overrides = {}) {
	const st = { numSets: "2", matchSubdomains: false, sync: false, theme: "", timedata1: [1, 2, 3, 4, 0, 0, 0, 0, 0] };
	const sets = [
		{ setName: "Video", sites: "a.com b.com", times: "0900-1700", limitMins: "30", limitPeriod: "86400", days: DAYS, allowOverride: true },
		{ sites: "c.com", times: "", limitMins: "60", limitPeriod: "86400", days: DAYS, allowOverride: true },
	];
	sets.forEach((s, k) => {
		for (const [name, v] of Object.entries(s)) st[name + (k + 1)] = clone(v);
	});
	Object.assign(st, F.derivedKeys(st));
	return { ...st, ...overrides };
}

let srv;
let b;
async function setup(local = storage(), { paired = true, approved = null } = {}) {
	global.browser = b = fakeBrowser();
	srv = new FakeServer();
	global.fetch = srv.fetch;
	global.FOCUS_SERVER = "https://srv.test";
	F._reset();
	const rules = F.rules(approved || local);
	srv.seed(rules);
	await b.storage.local.set(local);
	if (paired) await b.storage.local.set({ focusToken: "tok1", focusApproved: { ...srv.latest } });
}
const local = async () => b.storage.local.get(null);
const now = () => Math.floor(Date.now() / 1000);

describe("plan (pure)", () => {
	const st = storage();
	const approved = F.rules(st);

	it("does nothing when local equals approved", () => {
		expect(F.plan(st, approved, 0, now())).toEqual({ action: "none", reasons: [], writes: {} });
	});

	it("uploads when local is stricter", () => {
		expect(F.plan({ ...st, limitMins1: "20" }, approved, 0, now()).action).toBe("upload");
	});

	it("reverts lenient edits to the approved values", () => {
		// As the options page would save it: sites cleared and its regex with it.
		const p = F.plan({ ...st, limitMins1: "90", sites2: "", blockRE2: "" }, approved, 0, now());
		expect(p.action).toBe("revert");
		expect(p.writes.limitMins1).toBe("30");
		expect(p.writes.sites2).toBe("c.com");
		expect(p.writes.blockRE2).toBe(st.blockRE2); // regex rebuilt from the restored sites
		expect(p.reasons.map((r) => r.option).sort()).toEqual(["limitMins", "sites"]);
	});

	it("rebuilds hand-edited regex keys", () => {
		const p = F.plan({ ...st, blockRE1: "", allowRE2: ".*" }, approved, 0, now());
		expect(p.action).toBe("none");
		expect(p.writes).toEqual({ blockRE1: st.blockRE1, allowRE2: "" });
	});

	it("clamps oret to the approved override end", () => {
		const t = now();
		expect(F.plan({ ...st, oret: t + 3600 }, approved, 0, t).writes).toEqual({ oret: 0 });
		expect(F.plan({ ...st, oret: t + 3600 }, approved, t + 600, t).writes).toEqual({ oret: t + 600 });
		expect(F.plan({ ...st, oret: 0 }, approved, t + 600, t).writes).toEqual({ oret: t + 600 });
		expect(F.plan({ ...st, oret: t - 5 }, approved, 0, t).writes).toEqual({}); // expired, leave it
		expect(F.plan({ ...st, oret: t + 600 }, approved, t + 600, t).writes).toEqual({});
	});

	it("ignores display settings and state", () => {
		expect(F.plan({ ...st, theme: "dark", timedata1: [9], lockdown1: true }, approved, 0, now()).action).toBe("none");
	});

	it("fills LeechBlock defaults so missing keys aren't changes", () => {
		const sparse = { numSets: "1", sites1: "a.com" };
		const full = F.withDefaults(sparse);
		expect(full.limitPeriod1).toBe("");
		expect(full.days1).toEqual(DAYS);
		expect(full.sync).toBe(false);
		expect(full.theme).toBeUndefined();
		expect(F.plan({ ...sparse, ...F.derivedKeys(sparse) }, full, 0, now()).action).toBe("none");
	});
});

describe("reconcile", () => {
	it("does nothing when unpaired", async () => {
		await setup(storage(), { paired: false });
		expect(await F.reconcile()).toEqual({ action: "unpaired" });
		expect(srv.calls).toHaveLength(0);
	});

	it("uploads stricter local rules as a new version", async () => {
		await setup();
		await b.storage.local.set({ limitMins1: "20" });
		const r = await F.reconcile();
		expect(r.action).toBe("upload");
		expect(srv.latest.version).toBe(2);
		expect(srv.latest.options.limitMins1).toBe("20");
		expect((await local()).focusApproved.version).toBe(2);
	});

	it("reverts lenient edits, logs the revert and tells the background", async () => {
		await setup();
		await b.storage.local.set({ limitMins1: "90", allowOverride2: false });
		const r = await F.reconcile();
		expect(r.action).toBe("revert");
		const st = await local();
		expect(st.limitMins1).toBe("30");
		expect(st.allowOverride2).toBe(true);
		expect(srv.events).toHaveLength(1);
		expect(srv.events[0].kind).toBe("revert");
		expect(srv.events[0].detail.keys).toEqual(expect.arrayContaining(["limitMins1", "allowOverride2"]));
		expect(b.runtime._messages).toContainEqual({ type: "options" });
	});

	it("adopts a newer server version without logging a revert", async () => {
		await setup();
		srv.seed({ ...srv.latest.options, sites1: "a.com" }); // approved loosening elsewhere
		const r = await F.reconcile();
		expect(r.action).toBe("adopt");
		const st = await local();
		expect(st.sites1).toBe("a.com");
		expect(st.blockRE1).toBe(getRegExpSites("a.com", false).block);
		expect(st.focusApproved.version).toBe(2);
		expect(srv.events).toHaveLength(0);
	});

	it("enforces the cached version offline and retries later", async () => {
		await setup();
		srv.offline = true;
		await b.storage.local.set({ limitMins1: "90" });
		const r = await F.reconcile();
		expect(r).toMatchObject({ action: "revert", offline: true });
		expect((await local()).limitMins1).toBe("30");

		await b.storage.local.set({ limitMins1: "10" }); // stricter while offline: kept, uploaded later
		expect((await F.reconcile()).action).toBe("upload");
		expect((await local()).limitMins1).toBe("10");
		srv.offline = false;
		await F.reconcile();
		expect(srv.latest.options.limitMins1).toBe("10");
	});

	it("applies an approved override and clamps a hand-edited one", async () => {
		await setup();
		await b.storage.local.set({ oret: now() + 7200 });
		await F.reconcile();
		expect((await local()).oret).toBe(0);
		srv.overrideEnd = now() + 900;
		await F.reconcile();
		expect((await local()).oret).toBe(srv.overrideEnd);
	});

	it("reverts when the server calls an upload lenient", async () => {
		await setup();
		await b.storage.local.set({ limitMins1: "20" });
		const real = globalThis.FocusStrictness.compare;
		const spy = jest.spyOn(globalThis.FocusStrictness, "compare");
		// Our comparator says stricter; the server (second call) says lenient.
		spy.mockImplementationOnce(() => []).mockImplementationOnce(() => [{ set: 1, option: "x", text: "server says no" }]);
		const r = await F.reconcile();
		spy.mockRestore();
		expect(r.action).toBe("revert");
		expect((await local()).limitMins1).toBe("30");
		expect(srv.events[0].detail.reasons[0].text).toBe("server says no");
		expect(real).toBe(globalThis.FocusStrictness.compare);
	});

	it("two devices racing converge on the server's version", async () => {
		await setup();
		const first = b;
		// Second device, same server, same starting version.
		const second = fakeBrowser();
		await second.storage.local.set({ ...storage(), focusToken: "tok2", focusApproved: { ...srv.latest } });

		await first.storage.local.set({ limitMins1: "20" });
		await second.storage.local.set({ limitMins2: "40" });
		global.browser = first;
		await F.reconcile(); // v2: limitMins1 20
		global.browser = second;
		const r = await F.reconcile(); // behind: adopt v2 (its own tightening is dropped)
		expect(r.action).toBe("adopt");
		const st = await second.storage.local.get(null);
		expect(st.limitMins1).toBe("20");
		expect(st.limitMins2).toBe("60");
		expect(srv.events).toHaveLength(0);

		// A stale upload is refused, and the next run adopts.
		await second.storage.local.set({ limitMins2: "40", focusApproved: { ...srv.versions[0] } });
		global.browser = first;
		await first.storage.local.set({ limitMins1: "15" });
		await F.reconcile(); // v3
		global.browser = second;
		await second.storage.local.set({ focusApproved: { ...srv.versions[1] } });
		expect((await F.reconcile()).action).toBe("adopt");
		expect((await second.storage.local.get("limitMins1")).limitMins1).toBe("15");
	});

	it("a stale upload keeps the cache so the next run adopts", async () => {
		await setup();
		await b.storage.local.set({ limitMins1: "20" });
		srv.seed({ ...srv.latest.options }); // server moved on, but our cache says v1
		srv.versions[1].version = 2;
		await b.storage.local.set({ focusApproved: { ...srv.versions[0] } });
		const spy = jest.spyOn(srv, "fetch");
		// Make GET /v1/config report v1 once, so this run tries to upload on base 1.
		const realFetch = srv.fetch;
		spy.mockImplementationOnce(async () => ({ ok: true, status: 200, json: async () => ({ ...srv.versions[0], override_end: 0 }) }));
		global.fetch = (...a) => spy(...a);
		await F.reconcile();
		expect((await local()).focusApproved.version).toBe(1);
		global.fetch = realFetch;
		expect((await F.reconcile()).action).toBe("adopt");
	});

	it("reconcile runs are serialized", async () => {
		await setup();
		await b.storage.local.set({ limitMins1: "20" });
		const [a, c] = await Promise.all([F.reconcile(), F.reconcile()]);
		expect(a.action).toBe("upload");
		expect(c.action).toBe("none");
		expect(srv.versions).toHaveLength(2);
	});
});

describe("background wiring", () => {
	it("creates the alarm once, reconciles on alarms and on watched storage changes", async () => {
		await setup();
		F.initBackground();
		await new Promise((r) => setTimeout(r, 0));
		expect(b.alarms.create).toHaveBeenCalledWith("focus-reconcile", { periodInMinutes: 5 });
		const before = srv.calls.length;
		await b.storage.local.set({ timedata1: [5] }); // not watched
		await F.reconcile();
		const afterUnwatched = srv.calls.length;
		expect(afterUnwatched - before).toBe(1); // only our explicit call
		await b.storage.local.set({ limitMins1: "90" });
		await F.reconcile();
		expect((await local()).limitMins1).toBe("30");
		b.alarms.onAlarm.listeners[0]({ name: "other" });
		b.alarms.onAlarm.listeners[0]({ name: "focus-reconcile" });
		await F.reconcile();
	});

	it("watches rule keys, regex keys and oret, but not state", () => {
		for (const k of ["sites1", "limitMins30", "numSets", "sync", "oret", "blockRE2", "regexpBlock1"]) expect(F.isWatched(k)).toBe(true);
		for (const k of ["timedata1", "theme", "orlc", "focusUsage", "lockdown1", "unknownKey"]) expect(F.isWatched(k)).toBe(false);
	});
});

describe("usage", () => {
	beforeEach(async () => { await setup(); });

	it("counts focused seconds per host per day, skipping private windows", async () => {
		F.countUsage("https://www.youtube.com/watch?v=1", false, 30, "2026-12-15");
		F.countUsage("https://youtube.com/", false, 20, "2026-12-15");
		F.countUsage("https://secret.com/", true, 100, "2026-12-15");
		F.countUsage("about:blank", false, 100, "2026-12-15");
		F.countUsage("https://user@news.site:8080/x", false, 0, "2026-12-15");
		await F.saveUsage();
		expect((await local()).focusUsage).toEqual({ "2026-12-15": { "youtube.com": 50 } });
	});

	it("keeps days apart across midnight", async () => {
		F.countUsage("https://a.com/", false, 40, "2026-12-15");
		F.countUsage("https://a.com/", false, 25, "2026-12-16");
		await F.saveUsage();
		expect((await local()).focusUsage).toEqual({ "2026-12-15": { "a.com": 40 }, "2026-12-16": { "a.com": 25 } });
	});

	it("saves to storage once a minute has accumulated", async () => {
		F.countUsage("https://a.com/", false, 59, "2026-12-15");
		await Promise.resolve();
		expect((await local()).focusUsage).toBeUndefined();
		F.countUsage("https://a.com/", false, 1, "2026-12-15");
		await new Promise((r) => setTimeout(r, 0));
		expect((await local()).focusUsage).toEqual({ "2026-12-15": { "a.com": 60 } });
	});

	it("uploads finished days once, hosts above 60 seconds only", async () => {
		await b.storage.local.set({ focusUsage: { "2026-12-14": { "a.com": 61.4, "b.com": 59 }, "2026-12-16": { "a.com": 500 } } });
		await F.flushUsage({}, true, "2026-12-16");
		expect(srv.usage).toEqual([{ date: "2026-12-14", hosts: { "a.com": 61 } }]);
		expect((await local()).focusUsage).toEqual({ "2026-12-16": { "a.com": 500 } });
		await F.flushUsage({}, true, "2026-12-16");
		expect(srv.usage).toHaveLength(1);
	});

	it("keeps usage when offline or the upload fails", async () => {
		await b.storage.local.set({ focusUsage: { "2026-12-14": { "a.com": 100 } } });
		await F.flushUsage({}, false, "2026-12-16");
		srv.offline = true;
		await F.flushUsage({}, true, "2026-12-16");
		expect((await local()).focusUsage).toEqual({ "2026-12-14": { "a.com": 100 } });
	});

	it("localDate formats the local calendar date", () => {
		expect(F.localDate(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
	});
});

describe("pairing and bootstrap", () => {
	it("first device uploads bootstrapped rules", async () => {
		await setup(storage({ sync: false, sitesURL1: "https://lists.example/x", allowOverride2: false, oa: "1", password: "pw" }), { paired: false });
		srv.versions = [];
		const res = await F.pair("CODE1234", "Mac");
		expect(res.initial).toBe(true);
		const st = await local();
		expect(st).toMatchObject({ focusToken: "tok1", sitesURL1: "", allowOverride2: true, oa: "0", password: "", sync: false });
		expect(st.focusApproved.version).toBe(1);
		expect(srv.latest.options.sitesURL1).toBe("");
		expect(srv.latest.options.allowOverride2).toBe(true);
	});

	it("bootstrap copies sync storage to local and turns sync off", async () => {
		await setup({ sync: true }, { paired: false });
		await b.storage.sync.set(storage());
		srv.versions = [];
		await F.pair("CODE1234", "Mac");
		const st = await local();
		expect(st.sync).toBe(false);
		expect(st.sites1).toBe("a.com b.com");
	});

	it("later devices adopt the server's rules", async () => {
		await setup(storage({ sites1: "mine.com" }), { paired: false, approved: storage() });
		const res = await F.pair("CODE1234", "Laptop");
		expect(res.initial).toBe(false);
		const st = await local();
		expect(st.sites1).toBe("a.com b.com");
		expect(st.blockRE1).toBe(getRegExpSites("a.com b.com", false).block);
	});

	it("bootstrapWrites covers every slot", () => {
		const w = F.bootstrapWrites({});
		expect(w.sitesURL30).toBe("");
		expect(w.allowOverride30).toBe(true);
	});
});

describe("options-page gate", () => {
	let write;
	beforeEach(async () => {
		await setup();
		write = jest.fn();
		document.body.innerHTML = "";
	});
	const form = (o = {}) => ({ ...F.rules(storage()), ...o });
	const click = (sel) => document.querySelector(sel).click();
	const flush = () => new Promise((r) => setTimeout(r, 0));

	it("unpaired devices save as before", async () => {
		await b.storage.local.remove("focusToken");
		await F.gateSave(form({ limitMins1: "999" }), null, write);
		expect(write).toHaveBeenCalled();
	});

	it("stricter changes are uploaded, then saved", async () => {
		await F.gateSave(form({ limitMins1: "10" }), null, write);
		expect(write).toHaveBeenCalled();
		expect(srv.latest.options.limitMins1).toBe("10");
		expect((await local()).focusApproved.version).toBe(2);
	});

	it("unchanged rules (e.g. a theme change) save without a new version", async () => {
		await F.gateSave(form({ theme: "dark" }), null, write);
		expect(write).toHaveBeenCalled();
		expect(srv.versions).toHaveLength(1);
	});

	it("forces sync off and site-list URLs empty", async () => {
		const o = form({ sync: true, sitesURL1: "https://x" });
		await F.gateSave(o, null, write);
		expect(o.sync).toBe(false);
		expect(o.sitesURL1).toBe("");
		expect(write).toHaveBeenCalled();
	});

	it("lenient changes are not saved; they can become a request", async () => {
		const done = F.gateSave(form({ limitMins1: "90" }), null, write);
		await flush();
		expect(document.body.textContent).toContain("raises time limit from 30 to 90 minutes");
		document.querySelector("#focusNote").value = "busy week";
		click("#focusSend");
		await done;
		expect(write).not.toHaveBeenCalled();
		expect(srv.requests).toHaveLength(1);
		expect(srv.requests[0].note).toBe("busy week");
		expect(document.body.textContent).toContain("Request sent");
	});

	it("cancelling a lenient change sends nothing", async () => {
		const done = F.gateSave(form({ limitMins1: "90" }), null, write);
		await flush();
		click("#focusCancel");
		expect(await done).toBe(false);
		expect(srv.requests).toHaveLength(0);
		expect(write).not.toHaveBeenCalled();
	});

	it("reordering is saved with its ordering, and offline reordering is refused", async () => {
		const st = storage();
		const swapped = form();
		for (const name of ["setName", "sites", "times", "limitMins"]) {
			swapped[name + "1"] = st[name + "2"];
			swapped[name + "2"] = st[name + "1"];
		}
		await F.gateSave(swapped, [undefined, 2, 1], write);
		expect(write).toHaveBeenCalledTimes(1);
		expect(srv.calls.find((c) => c.path === "/v1/config/propose").body.ordering).toEqual([null, 2, 1]);

		srv.offline = true;
		await F.gateSave(form(), [undefined, 2, 1], write);
		expect(write).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).toContain("needs a connection");
	});

	it("lenient reordering must be split", async () => {
		const st = storage();
		const swapped = form({ limitMins1: "999" });
		for (const name of ["sites"]) {
			swapped[name + "1"] = st[name + "2"];
			swapped[name + "2"] = st[name + "1"];
		}
		await F.gateSave(swapped, [undefined, 2, 1], write);
		expect(write).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Save the reordering of block sets separately");
	});

	it("offline: stricter saves locally, lenient can't be requested", async () => {
		srv.offline = true;
		await F.gateSave(form({ limitMins1: "10" }), null, write);
		expect(write).toHaveBeenCalledTimes(1);
		const done = F.gateSave(form({ limitMins1: "90" }), null, write);
		await flush();
		expect(document.querySelector("#focusSend")).toBeNull();
		expect(document.body.textContent).toContain("offline");
		click("#focusCancel");
		await done;
		expect(write).toHaveBeenCalledTimes(1);
	});

	it("a stale version asks for a reload", async () => {
		const spy = jest.spyOn(srv, "fetch");
		spy.mockImplementationOnce(async () => ({ ok: true, status: 200, json: async () => ({ ...srv.latest, version: 0, override_end: 0 }) }));
		global.fetch = (...a) => spy(...a);
		await F.gateSave(form({ limitMins1: "10" }), null, write);
		expect(write).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("changed on another device");
	});

	it("invalid orderings are refused", async () => {
		await F.gateSave(form(), [undefined, 1, 1], write);
		expect(write).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Can't save");
	});

	it("a failed request is reported", async () => {
		const done = F.gateSave(form({ limitMins1: "90" }), null, write);
		await flush();
		srv.offline = true;
		click("#focusSend");
		await done;
		expect(document.body.textContent).toContain("Request failed");
	});
});

describe("options-page UI", () => {
	function page(sets = 2) {
		let html = `<form id="form"><fieldset><legend>General</legend><p><input id="numSets"></p></fieldset>
<fieldset><legend>Access</legend><select id="optionsAccess"></select></fieldset>
<p id="syncOpts1"><input id="syncStorage" type="checkbox"></p><p class="simplifiable"><input id="prevPastePassword"></p><p><input id="accessCodeImage"></p>`;
		for (let s = 1; s <= sets; s++) html += `<p>label</p><p><input id="sitesURL${s}"></p><p><button id="cancelLockdown${s}"></button></p>`;
		document.body.innerHTML = html + "</form>";
	}
	const flush = () => new Promise((r) => setTimeout(r, 0));

	it("hides the removed settings", async () => {
		await setup();
		page();
		F.hideRemoved();
		const hidden = [...document.querySelectorAll(".focus-removed")];
		expect(hidden).toHaveLength(3 + 3 * 2 + 1);
		expect(document.getElementById("optionsAccess").closest("fieldset").classList).toContain("focus-removed");
	});

	it("shows the pairing form when unpaired, and pairs", async () => {
		await setup(storage(), { paired: false });
		srv.versions = [];
		page();
		await F.initOptionsPage();
		expect(document.getElementById("focusPair")).not.toBeNull();
		document.getElementById("focusCode").value = "ABCD2345";
		const err = jest.spyOn(console, "error").mockImplementation(() => {}); // jsdom: no navigation
		document.getElementById("focusPair").click();
		await flush(); await flush(); await flush();
		err.mockRestore();
		expect((await local()).focusToken).toBe("tok1");
	});

	it("reports a failed pairing", async () => {
		await setup(storage(), { paired: false });
		srv.offline = true;
		page();
		await F.initOptionsPage();
		document.getElementById("focusPair").click();
		await flush(); await flush();
		expect(document.body.textContent).toContain("Pairing failed");
	});

	it("shows pending requests in a banner", async () => {
		await setup();
		srv.requests.push({ id: 1, kind: "override", status: "pending", minutes: 15, note: "<b>x</b>" });
		srv.requests.push({ id: 2, kind: "rule_change", status: "rejected", decided_at: now() });
		page();
		await F.initOptionsPage();
		expect(document.querySelector(".focus-banner").textContent).toContain("1 request(s) pending");
		expect(document.getElementById("focusRequests").innerHTML).toContain("15 more minutes");
		expect(document.getElementById("focusRequests").innerHTML).toContain("&lt;b&gt;");
		expect(document.getElementById("focusRequests").textContent).toContain("rejected");
	});

	it("re-initialising doesn't duplicate the section or banner", async () => {
		await setup();
		srv.requests.push({ id: 1, kind: "override", status: "pending", minutes: 5 });
		page();
		await Promise.all([F.initOptionsPage(), F.initOptionsPage()]);
		await F.initOptionsPage();
		expect(document.querySelectorAll("#focusAccountability")).toHaveLength(1);
		expect(document.querySelectorAll(".focus-banner")).toHaveLength(1);
	});

	it("says so when the server is unreachable", async () => {
		await setup();
		srv.offline = true;
		page();
		await F.initOptionsPage();
		expect(document.getElementById("focusRequests").textContent).toContain("unreachable");
	});

	it("does nothing without the general options fieldset", async () => {
		await setup();
		document.body.innerHTML = "<div></div>";
		await F.initOptionsPage();
		expect(document.getElementById("focusAccountability")).toBeNull();
	});
});

describe("+N minutes", () => {
	beforeEach(async () => {
		await setup();
		document.body.innerHTML = '<div id="req"></div>';
	});
	const flush = () => new Promise((r) => setTimeout(r, 0));

	it("requests, polls and applies the server's end time", async () => {
		const res = await F.requestMinutes(15, "one more");
		expect(srv.requests[0]).toMatchObject({ minutes: 15, note: "one more" });
		expect((await local()).focusOverrideRequest).toBe(res.request_id);
		const end = now() + 900;
		setTimeout(() => srv.approve(1, end - 900), 5);
		const r = await F.pollRequest(res.request_id, { interval: 2 });
		expect(r.status).toBe("approved");
		const st = await local();
		expect(st.oret).toBe(end);
		expect(st.focusOverrideRequest).toBeUndefined();
		expect(b.runtime._messages).toContainEqual({ type: "override", endTime: end });
	});

	it("a rejected request leaves oret alone", async () => {
		const res = await F.requestMinutes(5);
		srv.requests[0].status = "rejected";
		const r = await F.pollRequest(res.request_id, { interval: 1 });
		expect(r.status).toBe("rejected");
		expect((await local()).oret).toBeUndefined();
	});

	it("polling gives up after the timeout", async () => {
		const res = await F.requestMinutes(5);
		const r = await F.pollRequest(res.request_id, { interval: 1, timeout: 5 });
		expect(r.status).toBe("pending");
	});

	it("the form sends the chosen minutes and shows the outcome", async () => {
		F.initRequestForm(document.getElementById("req"));
		document.querySelector('[data-min="30"]').click();
		expect(document.getElementById("focusAsk").textContent).toBe("Ask for 30 minutes");
		document.getElementById("focusMinutesNote").value = "last bit";
		window.history.back = jest.fn();
		document.getElementById("focusAsk").click();
		await flush(); await flush();
		expect(srv.requests[0]).toMatchObject({ minutes: 30, note: "last bit" });
		expect(document.getElementById("focusAskStatus").textContent).toContain("Waiting");
		srv.requests[0].status = "rejected";
	});

	it("the form resumes polling a pending request after a reload", async () => {
		await b.storage.local.set({ focusOverrideRequest: 1 });
		srv.requests.push({ id: 1, kind: "override", status: "rejected", minutes: 5 });
		F.initRequestForm(document.getElementById("req"));
		await flush(); await flush(); await flush();
		expect(document.getElementById("focusAskStatus").textContent).toContain("Not approved");
	});

	it("the form reports a failed request", async () => {
		srv.offline = true;
		F.initRequestForm(document.getElementById("req"));
		document.getElementById("focusAsk").click();
		await flush(); await flush();
		expect(document.getElementById("focusAskStatus").textContent).toContain("Couldn't send the request");
	});

	it("initRequestForm ignores a missing container", () => {
		expect(() => F.initRequestForm(null)).not.toThrow();
	});
});
