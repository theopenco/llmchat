import { and, eq, inboundForward, isNull, lt } from "@llmchat/db";

import { db } from "@/lib/db";

import type { Env } from "@/env";

/** How long an unfinished claim blocks others. Must stay below Ploy's third
 * delivery attempt (150 s after the first), so a run that was stopped halfway
 * is picked up by a retry instead of losing the email. */
const CLAIM_SECONDS = 120;

export type OnceResult = { ok: true } | { ok: false; error: unknown };

async function sha256Hex(value: string) {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(value),
	);
	return [...new Uint8Array(digest)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/** The id of the chat message an inbound email becomes. The same email always
 * gives the same id, so the primary key refuses to store it twice. */
export async function inboundMessageRowId(projectId: string, emailId: string) {
	const hex = await sha256Hex(`message\n${projectId}\n${emailId}`);
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		hex.slice(12, 16),
		hex.slice(16, 20),
		hex.slice(20, 32),
	].join("-");
}

type Claim = { state: "claimed" | "done" | "busy" };

/** One INSERT decides who sends: D1 runs writers one after the other. */
async function claim(env: Env, id: string, now: Date): Promise<Claim> {
	const won = await db(env)
		.insert(inboundForward)
		.values({ id, claimedAt: now })
		.onConflictDoUpdate({
			target: inboundForward.id,
			set: { claimedAt: now },
			setWhere: and(
				isNull(inboundForward.doneAt),
				lt(
					inboundForward.claimedAt,
					new Date(now.getTime() - CLAIM_SECONDS * 1000),
				),
			),
		})
		.returning({ id: inboundForward.id });
	if (won.length > 0) {
		return { state: "claimed" };
	}
	const [row] = await db(env)
		.select({ doneAt: inboundForward.doneAt })
		.from(inboundForward)
		.where(eq(inboundForward.id, id));
	return { state: row?.doneAt ? "done" : "busy" };
}

/**
 * Run `send` once per email and recipient, across both mail providers and
 * their retries. `ok` means the recipient has the email. Not ok means it does
 * not, or another run is sending it right now: the caller must let its provider
 * try again. Without an `emailId`, or when the database fails, it sends: a
 * double is better than a lost email.
 */
export async function sendOnce(
	env: Env,
	emailId: string | null,
	recipient: string,
	send: () => Promise<unknown>,
): Promise<OnceResult> {
	// Whole seconds, as stored: the value also tells our claim from a later one.
	const now = new Date(Math.floor(Date.now() / 1000) * 1000);
	let id: string | null = null;
	if (emailId) {
		const key = await sha256Hex(`forward\n${emailId}\n${recipient}`);
		try {
			const { state } = await claim(env, key, now);
			if (state === "done") {
				return { ok: true };
			}
			if (state === "busy") {
				return {
					ok: false,
					error: new Error("this email is being forwarded by another run"),
				};
			}
			id = key;
		} catch (err) {
			console.error("[inbound-email] claim failed, sending anyway", err);
		}
	}

	let result: OnceResult = { ok: true };
	try {
		await send();
	} catch (error) {
		result = { ok: false, error };
	}

	if (id) {
		const ours = and(
			eq(inboundForward.id, id),
			eq(inboundForward.claimedAt, now),
			isNull(inboundForward.doneAt),
		);
		try {
			if (result.ok) {
				await db(env)
					.update(inboundForward)
					.set({ doneAt: new Date() })
					.where(ours);
			} else {
				await db(env).delete(inboundForward).where(ours);
			}
		} catch (err) {
			// The claim runs out by itself.
			console.error("[inbound-email] closing the claim failed", err);
		}
	}
	return result;
}
