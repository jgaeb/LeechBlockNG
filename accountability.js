/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* Accountability layer (focus fork): all new extension logic lives here.
 *
 * A server holds the approved rules. The reconcile loop keeps local rules
 * equal to or stricter than the approved version: stricter local changes are
 * uploaded, lenient ones are reverted and logged. The options page asks the
 * server before saving and turns lenient edits into approval requests. The
 * blocked page asks for "+N minutes", which the server turns into an
 * absolute override end time that reconcile writes to `oret`.
 *
 * Loaded after common.js and strictness.js in the background, options and
 * blocked pages. Safari unloads the background when idle, so state lives in
 * storage and periodic work uses browser.alarms, never timers.
 */
"use strict";

const Focus = (() => {
	const SERVER = "https://focus-server.focus-server.workers.dev";
	const ALARM = "focus-reconcile";
	const OVERRIDE_MINUTES = [5, 15, 30, 60];
	const S = globalThis.FocusStrictness;
	const store = () => browser.storage.local;
	const nowSec = () => Math.floor(Date.now() / 1000);
	const server = () => globalThis.FOCUS_SERVER || SERVER; // tests override

	// --- pure helpers ----------------------------------------------------

	const GENERAL = () => Object.keys(GENERAL_OPTIONS);
	const PER_SET = () => Object.keys(PER_SET_OPTIONS);

	function canonical(v) {
		if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
		if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
		return JSON.stringify(v);
	}

	// Rule options with LeechBlock's defaults filled in, so a key that one
	// side never stored doesn't look like a change.
	function withDefaults(cfg) {
		const out = {};
		for (const name of GENERAL()) {
			if (!S.GENERAL_IGNORED.has(name)) out[name] = GENERAL_OPTIONS[name].def;
		}
		Object.assign(out, cfg);
		const n = +out.numSets || 0;
		for (let set = 1; set <= n; set++) {
			for (const name of PER_SET()) {
				const key = name + set;
				if (!(key in cfg)) {
					const def = PER_SET_OPTIONS[name].def;
					out[key] = Array.isArray(def) ? def.slice() : def;
				}
			}
		}
		return out;
	}

	const rules = (storage) => withDefaults(S.ruleOptions(storage, GENERAL(), PER_SET()));

	// Regex keys checkTab matches against, rebuilt from sites.
	function derivedKeys(storage) {
		const out = {};
		const n = +storage.numSets || 0;
		for (let set = 1; set <= n; set++) {
			const re = getRegExpSites(storage[`sites${set}`] || "", storage.matchSubdomains);
			out[`blockRE${set}`] = re.block;
			out[`allowRE${set}`] = re.allow;
			out[`referRE${set}`] = re.refer;
			out[`keywordRE${set}`] = re.keyword;
		}
		return out;
	}

	function isIdentity(ordering) {
		return !ordering || ordering.every((v, i) => v === undefined || v === null || +v === i);
	}

	// Decide what reconcile must do. Returns {action, reasons, writes}, where
	// action is "none", "upload" (local is stricter) or "revert" (lenient), and
	// writes are the storage changes to make (revert, derived keys, oret).
	function plan(storage, approved, overrideEnd, now) {
		const local = rules(storage);
		const target = withDefaults(approved);
		const reasons = S.compare(target, local);
		let action = "none";
		let writes = {};
		if (canonical(local) !== canonical(target)) action = reasons.length ? "revert" : "upload";
		if (action === "revert") writes = { ...target };

		const after = { ...storage, ...writes };
		for (const [k, v] of Object.entries(derivedKeys(after))) {
			if (after[k] !== v) writes[k] = v;
		}
		// The override end is whatever the server approved, never more.
		const want = overrideEnd > now ? overrideEnd : 0;
		const have = +storage.oret || 0;
		if (have !== want && (have > now || want > 0)) writes.oret = want;
		return { action, reasons, writes };
	}

	// --- server ----------------------------------------------------------

	async function api(method, path, body, token) {
		if (!token) token = (await store().get("focusToken")).focusToken;
		const headers = { "content-type": "application/json" };
		if (token) headers.authorization = `Bearer ${token}`;
		const res = await fetch(server() + path, {
			method, headers, body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
		return data;
	}

	async function fetchApproved() {
		try {
			return await api("GET", "/v1/config");
		} catch (err) {
			return null; // offline or server trouble: enforce the cached copy
		}
	}

	function notifyBackground() {
		if (typeof retrieveOptions === "function" && typeof checkTab === "function") retrieveOptions(true);
		else browser.runtime.sendMessage({ type: "options" }).catch(() => {});
	}

	// --- reconcile loop (background) -------------------------------------

	let running = Promise.resolve();
	function reconcile() {
		running = running.then(reconcileOnce, reconcileOnce);
		return running;
	}

	async function reconcileOnce() {
		const st = await store().get(null);
		if (!st.focusToken) return { action: "unpaired" };
		const live = await fetchApproved();
		const cached = st.focusApproved;
		const approved = live ? { version: live.version, hash: live.hash, options: live.options } : cached;
		if (!approved) return { action: "none" };
		const overrideEnd = live ? live.override_end : st.focusOverrideEnd || 0;
		const meta = { focusApproved: approved, focusOverrideEnd: overrideEnd };
		const result = { action: "none", offline: !live };

		// Behind: adopt the newer version as is, so this device's older copy
		// isn't mistaken for a lenient edit of another device's tightening.
		if (cached && approved.version > cached.version) {
			const writes = { ...withDefaults(approved.options) };
			Object.assign(writes, derivedKeys({ ...st, ...writes }), meta);
			await store().set(writes);
			notifyBackground();
			result.action = "adopt";
			await flushUsage(st, live);
			return result;
		}

		const p = plan(st, approved.options, overrideEnd, nowSec());
		result.action = p.action;
		if (p.action === "upload" && live) {
			const local = rules(st);
			try {
				const res = await api("POST", "/v1/config/propose", { base_version: approved.version, options: local });
				if (res.status === "applied") meta.focusApproved = { version: res.version, hash: res.hash, options: local };
				if (res.status === "stale") meta.focusApproved = cached; // adopt on the next run
				if (res.status === "lenient") {
					// The server disagrees with our comparator: it decides.
					Object.assign(p.writes, withDefaults(approved.options));
					Object.assign(p.writes, derivedKeys({ ...st, ...p.writes }));
					p.reasons = res.reasons;
					result.action = "revert";
				}
			} catch (err) {
				result.offline = true;
			}
		}
		await store().set({ ...p.writes, ...meta });
		if (Object.keys(p.writes).length) notifyBackground();
		if (result.action === "revert") {
			await api("POST", "/v1/events", {
				kind: "revert",
				detail: { version: approved.version, reasons: p.reasons, keys: Object.keys(p.writes).filter((k) => !/RE\d+$/.test(k)) },
			}).catch(() => {});
		}
		await flushUsage(st, live);
		return result;
	}

	// Rule options, their regex keys and oret trigger a reconcile.
	function isWatched(key) {
		if (key === "oret" || /^(blockRE|allowRE|referRE|keywordRE)\d+$/.test(key)) return true;
		const { name, set } = S.splitKey(key);
		return set ? PER_SET().includes(name) : GENERAL().includes(name) && !S.GENERAL_IGNORED.has(name);
	}

	function initBackground() {
		browser.alarms.onAlarm.addListener((alarm) => {
			if (alarm.name === ALARM) reconcile();
		});
		browser.alarms.get(ALARM).then((a) => {
			if (!a) browser.alarms.create(ALARM, { periodInMinutes: 5 });
		});
		browser.storage.onChanged.addListener((changes, area) => {
			if (area === "local" && Object.keys(changes).some(isWatched)) reconcile();
			if (area === "local" && changes.sync && changes.sync.newValue) reconcile();
		});
		reconcile();
	}

	// --- per-site usage (background) -------------------------------------

	let pendingUsage = {};
	let pendingSecs = 0;

	function localDate(d = new Date()) {
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
	}

	// Called from updateTimeData. Private-window time is never recorded.
	function countUsage(url, incog, secs, date = localDate()) {
		if (incog || !(secs > 0)) return;
		const m = /^https?:\/\/(?:[^/@]*@)?([^/:?#]+)/i.exec(url || "");
		if (!m) return;
		const host = m[1].toLowerCase().replace(/^www\./, "");
		const day = (pendingUsage[date] = pendingUsage[date] || {});
		day[host] = (day[host] || 0) + secs;
		pendingSecs += secs;
		if (pendingSecs >= 60) saveUsage();
	}

	async function saveUsage() {
		if (!pendingSecs) return;
		const add = pendingUsage;
		pendingUsage = {};
		pendingSecs = 0;
		const usage = (await store().get("focusUsage")).focusUsage || {};
		for (const [date, hosts] of Object.entries(add)) {
			const day = (usage[date] = usage[date] || {});
			for (const [h, s] of Object.entries(hosts)) day[h] = (day[h] || 0) + s;
		}
		await store().set({ focusUsage: usage });
	}

	// Upload finished days (hosts above 60 seconds), then forget them.
	async function flushUsage(st, live, today = localDate()) {
		await saveUsage();
		if (!live) return;
		const usage = (await store().get("focusUsage")).focusUsage || {};
		let changed = false;
		for (const date of Object.keys(usage).sort()) {
			if (date >= today) continue;
			const hosts = {};
			for (const [h, s] of Object.entries(usage[date])) if (s >= 60) hosts[h] = Math.round(s);
			try {
				await api("POST", "/v1/usage", { date, hosts });
				delete usage[date];
				changed = true;
			} catch (err) {
				break;
			}
		}
		if (changed) await store().set({ focusUsage: usage });
	}

	// --- pairing and bootstrap (options page) ----------------------------

	// Force the settings the design relies on: local storage, no site lists
	// from URLs, every set overridable, LeechBlock's own options lock off.
	function bootstrapWrites(st) {
		const writes = { sync: false, oa: "0", password: "", apt: "" };
		for (let set = 1; set <= MAX_SETS; set++) {
			writes[`sitesURL${set}`] = "";
			writes[`allowOverride${set}`] = true;
		}
		return writes;
	}

	async function pair(code, name) {
		let st = await store().get(null);
		if (st.sync) st = { ...st, ...(await browser.storage.sync.get(null)) };
		const boot = { ...st, ...bootstrapWrites(st) };
		delete boot.focusToken;
		const res = await api("POST", "/v1/pair", { code, name, options: rules(boot) }, null);
		const approved = { version: res.version, hash: res.hash, options: res.options };
		const adopted = res.initial ? {} : withDefaults(res.options);
		const writes = { ...boot, ...adopted };
		Object.assign(writes, derivedKeys(writes), { focusToken: res.device_token, focusApproved: approved, focusOverrideEnd: res.override_end || 0 });
		await store().set(writes);
		notifyBackground();
		return res;
	}

	// --- options-page gate -----------------------------------------------

	// Called by saveOptions in place of its storage write. `write` does the
	// original save; it runs only for unpaired devices or approved changes.
	async function gateSave(formOptions, ordering, write, describeReason) {
		const st = await store().get(null);
		if (!st.focusToken) return write();
		Object.assign(formOptions, bootstrapWrites(st));
		const local = rules({ ...st, ...formOptions });
		const live = await fetchApproved();
		const approved = live || st.focusApproved;
		let reasons;
		try {
			reasons = S.compare(withDefaults(approved.options), local, ordering);
		} catch (err) {
			return showMessage(`Can't save: ${err.message}`);
		}
		if (!reasons.length) {
			if (!live) {
				if (!isIdentity(ordering)) return showMessage("Reordering block sets needs a connection to the server. Try again later.");
				return write();
			}
			const res = await api("POST", "/v1/config/propose", { base_version: approved.version, options: local, ordering });
			if (res.status === "applied" || res.status === "unchanged") {
				const version = res.status === "applied" ? { version: res.version, hash: res.hash, options: local } : approved;
				await store().set({ focusApproved: version });
				return write();
			}
			if (res.status === "stale") return showMessage("The rules changed on another device. Reload this page and try again.");
			reasons = res.reasons;
		}
		if (!isIdentity(ordering)) return showMessage("This loosens the rules. Save the reordering of block sets separately, then request the change.");
		return requestApproval(reasons, local, approved, !!live, describeReason);
	}

	function describe(reasons, describeReason) {
		return reasons.map((r) => (describeReason ? describeReason(r) : `${r.set ? `Set ${r.set}: ` : ""}${r.text}`));
	}

	function requestApproval(reasons, local, approved, online, describeReason) {
		return new Promise((resolve) => {
			const box = dialog(`<h3>This loosens your rules</h3><ul>${describe(reasons, describeReason).map((t) => `<li>${esc(t)}</li>`).join("")}</ul>
<p class="f-muted">${online ? "Nothing changes until it's approved. The approver gets an email with these changes and your note." : "You're offline, so no request can be sent now."}</p>
${online ? `<textarea id="focusNote" class="f-textarea" rows="3" placeholder="Note for the approver (optional)"></textarea>` : ""}
<div class="f-actions"><button id="focusCancel" class="f-btn">Cancel</button>${online ? `<button id="focusSend" class="f-btn primary">Request approval</button>` : ""}</div>`);
			box.querySelector("#focusCancel").onclick = () => { box.remove(); resolve(false); };
			const send = box.querySelector("#focusSend");
			if (send) send.onclick = async () => {
				send.disabled = true;
				try {
					const note = box.querySelector("#focusNote").value;
					const res = await api("POST", "/v1/config/propose", { base_version: approved.version, options: local, request: true, note });
					box.remove();
					showMessage(res.status === "pending" ? "Request sent. The change applies when it is approved." : `Not sent: ${res.status}`);
					resolve(true);
				} catch (err) {
					box.remove();
					showMessage(`Request failed: ${err.message}`);
					resolve(false);
				}
			};
		});
	}

	// --- options-page UI -------------------------------------------------

	function esc(s) {
		return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
	}

	function dialog(html) {
		const box = document.createElement("div");
		box.className = "focus-dialog";
		box.innerHTML = `<div role="dialog">${html}</div>`;
		document.body.appendChild(box);
		return box;
	}

	function showMessage(text) {
		const box = dialog(`<p>${esc(text)}</p><div class="f-actions"><button class="f-btn primary">OK</button></div>`);
		box.querySelector("button").onclick = () => box.remove();
		return false;
	}

	// Settings the fork removes from the options page. The inputs stay in the
	// DOM (saveOptions reads them) but are hidden and forced by bootstrap.
	function hideRemoved() {
		if (!document.getElementById("focusStyle")) {
			const style = document.createElement("style");
			style.id = "focusStyle";
			style.textContent = ".focus-removed{display:none!important}";
			document.head.appendChild(style);
		}
		const hide = (el) => el && el.classList.add("focus-removed");
		hide(document.getElementById("optionsAccess")?.closest("fieldset"));
		for (const id of ["syncStorage", "prevPastePassword", "accessCodeImage"]) hide(document.getElementById(id)?.closest("p"));
		for (let set = 1; set <= MAX_SETS; set++) {
			const url = document.getElementById(`sitesURL${set}`)?.closest("p");
			hide(url);
			hide(url?.previousElementSibling);
			hide(document.getElementById(`cancelLockdown${set}`)?.closest("p"));
		}
	}

	async function initOptionsPage() {
		hideRemoved();
		document.body.classList.add("f-lb");
		const st = await store().get(null);
		const host = document.getElementById("numSets")?.closest("fieldset");
		if (!host) return;
		document.querySelectorAll("#focusAccountability, .focus-banner").forEach((el) => el.remove());
		const box = document.createElement("fieldset");
		box.id = "focusAccountability";
		box.innerHTML = `<legend>Accountability</legend><p><a class="f-btn primary" href="schedule.html" style="text-decoration:none;display:inline-block">Open the schedule</a></p>`;
		host.parentNode.insertBefore(box, host);
		// Banner on every tab: this form is the advanced view.
		const banner = document.createElement("div");
		banner.className = "focus-banner f-card";
		banner.style.cssText = "padding:10px 14px;margin:10px 0;display:flex;justify-content:space-between;align-items:center;gap:12px;font:14px/1.4 var(--f-font)";
		banner.innerHTML = `<span>Advanced settings. Most rules are easier to edit in the schedule.</span><a class="f-btn" href="schedule.html" style="text-decoration:none">← Schedule</a>`;
		document.getElementById("form")?.prepend(banner);
		if (!st.focusToken) {
			box.insertAdjacentHTML("beforeend", `<p>Enter a pairing code from the server's admin page.</p>
<p><input id="focusCode" size="12" placeholder="Code"> <input id="focusName" size="16" value="Mac"> <button id="focusPair" type="button" class="f-btn primary">Pair</button></p>`);
			box.querySelector("#focusPair").onclick = async () => {
				try {
					await pair(box.querySelector("#focusCode").value, box.querySelector("#focusName").value);
					location.reload();
				} catch (err) {
					showMessage(`Pairing failed: ${err.message}`);
				}
			};
			return;
		}
		box.insertAdjacentHTML("beforeend", `<p>Paired. Approved rules: version ${esc(st.focusApproved?.version)}.</p><div id="focusRequests"></div>`);
		try {
			const { requests } = await api("GET", "/v1/requests");
			const shown = requests.filter((r) => r.status === "pending" || r.decided_at > nowSec() - 86400);
			if (shown.length) {
				const list = shown.map((r) => `<li>${r.kind === "override" ? `${r.minutes} more minutes` : "Rule change"}: <strong>${esc(r.status)}</strong>${r.note ? ` (${esc(r.note)})` : ""}</li>`);
				box.querySelector("#focusRequests").innerHTML = `<p>Recent requests:</p><ul>${list.join("")}</ul>`;
			}
			const pending = requests.filter((r) => r.status === "pending").length;
			if (pending) banner.querySelector("span").textContent = `${pending} request(s) pending approval. ${banner.querySelector("span").textContent}`;
		} catch (err) {
			box.querySelector("#focusRequests").textContent = "Server unreachable; using the last approved rules.";
		}
	}

	// --- "+N minutes" (blocked and override pages) -----------------------

	async function requestMinutes(minutes, note) {
		const res = await api("POST", "/v1/requests", { minutes, note });
		await store().set({ focusOverrideRequest: res.request_id });
		return res;
	}

	// Poll a request until it is decided; on approval, reconcile writes the
	// server's end time to oret. Returns the final request.
	async function pollRequest(id, { interval = 5000, timeout = 31 * 60 * 1000 } = {}) {
		const start = Date.now();
		for (;;) {
			const r = await api("GET", `/v1/requests/${id}`).catch(() => null);
			if (r && r.status !== "pending") {
				if (r.status === "approved" && r.override_end) await applyOverrideEnd(r.override_end);
				await store().remove("focusOverrideRequest");
				return r;
			}
			if (Date.now() - start > timeout) return r;
			await new Promise((res) => setTimeout(res, interval)); // page timer, not background
		}
	}

	async function applyOverrideEnd(end) {
		await store().set({ oret: end, focusOverrideEnd: end });
		browser.runtime.sendMessage({ type: "override", endTime: end }).catch(() => {});
	}

	function initRequestForm(container, onApproved = () => {}) {
		if (!container) return;
		let minutes = 15;
		container.innerHTML = `<div class="f-card f-request">
<h3>Need a few more minutes?</h3>
<p class="f-muted">Ask for an override. It lifts every block until the time is up, once it's approved.</p>
<div class="f-segmented" role="group">${OVERRIDE_MINUTES.map((m) => `<button type="button" data-min="${m}" aria-pressed="${m === minutes}">${m} min</button>`).join("")}</div>
<p style="margin:12px 0"><input id="focusMinutesNote" class="f-input" placeholder="What for? (optional, shown to the approver)"></p>
<div class="f-row"><button id="focusAsk" type="button" class="f-btn primary">Ask for ${minutes} minutes</button></div>
<p id="focusAskStatus" class="f-status"></p></div>`;
		const status = container.querySelector("#focusAskStatus");
		const button = container.querySelector("#focusAsk");
		const say = (html, cls = "") => { status.className = `f-status ${cls}`; status.innerHTML = html; };
		container.querySelectorAll("[data-min]").forEach((b) => b.addEventListener("click", () => {
			minutes = +b.dataset.min;
			container.querySelectorAll("[data-min]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
			button.textContent = `Ask for ${minutes} minutes`;
		}));
		const wait = async (id) => {
			button.disabled = true;
			say('<span class="f-spinner"></span>Waiting for approval. You can leave this page open.');
			const r = await pollRequest(id);
			button.disabled = false;
			if (r?.status === "approved") {
				say("Approved. Opening the page…", "ok");
				setTimeout(onApproved, 1200);
			} else {
				say(r?.status === "rejected" ? "Not approved this time." : r?.status === "expired" ? "The request expired without an answer." : "No answer yet. Try again later.", "bad");
			}
		};
		button.onclick = async () => {
			try {
				const res = await requestMinutes(minutes, container.querySelector("#focusMinutesNote").value);
				await wait(res.request_id);
			} catch (err) {
				say(`Couldn't send the request: ${esc(err.message)}`, "bad");
			}
		};
		store().get("focusOverrideRequest").then((st) => st.focusOverrideRequest && wait(st.focusOverrideRequest));
	}

	return {
		SERVER, plan, rules, withDefaults, derivedKeys, isWatched, canonical, reconcile, initBackground,
		countUsage, saveUsage, flushUsage, localDate, pair, bootstrapWrites, gateSave, initOptionsPage,
		hideRemoved, requestMinutes, pollRequest, initRequestForm, api,
		_reset() { running = Promise.resolve(); pendingUsage = {}; pendingSecs = 0; },
	};
})();

if (typeof window !== "undefined") window.Focus = Focus;
