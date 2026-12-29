import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "@/lib/db";

import { projects } from "./projects";

// Header-driven fake session so requireSession/requireWorkspace/requireRole run
// for real without standing up Better Auth. `x-test-user` present ⇒ signed in.
vi.mock("@/auth", () => ({
	createAuth: () => ({
		api: {
			getSession: async ({
				headers,
				returnHeaders,
			}: {
				headers: Headers;
				returnHeaders?: boolean;
			}) => {
				const id = headers.get("x-test-user");
				const session = id ? { user: { id } } : null;
				// Mirror better-auth's real contract: returnHeaders wraps the session in
				// { headers, response } (requireSession forwards refreshed cookies from it).
				return returnHeaders
					? { headers: new Headers(), response: session }
					: session;
			},
		},
	}),
}));

vi.mock("@/lib/db", () => ({ db: vi.fn() }));

const ENV = { vars: {}, DB: {} } as unknown as Parameters<
	typeof projects.request
>[2];

interface State {
	/** Membership role for the requesting user, or undefined = not a member. */
	role?: "owner" | "admin" | "agent";
	existingProject?: Record<string, unknown>;
	/** Workspace plan for the cap/model-gating checks. Defaults to "scale"
	 * (max headroom, all models) so RBAC tests aren't gated by billing. */
	plan?: string;
	/** Existing project count for the project-cap check. Defaults to 0. */
	projectCount?: number;
	/** Rows the /projects/usage aggregate (select→from→where→groupBy) returns. */
	usageRows?: { projectId: string; n: number }[];
	/** Email the creating user's row carries — drives the notifyEmail default on
	 * create. `undefined` here means "use a default"; pass null to model a user
	 * with no email on record. */
	creatorEmail?: string | null;
	/** Uploaded agent-photo row, or undefined = none uploaded. */
	avatarRow?: { contentType: string; data: string; updatedAt: Date };
}

let insertSpy: ReturnType<typeof vi.fn>;
let deleteSpy: ReturnType<typeof vi.fn>;
let updateSpy: ReturnType<typeof vi.fn>;
/** The exact object handed to `.update().set(...)` on the last PATCH — lets a
 * test assert ONLY the provided fields are written (no defaulted siblings). */
let lastSetData: Record<string, unknown> | null;
/** The exact object handed to `.insert().values(...)` on the last create — lets
 * a test assert the notifyEmail default (and that explicit values survive). */
let lastInsertValues: Record<string, unknown> | null;

function mockDb(state: State) {
	lastInsertValues = null;
	insertSpy = vi.fn(() => ({
		values: (v: Record<string, unknown>) => {
			lastInsertValues = v;
			return {
				returning: async () => [{ id: "p_new", ...v }],
				// The avatar upload is an upsert (insert().values().onConflictDoUpdate).
				onConflictDoUpdate: async () => [],
			};
		},
	}));
	deleteSpy = vi.fn(() => ({ where: async () => [] }));
	lastSetData = null;
	updateSpy = vi.fn(() => ({
		set: (data: Record<string, unknown>) => {
			lastSetData = data;
			return {
				where: () => ({ returning: async () => [{ id: "p1", ...data }] }),
			};
		},
	}));
	const fake = {
		query: {
			member: {
				findFirst: async () => (state.role ? { role: state.role } : undefined),
			},
			project: {
				findFirst: async () => state.existingProject,
				findMany: async () => [{ id: "p1", name: "Existing" }],
			},
			workspace: {
				findFirst: async () => ({ plan: state.plan ?? "scale" }),
			},
			projectAvatar: {
				findFirst: async () => state.avatarRow,
			},
			// The create handler looks up the caller's own user row to seed the
			// notifyEmail default. `undefined` creatorEmail ⇒ a sensible default.
			user: {
				findFirst: async () => ({
					id: "u1",
					email:
						state.creatorEmail === undefined
							? "owner@acme.com"
							: state.creatorEmail,
				}),
			},
		},
		// Two select shapes:
		//  - projectCount: db.select({n}).from(...).where(...) — awaited directly.
		//  - usage:        db.select(...).from(...).where(...).groupBy(...).
		// So where() is both a thenable (count) and exposes groupBy (usage).
		select: () => ({
			from: () => ({
				where: () =>
					Object.assign(Promise.resolve([{ n: state.projectCount ?? 0 }]), {
						groupBy: async () => state.usageRows ?? [],
					}),
			}),
		}),
		insert: insertSpy,
		delete: deleteSpy,
		update: updateSpy,
	};
	vi.mocked(db).mockReturnValue(fake as unknown as ReturnType<typeof db>);
	return state;
}

function req(path: string, init: RequestInit = {}) {
	return projects.request(path, init, ENV);
}

const json = { "content-type": "application/json" };

beforeEach(() => vi.clearAllMocks());

describe("GET /projects/usage — 30-day per-project counts", () => {
	it("returns a { projectId: count } map for the workspace", async () => {
		mockDb({
			role: "agent",
			usageRows: [
				{ projectId: "p1", n: 12 },
				{ projectId: "p2", n: 3 },
			],
		});
		const res = await req("/projects/usage", {
			headers: { "x-test-user": "u1", "x-workspace-id": "ws_1" },
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ usage: { p1: 12, p2: 3 } });
	});

	it("is role-gated — a non-member gets 403, no aggregate", async () => {
		mockDb({}); // not a member
		const res = await req("/projects/usage", {
			headers: { "x-test-user": "u1", "x-workspace-id": "ws_1" },
		});
		expect(res.status).toBe(403);
	});
});

describe("RBAC — POST /projects (create)", () => {
	it("403s an agent (insufficient_role) and never inserts", async () => {
		mockDb({ role: "agent" });
		const res = await req("/projects", {
			method: "POST",
			headers: { "x-test-user": "u1", "x-workspace-id": "ws_1", ...json },
			body: JSON.stringify({ name: "Bot" }),
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "insufficient_role" });
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("lets an admin create", async () => {
		mockDb({ role: "admin" });
		const res = await req("/projects", {
			method: "POST",
			headers: { "x-test-user": "u1", "x-workspace-id": "ws_1", ...json },
			body: JSON.stringify({ name: "Bot" }),
		});
		expect(res.status).toBe(200);
		expect(insertSpy).toHaveBeenCalledTimes(1);
	});

	it("lets an owner create", async () => {
		mockDb({ role: "owner" });
		const res = await req("/projects", {
			method: "POST",
			headers: { "x-test-user": "u1", "x-workspace-id": "ws_1", ...json },
			body: JSON.stringify({ name: "Bot" }),
		});
		expect(res.status).toBe(200);
	});

	it("403s a non-member (forbidden) before touching the body", async () => {
		mockDb({}); // no role ⇒ not a member
		const res = await req("/projects", {
			method: "POST",
			headers: { "x-test-user": "u1", "x-workspace-id": "ws_1", ...json },
			body: JSON.stringify({ name: "Bot" }),
		});
		expect(res.status).toBe(403);
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("400s when no workspace is selected", async () => {
		mockDb({ role: "admin" });
		const res = await req("/projects", {
			method: "POST",
			headers: { "x-test-user": "u1", ...json },
			body: JSON.stringify({ name: "Bot" }),
		});
		expect(res.status).toBe(400);
	});
});

describe("Plan caps — POST /projects (create)", () => {
	const hdr = { "x-test-user": "u1", "x-workspace-id": "ws_1", ...json };

	it("402 project_limit_reached at the plan's project cap, never inserts", async () => {
		// Starter allows 2 projects; already at 2.
		mockDb({ role: "owner", plan: "starter", projectCount: 2 });
		const res = await req("/projects", {
			method: "POST",
			headers: hdr,
			body: JSON.stringify({ name: "Bot" }),
		});
		expect(res.status).toBe(402);
		expect(await res.json()).toMatchObject({ error: "project_limit_reached" });
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("402 model_not_allowed when a basic-only plan picks a premium model", async () => {
		mockDb({ role: "owner", plan: "starter", projectCount: 0 });
		const res = await req("/projects", {
			method: "POST",
			headers: hdr,
			body: JSON.stringify({ name: "Bot", model: "claude-opus-4-8" }),
		});
		expect(res.status).toBe(402);
		expect(await res.json()).toMatchObject({ error: "model_not_allowed" });
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("allows a premium model on an all-models plan", async () => {
		mockDb({ role: "owner", plan: "scale", projectCount: 0 });
		const res = await req("/projects", {
			method: "POST",
			headers: hdr,
			body: JSON.stringify({ name: "Bot", model: "claude-opus-4-8" }),
		});
		expect(res.status).toBe(200);
		expect(insertSpy).toHaveBeenCalledTimes(1);
	});

	it("blocks an unpaid (none) workspace from building — subscription_required, never inserts", async () => {
		// Hard paywall: no sub ⇒ can't build at all (server-side, non-bypassable).
		mockDb({ role: "owner", plan: "none", projectCount: 0 });
		const res = await req("/projects", {
			method: "POST",
			headers: hdr,
			body: JSON.stringify({ name: "Bot" }),
		});
		expect(res.status).toBe(402);
		expect(await res.json()).toMatchObject({ error: "subscription_required" });
		expect(insertSpy).not.toHaveBeenCalled();
	});
});

describe("notifyEmail default — escalation alerts work out of the box", () => {
	const hdr = { "x-test-user": "u1", "x-workspace-id": "ws_1", ...json };

	function create(body: Record<string, unknown>) {
		return req("/projects", {
			method: "POST",
			headers: hdr,
			body: JSON.stringify(body),
		});
	}

	it("seeds notifyEmail with the creating user's email when omitted (alerts fire on a fresh project)", async () => {
		mockDb({ role: "owner", creatorEmail: "owner@acme.com" });
		const res = await create({ name: "Bot" });
		expect(res.status).toBe(200);
		// The inserted row carries the owner's address, so /escalate's
		// `if (project.notifyEmail)` email path is live without any manual config.
		expect(lastInsertValues).toMatchObject({ notifyEmail: "owner@acme.com" });
	});

	it("respects an explicit notifyEmail at creation (default only fills an omitted field)", async () => {
		mockDb({ role: "owner", creatorEmail: "owner@acme.com" });
		const res = await create({ name: "Bot", notifyEmail: "ops@acme.com" });
		expect(res.status).toBe(200);
		expect(lastInsertValues).toMatchObject({ notifyEmail: "ops@acme.com" });
	});

	it("respects an explicit null (opting out of alerts is honored, not overwritten)", async () => {
		mockDb({ role: "owner", creatorEmail: "owner@acme.com" });
		const res = await create({ name: "Bot", notifyEmail: null });
		expect(res.status).toBe(200);
		expect(lastInsertValues).toMatchObject({ notifyEmail: null });
	});

	it("falls back to null when the creating user has no email on record", async () => {
		mockDb({ role: "owner", creatorEmail: null });
		const res = await create({ name: "Bot" });
		expect(res.status).toBe(200);
		expect(lastInsertValues).toMatchObject({ notifyEmail: null });
	});
});

describe("RBAC — read & delete", () => {
	it("lets an agent LIST projects (read is open to members)", async () => {
		mockDb({ role: "agent" });
		const res = await req("/projects", {
			method: "GET",
			headers: { "x-test-user": "u1", "x-workspace-id": "ws_1" },
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			projects: [{ id: "p1", name: "Existing" }],
		});
	});

	it("403s an agent deleting a project, never calls delete", async () => {
		mockDb({ role: "agent", existingProject: { id: "p1" } });
		const res = await req("/projects/p1", {
			method: "DELETE",
			headers: { "x-test-user": "u1", "x-workspace-id": "ws_1" },
		});
		expect(res.status).toBe(403);
		expect(deleteSpy).not.toHaveBeenCalled();
	});

	it("lets an admin delete an existing project", async () => {
		mockDb({ role: "admin", existingProject: { id: "p1" } });
		const res = await req("/projects/p1", {
			method: "DELETE",
			headers: { "x-test-user": "u1", "x-workspace-id": "ws_1" },
		});
		expect(res.status).toBe(200);
		expect(deleteSpy).toHaveBeenCalledTimes(1);
	});
});

describe("PATCH /projects/:id — partial update never clobbers siblings", () => {
	const hdr = { "x-test-user": "u1", "x-workspace-id": "ws_1", ...json };

	function patch(body: Record<string, unknown>) {
		return req("/projects/p1", {
			method: "PATCH",
			headers: hdr,
			body: JSON.stringify(body),
		});
	}

	// The core regression: editing ONE field must write ONLY that column. Before
	// the schema split, the create schema's defaults re-materialized every
	// defaulted field on a partial PATCH and wiped the untouched columns.
	it.each([
		["brandColor", "#abcabc"],
		["systemPrompt", "You are a helpful assistant."],
		["welcomeMessage", "Hey there!"],
		["knowledgeText", "some knowledge"],
		["model", "gpt-5.4-mini"],
		["escalationThreshold", 5],
		["name", "Renamed bot"],
		// notifyEmail stays editable after the create-time default is seeded.
		["notifyEmail", "newops@acme.com"],
	])("PATCH { %s } writes only that field to .set()", async (field, value) => {
		mockDb({ role: "admin", existingProject: { id: "p1" }, plan: "scale" });
		const res = await patch({ [field]: value });
		expect(res.status).toBe(200);
		// Exactly one column written — no defaulted siblings.
		expect(lastSetData).toEqual({ [field]: value });
	});

	it("PATCH { suggestedQuestions } writes only that field", async () => {
		mockDb({ role: "admin", existingProject: { id: "p1" } });
		const res = await patch({ suggestedQuestions: ["Pricing?", "Refunds?"] });
		expect(res.status).toBe(200);
		expect(lastSetData).toEqual({
			suggestedQuestions: ["Pricing?", "Refunds?"],
		});
	});

	it("400s more than 6 suggested questions (public-config payload stays bounded)", async () => {
		mockDb({ role: "admin", existingProject: { id: "p1" } });
		const res = await patch({
			suggestedQuestions: ["a", "b", "c", "d", "e", "f", "g"],
		});
		expect(res.status).toBe(400);
		expect(updateSpy).not.toHaveBeenCalled();
	});

	it("takes a Slack webhook on Slack's own host only", async () => {
		const bad = await patch({ slackWebhookUrl: "https://example.com/hook" });
		expect(bad.status).toBe(400);
		const ok = await patch({ slackWebhookUrl: "https://hooks.slack.com/x" });
		expect(ok.status).toBe(200);
	});

	it("400s a blank suggested question (trimmed empties are rejected)", async () => {
		mockDb({ role: "admin", existingProject: { id: "p1" } });
		const res = await patch({ suggestedQuestions: ["   "] });
		expect(res.status).toBe(400);
		expect(updateSpy).not.toHaveBeenCalled();
	});

	it("favorite toggle writes ONLY favorite (the worst clobber path)", async () => {
		mockDb({ role: "admin", existingProject: { id: "p1" } });
		const res = await patch({ favorite: true });
		expect(res.status).toBe(200);
		expect(lastSetData).toEqual({ favorite: true });
	});

	it("pin toggle writes ONLY pinned", async () => {
		mockDb({ role: "admin", existingProject: { id: "p1" } });
		const res = await patch({ pinned: true });
		expect(res.status).toBe(200);
		expect(lastSetData).toEqual({ pinned: true });
	});

	it("the model gate runs ONLY when model is in the request", async () => {
		// Starter disallows premium models. Editing brand color (no model key) must
		// NOT trip the gate — and must not write a model column.
		mockDb({ role: "admin", existingProject: { id: "p1" }, plan: "starter" });
		const ok = await patch({ brandColor: "#123123" });
		expect(ok.status).toBe(200);
		expect(lastSetData).toEqual({ brandColor: "#123123" });

		// Actually changing model to a premium one on starter is still gated.
		mockDb({ role: "admin", existingProject: { id: "p1" }, plan: "starter" });
		const blocked = await patch({ model: "claude-opus-4-8" });
		expect(blocked.status).toBe(402);
		expect(await blocked.json()).toMatchObject({ error: "model_not_allowed" });
		expect(updateSpy).not.toHaveBeenCalled();
	});

	it("403s an agent and never updates", async () => {
		mockDb({ role: "agent", existingProject: { id: "p1" } });
		const res = await patch({ brandColor: "#000000" });
		expect(res.status).toBe(403);
		expect(updateSpy).not.toHaveBeenCalled();
	});

	it("404s a project outside the caller's workspace, never updates", async () => {
		mockDb({ role: "admin", existingProject: undefined });
		const res = await patch({ brandColor: "#000000" });
		expect(res.status).toBe(404);
		expect(updateSpy).not.toHaveBeenCalled();
	});
});

describe("agent photo — /projects/:id/avatar", () => {
	// 8 PNG magic bytes / 4 JPEG-ish bytes — enough for the server-side sniff.
	const PNG_B64 = "iVBORw0KGgo=";
	const JPEG_B64 = "/9j/4A==";
	const AUTH = { "x-test-user": "u1", "x-workspace-id": "ws_1" };

	function putAvatar(body: unknown) {
		return req("/projects/p1/avatar", {
			method: "PUT",
			headers: { ...AUTH, ...json },
			body: JSON.stringify(body),
		});
	}

	it("uploads a verified image (upsert) and returns the new meta", async () => {
		mockDb({ role: "admin", existingProject: { id: "p1" } });
		const res = await putAvatar({ contentType: "image/png", data: PNG_B64 });
		expect(res.status).toBe(200);
		const body = (await res.json()) as { avatar: { contentType: string } };
		expect(body.avatar.contentType).toBe("image/png");
		expect(insertSpy).toHaveBeenCalled();
	});

	it("400s when the bytes are not the declared type — never stores a lie", async () => {
		mockDb({ role: "admin", existingProject: { id: "p1" } });
		// Declared PNG, actual JPEG bytes.
		const res = await putAvatar({ contentType: "image/png", data: JPEG_B64 });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: "invalid_image" });
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("400s malformed base64 without storing", async () => {
		mockDb({ role: "admin", existingProject: { id: "p1" } });
		const res = await putAvatar({
			contentType: "image/png",
			data: "not base64!!",
		});
		expect(res.status).toBe(400);
		expect(insertSpy).not.toHaveBeenCalled();
	});

	it("403s an agent on upload and delete (admin-gated like other writes)", async () => {
		mockDb({ role: "agent", existingProject: { id: "p1" } });
		const up = await putAvatar({ contentType: "image/png", data: PNG_B64 });
		expect(up.status).toBe(403);
		const del = await req("/projects/p1/avatar", {
			method: "DELETE",
			headers: AUTH,
		});
		expect(del.status).toBe(403);
		expect(insertSpy).not.toHaveBeenCalled();
		expect(deleteSpy).not.toHaveBeenCalled();
	});

	it("404s a project outside the workspace on every verb", async () => {
		mockDb({ role: "admin", existingProject: undefined });
		expect((await req("/projects/p9/avatar", { headers: AUTH })).status).toBe(
			404,
		);
		expect(
			(
				await req("/projects/p9/avatar", {
					method: "PUT",
					headers: { ...AUTH, ...json },
					body: JSON.stringify({ contentType: "image/png", data: PNG_B64 }),
				})
			).status,
		).toBe(404);
		expect(
			(await req("/projects/p9/avatar", { method: "DELETE", headers: AUTH }))
				.status,
		).toBe(404);
	});

	it("reports the uploaded state to any member; null when none", async () => {
		const updatedAt = new Date(1_755_000_000_000);
		mockDb({
			role: "agent",
			existingProject: { id: "p1" },
			avatarRow: { contentType: "image/png", data: PNG_B64, updatedAt },
		});
		const res = await req("/projects/p1/avatar", { headers: AUTH });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			avatar: { contentType: "image/png" },
		});

		mockDb({ role: "agent", existingProject: { id: "p1" } });
		const none = await req("/projects/p1/avatar", { headers: AUTH });
		expect(await none.json()).toEqual({ avatar: null });
	});

	it("removes the uploaded photo", async () => {
		mockDb({ role: "admin", existingProject: { id: "p1" } });
		const res = await req("/projects/p1/avatar", {
			method: "DELETE",
			headers: AUTH,
		});
		expect(res.status).toBe(200);
		expect(deleteSpy).toHaveBeenCalled();
	});
});
