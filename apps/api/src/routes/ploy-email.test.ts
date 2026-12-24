// Both ways in for inbound email (Resend's webhook, Ploy's email() handler)
// against a REAL sqlite DB over the actual migrations: the once-only check and
// the conversation lookups are SQL, so mocks would prove nothing.

import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "@/lib/db";
import { sendEmail } from "@/lib/email";
import { applyMigrations, makeProxy } from "@/test/sqlite-rig";

import { handlePloyEmail, inboundEmail } from "./inbound-email";

import type { Env } from "@/env";

vi.mock("@/lib/db", () => ({ db: vi.fn() }));
vi.mock("@/lib/posthog", () => ({
	captureEvent: vi.fn(async () => {}),
	captureInBackground: vi.fn(),
}));

const TEAM = "team@example.com";
const COPIES = ["contact@luca-steeb.com", "haythamchhilif@gmail.com"];
const EVERYONE = [...COPIES, TEAM].sort();
const SUPPORT = "support@clankersupport.com";
const REPLY = "reply+in1@clankersupport.com";
const ID = "<in-1@visitor.example>";
const SECRET = `whsec_${btoa("inbound-webhook-signing-key-0001")}`;

let sqlite: DatabaseSync;
/** Who got a copy, from either provider, in order. */
let delivered: string[];
/** Recipients Resend's send API refuses. */
let refused: Set<string>;
let resendDown: boolean;

function makeEnv(vars: Record<string, string> = { SUPPORT_FORWARD_TO: TEAM }) {
	return {
		vars: {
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
			delivered.push(rcpt);
		}),
		reply: vi.fn(),
	} satisfies PloyEmailMessage;
}

const viaPloy = (mail: Mail = {}, env = makeEnv()) =>
	handlePloyEmail(ployMessage(mail), env, { waitUntil: vi.fn() });

/** The documented Resend flow: a webhook with metadata, then the email itself
 * from the API, with the Message-ID in `message_id` and not in `headers`. */
async function viaResend(
	{ to = SUPPORT, id = ID, text = "Still waiting", inReplyTo }: Mail = {},
	env = makeEnv(),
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
		headers: inReplyTo ? { "in-reply-to": inReplyTo } : {},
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
			// Let the other delivery run in between, like the network does.
			await new Promise((r) => setTimeout(r, 1));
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
		await Promise.allSettled([viaResend(), viaPloy()]);
		// The one that came second was told to try again.
		expect((await viaResend()).status).toBe(200);
		await viaPloy();
		expect(delivered.sort()).toEqual(EVERYONE);
	});

	it("is not lost when Resend cannot send: Ploy's copy goes out", async () => {
		refused = new Set([TEAM]);
		expect((await viaResend()).status).toBe(503);
		expect(delivered.sort()).toEqual(COPIES);
		await viaPloy();
		expect(delivered.sort()).toEqual(EVERYONE);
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
		void handlePloyEmail(stopped, makeEnv(), { waitUntil: vi.fn() });
		await vi.waitFor(() => expect(stopped.forward).toHaveBeenCalled());

		// Ploy's second attempt still finds the claim, its third takes over.
		vi.setSystemTime(Date.now() + 30_000);
		await expect(viaPloy()).rejects.toThrow(/another run/);
		vi.setSystemTime(Date.now() + 120_000);
		await viaPloy();
		expect(delivered.sort()).toEqual(EVERYONE);
	});

	it("treats another Message-ID as another email", async () => {
		await viaPloy();
		await viaPloy({ id: "<in-2@visitor.example>" });
		expect(delivered).toHaveLength(6);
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
			handlePloyEmail(message, makeEnv(), { waitUntil: vi.fn() }),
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
		"is stored once, first: %s",
		async (first) => {
			const mail = { to: REPLY };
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
			expect(delivered).toEqual([]);
			expect(
				sqlite
					.prepare("SELECT message_count FROM conversation WHERE id = 'new'")
					.get(),
			).toEqual({ message_count: 1 });
		},
	);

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
