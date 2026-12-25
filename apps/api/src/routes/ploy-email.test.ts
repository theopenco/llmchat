// Both ways in for inbound email (Resend's webhook, Ploy's email() handler) and
// the operator's reply, through the real handlers and
// against a REAL sqlite DB over the actual migrations: the once-only check and
// the conversation lookups are SQL, so mocks would prove nothing.

import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "@/lib/db";
import { sendEmail } from "@/lib/email";
import { stableRowId } from "@/lib/stable-id";
import { applyMigrations, makeProxy } from "@/test/sqlite-rig";

import { conversations } from "./conversations";
import { handlePloyEmail, inboundEmail } from "./inbound-email";
import { widgetMessages } from "./widget-messages";

import type { Env } from "@/env";

// The operator's session: always u1. Membership comes from the real table.
vi.mock("@/auth", () => ({
	createAuth: () => ({
		api: {
			getSession: async ({ returnHeaders }: { returnHeaders?: boolean }) => {
				const session = { user: { id: "u1" } };
				return returnHeaders
					? { headers: new Headers(), response: session }
					: session;
			},
		},
	}),
}));
vi.mock("@/lib/db", () => ({ db: vi.fn() }));
vi.mock("@/lib/posthog", () => ({
	captureEvent: vi.fn(async () => {}),
	captureInBackground: vi.fn(),
}));

const TEAM = "team@example.com";
const COPIES = ["contact@llmgateway.io"];
const EVERYONE = [...COPIES, TEAM].sort();
const SUPPORT = "support@clankersupport.com";
const REPLY = "reply+in1@clankersupport.com";
const ID = "<in-1@visitor.example>";
const SECRET = `whsec_${btoa("inbound-webhook-signing-key-0001")}`;

let sqlite: DatabaseSync;
/** The api's environment, the same for both providers. */
let shared: Env;
/** Who got a copy, from either provider, in order. */
let delivered: string[];
/** Recipients Resend's send API refuses. */
let refused: Set<string>;
let resendDown: boolean;

/** Long enough for the other provider's delivery to run in between. */
const networkDelay = () => new Promise((r) => setTimeout(r, 15));

function makeEnv(vars: Record<string, string> = { SUPPORT_FORWARD_TO: TEAM }) {
	const store = new Map<string, string>();
	return {
		STATE: {
			get: async (key: string) => {
				const value = store.get(key) ?? null;
				await networkDelay();
				return value;
			},
			set: async (key: string, value: string) => {
				await networkDelay();
				store.set(key, value);
			},
		},
		vars: {
			INBOUND_EMAIL_DOMAIN: "clankersupport.com",
			RESEND_API_KEY: "re_test",
			RESEND_FROM_EMAIL: "noreply@clankersupport.com",
			RESEND_INBOUND_WEBHOOK_SECRET: SECRET,
			...vars,
		},
	} as unknown as Env;
}

interface Mail {
	to?: string;
	id?: string;
	text?: string;
	inReplyTo?: string;
	from?: string;
	subject?: string;
	/** Resend also lists the Message-ID under `headers`. */
	idInHeaders?: boolean;
}

function ployMessage({
	to = SUPPORT,
	id = ID,
	text = "Still waiting",
	inReplyTo,
	from = "Visitor <visitor@example.org>",
	subject = "Where is it?",
}: Mail = {}) {
	const headers: Record<string, string> = {
		From: from,
		Subject: subject,
		"Message-ID": id,
		...(inReplyTo ? { "In-Reply-To": inReplyTo } : {}),
	};
	const mime = [
		...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
		`To: ${to}`,
		"Content-Type: text/plain; charset=utf-8",
		"",
		text,
		"",
	].join("\r\n");
	return {
		from: "visitor@example.org",
		to,
		headers: new Headers(headers),
		raw: new Response(mime).body!,
		rawSize: mime.length,
		setReject: vi.fn(),
		forward: vi.fn(async (rcpt: string) => {
			await networkDelay();
			delivered.push(rcpt);
		}),
		reply: vi.fn(),
	} satisfies PloyEmailMessage;
}

const viaPloy = (mail: Mail = {}, env = shared) =>
	handlePloyEmail(ployMessage(mail), env, { waitUntil: vi.fn() });

/**
 * Resend's flow: a webhook with metadata, then the email itself from the API.
 * The Message-ID is in `message_id`, with angle brackets, as in Resend's real
 * answer for a mail we sent through Ploy to both providers (24 Dec 2026), and
 * not in `headers`, as in Resend's documentation.
 */
async function viaResend(
	{
		to = SUPPORT,
		id = ID,
		text = "Still waiting",
		inReplyTo,
		idInHeaders,
	}: Mail = {},
	env = shared,
) {
	const meta = {
		to: [to],
		from: "Visitor <visitor@example.org>",
		subject: "Where is it?",
		message_id: id,
		received_for: [to],
	};
	stored = {
		...meta,
		text,
		headers: {
			from: meta.from,
			...(inReplyTo ? { "in-reply-to": inReplyTo } : {}),
			...(idInHeaders ? { "message-id": id } : {}),
		},
	};
	const body = JSON.stringify({
		type: "email.received",
		data: { ...meta, email_id: "re-1" },
	});
	const ts = String(Math.floor(Date.now() / 1000));
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode("inbound-webhook-signing-key-0001"),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const mac = await crypto.subtle.sign(
		"HMAC",
		key,
		new TextEncoder().encode(`msg_1.${ts}.${body}`),
	);
	return await inboundEmail.request(
		"/webhooks/inbound-email",
		{
			method: "POST",
			body,
			headers: {
				"svix-id": "msg_1",
				"svix-timestamp": ts,
				"svix-signature": `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`,
			},
		},
		env,
	);
}
let stored: Record<string, unknown>;

/** The user messages the operator and the visitor see for a conversation. */
async function shown(conversationId: string, clientId: string) {
	const env = makeEnv();
	const inbox = await conversations.request(
		`/projects/p1/conversations/${conversationId}`,
		{ headers: { "x-workspace-id": "w1" } },
		env,
	);
	const widget = await widgetMessages.request(
		`/messages?projectKey=pk1&clientId=${clientId}`,
		{},
		env,
	);
	const texts = async (res: Response) =>
		(
			(await res.json()) as { messages: { role: string; content: string }[] }
		).messages
			.filter((m) => m.role === "user")
			.map((m) => m.content);
	return { inbox: await texts(inbox), widget: await texts(widget) };
}

const messagesOf = (conversationId: string) =>
	sqlite
		.prepare(
			"SELECT content FROM message WHERE conversation_id = ? AND role = 'user' ORDER BY sequence",
		)
		.all(conversationId)
		.map((r) => (r as { content: string }).content);

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, "error").mockImplementation(() => {});
	sqlite = new DatabaseSync(":memory:");
	applyMigrations(sqlite);
	sqlite.exec(`
		INSERT INTO user (id,name,email) VALUES ('u1','U','u1@x.io');
		INSERT INTO workspace (id,name,owner_id) VALUES ('w1','W','u1');
		INSERT INTO member (id,workspace_id,user_id,role) VALUES ('mb1','w1','u1','owner');
		INSERT INTO project (id,workspace_id,name,public_key,inbound_email_local) VALUES ('p1','w1','P','pk1','in1');
		INSERT INTO conversation (id,project_id,client_id,email,updated_at) VALUES
			('old','p1','cl-1','visitor@example.org',100),
			('new','p1','cl-2','visitor@example.org',200);
		INSERT INTO message (id,conversation_id,role,content,sequence,email_message_id) VALUES
			('m1','old','admin','Hello',1,'sent-1@email.amazonses.com');
	`);
	vi.mocked(db).mockReturnValue(
		makeProxy(sqlite) as unknown as ReturnType<typeof db>,
	);
	shared = makeEnv();
	delivered = [];
	refused = new Set();
	resendDown = false;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			if (url !== "https://api.resend.com/emails") {
				return resendDown
					? new Response("down", { status: 500 })
					: Response.json(stored);
			}
			const { to } = JSON.parse(init!.body as string) as { to: string };
			await networkDelay();
			if (refused.has(to)) {
				return new Response("refused", { status: 500 });
			}
			delivered.push(to);
			return Response.json({ id: "e1" });
		}),
	);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("team mail through both providers", () => {
	it("reaches each inbox once, Resend first", async () => {
		expect((await viaResend()).status).toBe(200);
		await viaPloy();
		expect(delivered.sort()).toEqual(EVERYONE);
	});

	it("reaches each inbox once, Ploy first", async () => {
		await viaPloy();
		expect((await viaResend()).status).toBe(200);
		expect(delivered.sort()).toEqual(EVERYONE);
	});

	it("reaches each inbox once when both arrive at the same moment", async () => {
		const mail = { idInHeaders: true };
		await Promise.allSettled([viaResend(mail), viaPloy(mail)]);
		// The one that came second was told to try again.
		expect((await viaResend(mail)).status).toBe(200);
		await viaPloy();
		expect(delivered.sort()).toEqual(EVERYONE);
	});

	it.each(["resend", "ploy"])(
		"goes to contact@llmgateway.io once and to nobody else when that is the team inbox, first: %s",
		async (first) => {
			shared = makeEnv({ SUPPORT_FORWARD_TO: "contact@llmgateway.io" });
			if (first === "resend") {
				expect((await viaResend()).status).toBe(200);
				await viaPloy();
			} else {
				await viaPloy();
				expect((await viaResend()).status).toBe(200);
			}
			expect(delivered).toEqual(["contact@llmgateway.io"]);
		},
	);

	it("is not lost when Resend cannot send: Ploy's copy goes out", async () => {
		refused = new Set([TEAM]);
		const res = await viaResend({ idInHeaders: true });
		expect(delivered.sort()).toEqual(COPIES);
		await viaPloy();
		expect(delivered.sort()).toEqual(EVERYONE);
		expect(res.status).toBe(503);
	});

	it("leaves the email to Ploy when Resend cannot load its body", async () => {
		resendDown = true;
		expect((await viaResend()).status).toBe(503);
		expect(delivered).toEqual([]);
	});

	it("is taken over after a run that was stopped halfway", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const stopped = ployMessage();
		stopped.forward.mockReturnValue(new Promise(() => {}));
		void handlePloyEmail(stopped, shared, { waitUntil: vi.fn() });
		await vi.waitFor(() => expect(stopped.forward).toHaveBeenCalled());

		// Ploy's second attempt still finds the claim, its third takes over.
		vi.setSystemTime(Date.now() + 30_000);
		await expect(viaPloy()).rejects.toThrow(/another run/);
		vi.setSystemTime(Date.now() + 120_000);
		await viaPloy();
		expect(delivered.sort()).toEqual(EVERYONE);
	});

	it("is not taken over while a slow send still runs", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		const slow = ployMessage();
		let finish = () => {};
		slow.forward.mockImplementation(
			(rcpt) =>
				new Promise<void>((resolve) => {
					finish = () => {
						delivered.push(rcpt);
						resolve();
					};
				}),
		);
		const first = handlePloyEmail(slow, shared, { waitUntil: vi.fn() });
		await vi.waitFor(() => expect(slow.forward).toHaveBeenCalled());

		for (let seconds = 0; seconds < 300; seconds += 30) {
			await vi.advanceTimersByTimeAsync(30_000);
		}
		await expect(viaPloy()).rejects.toThrow(/another run/);
		finish();
		await first;
		await viaPloy();
		expect(delivered.sort()).toEqual(EVERYONE);
	});

	it("is sent again after a timeout, even if the copy was already out", async () => {
		// Ploy gives up on a forward after 30 seconds and cannot say whether it
		// went out. A second copy to the team beats a customer email nobody sees.
		const timedOut = ployMessage();
		timedOut.forward.mockImplementation(async (rcpt) => {
			delivered.push(rcpt);
			throw Object.assign(new Error("temporarily unavailable"), {
				name: "PloyServiceUnavailableError",
				status: 503,
			});
		});
		await expect(
			handlePloyEmail(timedOut, shared, { waitUntil: vi.fn() }),
		).rejects.toThrow(/unavailable/);
		expect(console.error).toHaveBeenCalledWith(
			expect.stringContaining("in-1@visitor.example"),
		);

		await viaPloy();
		await viaPloy();
		expect(delivered.sort()).toEqual([...EVERYONE, TEAM].sort());
	});

	it("treats another Message-ID as another email", async () => {
		await viaPloy();
		await viaPloy({ id: "<in-2@visitor.example>" });
		expect(delivered).toHaveLength(4);
	});

	it("still goes out when the table is missing", async () => {
		sqlite.exec("DROP TABLE inbound_forward");
		await viaPloy();
		expect(delivered.sort()).toEqual(EVERYONE);
	});
});

describe("team mail through Ploy", () => {
	it("is forwarded with replies relayed", async () => {
		const message = ployMessage();
		await handlePloyEmail(message, makeEnv(), { waitUntil: vi.fn() });
		expect(message.forward).toHaveBeenCalledExactlyOnceWith(TEAM, undefined, {
			relayReplies: true,
			subjectTag: true,
		});
	});

	it("passes Ploy's own error on, so Ploy waits for its limit", async () => {
		const limit = Object.assign(new Error("limit"), {
			name: "EmailError",
			code: "recipient_rate_limited",
		});
		const message = ployMessage();
		message.forward.mockRejectedValueOnce(limit);
		await expect(
			handlePloyEmail(message, shared, { waitUntil: vi.fn() }),
		).rejects.toBe(limit);
		expect(delivered.sort()).toEqual(COPIES);
		await viaPloy();
		expect(delivered.sort()).toEqual(EVERYONE);
	});

	it("decodes sender and subject in the copies", async () => {
		await viaPloy({
			from: "=?utf-8?Q?J=C3=BCrgen?= <visitor@example.org>",
			subject: "=?utf-8?Q?Gr=C3=BC=C3=9Fe?=",
		});
		const sent = JSON.parse(
			vi.mocked(fetch).mock.calls[0]![1]!.body as string,
		) as { subject: string; text: string; reply_to: string };
		expect(sent.subject).toBe("Fwd: Grüße");
		expect(sent.text).toContain("From: Jürgen <visitor@example.org>");
		expect(sent.text).toContain("Still waiting");
		expect(sent.reply_to).toBe("visitor@example.org");
	});

	it.each([{}, { SUPPORT_FORWARD_TO: "team@clankersupport.com" }])(
		"throws without a usable team inbox, so Ploy keeps the mail: %o",
		async (vars) => {
			await expect(
				viaPloy({}, makeEnv(vars as Record<string, string>)),
			).rejects.toThrow(/SUPPORT_FORWARD_TO/);
			expect(delivered).toEqual([]);
		},
	);
});

describe("the team's answer to a forwarded mail", () => {
	it("is left to Ploy, not copied to the team again", async () => {
		const res = await viaResend({
			to: "support+ploy-0123456789abcdef0123@clankersupport.com",
		});
		expect(res.status).toBe(200);
		expect(delivered).toEqual([]);
	});
});

describe("a visitor's reply through both providers", () => {
	it.each(["resend", "ploy", "both"])(
		"is stored and shown once, first: %s",
		async (first) => {
			const mail = { to: REPLY, idInHeaders: first === "both" };
			if (first === "both") {
				const [res] = await Promise.all([viaResend(mail), viaPloy(mail)]);
				expect(res.status).toBe(200);
			} else if (first === "resend") {
				expect((await viaResend(mail)).status).toBe(200);
				await viaPloy(mail);
			} else {
				await viaPloy(mail);
				expect((await viaResend(mail)).status).toBe(200);
			}
			expect(messagesOf("new")).toEqual(["Still waiting"]);
			expect(await shown("new", "cl-2")).toEqual({
				inbox: ["Still waiting"],
				widget: ["Still waiting"],
			});
			expect(delivered).toEqual([]);
			expect(
				sqlite
					.prepare("SELECT message_count FROM conversation WHERE id = 'new'")
					.get(),
			).toEqual({ message_count: 1 });
		},
	);

	it("is stored by a retry after a run that was stopped halfway", async () => {
		vi.mocked(db).mockReturnValueOnce({
			query: { project: { findFirst: () => new Promise(() => {}) } },
		} as unknown as ReturnType<typeof db>);
		void viaPloy({ to: REPLY });
		await vi.waitFor(() => expect(db).toHaveBeenCalled());
		await viaPloy({ to: REPLY });
		expect(messagesOf("new")).toEqual(["Still waiting"]);
	});

	it("goes to the conversation it answers, not the newest one", async () => {
		const mail = {
			to: REPLY,
			inReplyTo: "<sent-1@email.amazonses.com>",
		};
		await viaPloy(mail);
		expect((await viaResend(mail)).status).toBe(200);
		expect(messagesOf("old")).toEqual(["Still waiting"]);
		expect(messagesOf("new")).toEqual([]);
	});

	it("is rejected without a conversation", async () => {
		sqlite.exec("DELETE FROM conversation");
		const message = ployMessage({ to: REPLY });
		await handlePloyEmail(message, makeEnv(), { waitUntil: vi.fn() });
		expect(message.setReject).toHaveBeenCalledWith("conversation not found");
	});
});

describe("an operator's reply by email", () => {
	const refusal = (code: string) =>
		Object.assign(new Error(code), { name: "EmailError", code });
	const post = async (env: Env, path: string, body: object) => {
		const res = await conversations.request(
			`/projects/p1/conversations/new/${path}`,
			{
				method: "POST",
				headers: { "x-workspace-id": "w1", "content-type": "application/json" },
				body: JSON.stringify(body),
			},
			env,
		);
		return { status: res.status, body: await res.json() };
	};
	const reply = (env: Env, content: string, replyId?: string) =>
		post(env, "reply", { content, replyId });
	/** The inbox's "Send the email" button. */
	const sendTheEmail = async (env: Env, replyId: string) =>
		(await post(env, "reply/email", { replyId })).body;
	const accepted = { id: "e1", messageId: "<e1@email.amazonses.com>" };
	const replies = () =>
		sqlite
			.prepare(
				"SELECT content FROM message WHERE conversation_id = 'new' AND role = 'admin' ORDER BY sequence",
			)
			.all()
			.map((r) => (r as { content: string }).content);
	const withPloy = (
		send: (message: { to: string; text: string }) => Promise<unknown>,
	) => {
		const env = makeEnv({ EMAIL_PROVIDER: "ploy" });
		env.EMAIL = { send } as unknown as EmailBinding;
		return env;
	};

	it("says why for the 11th email in an hour, and keeps the reply once", async () => {
		let sent = 0;
		const env = withPloy(async () => {
			if (sent === 10) {
				throw refusal("recipient_rate_limited");
			}
			sent += 1;
			return { id: `e${sent}`, messageId: `<e${sent}@email.amazonses.com>` };
		});
		for (let i = 1; i <= 10; i++) {
			expect((await reply(env, `Reply ${i}`)).body).toEqual({
				ok: true,
				emailSent: true,
			});
		}
		const id = crypto.randomUUID();
		expect(await reply(env, "Reply 11", id)).toEqual({
			status: 200,
			body: {
				ok: true,
				emailSent: false,
				emailError: "recipient_rate_limited",
			},
		});
		expect((await reply(env, "Reply 11", id)).body).toEqual({
			ok: true,
			repeated: true,
			email: "unsent",
		});
		expect(replies()).toEqual(
			Array.from({ length: 11 }, (_, i) => `Reply ${i + 1}`),
		);
	});

	it("says why for an address that bounced", async () => {
		const env = withPloy(async () => {
			throw refusal("recipient_suppressed");
		});
		expect(await reply(env, "Hello")).toEqual({
			status: 200,
			body: { ok: true, emailSent: false, emailError: "recipient_suppressed" },
		});
		expect(replies()).toEqual(["Hello"]);
	});

	it("is sent by the button when the first request broke off before its email, and only once", async () => {
		const id = crypto.randomUUID();
		sqlite
			.prepare(
				"INSERT INTO message (id,conversation_id,role,content,sequence,email_message_id) VALUES (?,'new','admin','On it',50,'m1@clankersupport.com')",
			)
			.run(await stableRowId("reply", "new", "u1", id));
		const send = vi.fn<(message: { text: string }) => Promise<unknown>>(
			async () => accepted,
		);
		const env = withPloy(send);
		expect((await reply(env, "On it", id)).body).toEqual({
			ok: true,
			repeated: true,
			email: "unsent",
		});
		expect(send).not.toHaveBeenCalled();

		await Promise.all([sendTheEmail(env, id), sendTheEmail(env, id)]);
		expect(await sendTheEmail(env, id)).toEqual({ ok: true, emailSent: true });
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0][0].text).toBe("On it");
		expect((await reply(env, "On it", id)).body).toEqual({
			ok: true,
			repeated: true,
			email: "sent",
		});
		expect(replies()).toEqual(["On it"]);
	});

	it("is not sent a second time when the first email went out but its answer got lost", async () => {
		// Ploy gives up after 30 seconds; the email can be out all the same.
		const send = vi.fn(async () => {
			throw Object.assign(new Error("temporarily unavailable"), {
				name: "PloyServiceUnavailableError",
				status: 503,
			});
		});
		const env = withPloy(send);
		const id = crypto.randomUUID();
		const unconfirmed = {
			ok: true,
			emailSent: false,
			emailError: "unconfirmed",
		};
		expect((await reply(env, "On it", id)).body).toEqual(unconfirmed);
		// Not even much later: this claim does not run out.
		sqlite.exec("UPDATE inbound_forward SET claimed_at = 1");
		expect((await reply(env, "On it", id)).body).toEqual({
			ok: true,
			repeated: true,
			email: "unconfirmed",
		});
		expect(await sendTheEmail(env, id)).toEqual(unconfirmed);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("is not sent by the button while the first request still sends", async () => {
		let finish!: () => void;
		const send = vi.fn(async () => {
			await new Promise<void>((r) => (finish = r));
			return accepted;
		});
		const env = withPloy(send);
		const id = crypto.randomUUID();
		const first = reply(env, "On it", id);
		await vi.waitFor(() => expect(send).toHaveBeenCalled());
		expect(await sendTheEmail(env, id)).toMatchObject({ emailSent: false });
		finish();
		expect((await first).body).toEqual({ ok: true, emailSent: true });
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("can be sent by the button after a refusal", async () => {
		const send = vi.fn(async (): Promise<unknown> => accepted);
		send.mockRejectedValueOnce(refusal("recipient_rate_limited"));
		const env = withPloy(send);
		const id = crypto.randomUUID();
		await reply(env, "On it", id);
		expect(await sendTheEmail(env, id)).toEqual({ ok: true, emailSent: true });
		expect(await sendTheEmail(env, id)).toEqual({ ok: true, emailSent: true });
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("is kept but not emailed when the claim cannot be stored", async () => {
		sqlite.exec("DROP TABLE inbound_forward");
		const send = vi.fn(async () => accepted);
		expect((await reply(withPloy(send), "On it")).body).toEqual({
			ok: true,
			emailSent: false,
			emailError: "send_failed",
		});
		expect(send).not.toHaveBeenCalled();
		expect(replies()).toEqual(["On it"]);
	});

	it("has no email to send for a reply nobody stored", async () => {
		const send = vi.fn(async () => accepted);
		expect(
			await post(withPloy(send), "reply/email", {
				replyId: crypto.randomUUID(),
			}),
		).toMatchObject({ status: 404 });
		expect(send).not.toHaveBeenCalled();
	});
});

describe("without SUPPORT_FORWARD_TO", () => {
	it("handles every delivery like before and does not touch the new table", async () => {
		const env = makeEnv({});
		sqlite.exec("DROP TABLE inbound_forward");
		expect((await viaResend({}, env)).status).toBe(200);
		expect((await viaResend({}, env)).status).toBe(200);
		expect(delivered.sort()).toEqual([...COPIES, ...COPIES].sort());
		expect((await viaResend({ to: REPLY }, env)).status).toBe(200);
		expect((await viaResend({ to: REPLY }, env)).status).toBe(200);
		expect(messagesOf("new")).toHaveLength(2);
		expect(console.error).not.toHaveBeenCalled();
	});
});

describe("sendEmail with Ploy", () => {
	it("drops our Message-ID and returns the one Ploy chose", async () => {
		const send = vi.fn(async () => ({
			id: "e1",
			messageId: "<abc@email.amazonses.com>",
		}));
		const env = {
			vars: { EMAIL_PROVIDER: "ploy", RESEND_API_KEY: "unused" },
			EMAIL: { send },
		} as unknown as Env;
		const sent = await sendEmail(env, {
			to: "visitor@example.org",
			subject: "Hello",
			html: "<p>Hello</p>",
			replyTo: "reply+abc123@clankersupport.com",
			headers: { "Message-ID": "<ours@clankersupport.com>", "X-Test": "1" },
		});
		expect(sent).toEqual({ id: "e1", messageId: "abc@email.amazonses.com" });
		expect(send).toHaveBeenCalledWith(
			expect.objectContaining({
				replyTo: "reply+abc123@clankersupport.com",
				headers: { "X-Test": "1" },
			}),
		);
	});
});
