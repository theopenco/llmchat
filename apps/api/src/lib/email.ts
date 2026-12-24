import type { Env } from "@/env";

export interface SendArgs {
	to: string;
	subject: string;
	html: string;
	text?: string;
	replyTo?: string;
	headers?: Record<string, string>;
	/** The body carries a credential (an invite link, a one-time code). The
	 * dev fallback then logs metadata ONLY, and a send failure reports the
	 * status without the response body — a bearer token must never reach the
	 * log stream, on a self-host without RESEND_API_KEY least of all. */
	sensitive?: boolean;
}

export interface SentEmail {
	id: string;
	/** Message-ID the recipient sees, without angle brackets. Only set when the
	 * provider chose it (Ploy Email); callers then store it for threading. */
	messageId?: string;
}

/** Why a send failed: Ploy Email's error code, or `send_failed`. */
export function emailErrorCode(err: unknown): string {
	const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
	return name === "EmailError" && typeof code === "string"
		? code
		: "send_failed";
}

/** Whether the provider answered that it did not take the email. Anything else,
 * such as a timeout, leaves open whether it went out. */
export function emailRefused(err: unknown): boolean {
	const { name, code, status } = (err ?? {}) as {
		name?: unknown;
		code?: unknown;
		status?: unknown;
	};
	return name === "EmailError"
		? typeof code === "string" && code !== "send_failed"
		: name === "ResendError" &&
				typeof status === "number" &&
				status >= 400 &&
				status < 500;
}

const resendError = (status: number, detail = "") =>
	Object.assign(new Error(`Resend error ${status}${detail}`), {
		name: "ResendError",
		status,
	});

/** Remove the angle brackets of a Message-ID header value. */
export function bareMessageId(value: string) {
	return value.replace(/[<>]/g, "").trim();
}

/** Send through the Ploy `email:` binding. Ploy sets the Message-ID itself and
 * refuses a caller-supplied one, so that header is dropped here. */
async function sendWithPloy(
	email: EmailBinding,
	args: SendArgs,
): Promise<SentEmail> {
	const headers = Object.fromEntries(
		Object.entries(args.headers ?? {}).filter(
			([name]) => name.toLowerCase() !== "message-id",
		),
	);
	const sent = await email.send({
		to: args.to,
		subject: args.subject,
		html: args.html,
		text: args.text,
		replyTo: args.replyTo,
		headers,
	});
	return { id: sent.id, messageId: bareMessageId(sent.messageId) };
}

export async function sendEmail(env: Env, args: SendArgs): Promise<SentEmail> {
	if (env.vars.EMAIL_PROVIDER === "ploy") {
		if (!env.EMAIL) {
			throw new Error(
				"EMAIL_PROVIDER is ploy but the EMAIL binding is missing",
			);
		}
		return await sendWithPloy(env.EMAIL, args);
	}
	if (!env.vars.RESEND_API_KEY) {
		console.log("[email] RESEND_API_KEY not set — logging instead of sending");
		console.log(`[email] to: ${args.to}`);
		console.log(`[email] subject: ${args.subject}`);
		if (args.replyTo) console.log(`[email] reply-to: ${args.replyTo}`);
		console.log(
			args.sensitive
				? "[email] body: <redacted — contains a one-time credential>"
				: `[email] body: ${args.html}`,
		);
		return { id: "dev-noop" };
	}
	const res = await fetch("https://api.resend.com/emails", {
		method: "POST",
		headers: {
			authorization: `Bearer ${env.vars.RESEND_API_KEY}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			from: env.vars.RESEND_FROM_EMAIL,
			to: args.to,
			subject: args.subject,
			html: args.html,
			text: args.text,
			reply_to: args.replyTo,
			headers: args.headers,
		}),
	});
	if (!res.ok) {
		// A provider error body can echo the submitted payload back. For a
		// credential-bearing send that would put the token in whatever logs the
		// thrown error, so report the status alone.
		if (args.sensitive) {
			throw resendError(res.status);
		}
		const body = await res.text();
		throw resendError(res.status, `: ${body}`);
	}
	return (await res.json()) as { id: string };
}

// Permissive single-address check: a non-empty local part, "@", and a dotted
// domain with no whitespace or stray "$" (catches unexpanded `$VAR` env refs).
const EMAIL_RE = /^[^\s@$]+@[^\s@$]+\.[^\s@$]+$/;

export function buildReplyToAddress(
	env: Env,
	inboundEmailLocal: string | null | undefined,
): string | undefined {
	const domain = env.vars.INBOUND_EMAIL_DOMAIN?.trim();
	const local = inboundEmailLocal?.trim();
	// Without a configured inbound domain (and a project local part) we can't
	// build a deliverable address — omit reply_to rather than send Resend an
	// invalid value (e.g. `reply+@undefined` or an unexpanded `$VAR`), which it
	// rejects with a 422 and which would fail the whole send.
	if (!domain || !local) {
		return undefined;
	}
	const address = `reply+${local}@${domain}`;
	return EMAIL_RE.test(address) ? address : undefined;
}

export function escapeHtml(text: string) {
	const map: Record<string, string> = {
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		'"': "&quot;",
		"'": "&#x27;",
	};
	return text.replace(/[&<>"']/g, (c) => map[c] ?? c);
}
