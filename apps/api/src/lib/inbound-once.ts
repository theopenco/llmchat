import { and, eq, inboundForward, isNull, lt } from "@llmchat/db";

import { db } from "@/lib/db";
import { sha256Hex } from "@/lib/stable-id";

import type { Env } from "@/env";

/** How long an unfinished claim blocks others. Must stay below Ploy's third
 * delivery attempt (150 s after the first), so a run that was stopped halfway
 * is picked up by a retry instead of losing the email. */
const CLAIM_SECONDS = 120;
/** How often a send that is still running renews its claim. */
const RENEW_SECONDS = 30;

/** Now, in whole seconds as stored. */
const currentSecond = () => new Date(Math.floor(Date.now() / 1000) * 1000);

export type OnceResult = { ok: true } | { ok: false; error: unknown };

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
	// Also tells our claim from a later one.
	let claimedAt = currentSecond();
	let id: string | null = null;
	if (emailId) {
		const key = await sha256Hex("forward", emailId, recipient);
		try {
			const { state } = await claim(env, key, claimedAt);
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

	const ours = () =>
		and(
			eq(inboundForward.id, id ?? ""),
			eq(inboundForward.claimedAt, claimedAt),
			isNull(inboundForward.doneAt),
		);
	// Without this a send slower than the claim would be taken over while it
	// still runs, and the recipient would get the email twice.
	let renewal = Promise.resolve();
	const renew = async () => {
		const next = currentSecond();
		try {
			const kept = await db(env)
				.update(inboundForward)
				.set({ claimedAt: next })
				.where(ours())
				.returning({ id: inboundForward.id });
			if (kept.length > 0) {
				claimedAt = next;
			}
		} catch (err) {
			console.error("[inbound-email] renewing the claim failed", err);
		}
	};
	const timer = id
		? setInterval(() => {
				renewal = renewal.then(renew);
			}, RENEW_SECONDS * 1000)
		: undefined;

	let result: OnceResult = { ok: true };
	try {
		await send();
	} catch (error) {
		result = { ok: false, error };
		// After a timeout the copy may be out all the same, and a retry sends a
		// second one. The id is in the headers of the copy in the team inbox.
		console.error(
			`[inbound-email] email ${emailId ?? "without id"}: a copy was not confirmed as sent`,
		);
	} finally {
		clearInterval(timer);
	}

	if (id) {
		await renewal;
		try {
			if (result.ok) {
				await db(env)
					.update(inboundForward)
					.set({ doneAt: new Date() })
					.where(ours());
			} else {
				await db(env).delete(inboundForward).where(ours());
			}
		} catch (err) {
			// The claim runs out by itself.
			console.error("[inbound-email] closing the claim failed", err);
		}
	}
	return result;
}
