import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "@/lib/db";
import { publicLookupRateLimit, rateLimit } from "@/lib/kv";
import { insertMessage } from "@/lib/messages";
import { resolveAccess } from "@/lib/plan";
import { captureEvent } from "@/lib/posthog";

import { INTERNAL_ENTITLEMENTS, planEntitlements } from "@llmchat/shared";

import { reserveOnce } from "@/lib/kv";

import {
	assembleVoiceInstructions,
	boundVoiceInstructions,
	estimateRealtimeTokens,
	formatTranscriptMessage,
	TRANSCRIPT_HEADER,
	voice,
	VOICE_CALL_STYLE_PROMPT,
	VOICE_TOKEN_CEILING,
} from "./voice";

vi.mock("@/lib/db", () => ({ db: vi.fn() }));
vi.mock("@/lib/kv", () => ({
	rateLimit: vi.fn(async () => ({ ok: true })),
	publicLookupRateLimit: vi.fn(async () => ({ ok: true })),
	reserveOnce: vi.fn(async () => true),
}));
vi.mock("@/lib/plan", () => ({ resolveAccess: vi.fn() }));
vi.mock("@/lib/posthog", () => ({ captureEvent: vi.fn(async () => {}) }));
vi.mock("@/lib/messages", () => ({
	insertMessage: vi.fn(async () => ({ messageCount: 1 })),
}));
vi.mock("@/lib/request", () => ({ clientIp: () => "1.2.3.4" }));

const ENV = {
	vars: {
		LLMGATEWAY_API_KEY: "llmgw_test",
		LLMGATEWAY_BASE_URL: "https://api.llmgateway.io/v1",
	},
	DB: {},
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any;

const project = {
	id: "p1",
	workspaceId: "ws_1",
	systemPrompt: "be nice",
	activeSystemPromptId: null,
	knowledgeText: "",
};

function mockDb({
	hasProject = true,
	conv = null as Record<string, unknown> | null,
	sources = [] as Record<string, unknown>[],
	projectOverrides = {} as Record<string, unknown>,
} = {}) {
	const inserted: unknown[] = [];
	vi.mocked(db).mockReturnValue({
		query: {
			project: {
				findFirst: async () =>
					hasProject ? { ...project, ...projectOverrides } : undefined,
			},
			systemPrompt: { findFirst: async () => undefined },
			source: { findMany: async () => sources },
			conversation: { findFirst: async () => conv ?? undefined },
		},
		insert: () => ({
			values: (v: unknown) => {
				inserted.push(v);
				// Awaitable directly (the usage-event insert) AND .returning()-capable
				// (findOrCreateConversation's conversation insert).
				const rows = [{ id: "conv_new", ...(v as Record<string, unknown>) }];
				return Object.assign(Promise.resolve(rows), {
					returning: async () => rows,
				});
			},
		}),
	} as unknown as ReturnType<typeof db>);
	return inserted;
}

function setPlan(plan: string, exempt = false) {
	vi.mocked(resolveAccess).mockResolvedValue({
		exempt,
		plan,
		entitlements: exempt ? INTERNAL_ENTITLEMENTS : planEntitlements(plan),
		stripeCustomerId: null,
	});
}

/** Gateway mint endpoint stub — the flat { value, expires_at } shape. */
function mockMint(
	body: unknown = { value: "ek_test_123", expires_at: 1_900_000_000 },
	status = 200,
) {
	const fetchMock = vi.fn(
		async () => new Response(JSON.stringify(body), { status }),
	);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function makeCtx() {
	const pending: Promise<unknown>[] = [];
	return {
		ctx: {
			waitUntil: (p: Promise<unknown>) => pending.push(Promise.resolve(p)),
			passThroughOnException: () => {},
			props: {},
		},
		settle: () => Promise.allSettled(pending),
	};
}

type CtxArg = Parameters<typeof voice.request>[3];

function send(ctx: ReturnType<typeof makeCtx>["ctx"]) {
	return voice.request(
		"/voice/session",
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ projectKey: "pk_live", clientId: "client_1" }),
		},
		ENV,
		ctx as unknown as CtxArg,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	// clearAllMocks keeps implementations, so undo a test's refusals here.
	vi.mocked(rateLimit).mockResolvedValue({ ok: true, remaining: 1 });
	vi.mocked(publicLookupRateLimit).mockResolvedValue({
		ok: true,
		remaining: 1,
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("POST /voice/session — Scale-only realtime voice", () => {
	it("402s every plan below Scale — the premium gate", async () => {
		mockMint();
		for (const plan of ["none", "starter", "growth", "free"]) {
			mockDb();
			setPlan(plan);
			const { ctx } = makeCtx();
			const res = await send(ctx);
			expect(res.status, `plan ${plan}`).toBe(402);
			expect(await res.json()).toEqual({ error: "voice_not_available" });
		}
		// The gate fires BEFORE any gateway call — no secret is ever minted.
		expect(vi.mocked(fetch)).not.toHaveBeenCalled();
	});

	it("429s when a voice rate bucket is exhausted (fail-closed budgets)", async () => {
		mockMint();
		mockDb();
		setPlan("scale");
		vi.mocked(rateLimit).mockResolvedValue({ ok: false, remaining: 0 });
		const { ctx } = makeCtx();
		const res = await send(ctx);
		expect(res.status).toBe(429);
		expect(vi.mocked(fetch)).not.toHaveBeenCalled();
	});

	it("404s an unknown project key after the per-IP gate", async () => {
		mockMint();
		mockDb({ hasProject: false });
		setPlan("scale");
		const { ctx } = makeCtx();
		const res = await send(ctx);
		expect(res.status).toBe(404);
	});

	it("429s when the per-IP lookup gate trips", async () => {
		mockMint();
		mockDb();
		setPlan("scale");
		vi.mocked(publicLookupRateLimit).mockResolvedValue({
			ok: false,
			remaining: 0,
		});
		const { ctx } = makeCtx();
		const res = await send(ctx);
		expect(res.status).toBe(429);
	});
});

describe("voice instruction budget — the realtime 16,384-token cap (item 0)", () => {
	function instructionsFor(opts: {
		systemPrompt?: string;
		knowledgeText?: string;
		sources?: Parameters<typeof assembleVoiceInstructions>[2];
	}) {
		return assembleVoiceInstructions(
			opts.systemPrompt ?? "be nice",
			opts.knowledgeText ?? "",
			opts.sources ?? [],
			undefined,
		).instructions;
	}

	it("keeps 80k of source content under the token ceiling via the voice even-split", () => {
		// The text path's worst case: 8 sources × 10k chars = 80k, which the old
		// assembly shipped whole (~20k tokens — upstream rejects >16,384 and the
		// call ran ungrounded). The voice budget must split floor(16000/8) =
		// 2000 chars per source.
		const sources = Array.from({ length: 8 }, (_, i) => ({
			title: `Doc ${i}`,
			url: `https://acme.test/${i}`,
			content: `S${i}-${"x".repeat(9_980)}-TAIL${i}`,
			active: true,
		}));
		const instructions = instructionsFor({ sources });
		expect(estimateRealtimeTokens(instructions)).toBeLessThanOrEqual(
			VOICE_TOKEN_CEILING,
		);
		// Every source keeps its head (even split — no source crowds out another)…
		expect(instructions).toContain("S0-");
		expect(instructions).toContain("S7-");
		// …and none ships past its floor(16000/8)=2000-char share.
		for (let i = 0; i < 8; i++) {
			expect(instructions).not.toContain(`TAIL${i}`);
		}
		// The spoken-delivery addendum always survives.
		expect(instructions).toContain("# Voice call");
	});

	it("hard-slices knowledgeText for voice (uncapped on the text path)", () => {
		const instructions = instructionsFor({
			knowledgeText: `${"k".repeat(8_000)}KNOWLEDGE-OVERFLOW`,
		});
		expect(instructions).not.toContain("KNOWLEDGE-OVERFLOW");
		expect(estimateRealtimeTokens(instructions)).toBeLessThanOrEqual(
			VOICE_TOKEN_CEILING,
		);
	});

	it("backstop: truncates over-ceiling instructions", () => {
		// A giant operator prompt has no layer-1 budget of its own; the token
		// backstop keeps it under what the session would reject.
		const instructions = instructionsFor({ systemPrompt: "y".repeat(60_000) });
		expect(estimateRealtimeTokens(instructions)).toBeLessThanOrEqual(
			VOICE_TOKEN_CEILING,
		);
		// Deterministic truncation preserves the spoken-delivery addendum whole.
		expect(instructions.endsWith(VOICE_CALL_STYLE_PROMPT)).toBe(true);
	});
});

describe("estimateRealtimeTokens / boundVoiceInstructions (pure)", () => {
	it("estimates ASCII at 3 chars/token (dense-ASCII bias) and non-ASCII at a full token each", () => {
		expect(estimateRealtimeTokens("")).toBe(0);
		expect(estimateRealtimeTokens("abc")).toBe(1);
		expect(estimateRealtimeTokens("abcd")).toBe(2);
		expect(estimateRealtimeTokens("abcdef")).toBe(2);
		expect(estimateRealtimeTokens("支支支")).toBe(3);
		expect(estimateRealtimeTokens("ab支")).toBe(2);
	});

	it("passes under-ceiling instructions through untouched", () => {
		const r = boundVoiceInstructions("base prompt", "# Voice call");
		expect(r).toEqual({
			instructions: "base prompt\n\n# Voice call",
			truncated: false,
			estimatedTokens: estimateRealtimeTokens("base prompt\n\n# Voice call"),
		});
	});

	it("truncates deterministically to the ceiling, keeping the addendum whole", () => {
		const base = "z".repeat(60_000); // est 15k tokens — over the 12,288 ceiling
		const addendum = "# Voice call\nSpeak naturally.";
		const a = boundVoiceInstructions(base, addendum);
		const b = boundVoiceInstructions(base, addendum);
		expect(a).toEqual(b); // same input, same output — deterministic
		expect(a.truncated).toBe(true);
		expect(a.estimatedTokens).toBeLessThanOrEqual(VOICE_TOKEN_CEILING);
		// The walk fills the budget rather than wildly undershooting it…
		expect(a.estimatedTokens).toBeGreaterThanOrEqual(VOICE_TOKEN_CEILING - 2);
		// …and the addendum survives whole at the tail.
		expect(a.instructions.endsWith(`\n\n${addendum}`)).toBe(true);
	});

	it("handles token-dense (non-ASCII) bases with the same guarantee", () => {
		const a = boundVoiceInstructions("支".repeat(20_000), "# Voice call");
		expect(a.truncated).toBe(true);
		expect(a.estimatedTokens).toBeLessThanOrEqual(VOICE_TOKEN_CEILING);
		expect(a.instructions.endsWith("# Voice call")).toBe(true);
	});

	it("never cuts between the halves of a surrogate pair", () => {
		// An all-emoji base makes every code unit cost 1 est token; with an
		// odd remaining budget the walk lands exactly mid-pair, so without the
		// guard the kept prefix ends in a lone high surrogate — ill-formed
		// Unicode that strict upstream JSON parsers reject wholesale.
		const addendum = "# Voice call";
		const a = boundVoiceInstructions("😀".repeat(10_000), addendum);
		expect(a.truncated).toBe(true);
		const cut = a.instructions.slice(0, -(addendum.length + 2));
		const last = cut.charCodeAt(cut.length - 1);
		expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
		expect(a.estimatedTokens).toBeLessThanOrEqual(VOICE_TOKEN_CEILING);
	});
});

describe("formatTranscriptMessage (pure)", () => {
	it("renders Visitor/Agent lines under the transcript header", () => {
		const out = formatTranscriptMessage([
			{ role: "user", content: "How much does it cost?" },
			{ role: "assistant", content: "Starts at $29 a month." },
		]);
		expect(out).toBe(
			`${TRANSCRIPT_HEADER}\n\nVisitor: How much does it cost?\n\nAgent: Starts at $29 a month.`,
		);
	});

	it("drops whitespace-only entries; all-empty input renders nothing", () => {
		expect(
			formatTranscriptMessage([
				{ role: "user", content: "  " },
				{ role: "assistant", content: "\n" },
			]),
		).toBe("");
		const out = formatTranscriptMessage([
			{ role: "user", content: "  hi  " },
			{ role: "assistant", content: " " },
		]);
		expect(out).toBe(`${TRANSCRIPT_HEADER}\n\nVisitor: hi`);
	});

	it("over budget: drops the OLDEST turns behind an explicit omission note", () => {
		const entries = Array.from({ length: 20 }, (_, i) => ({
			role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
			content: `${i}:${"x".repeat(1_000)}`,
		}));
		const out = formatTranscriptMessage(entries);
		expect(out.length).toBeLessThanOrEqual(16_000);
		expect(out).toContain("earlier part of the call omitted");
		// The tail (the resolution) survives; the head is what's gone.
		expect(out).toContain(": 19:");
		expect(out).not.toContain(": 0:");
	});

	it("hard-cuts a single runaway line that alone exceeds the budget", () => {
		const out = formatTranscriptMessage([
			{ role: "assistant", content: "y".repeat(40_000) },
		]);
		expect(out.length).toBe(16_000);
		expect(out.startsWith(TRANSCRIPT_HEADER)).toBe(true);
	});
});

describe("POST /voice/transcript — persists the call into the conversation", () => {
	function sendTranscript(
		ctx: ReturnType<typeof makeCtx>["ctx"],
		overrides: Record<string, unknown> = {},
	) {
		return voice.request(
			"/voice/transcript",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					projectKey: "pk_live",
					clientId: "client_1",
					callId: "call_1",
					entries: [
						{ role: "user", content: "Do you ship to Canada?" },
						{ role: "assistant", content: "We do — takes 3 to 5 days." },
					],
					...overrides,
				}),
			},
			ENV,
			ctx as unknown as CtxArg,
		);
	}

	it("appends one system transcript row to the existing conversation", async () => {
		const inserted = mockDb({ conv: { id: "c1" } });
		setPlan("scale");
		const { ctx, settle } = makeCtx();
		const res = await sendTranscript(ctx);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, stored: true });
		expect(insertMessage).toHaveBeenCalledTimes(1);
		expect(insertMessage).toHaveBeenCalledWith(
			ENV,
			expect.objectContaining({
				conversationId: "c1",
				role: "system",
				content: `${TRANSCRIPT_HEADER}\n\nVisitor: Do you ship to Canada?\n\nAgent: We do — takes 3 to 5 days.`,
			}),
		);
		// An existing conversation is reused, never re-inserted.
		expect(inserted).toHaveLength(0);
		await settle();
		expect(captureEvent).toHaveBeenCalledWith(
			ENV,
			expect.objectContaining({
				event: "voice_call_transcribed",
				properties: expect.objectContaining({ entry_count: 2 }),
			}),
		);
	});

	it("creates the conversation when the visitor called before ever typing", async () => {
		const inserted = mockDb({ conv: null });
		setPlan("scale");
		const { ctx } = makeCtx();
		const res = await sendTranscript(ctx);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, stored: true });
		expect(inserted).toHaveLength(1);
		expect(inserted[0]).toMatchObject({
			projectId: "p1",
			clientId: "client_1",
			messageCount: 0,
		});
		expect(insertMessage).toHaveBeenCalledWith(
			ENV,
			expect.objectContaining({ conversationId: "conv_new", role: "system" }),
		);
	});

	it("402s below Scale — a transcript for a call that could never have happened", async () => {
		mockDb({ conv: { id: "c1" } });
		setPlan("growth");
		const { ctx } = makeCtx();
		const res = await sendTranscript(ctx);
		expect(res.status).toBe(402);
		expect(insertMessage).not.toHaveBeenCalled();
	});

	it("404s an unknown project key", async () => {
		mockDb({ hasProject: false });
		setPlan("scale");
		const { ctx } = makeCtx();
		const res = await sendTranscript(ctx);
		expect(res.status).toBe(404);
	});

	it("exactly-once per callId: a raced duplicate stores nothing", async () => {
		mockDb({ conv: { id: "c1" } });
		setPlan("scale");
		vi.mocked(reserveOnce).mockResolvedValueOnce(false);
		const { ctx } = makeCtx();
		const res = await sendTranscript(ctx);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, stored: false });
		expect(insertMessage).not.toHaveBeenCalled();
	});

	it("whitespace-only transcripts store nothing (and burn no dedupe slot)", async () => {
		mockDb({ conv: { id: "c1" } });
		setPlan("scale");
		const { ctx } = makeCtx();
		const res = await sendTranscript(ctx, {
			entries: [{ role: "assistant", content: "   " }],
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, stored: false });
		expect(insertMessage).not.toHaveBeenCalled();
		expect(reserveOnce).not.toHaveBeenCalled();
	});

	it("429s when the per-project transcript bucket is exhausted", async () => {
		mockDb({ conv: { id: "c1" } });
		setPlan("scale");
		vi.mocked(rateLimit).mockResolvedValue({ ok: false, remaining: 0 });
		const { ctx } = makeCtx();
		const res = await sendTranscript(ctx);
		expect(res.status).toBe(429);
		expect(insertMessage).not.toHaveBeenCalled();
	});

	it("rejects oversized bodies at the schema (201 entries)", async () => {
		mockDb({ conv: { id: "c1" } });
		setPlan("scale");
		const { ctx } = makeCtx();
		const res = await sendTranscript(ctx, {
			entries: Array.from({ length: 201 }, () => ({
				role: "user",
				content: "x",
			})),
		});
		expect(res.status).toBe(400);
	});
});
