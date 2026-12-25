import { Hono } from "hono";

import PostalMime from "postal-mime";

import { db } from "@/lib/db";
import { DuplicateMessageError, insertMessage } from "@/lib/messages";
import { bareMessageId, escapeHtml, sendEmail } from "@/lib/email";
import { sendOnce } from "@/lib/inbound-once";
import { captureEvent, captureInBackground } from "@/lib/posthog";
import { stableRowId } from "@/lib/stable-id";
import { verifySvixSignature } from "@/lib/svix";

import { message } from "@llmchat/db";
import { ANALYTICS_EVENTS } from "@llmchat/shared";

import type { AppContext, Env } from "@/env";
import type { OnceResult } from "@/lib/inbound-once";
import type { CaptureInput } from "@/lib/posthog";

// Mail the inbound domain receives for ANY team address — every local part that
// is not a reply+ conversation address (contact@, support@, hello@, …) — is
// copied to these addresses, always, before and regardless of conversation
// threading. SUPPORT_FORWARD_TO is the team inbox; an address that is also
// listed here gets one copy, and without that setting the list still catches
// the mail. Once forwarded, the delivery is acknowledged with a 200 even
// when threading fails: a non-2xx makes Resend retry, and every retry would
// re-forward a duplicate copy.
const FORWARD_INBOUND_DOMAIN = "clankersupport.com";
const FORWARD_INBOUND_TO = ["contact@llmgateway.io"];

/** Reply addresses of mail Ploy forwarded (`support+ploy-<token>@…`). Ploy
 * passes the team's answer on to the customer itself. */
const PLOY_RELAY_ADDRESS = /\+ploy-[0-9a-f]{20}@/i;

/**
 * The team inbox. Setting it turns receiving through Ploy Email on, and with it
 * the check that an email arriving through both providers is handled once.
 */
function teamInbox(env: Env): string | null {
	const address = env.vars.SUPPORT_FORWARD_TO?.trim();
	if (!address) {
		return null;
	}
	if (address.toLowerCase().endsWith(`@${FORWARD_INBOUND_DOMAIN}`)) {
		console.error(
			"[inbound-email] SUPPORT_FORWARD_TO is on the receiving domain and would loop; ignoring it",
		);
		return null;
	}
	return address;
}

/** The addresses in the code that are not the team inbox already. */
function extraCopies(team: string | null): string[] {
	return FORWARD_INBOUND_TO.filter((to) => to !== team?.toLowerCase());
}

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
			!lower.startsWith("reply+") &&
			!PLOY_RELAY_ADDRESS.test(lower)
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
	message_id?: string;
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

/** Copy a received email to one inbox. Reply-To is the original sender, so
 * answering from a personal inbox goes to the visitor, not back at us. */
async function forwardCopy(env: Env, email: InboundEmail, to: string) {
	const meta = `From: ${email.from ?? "unknown"}\nTo: ${(email.to ?? []).join(", ") || "unknown"}`;
	const text = `${meta}\n\n${email.text ?? "(no text body)"}`;
	const metaHtml = `<p style="color:#666;font-size:12px;margin:0 0 8px">${escapeHtml(meta).replace(/\n/g, "<br>")}</p><hr>`;
	const html =
		metaHtml +
		(email.html ?? `<pre>${escapeHtml(email.text ?? "(no text body)")}</pre>`);
	await sendEmail(env, {
		to,
		subject: `Fwd: ${email.subject ?? "(no subject)"}`,
		html,
		text,
		replyTo: parseFromAddress(email.from) ?? undefined,
	});
}

/**
 * Copy a received email to each recipient, once per recipient when `onceId` is
 * set. Failures are logged and returned, never thrown: they must not break
 * conversation threading.
 */
async function forwardCopies(
	env: Env,
	email: InboundEmail,
	recipients: string[],
	onceId: string | null,
): Promise<Map<string, OnceResult>> {
	const results = await Promise.all(
		recipients.map((to) =>
			sendOnce(env, onceId, to, () => forwardCopy(env, email, to)),
		),
	);
	for (const [i, r] of results.entries()) {
		if (!r.ok) {
			console.error(
				`[inbound-email] forward to ${recipients[i]} failed`,
				r.error,
			);
		}
	}
	return new Map(recipients.map((to, i) => [to, results[i]!]));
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

/** What identifies an email, whichever provider delivered it: its Message-ID.
 * Resend has it in a field of its own, Ploy in the headers. Without one,
 * Resend's id still catches Resend's own retries. */
function inboundEmailId(email: InboundEmail): string | null {
	const messageId = bareMessageId(
		email.message_id ?? getHeader(email.headers, "Message-ID") ?? "",
	);
	return messageId || email.email_id || null;
}

type ThreadResult =
	| { ok: true; event: CaptureInput | null }
	| { ok: false; error: string; status: 400 | 404 };

/** Add an email sent to a reply+ address to its conversation, at most once per
 * `onceId`. */
async function threadReply(
	env: Env,
	email: InboundEmail,
	onceId: string | null,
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
	try {
		await insertMessage(env, {
			...(onceId ? { id: await stableRowId("inbound", proj.id, onceId) } : {}),
			conversationId: conv.id,
			role: "user",
			content,
		});
	} catch (err) {
		if (err instanceof DuplicateMessageError) {
			return { ok: true, event: null };
		}
		throw err;
	}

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

/** Body, sender and subject of the raw email, decoded. */
async function parseRaw(raw: PloyEmailMessage["raw"]) {
	const { text, html, subject, from } = await PostalMime.parse(raw);
	const name = from?.name?.replace(/[<>]/g, "").trim();
	const sender = from?.address
		? name
			? `${name} <${from.address}>`
			: from.address
		: undefined;
	return {
		text,
		html,
		...(subject ? { subject } : {}),
		...(sender ? { from: sender } : {}),
	};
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
	const team = teamInbox(env);
	const id = inboundEmailId(email);

	if (parseInboundLocal(incoming.to.trim()) === null) {
		if (!team) {
			throw new Error("SUPPORT_FORWARD_TO is not usable; cannot forward email");
		}
		const forwarded = await sendOnce(env, id, team, () =>
			incoming.forward(team, undefined, {
				relayReplies: true,
				subjectTag: true,
			}),
		);
		// The addresses in the code keep their copy. Best-effort: only the team
		// inbox decides whether Ploy has to deliver again.
		try {
			await forwardCopies(
				env,
				{ ...email, ...(await parseRaw(incoming.raw)) },
				extraCopies(team),
				id,
			);
		} catch (err) {
			console.error("[inbound-email] copying to the team failed", err);
		}
		if (!forwarded.ok) {
			throw forwarded.error;
		}
		return;
	}

	const result = await threadReply(
		env,
		{ ...email, ...(await parseRaw(incoming.raw)) },
		team ? id : null,
	);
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
		const team = teamInbox(c.env);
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
			} else if (team) {
				// Handling it without a body would keep Ploy's complete copy out.
				return c.json({ error: "could not load the email" }, 503);
			}
		}
		const onceId = team ? inboundEmailId(full) : null;

		// Copy team-address mail to the team inbox. This runs unconditionally,
		// before any project/conversation matching — team mail must always redirect.
		const forwarded = isForwardTrigger(full);
		let teamMissed = false;
		if (forwarded) {
			const copies = await forwardCopies(
				c.env,
				full,
				[...extraCopies(team), ...(team ? [team] : [])],
				onceId,
			);
			teamMissed = team !== null && !copies.get(team)?.ok;
		}
		// Once forwarded, the delivery is fully handled no matter what the
		// threading below decides — a non-2xx would make Resend retry, and every
		// retry re-forwards a duplicate copy to the team.
		const fail = (error: string, status: 400 | 404) =>
			forwarded
				? c.json({ ok: true, forwarded: true, skipped: error })
				: c.json({ error }, status);

		const result = await threadReply(c.env, full, onceId);
		if (teamMissed) {
			// Resend tries again, or Ploy's delivery reaches the team inbox. Whoever
			// has their copy already does not get another.
			return c.json({ error: "team inbox not reached" }, 503);
		}
		if (!result.ok) {
			// The team's answer to a mail Ploy forwarded: Ploy delivers it.
			if (recipientAddresses(full).some((a) => PLOY_RELAY_ADDRESS.test(a))) {
				return c.json({ ok: true, skipped: "relayed reply" });
			}
			return fail(result.error, result.status);
		}
		if (result.event) {
			captureInBackground(c, result.event);
		}

		return c.json({ ok: true });
	},
);
