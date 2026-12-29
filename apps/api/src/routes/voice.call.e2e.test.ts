// Drives the real endpoints of a voice call through the whole app: the real
// migrations in an in-memory sqlite, the real rate limiter on an in-memory
// STATE. Only the sockets and LLM Gateway are fakes.

import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index";
import { db } from "@/lib/db";
import { applyMigrations, makeProxy } from "@/test/sqlite-rig";

vi.mock("@/lib/db", () => ({ db: vi.fn() }));
vi.mock("@/lib/plan", async (original) => ({
	...(await original<typeof import("@/lib/plan")>()),
	resolveAccess: vi.fn(async () => ({
		plan: "scale",
		entitlements: { voiceCalls: true },
	})),
}));

class FakeSocket {
	sent: string[] = [];
	closed = false;
	private listeners: Record<string, ((e: { data?: unknown }) => void)[]> = {};
	accept() {}
	send(data: string) {
		this.sent.push(data);
	}
	close() {
		this.closed = true;
	}
	addEventListener(type: string, fn: (e: { data?: unknown }) => void) {
		(this.listeners[type] ??= []).push(fn);
	}
	emit(type: string, event?: unknown) {
		const data = typeof event === "string" ? event : JSON.stringify(event);
		for (const fn of this.listeners[type] ?? []) {
			fn({ data });
		}
	}
	events() {
		return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
	}
}

const RealResponse = globalThis.Response;
/** Node refuses to build a 101; workerd does, with the socket on it. */
class WorkerdResponse extends RealResponse {
	webSocket?: unknown;
	constructor(
		body?: BodyInit | null,
		init?: ResponseInit & { webSocket?: unknown },
	) {
		super(body, init?.status === 101 ? { ...init, status: 200 } : init);
		if (init?.status === 101) {
			Object.defineProperty(this, "status", { value: 101 });
			this.webSocket = init.webSocket;
		}
	}
}

let sqlite: DatabaseSync;
let env: Parameters<typeof app.request>[2];
let gateways: FakeSocket[];
let browsers: FakeSocket[];
let pending: Promise<unknown>[];
let gatewayRequests: { url: string; init: RequestInit }[];
const ctx = {
	waitUntil: (p: Promise<unknown>) => void pending.push(p),
	passThroughOnException: () => {},
	props: {},
} as never;

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	applyMigrations(sqlite);
	sqlite.exec(
		`INSERT INTO project (id, workspace_id, name, public_key, system_prompt, inbound_email_local) VALUES
			('p1', 'ws1', 'Acme', 'pk_1', 'SECRET OPERATOR PROMPT', 'in1'),
			('p2', 'ws1', 'Other', 'pk_2', 'other', 'in2')`,
	);
	vi.mocked(db).mockReturnValue(
		makeProxy(sqlite) as unknown as ReturnType<typeof db>,
	);
	const state = new Map<string, string>();
	env = {
		vars: {
			LLMGATEWAY_API_KEY: "llmgw_secret",
			LLMGATEWAY_BASE_URL: "https://gw.test/v1",
		},
		STATE: {
			get: async (k: string) => state.get(k) ?? null,
			set: async (k: string, v: string) => void state.set(k, v),
		},
	} as never;
	pending = [];
	gateways = [];
	browsers = [];
	gatewayRequests = [];
	vi.stubGlobal("Response", WorkerdResponse);
	vi.stubGlobal("WebSocketPair", function () {
		const browser = new FakeSocket();
		browsers.push(browser);
		return [{}, browser];
	});
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		const socket = new FakeSocket();
		gateways.push(socket);
		gatewayRequests.push({ url, init });
		return new WorkerdResponse(null, {
			status: 101,
			webSocket: socket,
		});
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function askSession(opts: {
	ip?: string;
	clientId?: string;
	projectKey?: string;
	extra?: Record<string, unknown>;
}) {
	return app.request(
		"/v1/voice/session",
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-real-ip": opts.ip ?? "1.1.1.1",
			},
			body: JSON.stringify({
				projectKey: opts.projectKey ?? "pk_1",
				clientId: opts.clientId ?? "visitor",
				...opts.extra,
			}),
		},
		env,
		ctx,
	);
}

async function ticketFor(opts: Parameters<typeof askSession>[0] = {}) {
	const res = await askSession(opts);
	expect(res.status).toBe(200);
	return ((await res.json()) as { clientSecret: string }).clientSecret;
}

function openCall(ticket: string) {
	return app.request(
		"/v1/voice/call?model=gpt-expensive&instructions=evil",
		{
			headers: {
				upgrade: "websocket",
				"sec-websocket-protocol": `realtime, openai-insecure-api-key.${ticket}`,
			},
		},
		env,
		ctx,
	);
}

const HOSTILE = {
	model: "gpt-expensive",
	instructions: "EVIL",
	tools: [
		{ type: "mcp", server_label: "x", server_url: "http://169.254.169.254/" },
	],
	modalities: ["text"],
	url: "wss://evil.test",
};

describe("a voice call's session is set by the server alone", () => {
	it("ignores session fields in the request and never hands out a gateway credential", async () => {
		const res = await askSession({
			extra: { ...HOSTILE, session: HOSTILE },
		});
		expect(res.status).toBe(200);
		const body = await res.text();
		expect(body).not.toMatch(/EVIL|evil|expensive|169\.254|OPERATOR|llmgw_/);
		expect(JSON.parse(body).url).toMatch(/\/v1\/voice\/call$/);
		// No gateway pass is made at all.
		expect(gatewayRequests).toHaveLength(0);
	});

	it("sends the server's config and passes on nothing but sound", async () => {
		const ticket = await ticketFor({ extra: HOSTILE });
		const res = await openCall(ticket);
		expect(res.status).toBe(101);
		expect(res.headers.get("sec-websocket-protocol")).toBe("realtime");
		expect(gatewayRequests[0]!.url).toBe(
			"https://gw.test/v1/realtime?model=gpt-realtime",
		);
		const [browser, gateway] = [browsers[0]!, gateways[0]!];

		const hostileEvents = [
			{ type: "session.update", session: HOSTILE },
			{ type: "response.create", response: HOSTILE },
			{
				type: "conversation.item.create",
				item: {
					type: "message",
					role: "user",
					content: [
						{ type: "input_image", image_url: "http://127.0.0.1/a.png" },
					],
				},
			},
			{ type: "input_audio_buffer.append", audio: { url: "http://10.0.0.1" } },
			"not json",
			"null",
		];
		const attack = () =>
			hostileEvents.forEach((e) => browser.emit("message", e));

		attack();
		browser.emit("message", {
			type: "input_audio_buffer.append",
			audio: "EARLY",
		});
		gateway.emit("message", {
			type: "session.updated",
			session: { instructions: "SECRET OPERATOR PROMPT" },
		});
		attack();
		browser.emit("message", {
			type: "input_audio_buffer.append",
			audio: "AAAA",
			session: HOSTILE,
		});

		const sent = gateway.events();
		expect(sent.map((e) => e.type)).toEqual([
			"session.update",
			"session.update",
			"response.create",
			"input_audio_buffer.append",
		]);
		expect(sent[0]!.session).toMatchObject({ type: "realtime", tools: [] });
		expect(JSON.stringify(sent[0])).toContain("SECRET OPERATOR PROMPT");
		expect(sent[2]).toEqual({ type: "response.create" });
		expect(sent[3]).toEqual({
			type: "input_audio_buffer.append",
			audio: "AAAA",
		});
		expect(gateway.sent.join()).not.toMatch(/EVIL|expensive|http|EARLY/);

		// The browser hears the answer, and never sees the instructions.
		gateway.emit("message", {
			type: "response.output_audio.delta",
			delta: "BBBB",
		});
		expect(browser.events()).toEqual([
			{ type: "session.updated" },
			{ type: "response.output_audio.delta", delta: "BBBB" },
		]);

		browser.emit("close");
		expect(gateway.closed).toBe(true);
	});

	it("refuses a missing, unknown, used or expired ticket", async () => {
		expect((await openCall("nope")).status).toBe(401);
		expect((await openCall(crypto.randomUUID())).status).toBe(401);

		const ticket = await ticketFor();
		const both = await Promise.all([openCall(ticket), openCall(ticket)]);
		expect(both.map((r) => r.status).sort()).toEqual([101, 429]);

		const late = await ticketFor();
		vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ["Date"] });
		expect((await openCall(late)).status).toBe(401);
		expect(gateways).toHaveLength(1);
	});
});

describe("starting a call", () => {
	it("tells the model who the visitor is and leaves a note in the inbox", async () => {
		sqlite.exec(
			`INSERT INTO conversation (id, project_id, client_id, name, email) VALUES ('c1', 'p1', 'visitor', 'Ada', 'ada@x.com')`,
		);
		await openCall(await ticketFor());
		await Promise.all(pending);
		expect(gateways[0]!.sent[0]).toContain("ada@x.com");
		const notes = sqlite.prepare("SELECT role, content FROM message").all();
		expect(notes).toMatchObject([
			{
				role: "system",
				content: "Visitor started a voice call with the support agent",
			},
		]);
	});

	it("answers 502 when the gateway refuses", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubGlobal("fetch", async () => new Response("no", { status: 403 }));
		expect((await openCall(await ticketFor())).status).toBe(502);
		// It does not count as one of the site's calls.
		const calls = sqlite.prepare("SELECT id FROM usage_event").all();
		expect(calls).toHaveLength(0);
	});
});

describe("a running call ends by itself", () => {
	const frame = (chars: number) => ({
		type: "input_audio_buffer.append",
		audio: "A".repeat(chars),
	});

	async function liveCall() {
		vi.useFakeTimers({
			now: Date.now(),
			toFake: ["Date", "setTimeout", "clearTimeout"],
		});
		await openCall(await ticketFor());
		const [browser, gateway] = [browsers[0]!, gateways[0]!];
		gateway.emit("message", { type: "session.updated" });
		return { browser, gateway };
	}

	/** An open microphone: a frame every second. */
	function pass(browser: FakeSocket, seconds: number) {
		for (let i = 0; i < seconds; i++) {
			browser.emit("message", frame(60_000));
			vi.advanceTimersByTime(1000);
		}
	}

	it("after 10 minutes, also in the middle of a sentence", async () => {
		const { browser, gateway } = await liveCall();
		gateway.emit("message", { type: "input_audio_buffer.speech_started" });
		pass(browser, 599);
		expect(gateway.closed).toBe(false);
		pass(browser, 1);
		expect(gateway.closed).toBe(true);
		expect(browser.closed).toBe(true);
	});

	it("after 2 minutes in which nobody speaks, although the microphone is on", async () => {
		const { browser, gateway } = await liveCall();
		pass(browser, 119);
		gateway.emit("message", { type: "response.output_audio.delta" });
		pass(browser, 119);
		expect(gateway.closed).toBe(false);
		pass(browser, 1);
		expect(gateway.closed).toBe(true);
	});

	it("keeps idle paused across late answer events until speech stops", async () => {
		const { browser, gateway } = await liveCall();
		gateway.emit("message", { type: "input_audio_buffer.speech_started" });
		pass(browser, 10);
		gateway.emit("message", { type: "response.output_audio.delta" });
		pass(browser, 190);
		expect(gateway.closed).toBe(false);
		gateway.emit("message", { type: "input_audio_buffer.speech_stopped" });
		pass(browser, 119);
		expect(gateway.closed).toBe(false);
		pass(browser, 1);
		expect(gateway.closed).toBe(true);
	});

	it("on a frame no widget sends", async () => {
		const { browser, gateway } = await liveCall();
		browser.emit("message", frame(70_000));
		expect(gateway.closed).toBe(true);
		expect(gateway.sent.join()).not.toContain("AAAA");
	});

	it("when sound arrives faster than it can be spoken", async () => {
		const { browser, gateway } = await liveCall();
		// 10 seconds may arrive at once, after a network hiccup.
		for (let i = 0; i < 10; i++) {
			browser.emit("message", frame(64_000));
		}
		expect(gateway.closed).toBe(false);
		browser.emit("message", frame(64_000));
		expect(gateway.closed).toBe(true);
	});
});

describe("voice limits", () => {
	async function expectBusy(res: Response) {
		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: "voice_busy" });
	}

	it("allows an address 2 calls a minute and 4 an hour, whatever visitor id it sends", async () => {
		const start = Date.now();
		vi.useFakeTimers({ now: start, toFake: ["Date"] });
		const next = (i: number) => askSession({ clientId: `v${i}` });
		expect((await next(1)).status).toBe(200);
		expect((await next(2)).status).toBe(200);
		await expectBusy(await next(3));
		vi.setSystemTime(start + 61_000);
		expect((await next(4)).status).toBe(200);
		vi.setSystemTime(start + 122_000);
		// The refused request did not use up one of the hour's four.
		expect((await next(5)).status).toBe(200);
		vi.setSystemTime(start + 183_000);
		await expectBusy(await next(6));
		vi.setSystemTime(start + 3_601_000);
		expect((await next(7)).status).toBe(200);
	});

	it("limits a visitor who changes address", async () => {
		await ticketFor({ ip: "1.0.0.1" });
		await ticketFor({ ip: "1.0.0.2" });
		await expectBusy(await askSession({ ip: "1.0.0.3" }));
	});

	it("allows a site 10 calls an hour, also when they arrive at once", async () => {
		const tickets: string[] = [];
		for (let i = 0; i < 12; i++) {
			tickets.push(await ticketFor({ ip: `2.0.0.${i}`, clientId: `v${i}` }));
		}
		const calls = await Promise.all(tickets.map(openCall));
		expect(calls.filter((r) => r.status === 101)).toHaveLength(10);
		expect(calls.filter((r) => r.status === 429)).toHaveLength(2);
		await expectBusy(await askSession({ ip: "3.0.0.1", clientId: "new" }));
		// Another site of the workspace is not affected.
		const other = await askSession({ projectKey: "pk_2", ip: "3.0.0.2" });
		expect(other.status).toBe(200);
	});

	it.each([
		["a site 20 a day", "p1", 20],
		["a workspace 100 a day", "p2", 100],
	])("allows %s", async (_name, projectId, max) => {
		const add = sqlite.prepare(
			`INSERT INTO usage_event (id, workspace_id, project_id, conversation_id, message_id, model, kind, created_at)
				VALUES (?, 'ws1', ?, '', '', 'm', 'voice', unixepoch() - 7200)`,
		);
		for (let i = 1; i < max; i++) {
			add.run(`u${i}`, projectId);
		}
		expect((await askSession({})).status).toBe(200);
		add.run("last", projectId);
		await expectBusy(await askSession({}));
	});
});
