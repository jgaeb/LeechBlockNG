/* Test doubles for the accountability layer: an in-memory browser.storage
 * and a fake server that follows focus-server's API, using the same shared
 * comparator. */

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

class FakeArea {
	constructor(name, listeners) {
		this.name = name;
		this.data = {};
		this.listeners = listeners;
	}
	async get(keys) {
		if (keys === null || keys === undefined) return clone(this.data);
		const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
		const out = {};
		for (const k of list) if (k in this.data) out[k] = clone(this.data[k]);
		return out;
	}
	async set(obj) {
		const changes = {};
		for (const [k, v] of Object.entries(clone(obj))) {
			if (JSON.stringify(this.data[k]) !== JSON.stringify(v)) changes[k] = { oldValue: this.data[k], newValue: v };
			this.data[k] = v;
		}
		if (Object.keys(changes).length) for (const l of this.listeners) l(changes, this.name);
	}
	async remove(keys) {
		for (const k of [].concat(keys)) delete this.data[k];
	}
}

function fakeBrowser() {
	const listeners = [];
	const alarms = [];
	const messages = [];
	return {
		storage: {
			local: new FakeArea("local", listeners),
			sync: new FakeArea("sync", listeners),
			onChanged: { addListener: (l) => listeners.push(l) },
		},
		alarms: {
			_alarms: alarms,
			create: jest.fn((name, info) => alarms.push({ name, ...info })),
			get: jest.fn(async (name) => alarms.find((a) => a.name === name)),
			onAlarm: { listeners: [], addListener(l) { this.listeners.push(l); } },
		},
		runtime: { _messages: messages, sendMessage: jest.fn(async (m) => messages.push(m)), getURL: (p) => `safari-web-extension://x/${p}` },
		_listeners: listeners,
	};
}

class FakeServer {
	constructor() {
		this.versions = [];
		this.overrideEnd = 0;
		this.requests = [];
		this.events = [];
		this.usage = [];
		this.offline = false;
		this.calls = [];
		this.nextToken = 1;
		this.fetch = this.fetch.bind(this);
	}
	get latest() { return this.versions[this.versions.length - 1]; }
	seed(options) {
		this.versions.push({ version: this.versions.length + 1, hash: `h${this.versions.length + 1}`, options: clone(options) });
	}
	async fetch(url, init = {}) {
		const path = url.replace(/^https?:\/\/[^/]+/, "");
		const method = init.method || "GET";
		const body = init.body ? JSON.parse(init.body) : undefined;
		this.calls.push({ method, path, body });
		if (this.offline) throw new TypeError("Failed to fetch");
		const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => clone(data) });
		const S = globalThis.FocusStrictness;

		if (path === "/v1/pair") {
			const initial = !this.latest;
			if (initial) this.seed(body.options);
			return reply({ device_token: `tok${this.nextToken++}`, device_id: 1, initial, ...this.latest, override_end: this.overrideEnd });
		}
		if (!/^Bearer tok\d+$/.test(init.headers?.authorization || "")) return reply({ error: "unauthorized" }, 401);
		if (path === "/v1/config" && method === "GET") return reply({ ...this.latest, override_end: this.overrideEnd });
		if (path === "/v1/config/propose") {
			if (body.base_version !== this.latest.version) return reply({ status: "stale", ...this.latest });
			if (JSON.stringify(sortKeys(body.options)) === JSON.stringify(sortKeys(this.latest.options))) return reply({ status: "unchanged", version: this.latest.version });
			const reasons = S.compare(this.latest.options, body.options, body.ordering ?? null);
			if (!reasons.length) {
				this.seed(body.options);
				return reply({ status: "applied", version: this.latest.version, hash: this.latest.hash });
			}
			if (!body.request) return reply({ status: "lenient", reasons });
			this.requests.push({ id: this.requests.length + 1, kind: "rule_change", status: "pending", options: body.options, note: body.note });
			return reply({ status: "pending", request_id: this.requests.length, reasons });
		}
		if (path === "/v1/requests" && method === "POST") {
			this.requests.push({ id: this.requests.length + 1, kind: "override", status: "pending", minutes: body.minutes, note: body.note });
			return reply({ request_id: this.requests.length, status: "pending" });
		}
		if (path === "/v1/requests" && method === "GET") return reply({ requests: this.requests });
		const m = /^\/v1\/requests\/(\d+)$/.exec(path);
		if (m) {
			const r = this.requests[m[1] - 1];
			return r ? reply(r) : reply({ error: "no such request" }, 404);
		}
		if (path === "/v1/events") { this.events.push(body); return reply({ ok: true }); }
		if (path === "/v1/usage") { this.usage.push(body); return reply({ ok: true }); }
		return reply({ error: "not found" }, 404);
	}
	// Approve a pending request the way the server would.
	approve(id, nowSec = Math.floor(Date.now() / 1000)) {
		const r = this.requests[id - 1];
		r.status = "approved";
		if (r.kind === "override") {
			r.override_end = nowSec + r.minutes * 60;
			this.overrideEnd = r.override_end;
		} else {
			this.seed(r.options);
		}
	}
}

function sortKeys(o) {
	return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
}

module.exports = { fakeBrowser, FakeServer, clone };
