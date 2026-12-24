import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "@/lib/db";
import { sendEmail } from "@/lib/email";
import { insertMessage } from "@/lib/messages";

import { handlePloyEmail } from "./inbound-email";

import type { Env } from "@/env";

vi.mock("@/lib/db", () => ({ db: vi.fn() }));
vi.mock("@/lib/messages", () => ({ insertMessage: vi.fn() }));

const TEAM = "team@example.com";

function makeEnv(vars: Record<string, string> = { SUPPORT_FORWARD_TO: TEAM }) {
	const store = new Map<string, string>();
	return {
		vars,
		STATE: {
			get: async (key: string) => store.get(key) ?? null,
			set: async (key: string, value: string) => {
				store.set(key, value);
			},
		},
	} as unknown as Env;
}

function makeMessage(to: string, id = "<in-1@visitor.example>") {
	const mime = [
		"From: Visitor <visitor@example.org>",
		`To: ${to}`,
		"Subject: Re: your message",
		`Message-ID: ${id}`,
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Still waiting",
		"",
	].join("\r\n");
	return {
		from: "visitor@example.org",
		to,
		headers: new Headers({
			from: "Visitor <visitor@example.org>",
			subject: "Re: your message",
			"message-id": id,
		}),
		raw: new Response(mime).body!,
		rawSize: mime.length,
		setReject: vi.fn(),
		forward: vi.fn(async () => {}),
		reply: vi.fn(),
	} satisfies PloyEmailMessage;
}

const ctx = { waitUntil: vi.fn() };

function mockConversation(found: boolean) {
	vi.mocked(db).mockReturnValue({
		query: {
			project: {
				findFirst: async () => ({ id: "p1", workspaceId: "w1" }),
			},
			conversation: {
				findFirst: async () =>
					found ? { id: "c1", clientId: "client-1" } : undefined,
			},
		},
	} as unknown as ReturnType<typeof db>);
}

beforeEach(() => vi.clearAllMocks());

describe("handlePloyEmail", () => {
	it("forwards team mail once, with replies relayed", async () => {
		const env = makeEnv();
		const first = makeMessage("support@clankersupport.com");
		await handlePloyEmail(first, env, ctx);
		expect(first.forward).toHaveBeenCalledExactlyOnceWith(TEAM, undefined, {
			relayReplies: true,
			subjectTag: true,
		});

		const again = makeMessage("sales@clankersupport.com");
		await handlePloyEmail(again, env, ctx);
		expect(again.forward).not.toHaveBeenCalled();
	});

	it("also copies team mail to the addresses in the code", async () => {
		const send = vi.fn(async (_options: EmailSendOptions) => ({
			id: "e1",
			messageId: "<abc@email.amazonses.com>",
		}));
		const env = makeEnv({ SUPPORT_FORWARD_TO: TEAM, EMAIL_PROVIDER: "ploy" });
		env.EMAIL = { send } as unknown as EmailBinding;
		await handlePloyEmail(
			makeMessage("support@clankersupport.com"),
			env,
			ctx,
		);
		expect(send).toHaveBeenCalledTimes(2);
		for (const [options] of send.mock.calls) {
			expect(options.to).not.toBe(TEAM);
			expect(options.replyTo).toBe("visitor@example.org");
			expect(options.text).toContain("Still waiting");
		}
	});

	it("throws without a team inbox, so Ploy keeps the mail and retries", async () => {
		const message = makeMessage("support@clankersupport.com");
		await expect(handlePloyEmail(message, makeEnv({}), ctx)).rejects.toThrow(
			/SUPPORT_FORWARD_TO/,
		);
	});

	it("forwards again after a failed forward", async () => {
		const env = makeEnv();
		const failing = makeMessage("support@clankersupport.com");
		failing.forward.mockRejectedValueOnce(new Error("quota_exceeded"));
		await expect(handlePloyEmail(failing, env, ctx)).rejects.toThrow();

		const retry = makeMessage("support@clankersupport.com");
		await handlePloyEmail(retry, env, ctx);
		expect(retry.forward).toHaveBeenCalledOnce();
	});

	it("adds a reply+ email to its conversation once and never forwards it", async () => {
		mockConversation(true);
		const env = makeEnv();
		const message = makeMessage("reply+abc123@clankersupport.com");
		await handlePloyEmail(message, env, ctx);
		await handlePloyEmail(
			makeMessage("reply+abc123@clankersupport.com"),
			env,
			ctx,
		);
		expect(insertMessage).toHaveBeenCalledExactlyOnceWith(env, {
			conversationId: "c1",
			role: "user",
			content: "Still waiting",
		});
		expect(message.forward).not.toHaveBeenCalled();
	});

	it("rejects a reply+ email without a conversation", async () => {
		mockConversation(false);
		const message = makeMessage("reply+abc123@clankersupport.com");
		await handlePloyEmail(message, makeEnv(), ctx);
		expect(message.setReject).toHaveBeenCalledWith("conversation not found");
		expect(insertMessage).not.toHaveBeenCalled();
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
