/* Pins LeechBlock behaviour the accountability fork relies on (see SPEC.md,
 * "Upstream behaviour the fork relies on"). If an upstream merge changes any
 * of these, the comparator or the reconcile loop must be revisited. */

const mockListener = { addListener: jest.fn() };
global.browser = {
	runtime: { getURL: jest.fn((p) => `x://${p}`), getPlatformInfo: jest.fn(() => Promise.resolve({ os: "mac" })), onMessage: mockListener, sendMessage: jest.fn() },
	storage: {
		local: { get: jest.fn(() => Promise.resolve({})), set: jest.fn(() => Promise.resolve()) },
		sync: { get: jest.fn(() => Promise.resolve({})), set: jest.fn(() => Promise.resolve()) },
		onChanged: mockListener,
	},
	tabs: { query: jest.fn(() => Promise.resolve([])), update: jest.fn(), create: jest.fn(), remove: jest.fn(), sendMessage: jest.fn(() => Promise.resolve()), onCreated: mockListener, onUpdated: mockListener, onActivated: mockListener, onRemoved: mockListener },
	action: { setPopup: jest.fn(), setIcon: jest.fn(), setBadgeText: jest.fn(), setBadgeBackgroundColor: jest.fn() },
	menus: { create: jest.fn(), removeAll: jest.fn(), onClicked: mockListener },
	commands: { onCommand: mockListener },
	webNavigation: { onBeforeNavigate: mockListener },
	windows: { onFocusChanged: mockListener, update: jest.fn() },
	alarms: { create: jest.fn(), onAlarm: mockListener },
	i18n: { getMessage: jest.fn((k) => k) },
};

jest.useFakeTimers();
require("../common.js");
require("../background.js");

const DAYS_ALL = [true, true, true, true, true, true, true];

function state(sets) {
	const gOptions = { numSets: String(sets.length) };
	sets.forEach((s, k) => {
		for (const [name, v] of Object.entries(s)) gOptions[name + (k + 1)] = v;
	});
	window.setBackgroundState({ gGotOptions: true, gNumSets: sets.length, gOptions });
	window.createRegExps();
	return gOptions;
}

describe("budget counters are keyed by set position", () => {
	it("timedata<N> holds set N's counters, and reordering moves them with the sets", () => {
		const a = [100, 50, 7, 1800, 0, 0, 0, 0, 0];
		const b = [100, 10, 7, 60, 0, 0, 0, 0, 0];
		state([{ timedata: a.slice() }, { timedata: b.slice() }]);
		window.reorderTimeData([undefined, 2, 1]); // new set 1 = old set 2
		const o = window.getBackgroundState().gOptions;
		expect(o.timedata1).toEqual(b);
		expect(o.timedata2).toEqual(a);
	});

	it("without an ordering nothing moves (so copying a set to a new slot starts a fresh counter)", () => {
		const a = [100, 50, 7, 1800, 0, 0, 0, 0, 0];
		state([{ timedata: a.slice() }, { timedata: [0, 0, 0, 0, 0, 0, 0, 0, 0] }]);
		window.reorderTimeData(null);
		expect(window.getBackgroundState().gOptions.timedata1).toEqual(a);
	});

	it("TIMEDATA_LEN is 9 (all slots used)", () => {
		expect(TIMEDATA_LEN).toBe(9);
	});
});

describe("restart does not touch the budget", () => {
	it("restartTimeData resets only the statistics start and total", () => {
		const td = [100, 500, 7, 1800, 9999, 30, 40, 50, 60];
		state([{ timedata: td.slice() }]);
		window.restartTimeData(1);
		const after = window.getBackgroundState().gOptions.timedata1;
		expect(after[1]).toBe(0);
		expect(after[0]).toBeGreaterThan(0);
		expect(after.slice(2)).toEqual(td.slice(2));
	});
});

describe("combined-mode counting", () => {
	const base = {
		sites: "a.com", times: "0900-1000", limitMins: "10", limitPeriod: "86400", limitOffset: "",
		days: DAYS_ALL, countFocus: true, rollover: false, incogMode: "0", countAudio: false,
		allowRefers: false, countAllowed: false, ignoreHash: true,
	};
	function count(conjMode, hour) {
		jest.setSystemTime(new Date(2026, 11, 14, hour, 30, 0));
		const opts = state([{ ...base, conjMode, timedata: [0, 0, 0, 0, 0, 0, 0, 0, 0] }]);
		opts.sites1 = base.sites;
		const re = getRegExpSites("a.com", false);
		opts.blockRE1 = re.block;
		window.createRegExps();
		window.setBackgroundState({ gTabs: { 1: { url: "https://a.com/x", referrer: "", incog: false, audible: false } } });
		window.updateTimeData(1, 60, 60);
		return window.getBackgroundState().gOptions.timedata1;
	}

	it("combined mode counts budget time only inside the windows", () => {
		expect(count(true, 9)[3]).toBe(60);
		expect(count(true, 12)[3]).toBe(0);
	});

	it("normal mode counts all time on active days", () => {
		expect(count(false, 12)[3]).toBe(60);
	});

	it("total time counts either way", () => {
		expect(count(true, 12)[1]).toBe(60);
	});
});

describe("other facts the comparator relies on", () => {
	it("an empty time list never puts a page inside a window", () => {
		expect(getMinPeriods("")).toEqual([]);
	});
	it("matching is case-insensitive", () => {
		state([{ sites: "YouTube.com", blockRE: getRegExpSites("YouTube.com", false).block }]);
		expect(window.testURL("https://youtube.com/", "", new RegExp(getRegExpSites("YouTube.com", false).block, "i"), null, null, false)).toBe(true);
	});
	it("regexpBlock replaces the regex built from sites", () => {
		const o = state([{ sites: "a.com", blockRE: getRegExpSites("a.com", false).block, regexpBlock: "^https://b\\.com" }]);
		window.createRegExps();
		expect(o).toBeDefined();
		// createRegExps prefers regexpBlock, so a.com is no longer matched: the
		// comparator therefore requires regexpBlock to be unchanged.
		const src = window.createRegExps.toString();
		expect(src).toMatch(/regexpBlock\$\{set\}`\]\s*\|\|\s*gOptions\[`blockRE/);
	});
	it("a www. prefix and protocol make no difference to the regex", () => {
		expect(getRegExpSites(cleanSites("https://www.a.com", true), false).block).toBe(getRegExpSites("a.com", false).block);
	});
});
