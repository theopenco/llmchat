import { and, eq, inboundForward, isNull } from "@llmchat/db";

import { db } from "@/lib/db";
import { emailRefused, sendEmail } from "@/lib/email";
import { sha256Hex } from "@/lib/stable-id";

import type { Env } from "@/env";
import type { SendArgs, SentEmail } from "@/lib/email";

/** What is known about a stored reply's email. `unconfirmed`: a send was
 * started and nobody can say whether it went out, or it is still running. */
export type ReplyEmailState = "unsent" | "sent" | "unconfirmed";

export type ReplyEmailResult =
	| { state: "sent"; email?: SentEmail }
	| { state: "unsent" | "unconfirmed"; error?: unknown };

const claimId = (messageId: string) => sha256Hex("reply", messageId);

export async function replyEmailState(
	env: Env,
	messageId: string,
): Promise<ReplyEmailState> {
	const [row] = await db(env)
		.select({ doneAt: inboundForward.doneAt })
		.from(inboundForward)
		.where(eq(inboundForward.id, await claimId(messageId)));
	if (!row) {
		return "unsent";
	}
	return row.doneAt ? "sent" : "unconfirmed";
}

/**
 * Email a stored reply to the visitor, at most once. Same table as `sendOnce`,
 * opposite choice when in doubt: the visitor has the reply in the chat already,
 * so a missing email is better than a second one. A claim is therefore never
 * taken over, and only given back when the provider refused the email.
 */
export async function emailReplyOnce(
	env: Env,
	messageId: string,
	args: SendArgs,
): Promise<ReplyEmailResult> {
	const id = await claimId(messageId);
	try {
		const won = await db(env)
			.insert(inboundForward)
			.values({ id, claimedAt: new Date() })
			.onConflictDoNothing({ target: inboundForward.id })
			.returning({ id: inboundForward.id });
		if (won.length === 0) {
			const state = await replyEmailState(env, messageId);
			return { state: state === "sent" ? "sent" : "unconfirmed" };
		}
	} catch (error) {
		console.error("reply: claiming the email failed, not sent", error);
		return { state: "unsent", error };
	}

	const ours = and(eq(inboundForward.id, id), isNull(inboundForward.doneAt));
	let email: SentEmail;
	try {
		email = await sendEmail(env, args);
	} catch (error) {
		console.error("reply: email not sent", error);
		if (!emailRefused(error)) {
			return { state: "unconfirmed", error };
		}
		try {
			await db(env).delete(inboundForward).where(ours);
		} catch (err) {
			console.error("reply: giving the claim back failed", err);
		}
		return { state: "unsent", error };
	}
	try {
		await db(env)
			.update(inboundForward)
			.set({ doneAt: new Date() })
			.where(ours);
	} catch (err) {
		console.error("reply: closing the claim failed", err);
	}
	return { state: "sent", email };
}
