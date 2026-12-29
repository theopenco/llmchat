import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import { z } from "zod";

import { findOrCreateConversation } from "@/lib/conversations";
import { db } from "@/lib/db";
import { publicLookupRateLimit, rateLimit, reserveOnce } from "@/lib/kv";
import { DEFAULT_GATEWAY_BASE } from "@/lib/llm";
import { insertMessage } from "@/lib/messages";
import { resolveAccess } from "@/lib/plan";
import { captureEvent } from "@/lib/posthog";
import { clientIp } from "@/lib/request";
import {
	assembleVoiceInstructions,
	loadVoiceGrounding,
	VOICE_TOKEN_CEILING,
} from "@/lib/voice-instructions";
import {
	connectRealtime,
	REALTIME_MODEL,
	relayVoiceCall,
	type ServerSocket,
} from "@/lib/voice-relay";

import { eq, sql, usageEvent } from "@llmchat/db";
import { ANALYTICS_EVENTS } from "@llmchat/shared";

import type { AppContext } from "@/env";

/**
 * Live AI voice calls (Scale-only premium) over LLM Gateway's realtime models.
 *
 * POST /voice/session checks plan and limits and answers with a ticket that
 * opens one call within a minute. GET /voice/call takes the ticket and relays
 * the call (lib/voice-relay.ts). The browser never gets a gateway credential:
 * with one, it would set the session's instructions, tools and image URLs
 * itself, on the operator's key.
 */

const TICKET_SECONDS = 60;

// A call costs realtime-audio money on the shared operator key (the relay ends
// one after 10 minutes), so the limits are far tighter than
// chat's and fail closed. A visitor redials once or twice at most. The visitor
// id is chosen by the browser and the address can be rotated, so what really
// bounds the spend are the site and workspace limits below.
const VISITOR_LIMITS = [
	{ name: "minute", max: 2, seconds: 60 },
	{ name: "hour", max: 4, seconds: 60 * 60 },
];
const SITE_HOURLY_MAX = 10;
const SITE_DAILY_MAX = 20;
const WORKSPACE_DAILY_MAX = 100;

const VOICE_BUSY = { error: "voice_busy" };

const ticketKey = (ticket: string) => `voice-ticket:${ticket}`;

const ticketSchema = z.object({
	projectId: z.string(),
	clientId: z.string(),
	expiresAt: z.number(),
});

/** SQL condition: this site and its workspace have calls left. Started calls
 * are the kind='voice' usage rows. */
function hasCallsLeft(project: { id: string; workspaceId: string }) {
	const calls = (seconds: number) =>
		sql`SELECT count(*) FROM usage_event WHERE workspace_id = ${project.workspaceId} AND kind = 'voice' AND created_at > unixepoch() - ${seconds}`;
	return sql`(${calls(3600)} AND project_id = ${project.id}) < ${SITE_HOURLY_MAX}
		AND (${calls(86400)} AND project_id = ${project.id}) < ${SITE_DAILY_MAX}
		AND (${calls(86400)}) < ${WORKSPACE_DAILY_MAX}`;
}

/** Record the call, or refuse it. One statement, so neither a ticket used twice
 * (its id is the row's primary key) nor a burst of calls gets past the limits. */
async function claimCall(
	env: AppContext["Bindings"],
	ticket: string,
	project: { id: string; workspaceId: string },
	conversationId: string,
): Promise<boolean> {
	const rows = await db(env).all(
		sql`INSERT INTO usage_event (id, workspace_id, project_id, conversation_id, message_id, model, kind)
			SELECT ${ticket}, ${project.workspaceId}, ${project.id}, ${conversationId}, '', ${REALTIME_MODEL}, 'voice'
			WHERE ${hasCallsLeft(project)}
			ON CONFLICT DO NOTHING RETURNING id`,
	);
	return rows.length > 0;
}

// Voice instruction assembly lives in lib/voice-instructions.ts — ONE
// implementation shared with the dashboard's budget hint (#182), re-exported
// here so this route stays the public home of the voice API surface (and the
// existing tests' imports keep working).
export {
	assembleVoiceInstructions,
	boundVoiceInstructions,
	estimateRealtimeTokens,
	VOICE_CALL_STYLE_PROMPT,
	VOICE_TOKEN_CEILING,
} from "@/lib/voice-instructions";

const sessionBody = z.object({
	projectKey: z.string().max(128),
	clientId: z.string().max(128),
});

// --- Call transcript ----------------------------------------------------------
//
// The relay passes the call on without keeping it, so the CLIENT reports what
// was said: the widget assembles the transcript from the realtime API's
// transcript events and posts it here when the call ends. That makes the content client-reported by construction — the same trust
// level as every chat message and the /v1/escalate messages array — so it is
// persisted as a clearly-labeled `system` transcript row, never as authored
// visitor/agent messages.

const transcriptEntry = z.object({
	role: z.enum(["user", "assistant"]),
	content: z.string().max(4_000),
});
const transcriptBody = z.object({
	projectKey: z.string().max(128),
	clientId: z.string().max(128),
	/** Client-minted id for THIS call — the exactly-once key for the teardown
	 * paths that can race (unmount fetch vs pagehide keepalive). */
	callId: z.string().min(1).max(64),
	entries: z.array(transcriptEntry).min(1).max(200),
});

export const TRANSCRIPT_HEADER = "Voice call transcript";
const TRANSCRIPT_OMISSION_NOTE = "… (earlier part of the call omitted)";
// Bounds the system row a hostile client can write (the schema alone allows
// 200 × 4k). Truncation drops the OLDEST turns — the end of a support call
// (the resolution) is the part the operator needs.
const TRANSCRIPT_MAX_CHARS = 16_000;

/** Render transcript entries into the single system message persisted on the
 * conversation. Empty entries drop out; over budget, oldest turns are omitted
 * behind an explicit marker. Pure; exported for tests. */
export function formatTranscriptMessage(
	entries: { role: "user" | "assistant"; content: string }[],
): string {
	let lines = entries
		.map((e) => ({ role: e.role, content: e.content.trim() }))
		.filter((e) => e.content)
		.map((e) => `${e.role === "user" ? "Visitor" : "Agent"}: ${e.content}`);
	if (lines.length === 0) {
		return "";
	}
	let omitted = false;
	const assemble = () =>
		`${TRANSCRIPT_HEADER}\n\n${omitted ? `${TRANSCRIPT_OMISSION_NOTE}\n\n` : ""}${lines.join("\n\n")}`;
	while (lines.length > 1 && assemble().length > TRANSCRIPT_MAX_CHARS) {
		lines = lines.slice(1);
		omitted = true;
	}
	// A single line can still blow the budget on its own — hard-cut it.
	const out = assemble();
	return out.length > TRANSCRIPT_MAX_CHARS
		? out.slice(0, TRANSCRIPT_MAX_CHARS)
		: out;
}

export const voice = new Hono<AppContext>()
	.post("/voice/session", zValidator("json", sessionBody), async (c) => {
		const { projectKey, clientId } = c.req.valid("json");

		// Per-IP gate BEFORE the project lookup — bounds invalid-key DB floods
		// (same shape as every other public /v1 endpoint).
		const ip = clientIp(c);
		const gate = await publicLookupRateLimit(c.env, ip);
		if (!gate.ok) {
			return c.json({ error: "rate limit exceeded" }, 429);
		}

		const project = await db(c.env).query.project.findFirst({
			where: (pt, { eq: e }) => e(pt.publicKey, projectKey),
		});
		if (!project) {
			return c.json({ error: "invalid project key" }, 404);
		}

		// Entitlement gate: voice is Scale-only (internal workspaces carry
		// voiceCalls too via INTERNAL_ENTITLEMENTS). 402 matches the paywall
		// convention — and the widget never shows the call button unless
		// /v1/config said voiceEnabled, so hitting this means a forged request.
		const { entitlements } = await resolveAccess(c.env, project.workspaceId);
		if (!entitlements.voiceCalls) {
			return c.json({ error: "voice_not_available" }, 402);
		}

		for (const { name, max, seconds } of VISITOR_LIMITS) {
			for (const who of [`ip:${ip}`, `visitor:${clientId}`]) {
				const { ok } = await rateLimit(
					c.env,
					`voice:${project.id}:${name}:${who}`,
					max,
					seconds,
					{ failClosed: true },
				);
				if (!ok) {
					return c.json(VOICE_BUSY, 429);
				}
			}
		}
		// Answered here so the widget can say why. The call itself checks again.
		const room = await db(c.env).all(
			sql`SELECT 1 WHERE ${hasCallsLeft(project)}`,
		);
		if (room.length === 0) {
			return c.json(VOICE_BUSY, 429);
		}

		const ticket = crypto.randomUUID();
		const expiresAt = Math.floor(Date.now() / 1000) + TICKET_SECONDS;
		await c.env.STATE.set(
			ticketKey(ticket),
			JSON.stringify({ projectId: project.id, clientId, expiresAt }),
		);

		const url = new URL("/v1/voice/call", c.req.url);
		// Behind Ploy's proxy the request arrives as http.
		url.protocol = isLocalHost(url.hostname) ? "ws:" : "wss:";
		return c.json({
			url: url.toString(),
			clientSecret: ticket,
			expiresAt,
			// Widgets cached from before the relay refuse to call without
			// instructions. What they send as instructions is ignored.
			instructions: "Set by the server.",
		});
	})
	.post("/voice/transcript", zValidator("json", transcriptBody), async (c) => {
		const { projectKey, clientId, callId, entries } = c.req.valid("json");

		// Per-IP gate BEFORE the project lookup — same shape as every other
		// public /v1 endpoint.
		const ip = clientIp(c);
		const gate = await publicLookupRateLimit(c.env, ip);
		if (!gate.ok) {
			return c.json({ error: "rate limit exceeded" }, 429);
		}

		const project = await db(c.env).query.project.findFirst({
			where: (pt, { eq: e }) => e(pt.publicKey, projectKey),
		});
		if (!project) {
			return c.json({ error: "invalid project key" }, 404);
		}

		// Same entitlement gate as the call: a workspace without voice can't have
		// had a call, so a transcript for one is a forged request.
		const { entitlements } = await resolveAccess(c.env, project.workspaceId);
		if (!entitlements.voiceCalls) {
			return c.json({ error: "voice_not_available" }, 402);
		}

		// One transcript per call, so the calls' hourly limit fits here too.
		// Fail-OPEN, unlike the call: this is a bounded DB write, not gateway
		// spend, and a STATE outage should not silently discard call records.
		const rl = await rateLimit(
			c.env,
			`voice-transcript:${project.id}:${ip}`,
			4,
			60 * 60,
		);
		if (!rl.ok) {
			return c.json({ error: "rate limit exceeded" }, 429);
		}

		const content = formatTranscriptMessage(entries);
		if (!content) {
			// Whitespace-only entries — nothing worth a row.
			return c.json({ ok: true, stored: false });
		}

		// Exactly-once per call: the widget's two teardown paths (unmount fetch
		// and pagehide keepalive) can race, and a duplicate system row would read
		// as two calls in the inbox. reserveOnce FAILS CLOSED on a STATE outage —
		// there, dropping a transcript beats risking duplicates, and the call
		// itself is still on record via its start note.
		const fresh = await reserveOnce(
			c.env,
			`voice-transcript:${project.id}:${clientId}:${callId}`,
		);
		if (!fresh) {
			return c.json({ ok: true, stored: false });
		}

		// A visitor can call without ever typing — create the conversation so
		// the call still lands in the inbox. Identity (name/email) only ever
		// comes from the stored conversation row, never from this request.
		const { conversation: conv } = await findOrCreateConversation(
			c.env,
			project.id,
			clientId,
			{ ip, userAgent: c.req.header("user-agent") ?? "" },
		);

		await insertMessage(c.env, {
			conversationId: conv.id,
			role: "system",
			content,
		});

		c.executionCtx.waitUntil(
			captureEvent(c.env, {
				event: ANALYTICS_EVENTS.voiceCallTranscribed,
				distinctId: clientId,
				// CONTENT-FREE by contract: counts only, never transcript text.
				properties: {
					project_id: project.id,
					workspace_id: project.workspaceId,
					entry_count: entries.length,
				},
			}),
		);

		return c.json({ ok: true, stored: true });
	});

const isLocalHost = (host: string) =>
	host === "localhost" || host === "127.0.0.1";

/**
 * GET /v1/voice/call: the WebSocket of one call. Mounted in index.ts ahead of
 * the CORS middleware, which would rebuild the 101 response. The ticket comes
 * as a subprotocol because a browser can't set headers on a WebSocket.
 */
export async function voiceCall(c: Context<AppContext>): Promise<Response> {
	if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
		return c.json({ error: "websocket required" }, 426);
	}
	const gate = await publicLookupRateLimit(c.env, clientIp(c));
	if (!gate.ok) {
		return c.json({ error: "rate limit exceeded" }, 429);
	}

	const ticket = c.req
		.header("sec-websocket-protocol")
		?.match(/openai-insecure-api-key\.([0-9a-f-]{36})(?:,|\s|$)/)?.[1];
	const stored = ticket ? await c.env.STATE.get(ticketKey(ticket)) : null;
	const parsed = ticketSchema.safeParse(stored ? JSON.parse(stored) : null);
	if (!ticket || !parsed.success || parsed.data.expiresAt < Date.now() / 1000) {
		return c.json({ error: "invalid or expired ticket" }, 401);
	}
	const { projectId, clientId } = parsed.data;

	const project = await db(c.env).query.project.findFirst({
		where: (pt, { eq: e }) => e(pt.id, projectId),
	});
	if (!project) {
		return c.json({ error: "invalid or expired ticket" }, 401);
	}

	// The instructions are assembled like a chat turn: active prompt variant,
	// knowledge base, active sources, and the STORED conversation identity. The
	// conversation is optional: a visitor may call before ever typing. Shared
	// with the dashboard's budget hint (lib/voice-instructions.ts).
	const grounding = await loadVoiceGrounding(db(c.env), project);
	const conv = await db(c.env).query.conversation.findFirst({
		where: (ct, { and: a, eq: e }) =>
			a(e(ct.projectId, project.id), e(ct.clientId, clientId)),
	});
	const bounded = assembleVoiceInstructions(
		grounding.promptContent,
		project.knowledgeText,
		grounding.sources,
		conv ? { name: conv.name, email: conv.email } : undefined,
	);
	if (bounded.truncated) {
		// Sizes only, never prompt text.
		console.warn(
			`voice: instructions over token ceiling (est ${bounded.fullEstimatedTokens} > ${VOICE_TOKEN_CEILING}); truncated to est ${bounded.estimatedTokens}`,
		);
	}

	if (!(await claimCall(c.env, ticket, project, conv?.id ?? ""))) {
		return c.json(VOICE_BUSY, 429);
	}

	const base = (c.env.vars.LLMGATEWAY_BASE_URL || DEFAULT_GATEWAY_BASE).replace(
		/\/$/,
		"",
	);
	let gateway: ServerSocket | null = null;
	try {
		gateway = await connectRealtime(base, c.env.vars.LLMGATEWAY_API_KEY);
	} catch (err) {
		console.error("voice: realtime connect failed", err);
	}
	if (!gateway) {
		// No call took place, so it must not use up one of the site's.
		await db(c.env).delete(usageEvent).where(eq(usageEvent.id, ticket));
		return c.json({ error: "voice unavailable" }, 502);
	}

	const pair = new WebSocketPair();
	relayVoiceCall(pair[1], gateway, bounded.instructions);

	c.executionCtx.waitUntil(
		(async () => {
			try {
				// Inbox breadcrumb so the operator knows a call happened, only when
				// there is a conversation to attach it to.
				if (conv) {
					await insertMessage(c.env, {
						conversationId: conv.id,
						role: "system",
						content: "Visitor started a voice call with the support agent",
					});
				}
				await captureEvent(c.env, {
					event: ANALYTICS_EVENTS.voiceCallStarted,
					distinctId: clientId,
					properties: {
						project_id: project.id,
						workspace_id: project.workspaceId,
						model: REALTIME_MODEL,
					},
				});
			} catch (err) {
				console.error("voice: call bookkeeping failed", err);
			}
		})(),
	);

	return new Response(null, {
		status: 101,
		headers: { "sec-websocket-protocol": "realtime" },
		webSocket: pair[0],
	} as ResponseInit);
}

/** workerd global, missing from Ploy's types. */
declare const WebSocketPair: new () => [unknown, ServerSocket];
