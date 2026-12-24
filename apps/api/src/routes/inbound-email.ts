import { Hono } from "hono";

import PostalMime from "postal-mime";

import { db } from "@/lib/db";
import { insertMessage } from "@/lib/messages";
import { bareMessageId, escapeHtml, sendEmail } from "@/lib/email";
import { captureEvent, captureInBackground } from "@/lib/posthog";
import { verifySvixSignature } from "@/lib/svix";

import { message } from "@llmchat/db";
import { ANALYTICS_EVENTS } from "@llmchat/shared";

import type { AppContext, Env } from "@/env";
import type { CaptureInput } from "@/lib/posthog";

// Stopgap shared inbox: until a real team mailbox exists, mail the inbound
// domain receives for ANY team address — every local part that is not a
// reply+ conversation address (contact@, support@, hello@, …) — is copied to
// these personal addresses, always, before and regardless of conversation
// threading. Once forwarded, the delivery is acknowledged with a 200 even
// when threading fails: a non-2xx makes Resend retry, and every retry would
// re-forward a duplicate copy.
const FORWARD_INBOUND_DOMAIN = "clankersupport.com";
const FORWARD_INBOUND_TO = [
	"haythamchhilif@gmail.com",
	"contact@luca-steeb.com",
];

/**
 * Every bare address the email was delivered to. `to` alone is not enough:
 * Resend puts the actual envelope recipient in `received_for` (the only
 * reliable field when the address was BCC'd), and `cc` can carry it too.
 */
function recipientAddresses(email: InboundEmail): string[] {
	return [
		...(email.to ?? []),
		...(email.cc ?? []),
		...(email.received_for ?? []),
	]
		.map(parseFromAddress)
		.filter((a): a is string => a !== null);
}

/** True when any recipient is a team address on the inbound domain. */
function isForwardTrigger(email: InboundEmail): boolean {
	return recipientAddresses(email).some((addr) => {
		const lower = addr.toLowerCase();
		return (
			lower.endsWith(`@${FORWARD_INBOUND_DOMAIN}`) &&
			!lower.startsWith("reply+")
		);
	});
}

// Resend wraps inbound mail in an `{ type, data }` envelope; the parsed email
// lives under `data`. `from` is an RFC-5322 string ("Name <a@b>" or "a@b"),
// `to` an array of such strings. The webhook carries METADATA ONLY — the body
// (text/html/headers) must be fetched from `/emails/receiving/:email_id`.
interface InboundEvent {
	type?: string;
	data?: InboundEmail;
}

interface InboundEmail {
	email_id?: string;
	from?: string;
	to?: string[];
	cc?: string[];
	received_for?: string[];
	subject?: string;
	text?: string;
	html?: string;
	headers?: Record<string, string> | Array<{ name: string; value: string }>;
}

function parseInboundLocal(toAddress: string): string | null {
	const m = toAddress.match(/^reply\+([^@]+)@/);
	return m ? m[1]! : null;
}

/** Extract the bare address from an RFC-5322 string ("Name <a@b>" → "a@b"). */
function parseFromAddress(from: string | undefined): string | null {
	if (!from) {
		return null;
	}
	// Keep the original casing: conversation.email is stored as the visitor
	// entered it, and the fallback match compares it exactly.
	const angle = from.match(/<([^>]+)>/);
	return (angle ? angle[1]! : from).trim() || null;
}

/** Read a header case-insensitively from either a record or a name/value array. */
function getHeader(
	headers: InboundEmail["headers"],
	name: string,
): string | undefined {
	if (!headers) {
		return undefined;
	}
	const lower = name.toLowerCase();
	if (Array.isArray(headers)) {
		return headers.find((h) => h.name?.toLowerCase() === lower)?.value;
	}
	const hit = Object.entries(headers).find(([k]) => k.toLowerCase() === lower);
	return hit?.[1];
}

/**
 * Copy a received email to the stopgap team addresses. Best-effort: a forward
 * failure must never break conversation threading, so failures are only
 * logged. Reply-To is set to the original sender so replying from a personal
 * inbox goes to the visitor, not back at the webhook.
 */
async function forwardInboundCopy(
	env: Env,
	email: InboundEmail,
	recipients: string[],
) {
	const meta = `From: ${email.from ?? "unknown"}\nTo: ${(email.to ?? []).join(", ") || "unknown"}`;
	const text = `${meta}\n\n${email.text ?? "(no text body)"}`;
	const metaHtml = `<p style="color:#666;font-size:12px;margin:0 0 8px">${escapeHtml(meta).replace(/\n/g, "<br>")}</p><hr>`;
	const html =
		metaHtml +
		(email.html ?? `<pre>${escapeHtml(email.text ?? "(no text body)")}</pre>`);
	const results = await Promise.allSettled(
		recipients.map((to) =>
			sendEmail(env, {
				to,
				subject: `Fwd: ${email.subject ?? "(no subject)"}`,
				html,
				text,
				replyTo: parseFromAddress(email.from) ?? undefined,
			}),
		),
	);
	for (const [i, r] of results.entries()) {
		if (r.status === "rejected") {
			console.error(
				`[inbound-email] forward to ${recipients[i]} failed`,
				r.reason,
			);
		}
	}
}

/**
 * Fetch the full received email (body + headers) by id. The webhook payload is
 * metadata-only, so this is required to get text/html and the In-Reply-To
 * header used for threading. Best-effort: returns null on any failure.
 */
async function fetchReceivedEmail(
	apiKey: string,
	emailId: string,
): Promise<InboundEmail | null> {
	try {
		const res = await fetch(
			`https://api.resend.com/emails/receiving/${emailId}`,
			{ headers: { authorization: `Bearer ${apiKey}` } },
		);
		if (!res.ok) {
			console.error(
				`inbound-email: fetch body failed ${res.status}: ${await res.text()}`,
			);
			return null;
		}
		const body = (await res.json()) as InboundEmail & { data?: InboundEmail };
		// The REST response returns the email object directly; tolerate a `data`
		// envelope just in case.
		return body.data ?? body;
	} catch (err) {
		console.error("inbound-email: fetch body errored", err);
		return null;
	}
}

type InboundKind = "forward" | "thread";

/** While mail moves from Resend to Ploy Email, both can receive the same
 * message (they share one Amazon mail host). This is how long a handled
 * Message-ID is remembered. Only active once SUPPORT_FORWARD_TO is set, which
 * is what turns receiving through Ploy on. */
const INBOUND_CLAIM_SECONDS = 7 * 24 * 60 * 60;

function inboundClaimKey(kind: InboundKind, email: InboundEmail) {
	const id = getHeader(email.headers, "Message-ID");
	return id ? `inbound:${kind}:${bareMessageId(id)}` : null;
}

/** True when this message was not handled yet, and marks it as handled. Fails
 * open: a double is better than a lost customer email. */
async function claimInbound(env: Env, kind: InboundKind, email: InboundEmail) {
	const key = env.vars.SUPPORT_FORWARD_TO ? inboundClaimKey(kind, email) : null;
	if (!key) {
		return true;
	}
	const now = Math.floor(Date.now() / 1000);
	try {
		const until = Number(await env.STATE.get(key));
		if (until > now) {
			return false;
		}
		await env.STATE.set(key, String(now + INBOUND_CLAIM_SECONDS));
	} catch (err) {
		console.error("[inbound-email] state store unavailable, not deduping", err);
	}
	return true;
}

/** Undo a claim after a failure, so a retry is handled again. */
async function releaseInbound(
	env: Env,
	kind: InboundKind,
	email: InboundEmail,
) {
	const key = env.vars.SUPPORT_FORWARD_TO ? inboundClaimKey(kind, email) : null;
	if (!key) {
		return;
	}
	try {
		await env.STATE.set(key, "0");
	} catch (err) {
		console.error("[inbound-email] releasing the claim failed", err);
	}
}

type ThreadResult =
	| { ok: true; event: CaptureInput | null }
	| { ok: false; error: string; status: 400 | 404 };

/** Add an email sent to a reply+ address to its conversation. */
async function threadReply(
	env: Env,
	email: InboundEmail,
): Promise<ThreadResult> {
	const localPart = recipientAddresses(email)
		.map(parseInboundLocal)
		.find((v): v is string => v !== null);
	if (!localPart) {
		return { ok: false, error: "no matching local part", status: 400 };
	}
	const fromAddress = parseFromAddress(email.from);
	if (!fromAddress) {
		console.warn("[inbound-email] no sender address; from=", email.from);
		return { ok: false, error: "no sender address", status: 400 };
	}
	const proj = await db(env).query.project.findFirst({
		where: (pt, { eq: e }) => e(pt.inboundEmailLocal, localPart),
	});
	if (!proj) {
		return { ok: false, error: "project not found", status: 404 };
	}

	const inReplyToHeader = getHeader(email.headers, "In-Reply-To");
	const inReplyTo = inReplyToHeader && bareMessageId(inReplyToHeader);
	let conv = inReplyTo
		? await db(env).query.conversation.findFirst({
				where: (ct, { and, eq: e, exists }) =>
					and(
						e(ct.projectId, proj.id),
						exists(
							db(env)
								.select()
								.from(message)
								.where(
									and(
										e(message.conversationId, ct.id),
										e(message.emailMessageId, inReplyTo),
									),
								),
						),
					),
			})
		: undefined;

	const matchedByThread = !!conv;
	if (!conv) {
		conv = await db(env).query.conversation.findFirst({
			where: (ct, { and, eq: e }) =>
				and(e(ct.projectId, proj.id), e(ct.email, fromAddress)),
			orderBy: (ct, { desc }) => desc(ct.updatedAt),
		});
	}
	if (!conv) {
		return { ok: false, error: "conversation not found", status: 404 };
	}

	const content = (email.text ?? email.html ?? "").trim();
	if (!content) {
		console.warn(
			"[inbound-email] empty body; has text/html keys=",
			Object.keys(email),
		);
		return { ok: false, error: "empty body", status: 400 };
	}
	await insertMessage(env, {
		conversationId: conv.id,
		role: "user",
		content,
	});

	// `matched` says whether In-Reply-To threading worked or the sender
	// fallback caught it — a rising fallback share means clients are dropping
	// our Message-ID and threading needs attention.
	return {
		ok: true,
		event: {
			event: ANALYTICS_EVENTS.inboundEmailReceived,
			distinctId: conv.clientId,
			properties: {
				project_id: proj.id,
				workspace_id: proj.workspaceId,
				matched: matchedByThread ? "in_reply_to" : "sender_fallback",
			},
		},
	};
}

/** threadReply, at most once per Message-ID. */
async function threadOnce(
	env: Env,
	email: InboundEmail,
): Promise<ThreadResult> {
	if (!recipientAddresses(email).some((a) => parseInboundLocal(a) !== null)) {
		return { ok: false, error: "no matching local part", status: 400 };
	}
	if (!(await claimInbound(env, "thread", email))) {
		return { ok: true, event: null };
	}
	let result: ThreadResult;
	try {
		result = await threadReply(env, email);
	} catch (err) {
		await releaseInbound(env, "thread", email);
		throw err;
	}
	if (!result.ok) {
		await releaseInbound(env, "thread", email);
	}
	return result;
}

/**
 * Ploy Email delivers here, once per recipient, for the addresses under
 * `email.receive` in ploy.yaml. A reply+ address goes into its conversation,
 * every other address to the team inbox, with a copy to FORWARD_INBOUND_TO.
 * Ploy relays the team inbox's answer back from the address the customer wrote
 * to. Throwing makes Ploy try again.
 */
export async function handlePloyEmail(
	incoming: PloyEmailMessage,
	env: Env,
	ctx: Pick<ExecutionContext, "waitUntil">,
) {
	const email: InboundEmail = {
		to: [incoming.to.trim()],
		from: incoming.headers.get("from") ?? incoming.from,
		subject: incoming.headers.get("subject") ?? undefined,
		headers: Object.fromEntries(incoming.headers),
	};

	if (parseInboundLocal(incoming.to.trim()) === null) {
		const forwardTo = env.vars.SUPPORT_FORWARD_TO?.trim();
		if (!forwardTo) {
			throw new Error("SUPPORT_FORWARD_TO is not set; cannot forward email");
		}
		if (!(await claimInbound(env, "forward", email))) {
			return;
		}
		try {
			await incoming.forward(forwardTo, undefined, {
				relayReplies: true,
				subjectTag: true,
			});
		} catch (err) {
			await releaseInbound(env, "forward", email);
			throw err;
		}
		// The addresses above keep their copy. Best-effort: the team inbox has the
		// mail already, and failing here would make Ploy deliver it twice.
		try {
			const { text, html } = await PostalMime.parse(incoming.raw);
			await forwardInboundCopy(
				env,
				{ ...email, text, html },
				FORWARD_INBOUND_TO,
			);
		} catch (err) {
			console.error("[inbound-email] copying to the team failed", err);
		}
		return;
	}

	const body = await PostalMime.parse(incoming.raw);
	const result = await threadOnce(env, {
		...email,
		text: body.text,
		html: body.html,
	});
	if (!result.ok) {
		// Listed as rejected on Ploy's Email page instead of vanishing.
		incoming.setReject(result.error);
		return;
	}
	if (result.event) {
		ctx.waitUntil(captureEvent(env, result.event));
	}
}

export const inboundEmail = new Hono<AppContext>().post(
	"/webhooks/inbound-email",
	async (c) => {
		// This webhook is mounted at the root and is otherwise unauthenticated, so a
		// forged POST could inject a reply into ANY conversation. Verify Resend's
		// Svix signature over the RAW body before trusting it. Fails closed:
		// unsigned/invalid — or no signing secret configured — ⇒ 401, nothing read.
		const rawBody = await c.req.text();
		const signed = await verifySvixSignature(
			rawBody,
			{
				id: c.req.header("svix-id") ?? null,
				timestamp: c.req.header("svix-timestamp") ?? null,
				signature: c.req.header("svix-signature") ?? null,
			},
			c.env.vars.RESEND_INBOUND_WEBHOOK_SECRET,
		);
		if (!signed) {
			return c.json({ error: "invalid signature" }, 401);
		}
		let event: InboundEvent;
		try {
			event = JSON.parse(rawBody) as InboundEvent;
		} catch {
			return c.json({ error: "invalid payload" }, 400);
		}
		// The parsed email lives under `data`; tolerate a flat payload too so we
		// don't crash on shape drift.
		const email = event.data ?? (event as InboundEmail);

		// The webhook is metadata-only — fetch the full email for body + headers
		// when they're absent (and we have an id + key to do so). Fetched before
		// any matching so the forwarded copy below carries the body too.
		let full = email;
		if (
			(email.text == null || email.headers == null) &&
			email.email_id &&
			c.env.vars.RESEND_API_KEY
		) {
			const fetched = await fetchReceivedEmail(
				c.env.vars.RESEND_API_KEY,
				email.email_id,
			);
			if (fetched) {
				full = { ...email, ...fetched };
			}
		}

		// Copy team-address mail to the team's personal inboxes (stopgap until a
		// shared mailbox exists). This runs unconditionally, before any
		// project/conversation matching — team mail must always redirect.
		const forwarded = isForwardTrigger(full);
		if (forwarded && (await claimInbound(c.env, "forward", full))) {
			const teamInbox = c.env.vars.SUPPORT_FORWARD_TO?.trim();
			await forwardInboundCopy(
				c.env,
				full,
				teamInbox ? [...FORWARD_INBOUND_TO, teamInbox] : FORWARD_INBOUND_TO,
			);
		}
		// Once forwarded, the delivery is fully handled no matter what the
		// threading below decides — a non-2xx would make Resend retry, and every
		// retry re-forwards a duplicate copy to the team.
		const fail = (error: string, status: 400 | 404) =>
			forwarded
				? c.json({ ok: true, forwarded: true, skipped: error })
				: c.json({ error }, status);

		const result = await threadOnce(c.env, full);
		if (!result.ok) {
			return fail(result.error, result.status);
		}
		if (result.event) {
			captureInBackground(c, result.event);
		}

		return c.json({ ok: true });
	},
);
