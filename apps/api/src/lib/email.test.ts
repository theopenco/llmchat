import { describe, expect, it } from "vitest";

import {
	bareMessageId,
	buildReplyToAddress,
	emailErrorCode,
	emailRefused,
	escapeHtml,
} from "./email";

import type { Env } from "@/env";

/** Ploy's email() binding rejects with an EmailError carrying a code. */
const emailError = (code: string) =>
	Object.assign(new Error(code), { name: "EmailError", code });
/** The Resend fetch client throws a ResendError carrying the HTTP status. */
const resendError = (status: number) =>
	Object.assign(new Error(`Resend error ${status}`), {
		name: "ResendError",
		status,
	});

describe("escapeHtml", () => {
	it("escapes every HTML-significant character", () => {
		expect(escapeHtml(`<b a="x" b='y'>&</b>`)).toBe(
			"&lt;b a=&quot;x&quot; b=&#x27;y&#x27;&gt;&amp;&lt;/b&gt;",
		);
	});

	it("escapes ampersands first so entities are not double-decoded", () => {
		expect(escapeHtml("&lt;")).toBe("&amp;lt;");
	});

	it("passes plain text through unchanged", () => {
		expect(escapeHtml("hello world")).toBe("hello world");
	});
});

describe("buildReplyToAddress", () => {
	it("builds the reply+<local>@<domain> address", () => {
		const env = {
			vars: { INBOUND_EMAIL_DOMAIN: "mail.example.com" },
		} as unknown as Env;
		expect(buildReplyToAddress(env, "dev")).toBe("reply+dev@mail.example.com");
	});

	it("returns undefined when the inbound domain is unset", () => {
		const env = { vars: {} } as unknown as Env;
		expect(buildReplyToAddress(env, "dev")).toBeUndefined();
	});

	it("returns undefined when the inbound domain is empty/whitespace", () => {
		const env = { vars: { INBOUND_EMAIL_DOMAIN: "   " } } as unknown as Env;
		expect(buildReplyToAddress(env, "dev")).toBeUndefined();
	});

	it("returns undefined for an unexpanded $VAR domain", () => {
		const env = {
			vars: { INBOUND_EMAIL_DOMAIN: "$INBOUND_EMAIL_DOMAIN" },
		} as unknown as Env;
		expect(buildReplyToAddress(env, "dev")).toBeUndefined();
	});

	it("returns undefined when the project local part is missing", () => {
		const env = {
			vars: { INBOUND_EMAIL_DOMAIN: "mail.example.com" },
		} as unknown as Env;
		expect(buildReplyToAddress(env, "")).toBeUndefined();
		expect(buildReplyToAddress(env, null)).toBeUndefined();
		expect(buildReplyToAddress(env, undefined)).toBeUndefined();
	});
});

// The whole once-only machinery hinges on this one bit: "refused" means the
// provider said it did NOT take the email, so the claim is given back and a
// retry (or the dashboard button) may send again; anything else — a timeout, a
// 5xx, an unknown throw — is "unconfirmed", and the email is NOT sent again,
// because a copy may already be out. A regression that flips a 5xx/timeout to
// "refused" would double-email real visitors; one that flips a 4xx/suppression
// to "unconfirmed" would silently drop replies that never went out.
describe("emailRefused", () => {
	it("treats a Ploy EmailError with a real code as a refusal", () => {
		expect(emailRefused(emailError("recipient_suppressed"))).toBe(true);
		expect(emailRefused(emailError("recipient_rate_limited"))).toBe(true);
	});

	it("does NOT treat an EmailError coded send_failed as a refusal", () => {
		// send_failed is Ploy's generic "could not send", which leaves open
		// whether the mail went out — must stay unconfirmed, never resent.
		expect(emailRefused(emailError("send_failed"))).toBe(false);
	});

	it("does NOT treat an EmailError without a usable code as a refusal", () => {
		expect(emailRefused({ name: "EmailError" })).toBe(false);
	});

	it("treats only a 4xx ResendError as a refusal", () => {
		expect(emailRefused(resendError(422))).toBe(true);
		expect(emailRefused(resendError(429))).toBe(true);
		expect(emailRefused(resendError(400))).toBe(true);
		// A 5xx may still have delivered — not a refusal.
		expect(emailRefused(resendError(500))).toBe(false);
		expect(emailRefused(resendError(503))).toBe(false);
	});

	it("treats a timeout / unknown throw / nullish as not refused", () => {
		expect(
			emailRefused(
				Object.assign(new Error("temporarily unavailable"), {
					name: "PloyServiceUnavailableError",
					status: 503,
				}),
			),
		).toBe(false);
		expect(emailRefused(new Error("network timeout"))).toBe(false);
		expect(emailRefused(null)).toBe(false);
		expect(emailRefused(undefined)).toBe(false);
	});
});

describe("emailErrorCode", () => {
	it("passes a Ploy EmailError's code through to the dashboard", () => {
		expect(emailErrorCode(emailError("recipient_suppressed"))).toBe(
			"recipient_suppressed",
		);
	});

	it("falls back to send_failed for everything else", () => {
		expect(emailErrorCode({ name: "EmailError" })).toBe("send_failed");
		expect(emailErrorCode(resendError(500))).toBe("send_failed");
		expect(emailErrorCode(new Error("boom"))).toBe("send_failed");
		expect(emailErrorCode(null)).toBe("send_failed");
	});
});

describe("bareMessageId", () => {
	it("strips the angle brackets and surrounding whitespace", () => {
		expect(bareMessageId("<abc@visitor.example>")).toBe("abc@visitor.example");
		expect(bareMessageId("  <abc@visitor.example> ")).toBe(
			"abc@visitor.example",
		);
	});

	it("leaves an already-bare id unchanged", () => {
		expect(bareMessageId("abc@visitor.example")).toBe("abc@visitor.example");
	});
});
