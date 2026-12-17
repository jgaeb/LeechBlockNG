/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* Calendar view of the block rules (focus fork).
 *
 * A *rule* is a named list of sites with, for each day of the week, windows
 * when the sites are blocked and windows that share a daily time budget.
 * Each (rule, day, kind) is stored as one LeechBlock set named
 * "<rule> · <Day>", active on that day only. A day never moves between sets
 * and sets never change slot, so the position-by-position comparator and
 * LeechBlock's per-set budget counters keep working unchanged.
 *
 * Sets that don't follow this layout (made in the advanced form, or before
 * the calendar existed) are shown read-only, with a "Convert" action.
 */
"use strict";

const Schedule = (() => {
	const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	const DAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
	const ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first
	const NAME = /^(.*) · (Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/;
	const KINDS = ["block", "budget"];
	const MAXSETS = () => (typeof MAX_SETS === "number" ? MAX_SETS : 30);
	const S = () => globalThis.FocusStrictness;

	// --- times -------------------------------------------------------------

	const merge = (periods) => S().parseTimes(periods.map(([s, e]) => `${hhmm(s)}-${hhmm(e)}`).join(","));
	const pad = (n) => String(n).padStart(2, "0");
	const hhmm = (m) => pad(Math.floor(m / 60)) + pad(m % 60);
	const formatTimes = (periods) => merge(periods).map(([s, e]) => `${hhmm(s)}-${hhmm(e)}`).join(",");

	function clock(m) {
		const h = Math.floor(m / 60) % 24;
		const mm = m % 60;
		const suffix = h < 12 ? "am" : "pm";
		const h12 = h % 12 === 0 ? 12 : h % 12;
		return `${h12}${mm ? ":" + pad(mm) : ""}${suffix}`;
	}
	const range = ([s, e]) => `${clock(s)}–${clock(e)}`;

	// Intervals in a minus intervals in b (both merged lists).
	function subtract(a, b) {
		const out = [];
		for (let [s, e] of a) {
			for (const [bs, be] of b) {
				if (be <= s || bs >= e) continue;
				if (bs > s) out.push([s, bs]);
				s = Math.max(s, be);
				if (s >= e) break;
			}
			if (s < e) out.push([s, e]);
		}
		return out;
	}

	// --- model -------------------------------------------------------------

	const emptyDays = () => Array.from({ length: 7 }, () => ({ block: [], budget: [] }));
	const emptySlots = () => ({ block: Array(7).fill(0), budget: Array(7).fill(0) });

	function newRule(name, sites = "", color = 0) {
		return { name, sites, mins: 30, color, days: emptyDays(), slots: emptySlots() };
	}

	// Read storage (or an approved options object) into {rules, legacy}.
	function read(st) {
		const n = +st.numSets || 0;
		const byName = new Map();
		const legacy = [];
		for (let set = 1; set <= n; set++) {
			const sites = String(st[`sites${set}`] || "").trim();
			if (!sites) continue;
			const name = st[`setName${set}`] || "";
			const days = st[`days${set}`] || [];
			const limit = st[`limitMins${set}`] || "";
			const conj = !!st[`conjMode${set}`];
			const periods = S().parseTimes(st[`times${set}`]);
			const kind = limit ? "budget" : "block";
			const m = NAME.exec(name);
			const d = m ? DAY.indexOf(m[2]) : -1;
			const perDay = m && days[d] === true && days.filter(Boolean).length === 1 && !st[`disable${set}`] &&
				(kind === "block" ? !conj : conj && periods.length && st[`limitPeriod${set}`] === "86400");
			let rule = perDay && byName.get(m[1]);
			if (perDay && !rule) {
				rule = newRule(m[1], sites, byName.size % 6);
				byName.set(m[1], rule);
			}
			if (perDay && !rule.slots[kind][d] && rule.sites === sites) {
				rule.slots[kind][d] = set;
				rule.days[d][kind] = periods;
				if (kind === "budget") rule.mins = +limit;
			} else {
				legacy.push({
					set, name: name || `Set ${set}`, sites, kind, periods, days: days.slice(), mins: limit, conj,
					period: st[`limitPeriod${set}`] || "", disabled: !!st[`disable${set}`],
				});
			}
		}
		return { rules: [...byName.values()], legacy, removed: [] };
	}

	// How a legacy set maps onto per-day windows, or null if it can't.
	function legacyWindows(l) {
		if (l.disabled) return null;
		if (l.kind === "block") return { block: l.periods, budget: [] };
		if (l.period !== "86400") return null;
		// conj: budget inside the windows. Not conj: blocked inside the windows,
		// and a budget counted (and enforced) all day.
		return l.conj ? { block: [], budget: l.periods } : { block: l.periods, budget: [[0, 1440]] };
	}

	// Turn a legacy set into per-day windows of a rule of the same name.
	function convert(model, set) {
		const i = model.legacy.findIndex((l) => l.set === set);
		const l = model.legacy[i];
		const w = l && legacyWindows(l);
		if (!w) return false;
		let rule = model.rules.find((r) => r.name === l.name && r.sites === l.sites);
		if (!rule) {
			rule = newRule(uniqueName(model, l.name), l.sites, model.rules.length % 6);
			model.rules.push(rule);
		}
		for (let d = 0; d < 7; d++) {
			if (!l.days[d]) continue;
			for (const kind of KINDS) rule.days[d][kind] = merge([...rule.days[d][kind], ...w[kind]]);
		}
		if (l.mins) rule.mins = +l.mins;
		model.legacy.splice(i, 1);
		model.removed.push(set);
		return true;
	}

	function uniqueName(model, base) {
		let name = base;
		for (let k = 2; model.rules.some((r) => r.name === name); k++) name = `${base} ${k}`;
		return name;
	}

	// Storage writes that make storage match the model. Only slots that were
	// already empty are reused; slots freed in this save still have sites in
	// `st`, so no set inherits another's usage counter within one save.
	function write(model, st) {
		const n = +st.numSets || 0;
		const out = {};
		const used = new Set(model.legacy.map((l) => l.set));
		for (const r of model.rules) for (const k of KINDS) for (const s of r.slots[k]) if (s) used.add(s);
		const initiallyFree = [];
		for (let set = 1; set <= n; set++) {
			if (!used.has(set) && !String(st[`sites${set}`] || "").trim()) initiallyFree.push(set);
		}
		let next = n;
		const allocate = () => {
			if (initiallyFree.length) return initiallyFree.shift();
			if (next >= MAXSETS()) throw new Error(`LeechBlock allows at most ${MAXSETS()} sets; delete a rule or some days first.`);
			return ++next;
		};
		const free = (set) => Object.assign(out, {
			[`setName${set}`]: "", [`sites${set}`]: "", [`times${set}`]: "", [`limitMins${set}`]: "",
			[`limitPeriod${set}`]: "", [`conjMode${set}`]: false,
		});
		for (const set of model.removed) free(set);
		for (const r of model.rules) {
			for (const kind of KINDS) {
				for (let d = 0; d < 7; d++) {
					const periods = merge(r.days[d][kind]);
					let set = r.slots[kind][d];
					if (!periods.length) {
						if (set) free(set);
						r.slots[kind][d] = 0;
						continue;
					}
					if (!set) {
						set = r.slots[kind][d] = allocate();
						for (const [name, o] of Object.entries(PER_SET_OPTIONS)) out[name + set] = Array.isArray(o.def) ? o.def.slice() : o.def;
					}
					Object.assign(out, {
						[`setName${set}`]: `${r.name} · ${DAY[d]}`,
						[`sites${set}`]: r.sites,
						[`days${set}`]: DAY.map((_, k) => k === d),
						[`times${set}`]: formatTimes(periods),
						[`limitMins${set}`]: kind === "budget" ? String(r.mins) : "",
						[`limitPeriod${set}`]: kind === "budget" ? "86400" : "",
						[`conjMode${set}`]: kind === "budget",
						[`allowOverride${set}`]: true,
						[`disable${set}`]: false,
					});
				}
			}
		}
		if (next > n) out.numSets = String(next);
		// Only what changes.
		for (const k of Object.keys(out)) if (JSON.stringify(out[k]) === JSON.stringify(st[k])) delete out[k];
		return out;
	}

	// --- edits (all mutate the model) -------------------------------------

	const edit = {
		addWindow(rule, d, kind, s, e) {
			rule.days[d][kind] = merge([...rule.days[d][kind], [s, e]]);
		},
		setWindow(rule, d, kind, i, s, e) {
			const list = rule.days[d][kind].filter((_, k) => k !== i);
			rule.days[d][kind] = merge(e > s ? [...list, [s, e]] : list);
		},
		removeWindow(rule, d, kind, i) {
			rule.days[d][kind] = rule.days[d][kind].filter((_, k) => k !== i);
		},
		changeKind(rule, d, kind, i) {
			const w = rule.days[d][kind][i];
			edit.removeWindow(rule, d, kind, i);
			edit.addWindow(rule, d, kind === "block" ? "budget" : "block", w[0], w[1]);
		},
		copyDay(rule, from, to) {
			for (const d of to) for (const kind of KINDS) rule.days[d][kind] = rule.days[from][kind].map((w) => w.slice());
		},
		addRule(model, name = "New rule") {
			const rule = newRule(uniqueName(model, name), "", model.rules.length % 6);
			model.rules.push(rule);
			return rule;
		},
		deleteRule(model, rule) {
			for (const k of KINDS) for (const s of rule.slots[k]) if (s) model.removed.push(s);
			model.rules = model.rules.filter((r) => r !== rule);
		},
	};

	function cleanSites(text) {
		return String(text || "").split(/[\s,]+/).map((t) => t.trim().replace(/^[a-z-]+:\/+/i, "").replace(/\/$/, "")).filter(Boolean).join(" ");
	}

	// Items to draw for one day: windows of every rule, laid out in lanes.
	function dayItems(model, d) {
		const items = [];
		model.rules.forEach((r, ri) => {
			for (const kind of KINDS) r.days[d][kind].forEach((w, i) => items.push({ ri, rule: r, kind, i, s: w[0], e: w[1] }));
		});
		model.legacy.forEach((l, li) => {
			if (!l.days[d]) return;
			const w = legacyWindows(l) || { block: l.periods.length ? l.periods : [], budget: [] };
			for (const kind of KINDS) for (const [s, e] of w[kind]) items.push({ li, legacy: l, kind, s, e });
		});
		items.sort((a, b) => a.s - b.s || b.e - a.e);
		const ends = [];
		for (const it of items) {
			let lane = ends.findIndex((end) => end <= it.s);
			if (lane < 0) lane = ends.length;
			ends[lane] = it.e;
			it.lane = lane;
		}
		for (const it of items) it.lanes = Math.max(1, ends.length);
		return items;
	}

	// Parts of the approved schedule the current one no longer covers.
	function ghosts(current, approved, d) {
		const out = [];
		for (const ar of approved.rules) {
			const cr = current.rules.find((r) => r.name === ar.name);
			for (const kind of KINDS) {
				const now = cr ? merge(cr.days[d][kind]) : [];
				for (const [s, e] of subtract(merge(ar.days[d][kind]), now)) out.push({ rule: ar, kind, s, e });
			}
		}
		return out;
	}

	// A comparator reason in plain words, using rule names and days.
	function describe(reason, before, after) {
		const set = reason.set;
		const who = set ? (after[`setName${set}`] || before[`setName${set}`] || `Set ${set}`).replace(" · ", ", ") : "";
		const times = (o) => S().parseTimes(o[`times${set}`]).map(range).join(", ") || "none";
		const kind = (o) => (o[`limitMins${set}`] ? "time budget" : "blocked");
		switch (reason.option) {
			case "times": return `${who}: ${kind(before)} ${times(before)} → ${times(after)}`;
			case "limitMins": return `${who}: time budget ${before[`limitMins${set}`] || "none"} → ${after[`limitMins${set}`] || "no limit"} min`;
			case "sites": return `${who}: ${reason.text}`;
			case "days": return `${who}: removes days`;
			case "numSets": return "Removes rules";
			case "setName": return `${who}: renamed`;
			default: return set ? `${who}: ${reason.text}` : reason.text.replace(/^changes /, "Changes ");
		}
	}

	function summary(rule) {
		const parts = [];
		for (const kind of KINDS) {
			const days = ORDER.filter((d) => rule.days[d][kind].length);
			if (!days.length) continue;
			const same = days.every((d) => formatTimes(rule.days[d][kind]) === formatTimes(rule.days[days[0]][kind]));
			const when = same ? `${dayList(days)} ${rule.days[days[0]][kind].map(range).join(", ")}` : `${dayList(days)}, varies`;
			parts.push(kind === "block" ? `Blocked ${when}` : `${rule.mins} min a day, ${when}`);
		}
		return parts.join(" · ") || "No times yet";
	}

	function dayList(days) {
		const key = days.join(",");
		if (key === "1,2,3,4,5,6,0") return "every day";
		if (key === "1,2,3,4,5") return "weekdays";
		if (key === "6,0") return "weekends";
		return days.map((d) => DAY[d]).join(" ");
	}

	// --- page ---------------------------------------------------------------

	const HOUR = 30; // px per hour
	const SNAP = 15;
	let state = null; // {st, saved, model, approved, sel: {ri, d, kind, i} | null, drawKind, requests, live}
	let root = null;

	const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
	const clone = (m) => JSON.parse(JSON.stringify(m));
	const dirty = () => Object.keys(safeWrite()).length > 0;

	function safeWrite() {
		try {
			return write(clone(state.model), state.st);
		} catch (err) {
			return { error: err.message };
		}
	}

	async function load() {
		const st = await browser.storage.local.get(null);
		const approvedOptions = st.focusApproved ? st.focusApproved.options : st;
		state = {
			...(state || {}), st, model: read(st), approved: read(approvedOptions), approvedOptions,
			sel: null, drawKind: (state && state.drawKind) || "block", requests: (state && state.requests) || [],
		};
		render();
	}

	async function init(el) {
		root = el;
		state = null;
		document.body.classList.add("f-page");
		await load();
		if (state.st.focusToken) {
			Focus.api("GET", "/v1/requests").then((r) => {
				state.requests = r.requests;
				state.live = true;
				render();
			}, () => { state.live = false; render(); });
		}
		browser.storage.onChanged.addListener((changes, area) => {
			if (area === "local" && !dirty() && Object.keys(changes).some((k) => !k.startsWith("focusUsage"))) load();
		});
		document.addEventListener("keydown", (e) => {
			if ((e.key === "Delete" || e.key === "Backspace") && state.sel && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
				const { ri, d, kind, i } = state.sel;
				edit.removeWindow(state.model.rules[ri], d, kind, i);
				state.sel = null;
				render();
			}
		});
	}

	// Would saving loosen the approved rules?
	function looseness() {
		const w = safeWrite();
		if (w.error || !state.st.focusToken) return [];
		const after = Focus.rules({ ...state.st, ...w });
		const before = state.st.focusApproved ? Focus.withDefaults(state.st.focusApproved.options) : Focus.rules(state.st);
		return S().compare(before, after).map((r) => ({ ...r, text: describe(r, before, after) }));
	}

	function render() {
		const { model, st } = state;
		const sel = state.sel && state.model.rules[state.sel.ri]?.days[state.sel.d][state.sel.kind][state.sel.i] ? state.sel : (state.sel = null);
		const rule = sel ? model.rules[sel.ri] : state.selRule != null ? model.rules[state.selRule] : null;
		const w = safeWrite();
		const changed = !w.error && Object.keys(w).length > 0;
		const loose = changed ? looseness() : [];
		const pending = (state.requests || []).filter((r) => r.status === "pending");
		root.innerHTML = `
<header class="sch-head">
	<div><h1>Schedule</h1><div class="f-muted f-small">${st.focusToken ? `Approved rules: version ${esc(st.focusApproved?.version)}` : "Not paired yet"}</div></div>
	<div class="sch-head-right">
		${st.focusToken ? `<span class="f-chip ${state.live === false ? "warn" : "ok"}">${state.live === false ? "Server unreachable" : "Connected"}</span>` : ""}
		<a class="f-btn ghost" href="options.html">Advanced settings</a>
	</div>
</header>
${pending.length ? `<div class="sch-banner">${pending.map((r) => `<div><strong>Waiting for approval:</strong> ${r.kind === "override" ? `${r.minutes} more minutes` : "a rule change"}${r.note ? ` <span class="f-muted">“${esc(r.note)}”</span>` : ""}</div>`).join("")}</div>` : ""}
${!st.focusToken ? pairingCard() : ""}
<div class="sch-main">
	<aside class="sch-side">
		<div class="f-card sch-panel">
			<div class="sch-panel-head"><h2>Rules</h2><button class="f-btn" data-act="add-rule">+ New rule</button></div>
			${model.rules.length ? "" : `<p class="f-muted">No rules yet. Add one, then drag on the calendar to block times.</p>`}
			${model.rules.map((r, ri) => `
			<button class="sch-rule ${rule === r ? "on" : ""}" data-act="select-rule" data-ri="${ri}" style="--c: var(--f-c${r.color})">
				<span class="sch-dot"></span><span><strong>${esc(r.name)}</strong><br><span class="f-muted f-small">${esc(r.sites.split(" ").slice(0, 3).join(", ") || "no sites yet")}${r.sites.split(" ").length > 3 ? " …" : ""}</span><br><span class="f-small">${esc(summary(r))}</span></span>
			</button>`).join("")}
			${model.legacy.length ? `<h3 class="sch-sub">Older rules</h3><p class="f-muted f-small">These use one set for several days, so the calendar can't edit them. Converting splits them into one set per day; because days are removed from the old sets, it needs approval once.</p>
			${model.legacy.map((l) => `<div class="sch-legacy"><div><strong>${esc(l.name)}</strong><br><span class="f-muted f-small">${esc(l.sites)}</span></div>${legacyWindows(l) ? `<button class="f-btn" data-act="convert" data-set="${l.set}">Convert</button>` : `<span class="f-muted f-small">Edit in Advanced</span>`}</div>`).join("")}` : ""}
		</div>
		${sel ? windowEditor(rule, sel) : ""}
		${rule ? ruleEditor(rule) : ""}
	</aside>
	<section class="f-card sch-cal">
		<div class="sch-toolbar">
			<span class="f-muted f-small">Drag on a day to add</span>
			<div class="f-segmented" role="group">
				<button data-act="draw" data-kind="block" aria-pressed="${state.drawKind === "block"}">Blocked</button>
				<button data-act="draw" data-kind="budget" aria-pressed="${state.drawKind === "budget"}">Time budget</button>
			</div>
			<span class="sch-legend"><i class="sch-key block"></i>Blocked <i class="sch-key budget"></i>Time budget <i class="sch-key ghost"></i>Unblocked if saved</span>
		</div>
		<div class="sch-grid">
			<div class="sch-gutter"><div class="sch-dayhead"></div>${Array.from({ length: 24 }, (_, h) => `<div class="sch-hour">${h ? clock(h * 60) : ""}</div>`).join("")}</div>
			${ORDER.map((d) => dayColumn(d)).join("")}
		</div>
	</section>
</div>
${changed || w.error ? `<div class="sch-savebar ${loose.length ? "loose" : ""}">
	<div>${w.error ? esc(w.error) : loose.length ? `<strong>This loosens your rules</strong> and needs approval: ${esc(loose.slice(0, 2).map((r) => r.text).join("; "))}${loose.length > 2 ? ` and ${loose.length - 2} more` : ""}` : "<strong>Unsaved changes.</strong> They only tighten your rules, so they apply right away."}</div>
	<div class="sch-savebar-actions"><button class="f-btn" data-act="discard">Discard</button>${w.error ? "" : `<button class="f-btn primary" data-act="save">${loose.length ? "Request approval…" : "Save"}</button>`}</div>
</div>` : ""}`;
		bind();
		if (!state.scrolled) {
			const grid = root.querySelector(".sch-grid");
			if (grid) grid.scrollTop = 7 * HOUR;
			state.scrolled = true;
		}
	}

	function pairingCard() {
		return `<div class="f-card sch-pair"><h2>Pair this Mac</h2><p class="f-muted">Get a code from the server's admin page and enter it here. Until then, rules apply without approvals.</p>
<div class="sch-row"><input class="f-input" id="focusCode" placeholder="Code" style="max-width:160px"><input class="f-input" id="focusName" value="Mac" style="max-width:160px"><button class="f-btn primary" data-act="pair">Pair</button></div></div>`;
	}

	function ruleEditor(rule) {
		const hasBudget = rule.days.some((d) => d.budget.length);
		return `<div class="f-card sch-panel">
	<label class="f-label" for="schName">Name</label><input class="f-input" id="schName" value="${esc(rule.name)}">
	<label class="f-label" for="schSites">Sites</label><textarea class="f-textarea" id="schSites" rows="3" placeholder="youtube.com&#10;max.com">${esc(rule.sites.split(" ").join("\n"))}</textarea>
	<div class="f-muted f-small">One per line. Subdomains count if "match subdomains" is on in Advanced.</div>
	<label class="f-label" for="schMins">Time budget</label>
	<div class="sch-row"><input class="f-input" id="schMins" type="number" min="1" step="1" value="${esc(rule.mins)}" style="max-width:80px"><span class="f-muted">min a day${hasBudget ? ", across the hatched windows" : " (draw a time-budget window to use it)"}</span></div>
	<div class="sch-row" style="margin-top:16px"><button class="f-btn danger" data-act="delete-rule">Delete rule</button></div>
</div>`;
	}

	function timeOptions(selected, from, to) {
		let html = "";
		for (let m = from; m <= to; m += SNAP) html += `<option value="${m}"${m === selected ? " selected" : ""}>${clock(m)}${m === 1440 ? " (midnight)" : ""}</option>`;
		return html;
	}

	function windowEditor(rule, sel) {
		const [s, e] = rule.days[sel.d][sel.kind][sel.i] || [0, 0];
		return `<div class="f-card sch-panel">
	<div class="sch-panel-head"><h2>${DAY_LONG[sel.d]}</h2><button class="f-btn ghost" data-act="deselect">Done</button></div>
	<div class="f-segmented"><button data-act="kind" aria-pressed="${sel.kind === "block"}">Blocked</button><button data-act="kind" aria-pressed="${sel.kind === "budget"}">Time budget</button></div>
	<div class="sch-row" style="margin-top:12px"><select class="f-input" id="schStart">${timeOptions(s, 0, 1425)}</select><span class="f-muted">to</span><select class="f-input" id="schEnd">${timeOptions(e, 15, 1440)}</select></div>
	<label class="f-label">Copy ${DAY[sel.d]}'s hours to</label>
	<div class="f-days">${ORDER.filter((d) => d !== sel.d).map((d) => `<button data-act="copy" data-d="${d}" aria-pressed="false">${DAY[d][0]}${DAY[d][1]}</button>`).join("")}</div>
	<div class="sch-row" style="margin-top:8px"><button class="f-btn" data-act="copy-weekdays">All weekdays</button><button class="f-btn" data-act="copy-all">Every day</button></div>
	<div class="sch-row" style="margin-top:16px"><button class="f-btn danger" data-act="remove-window">Remove window</button></div>
</div>`;
	}

	function dayColumn(d) {
		const items = dayItems(state.model, d);
		const gh = ghosts(state.model, state.approved, d);
		const today = new Date().getDay() === d;
		const block = (it) => {
			const top = (it.s / 60) * HOUR;
			const height = Math.max(((it.e - it.s) / 60) * HOUR, 14);
			// Calendar-style overlap: later lanes are indented and drawn on top.
			const indent = Math.min(it.lane * 28, 56);
			const color = it.rule ? it.rule.color : 5;
			const selected = state.sel && it.rule && state.sel.ri === it.ri && state.sel.d === d && state.sel.kind === it.kind && state.sel.i === it.i;
			const label = it.rule ? esc(it.rule.name) : `${esc(it.legacy.name)} <span class="f-small">(older)</span>`;
			const sub = `${range([it.s, it.e])}${it.kind === "budget" ? ` · ${it.rule ? it.rule.mins : it.legacy.mins} min` : ""}`;
			const data = it.rule ? `data-act="window" data-ri="${it.ri}" data-d="${d}" data-kind="${it.kind}" data-i="${it.i}"` : "";
			return `<div class="sch-block ${it.kind} ${it.legacy ? "legacy" : ""} ${selected ? "sel" : ""}" ${data}
				style="--c: var(--f-c${color}); top:${top}px; height:${height}px; left:calc(${indent}% + 2px); right:2px; z-index:${2 + it.lane}">
				${it.rule ? `<i class="sch-handle top" data-edge="s"></i>` : ""}<div class="sch-label"><strong>${label}</strong><span>${sub}</span></div>${it.rule ? `<i class="sch-handle bottom" data-edge="e"></i>` : ""}
			</div>`;
		};
		return `<div class="sch-day">
	<div class="sch-dayhead ${today ? "today" : ""}">${DAY[d]}</div>
	<div class="sch-col" data-d="${d}" style="height:${24 * HOUR}px">
		${gh.map((g) => `<div class="sch-ghost" style="top:${(g.s / 60) * HOUR}px; height:${((g.e - g.s) / 60) * HOUR}px" title="Unblocked if saved: ${esc(g.rule.name)} ${range([g.s, g.e])}"></div>`).join("")}
		${items.map(block).join("")}
	</div>
</div>`;
	}

	// --- interaction ----------------------------------------------------------

	const snap = (px) => Math.max(0, Math.min(1440, Math.round(((px / HOUR) * 60) / SNAP) * SNAP));

	function selectedRule() {
		return state.sel ? state.model.rules[state.sel.ri] : state.selRule != null ? state.model.rules[state.selRule] : null;
	}

	function bind() {
		root.querySelectorAll("[data-act]").forEach((el) => {
			if (el.classList.contains("sch-block")) return;
			el.addEventListener("click", (e) => act(el.dataset.act, el, e));
		});
		const name = root.querySelector("#schName");
		if (name) name.addEventListener("change", () => { const r = selectedRule(); r.name = name.value.trim() || r.name; render(); });
		const sites = root.querySelector("#schSites");
		if (sites) sites.addEventListener("change", () => { selectedRule().sites = cleanSites(sites.value); render(); });
		const mins = root.querySelector("#schMins");
		if (mins) mins.addEventListener("change", () => { const v = Math.round(+mins.value); if (v > 0) selectedRule().mins = v; render(); });
		for (const id of ["schStart", "schEnd"]) {
			const el = root.querySelector("#" + id);
			if (el) el.addEventListener("change", () => {
				const { ri, d, kind, i } = state.sel;
				const s = +root.querySelector("#schStart").value;
				const e = Math.max(+root.querySelector("#schEnd").value, s + SNAP);
				edit.setWindow(state.model.rules[ri], d, kind, i, s, e);
				state.sel.i = state.model.rules[ri].days[d][kind].findIndex(([a, b]) => a <= s && b >= e);
				render();
			});
		}
		root.querySelectorAll(".sch-col").forEach((col) => col.addEventListener("pointerdown", (e) => pointerDown(e, col)));
	}

	function pointerDown(e, col) {
		const d = +col.dataset.d;
		const rect = col.getBoundingClientRect();
		const blockEl = e.target.closest(".sch-block");
		const y = (ev) => ev.clientY - rect.top;
		if (blockEl && !blockEl.dataset.act) return; // legacy, read-only
		e.preventDefault();
		if (blockEl) {
			const { ri, kind } = blockEl.dataset;
			const i = +blockEl.dataset.i;
			const rule = state.model.rules[+ri];
			const [s0, e0] = rule.days[d][kind][i];
			const edge = e.target.dataset.edge;
			const start = y(e);
			let moved = false;
			let cur = [s0, e0];
			const move = (ev) => {
				const delta = snap(y(ev)) - snap(start);
				if (Math.abs(y(ev) - start) > 3) moved = true;
				if (edge === "s") cur = [Math.min(s0 + delta, e0 - SNAP), e0];
				else if (edge === "e") cur = [s0, Math.max(e0 + delta, s0 + SNAP)];
				else {
					const len = e0 - s0;
					const s = Math.max(0, Math.min(1440 - len, s0 + delta));
					cur = [s, s + len];
				}
				blockEl.style.top = `${(cur[0] / 60) * HOUR}px`;
				blockEl.style.height = `${((cur[1] - cur[0]) / 60) * HOUR}px`;
				blockEl.querySelector(".sch-label span").textContent = range(cur);
			};
			const up = () => {
				window.removeEventListener("pointermove", move);
				window.removeEventListener("pointerup", up);
				if (moved) {
					edit.setWindow(rule, d, kind, i, cur[0], Math.min(1440, cur[1]));
					const ni = rule.days[d][kind].findIndex(([a, b]) => a <= cur[0] && b >= cur[1]);
					state.sel = { ri: +ri, d, kind, i: ni };
				} else {
					state.sel = { ri: +ri, d, kind, i };
				}
				state.selRule = +ri;
				render();
			};
			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
			return;
		}
		// Drag on empty space: draw a new window.
		const s0 = snap(y(e));
		const ghost = document.createElement("div");
		ghost.className = `sch-block ${state.drawKind} drawing`;
		col.appendChild(ghost);
		let cur = [s0, s0 + 60];
		const draw = () => {
			ghost.style.cssText = `--c: var(--f-c${selectedRule() ? selectedRule().color : state.model.rules.length % 6}); top:${(cur[0] / 60) * HOUR}px; height:${((cur[1] - cur[0]) / 60) * HOUR}px; left:2px; right:2px`;
			ghost.innerHTML = `<div class="sch-label"><span>${range(cur)}</span></div>`;
		};
		draw();
		const move = (ev) => {
			const m = snap(y(ev));
			cur = m >= s0 ? [s0, Math.max(m, s0 + SNAP)] : [m, s0];
			draw();
		};
		const up = () => {
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
			addDrawn(d, cur[0], Math.min(1440, cur[1]));
		};
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
	}

	function addDrawn(d, s, e) {
		let rule = selectedRule();
		if (!rule) {
			rule = edit.addRule(state.model);
		}
		const ri = state.model.rules.indexOf(rule);
		edit.addWindow(rule, d, state.drawKind, s, e);
		const i = rule.days[d][state.drawKind].findIndex(([a, b]) => a <= s && b >= e);
		state.sel = { ri, d, kind: state.drawKind, i };
		state.selRule = ri;
		render();
		if (!rule.sites) setTimeout(() => root.querySelector("#schSites")?.focus(), 0);
	}

	async function act(name, el) {
		const m = state.model;
		const rule = selectedRule();
		switch (name) {
			case "add-rule":
				state.selRule = m.rules.indexOf(edit.addRule(m));
				state.sel = null;
				render();
				root.querySelector("#schName")?.select();
				return;
			case "select-rule":
				state.selRule = +el.dataset.ri;
				state.sel = null;
				return render();
			case "delete-rule":
				edit.deleteRule(m, rule);
				state.sel = null;
				state.selRule = null;
				return render();
			case "deselect":
				state.sel = null;
				return render();
			case "draw":
				state.drawKind = el.dataset.kind;
				return render();
			case "kind": {
				const { ri, d, kind, i } = state.sel;
				const w = m.rules[ri].days[d][kind][i];
				edit.changeKind(m.rules[ri], d, kind, i);
				const nk = kind === "block" ? "budget" : "block";
				state.sel = { ri, d, kind: nk, i: m.rules[ri].days[d][nk].findIndex(([a, b]) => a <= w[0] && b >= w[1]) };
				return render();
			}
			case "remove-window":
				edit.removeWindow(rule, state.sel.d, state.sel.kind, state.sel.i);
				state.sel = null;
				return render();
			case "copy":
				edit.copyDay(rule, state.sel.d, [+el.dataset.d]);
				return render();
			case "copy-weekdays":
				edit.copyDay(rule, state.sel.d, [1, 2, 3, 4, 5].filter((d) => d !== state.sel.d));
				return render();
			case "copy-all":
				edit.copyDay(rule, state.sel.d, [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== state.sel.d));
				return render();
			case "convert":
				convert(m, +el.dataset.set);
				return render();
			case "discard":
				return load();
			case "save":
				return save();
			case "pair":
				try {
					await Focus.pair(root.querySelector("#focusCode").value, root.querySelector("#focusName").value);
					return load();
				} catch (err) {
					return message(`Pairing failed: ${err.message}`);
				}
		}
	}

	function message(text) {
		const box = document.createElement("div");
		box.className = "focus-dialog";
		box.innerHTML = `<div><p>${esc(text)}</p><div class="f-actions"><button class="f-btn primary">OK</button></div></div>`;
		document.body.appendChild(box);
		box.querySelector("button").onclick = () => box.remove();
	}

	async function save() {
		const writes = write(clone(state.model), state.st);
		if (Object.values(state.model.rules).some((r) => !r.sites && r.days.some((d) => d.block.length || d.budget.length))) {
			return message("Add at least one site to every rule before saving.");
		}
		let saved = false;
		const doWrite = async () => {
			const derived = Focus.derivedKeys({ ...state.st, ...writes });
			await browser.storage.local.set({ ...writes, ...derived });
			browser.runtime.sendMessage({ type: "options" }).catch(() => {});
			saved = true;
		};
		const before = state.st.focusApproved ? Focus.withDefaults(state.st.focusApproved.options) : Focus.rules(state.st);
		const after = Focus.rules({ ...state.st, ...writes });
		await Focus.gateSave(writes, null, doWrite, (r) => describe(r, before, after));
		if (!saved) {
			// A request was sent (or cancelled): show the approved rules again.
			const r = await Focus.api("GET", "/v1/requests").catch(() => null);
			if (r) state.requests = r.requests;
		}
		await load();
	}

	return { describe, DAY, read, write, edit, convert, legacyWindows, dayItems, ghosts, subtract, summary, cleanSites, clock, formatTimes, init, _state: () => state, _render: () => render() };
})();

if (typeof window !== "undefined") window.Schedule = Schedule;
if (typeof module === "object" && module.exports) module.exports = Schedule;
