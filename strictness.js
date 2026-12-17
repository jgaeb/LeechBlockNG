/* Strictness comparator, shared by focus-server and the ivBlock fork.
 *
 * Canonical copy: focus-server/src/strictness.js. The extension carries an
 * identical copy (ivBlockCore/strictness.js); scripts/check-strictness-copy.sh
 * fails if they differ. No dependencies, so it loads as a classic script, a
 * CommonJS module or a side-effect ES import; all three set
 * globalThis.FocusStrictness.
 *
 * A config is a flat object of LeechBlock option keys, as stored in
 * browser.storage: general options by name ("numSets", "matchSubdomains") and
 * per-set options with the set number appended ("sites3", "limitMins3").
 *
 * compare(old, new, ordering) lists every way `new` is more lenient than
 * `old`. An empty list means `new` is no less strict. Set i of `new` is
 * compared with set ordering[i] of `old` (identity when no ordering is given).
 * Only five per-set options have a stricter direction; any other change is
 * lenient, except the cosmetic options listed below.
 */
(function () {
	"use strict";

	// Per-set options that never affect what gets blocked.
	const SET_COSMETIC = new Set(["setName", "customMsg", "showTimer", "sortSites"]);

	// General options that are display settings (see SPEC) or extension state
	// managed elsewhere (oret is clamped separately; counters and UI state).
	const GENERAL_IGNORED = new Set([
		"theme", "customStyle", "timerVisible", "timerSize", "timerLocation",
		"timerMaxHours", "timerBadge", "clockTimeFormat", "contextMenu",
		"simplified", "oret", "orlps", "orlc", "lockdownHours", "lockdownMins",
	]);

	// Keys derived from sites, or usage counters: never part of a rule.
	const DERIVED = /^(blockRE|allowRE|referRE|keywordRE|timedata)\d+$/;

	function splitKey(key) {
		const m = /^([A-Za-z]+?)([1-9]\d*)$/.exec(key);
		return m ? { name: m[1], set: +m[2] } : { name: key, set: 0 };
	}

	function isRuleKey(key) {
		if (DERIVED.test(key)) return false;
		const { name, set } = splitKey(key);
		return set ? !SET_COSMETIC.has(name) : !GENERAL_IGNORED.has(name);
	}

	function equal(a, b) {
		if (a === b) return true;
		if (Array.isArray(a) && Array.isArray(b)) {
			return a.length === b.length && a.every((x, i) => equal(x, b[i]));
		}
		return false;
	}

	function numSets(cfg) {
		const n = Number(cfg.numSets);
		return Number.isInteger(n) && n > 0 ? n : 0;
	}

	// --- sites -------------------------------------------------------------

	// Mirrors LeechBlock: cleanSites strips protocols, patternToRegExp strips a
	// leading "www.", "#" tokens are comments, and matching is case-insensitive.
	function normalizeSite(token) {
		if (token === "FILE" || token === "+FILE") return token;
		let t = token.toLowerCase();
		const prefix = /^[+>~]/.test(t) ? t[0] : "";
		let body = t.slice(prefix.length);
		if (prefix !== "~") {
			body = body.replace(/^[a-z-]+:\/+/, "").replace(/^www\./, "");
		}
		return prefix + body;
	}

	function parseSites(sites) {
		const out = { block: new Set(), allow: new Set(), refer: new Set(), keyword: new Set() };
		for (const raw of String(sites || "").split(/\s+/)) {
			if (!raw || raw[0] === "#") continue;
			const t = normalizeSite(raw);
			const kind = { "+": "allow", ">": "refer", "~": "keyword" }[t[0]] || "block";
			out[kind].add(kind === "block" ? t : t.slice(1));
		}
		return out;
	}

	function sitesLoosening(oldSites, newSites) {
		const o = parseSites(oldSites);
		const n = parseSites(newSites);
		const out = [];
		const dropped = [...o.block].filter((s) => !n.block.has(s));
		const added = [...n.allow].filter((s) => !o.allow.has(s));
		if (dropped.length) out.push(`stops blocking ${dropped.join(", ")}`);
		if (added.length) out.push(`adds exceptions ${added.join(", ")}`);
		// Referrer and keyword patterns change meaning with allowRefers and
		// allowKeywords, and the first keyword narrows a set; require equality.
		for (const kind of ["refer", "keyword"]) {
			const a = [...o[kind]].sort().join(" ");
			const b = [...n[kind]].sort().join(" ");
			if (a !== b) out.push(`changes ${kind === "refer" ? "referrer" : "keyword"} patterns`);
		}
		return out;
	}

	// --- times -------------------------------------------------------------

	// Same parsing as LeechBlock's getMinPeriods (malformed periods are
	// ignored there, so here too), clamped and filtered like checkTab sees it.
	function parseTimes(times) {
		const periods = [];
		for (const p of String(times || "").split(/[, ]+/)) {
			const m = /^(\d\d)(\d\d)-(\d\d)(\d\d)$/.exec(p);
			if (!m) continue;
			const start = Math.min(+m[1] * 60 + +m[2], 1440);
			const end = Math.min(+m[3] * 60 + +m[4], 1440);
			if (start < end) periods.push([start, end]);
		}
		periods.sort((a, b) => a[0] - b[0]);
		const merged = [];
		for (const [s, e] of periods) {
			const last = merged[merged.length - 1];
			if (last && s <= last[1]) last[1] = Math.max(last[1], e);
			else merged.push([s, e]);
		}
		return merged;
	}

	function timesContain(newTimes, oldTimes) {
		const outer = parseTimes(newTimes);
		return parseTimes(oldTimes).every(([s, e]) => outer.some(([a, b]) => a <= s && e <= b));
	}

	// --- limits ------------------------------------------------------------

	function parseLimit(v) {
		if (v === "" || v === undefined || v === null) return Infinity;
		return /^(0\.\d+|[1-9]\d*(\.\d+)?)$/.test(String(v)) ? Number(v) : NaN;
	}

	// --- comparison --------------------------------------------------------

	function compareSet(oldCfg, j, newCfg, i, out) {
		const names = new Set();
		for (const cfg of [oldCfg, newCfg]) {
			const n = cfg === oldCfg ? j : i;
			for (const key of Object.keys(cfg)) {
				const k = splitKey(key);
				if (k.set === n && isRuleKey(key)) names.add(k.name);
			}
		}
		const add = (option, text) => out.push({ set: i, option, text });
		for (const name of [...names].sort()) {
			const a = oldCfg[name + j];
			const b = newCfg[name + i];
			if (equal(a, b)) continue;
			if (name === "sites") {
				for (const t of sitesLoosening(a, b)) add(name, t);
			} else if (name === "days") {
				const ok = Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
					a.every((d, k) => !d || b[k] === true);
				if (!ok) add(name, "removes active days");
			} else if (name === "times") {
				if (!timesContain(b, a)) add(name, `narrows block times from "${a || "none"}" to "${b || "none"}"`);
			} else if (name === "limitMins") {
				const x = parseLimit(a);
				const y = parseLimit(b);
				if (!(y <= x)) add(name, `raises time limit from ${a || "none"} to ${b || "none"} minutes`);
			} else if (name === "disable") {
				if (!(a === true || b === false)) add(name, "disables the set");
			} else {
				add(name, `changes ${name}`);
			}
		}
	}

	function blocksNothing(cfg, set) {
		const p = parseSites(cfg["sites" + set]);
		return p.block.size === 0 && p.refer.size === 0 && !cfg["regexpBlock" + set];
	}

	function checkOrdering(ordering, count) {
		if (ordering === null || ordering === undefined) return null;
		if (!Array.isArray(ordering)) throw new Error("ordering must be an array");
		const seen = new Set();
		for (let i = 1; i <= count; i++) {
			const j = ordering[i] === undefined || ordering[i] === null ? i : ordering[i];
			if (!Number.isInteger(j) || j < 1 || j > count || seen.has(j)) {
				throw new Error("ordering is not a permutation of the block sets");
			}
			seen.add(j);
		}
		return ordering;
	}

	function compare(oldCfg, newCfg, ordering) {
		const out = [];
		const oldN = numSets(oldCfg);
		const newN = numSets(newCfg);
		const ord = checkOrdering(ordering, oldN);
		if (newN < oldN) out.push({ set: 0, option: "numSets", text: `removes block sets ${newN + 1}–${oldN}` });

		const general = new Set();
		for (const cfg of [oldCfg, newCfg]) {
			for (const key of Object.keys(cfg)) {
				if (!splitKey(key).set && isRuleKey(key) && key !== "numSets") general.add(key);
			}
		}
		for (const key of [...general].sort()) {
			if (!equal(oldCfg[key], newCfg[key])) out.push({ set: 0, option: key, text: `changes ${key}` });
		}

		// Sets that exist only in `new` are additions: a page blocked by any
		// set is blocked, so a new set can only block more. The same holds for
		// a slot that blocked nothing before (no block or referrer patterns,
		// no block regexp): filling it in can't loosen anything.
		for (let i = 1; i <= Math.min(oldN, newN); i++) {
			const j = ord && ord[i] ? ord[i] : i;
			if (blocksNothing(oldCfg, j)) continue;
			compareSet(oldCfg, j, newCfg, i, out);
		}
		return out;
	}

	// The rule part of a storage snapshot: what the server stores and compares.
	// Only LeechBlock's own option names count (the extension passes the keys
	// of GENERAL_OPTIONS and PER_SET_OPTIONS), and only sets up to numSets.
	// Cosmetic per-set options are kept so adopting a version restores them.
	function ruleOptions(storage, generalNames, perSetNames) {
		const general = new Set(generalNames);
		const perSet = new Set(perSetNames);
		const n = numSets(storage);
		const out = {};
		for (const key of Object.keys(storage)) {
			const { name, set } = splitKey(key);
			const keep = set
				? perSet.has(name) && set <= n
				: general.has(name) && !GENERAL_IGNORED.has(name);
			if (keep) out[key] = storage[key];
		}
		return out;
	}

	const api = {
		compare, ruleOptions, isRuleKey, splitKey, parseSites, parseTimes,
		timesContain, normalizeSite, SET_COSMETIC, GENERAL_IGNORED,
	};
	if (typeof module === "object" && module.exports) module.exports = api;
	globalThis.FocusStrictness = api;
})();
