import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";

import InboxPage from "./page";

import type { Tag } from "./_components/types";

beforeAll(() => {
	Element.prototype.scrollIntoView = vi.fn();
	Element.prototype.hasPointerCapture ??= () => false;
});

// Stable router.replace spy (hoisted with the mock) so the onboarding-redirect
// guard can be asserted at the real incident call site.
const routerReplace = vi.hoisted(() => vi.fn());
// router.push + useSearchParams mirror the real App Router contract the page
// relies on: a push to the same route only changes the query string, and
// useSearchParams re-renders subscribers with the new params (no remount).
const navListeners = vi.hoisted(() => new Set<() => void>());
const navigate = vi.hoisted(() => (url: string) => {
	window.history.pushState(null, "", url);
	for (const l of navListeners) l();
});
vi.mock("next/navigation", async () => {
	const { useSyncExternalStore } = await import("react");
	return {
		useRouter: () => ({ replace: routerReplace, push: navigate }),
		useSearchParams: () => {
			const search = useSyncExternalStore(
				(cb: () => void) => {
					navListeners.add(cb);
					return () => navListeners.delete(cb);
				},
				() => window.location.search,
				() => "",
			);
			return new URLSearchParams(search);
		},
	};
});

// Admin in a workspace with a project, so the inbox renders (not onboarding) and
// the "Manage tags" affordance is available.
vi.mock("@/lib/workspace", () => ({
	useWorkspace: () => ({
		workspaces: [{ id: "ws1", name: "Acme" }],
		workspaceId: "ws1",
		role: "admin",
		canManage: true,
		isLoading: false,
	}),
}));

// The real client keeps a timer that fires after the test environment is gone,
// which fails the run now and then.
vi.mock("@/lib/auth-client", () => ({
	useSession: () => ({ data: null }),
}));

vi.mock("@/lib/analytics", () => ({
	track: vi.fn(),
	ANALYTICS_EVENTS: new Proxy({}, { get: () => "evt" }),
}));

vi.mock("sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

// Only the transport is mocked; ApiError / describeApiError stay real.
vi.mock("@/lib/api", async (orig) => ({
	...(await orig<typeof import("@/lib/api")>()),
	api: vi.fn(),
}));

// MessageThread (imported by the page) pulls useStickToBottom from the widget;
// the thread isn't rendered in this test, but the import must resolve.
vi.mock("@llmchat/widget/chat", () => ({
	useStickToBottom: () => ({
		containerRef: { current: null },
		atBottom: true,
		scrollToBottom: vi.fn(),
	}),
}));

/** Every api() call, in order, so we can assert what the list refetched with. */
let calls: { path: string; method: string }[];
let tagsState: Tag[];

function convPage(path: string) {
	// Reflect the filter in the payload just enough to be realistic; the test
	// asserts on the request URL, not these rows.
	const url = new URL(`http://x${path}`);
	const filtered = url.searchParams.get("tagIds");
	const tags =
		filtered && filtered.includes("t1")
			? [{ id: "t1", name: "Billing", color: "#6366f1" }]
			: tagsState.find((t) => t.id === "t1")
				? [{ id: "t1", name: "Billing", color: "#6366f1" }]
				: [];
	return {
		conversations: [
			{
				id: "c1",
				name: "Bob",
				email: null,
				ipAddress: null,
				userAgent: null,
				messageCount: 1,
				escalatedAt: null,
				archivedAt: null,
				createdAt: "2026-06-16T05:00:00.000Z",
				updatedAt: "2026-06-16T05:00:00.000Z",
				csatRating: null,
				tags,
			},
		],
		nextCursor: null,
	};
}

function setupApi() {
	calls = [];
	tagsState = [
		{ id: "t1", name: "Billing", color: "#6366f1", count: 2 },
		{ id: "t2", name: "Bug", color: "#ef4444", count: 0 },
	];
	vi.mocked(api).mockImplementation(
		async (path: string, opts: { method?: string } = {}) => {
			const method = opts.method ?? "GET";
			calls.push({ path, method });
			if (path === "/api/projects")
				return { projects: [{ id: "p1", name: "Bot", brandColor: "#000000" }] };
			if (path === "/api/tags") return { tags: tagsState };
			if (path.startsWith("/api/projects/p1/conversations/stats"))
				return { total: 1, escalated: 0, resolved: 0, avgRating: null };
			// Thread-detail GET (the windowed message thread for an open conversation)
			// — only fetched once a conversation is selected (e.g. via a deep link).
			if (
				method === "GET" &&
				/^\/api\/projects\/p1\/conversations\/c1(\?|$)/.test(path)
			)
				return {
					conversation: {
						id: "c1",
						name: "Bob",
						email: null,
						ipAddress: null,
						userAgent: null,
						messageCount: 1,
						escalatedAt: null,
						archivedAt: null,
						createdAt: "2026-06-16T05:00:00.000Z",
						updatedAt: "2026-06-16T05:00:00.000Z",
						csatRating: null,
						summary: null,
					},
					messages: [],
					hasOlder: false,
				};
			if (path.startsWith("/api/projects/p1/conversations"))
				return convPage(path);
			if (method === "DELETE" && path === "/api/tags/t1") {
				tagsState = tagsState.filter((t) => t.id !== "t1");
				return { ok: true };
			}
			return {};
		},
	);
}

function renderInbox() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<InboxPage />
		</QueryClientProvider>,
	);
}

const listCalls = () =>
	calls.filter(
		(c) =>
			c.method === "GET" &&
			c.path.startsWith("/api/projects/p1/conversations") &&
			!c.path.includes("/stats"),
	);

beforeEach(() => {
	vi.clearAllMocks();
	setupApi();
	// Reset the URL between tests so deep-link state never leaks across them.
	window.history.replaceState(null, "", "/inbox");
});

describe("InboxPage — deleting a filtered tag reconciles the filter", () => {
	it("drops the deleted tag id from the active filter and refetches the list without it", async () => {
		const user = userEvent.setup();
		renderInbox();

		// The inbox is ready once the project + tags have loaded.
		await screen.findByRole("heading", { name: "Inbox" });
		await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));

		// Open the (collapsed) Filters panel — the tag/status chips live there now.
		await user.click(screen.getByRole("button", { name: /filters/i }));

		// Click the "Billing" tag chip → it becomes the active filter and the list
		// refetches scoped to it.
		await user.click(await screen.findByRole("button", { name: "Billing" }));
		await waitFor(() =>
			expect(listCalls().some((c) => c.path.includes("tagIds=t1"))).toBe(true),
		);
		// The Billing chip now reads as the active filter.
		expect(screen.getByRole("button", { name: "Billing" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);

		// Open Manage tags and delete the currently-filtered "Billing" tag.
		await user.click(screen.getByRole("button", { name: /manage/i }));
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Delete Billing" }),
		);
		const confirm = await screen.findByRole("alertdialog");
		// Record where the call log is BEFORE the delete so we only inspect refetches
		// that happen afterwards.
		const before = calls.length;
		await user.click(within(confirm).getByRole("button", { name: "Delete" }));

		// 1) The list refetched with the CORRECTED filter: after the delete, a
		//    conversations request fires with the deleted tag id gone from the filter
		//    (no tagIds at all, since it was the only selection) — the list ends up
		//    scoped without the dangling id.
		const postList = () =>
			calls
				.slice(before)
				.filter(
					(c) =>
						c.method === "GET" &&
						c.path.startsWith("/api/projects/p1/conversations") &&
						!c.path.includes("/stats"),
				);
		await waitFor(() => {
			const post = postList();
			// A corrected refetch (no tagIds) happened on the new key.
			expect(post.some((c) => !c.path.includes("tagIds"))).toBe(true);
		});
		// No transient stale request: NO post-delete list call carries the deleted
		// tag id (the redundant conversations invalidation was dropped, so the stale
		// key is never refetched).
		expect(postList().every((c) => !c.path.includes("tagIds=t1"))).toBe(true);

		// 2) No dangling filter id in the UI either: close the (modal) manage dialog
		//    and the toolbar filter no longer shows an active selection.
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
		);
		expect(screen.getByRole("button", { name: "All" })).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Billing" }),
		).not.toBeInTheDocument();
	});
});

describe("InboxPage — ⌘K deep link", () => {
	it("?project=&c= opens that conversation's thread (selects c1 from the URL)", async () => {
		// A deep link from the ⌘K palette (or a shared thread URL).
		window.history.replaceState(null, "", "/inbox?project=p1&c=c1");
		renderInbox();

		await screen.findByRole("heading", { name: "Inbox" });

		// The deep link selected c1 → the windowed thread for c1 is fetched. (No
		// click happened; selection came purely from the URL.)
		await waitFor(() =>
			expect(
				calls.some(
					(c) =>
						c.method === "GET" &&
						/^\/api\/projects\/p1\/conversations\/c1(\?|$)/.test(c.path),
				),
			).toBe(true),
		);
		// The open conversation's name shows in the thread header.
		expect(await screen.findAllByText("Bob")).not.toHaveLength(0);
	});

	it("a later ?project=&c= push (notification bell click) opens that thread without a remount", async () => {
		renderInbox();
		await screen.findByRole("heading", { name: "Inbox" });
		await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));

		// Simulate the bell's router.push while the inbox is already mounted: a
		// same-route navigation that only changes the query string.
		act(() => navigate("/inbox?project=p1&c=c1"));

		// The changed params select c1 → its windowed thread is fetched and the
		// visitor name shows in the thread header.
		await waitFor(() =>
			expect(
				calls.some(
					(c) =>
						c.method === "GET" &&
						/^\/api\/projects\/p1\/conversations\/c1(\?|$)/.test(c.path),
				),
			).toBe(true),
		);
		expect(await screen.findAllByText("Bob")).not.toHaveLength(0);
	});

	it("selecting a conversation syncs the open thread to the URL (shareable)", async () => {
		renderInbox();
		await screen.findByRole("heading", { name: "Inbox" });
		await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));

		// No conversation is open yet → the URL carries no ?c=.
		expect(window.location.search).not.toContain("c=c1");

		const user = userEvent.setup();
		await user.click(await screen.findByText("Bob"));

		// Selecting c1 mirrors it into the URL so the thread is shareable / the ⌘K
		// deep link round-trips.
		await waitFor(() => expect(window.location.search).toContain("c=c1"));
		expect(window.location.search).toContain("project=p1");
	});
});

// The named incident path: the inbox wires `projectsLoaded: projects.isSuccess`
// inline (page.tsx) then redirects to /onboarding only on "needs-onboarding".
// These render-level tests pin that wiring at the real call site — a wrong VALUE
// (e.g. a future `projectsLoaded: true`) compiles but would reintroduce the
// paying-customer bounce / duplicate-workspace bug, and would fail here.
describe("InboxPage — onboarding redirect guards on the projects fetch outcome", () => {
	it("does NOT redirect to /onboarding when the projects fetch FAILS (no false bounce)", async () => {
		vi.mocked(api).mockImplementation(async (path: string, opts = {}) => {
			calls.push({ path, method: opts.method ?? "GET" });
			// A failed projects fetch reports zero projects too — must NOT be read as
			// an empty workspace and bounce the user (where rebuilding dupes a ws).
			if (path === "/api/projects") throw new Error("projects fetch failed");
			if (path === "/api/tags") return { tags: tagsState };
			return {};
		});
		renderInbox();
		// Let the failed query settle (retry:false → straight to error).
		await waitFor(() =>
			expect(calls.some((c) => c.path === "/api/projects")).toBe(true),
		);
		// Give the redirect effect time to (wrongly) fire, then assert it never did.
		await new Promise((r) => setTimeout(r, 30));
		expect(routerReplace).not.toHaveBeenCalledWith("/onboarding");
	});

	it("DOES redirect a genuinely-empty workspace (successful fetch, zero projects) to /onboarding", async () => {
		vi.mocked(api).mockImplementation(async (path: string, opts = {}) => {
			calls.push({ path, method: opts.method ?? "GET" });
			if (path === "/api/projects") return { projects: [] };
			if (path === "/api/tags") return { tags: tagsState };
			return {};
		});
		renderInbox();
		await waitFor(() =>
			expect(routerReplace).toHaveBeenCalledWith("/onboarding"),
		);
	});
});

describe("InboxPage — a reply whose email was refused", () => {
	it("clears the composer and warns, so the reply is not sent twice", async () => {
		const answer = vi.mocked(api).getMockImplementation()!;
		vi.mocked(api).mockImplementation(async (path, opts) =>
			path.endsWith("/reply")
				? {
						ok: true,
						emailSent: false,
						emailError: "recipient_rate_limited",
					}
				: answer(path, opts),
		);
		const user = userEvent.setup();
		renderInbox();
		await user.click(await screen.findByText("Bob"));
		const box = await screen.findByPlaceholderText(/^reply/i);
		await user.type(box, "On it");
		await user.click(screen.getByRole("button", { name: /^send/i }));

		await waitFor(() =>
			expect(toast.warning).toHaveBeenCalledWith(
				"Reply saved, but the email was not sent",
				{ description: expect.stringContaining("too many emails") },
			),
		);
		expect(toast.success).not.toHaveBeenCalled();
		expect(box).toHaveValue("");
	});
});

describe("InboxPage — sending a reply again after an error", () => {
	it("keeps the draft's id, so the api can store it once", async () => {
		const answer = vi.mocked(api).getMockImplementation()!;
		const sent: { content: string; replyId: string }[] = [];
		vi.mocked(api).mockImplementation(async (path, opts) => {
			if (!path.endsWith("/reply")) return answer(path, opts);
			sent.push(opts!.body as (typeof sent)[number]);
			if (sent.length === 1) throw new Error("connection lost");
			return sent.length === 2 ? { ok: true, repeated: true } : { ok: true };
		});
		const user = userEvent.setup();
		renderInbox();
		await user.click(await screen.findByText("Bob"));
		const box = await screen.findByPlaceholderText(/^reply/i);
		const send = () =>
			user.click(screen.getByRole("button", { name: /^send/i }));
		await user.type(box, "On it");
		await send();
		await waitFor(() => expect(toast.error).toHaveBeenCalled());
		expect(box).toHaveValue("On it");
		await send();
		await waitFor(() =>
			expect(toast.warning).toHaveBeenCalledWith(
				"This reply was already saved",
				{ description: expect.stringContaining("may not have been emailed") },
			),
		);
		expect(sent[1]).toEqual(sent[0]);

		// The same words as a new reply are a new reply.
		await user.type(box, "On it");
		await send();
		await waitFor(() => expect(sent).toHaveLength(3));
		expect(sent[2]!.replyId).not.toBe(sent[0]!.replyId);
	});
});

describe("InboxPage — a reply that was already saved", () => {
	const sendTwice = async (email: "unsent" | "sent") => {
		const answer = vi.mocked(api).getMockImplementation()!;
		const posts: { path: string; body: unknown }[] = [];
		vi.mocked(api).mockImplementation(async (path, opts) => {
			if (!/\/reply(\/email)?$/.test(path)) return answer(path, opts);
			posts.push({ path, body: opts!.body });
			if (posts.length === 1) throw new Error("connection lost");
			return posts.length === 2
				? { ok: true, repeated: true, email }
				: { ok: true, emailSent: true };
		});
		const user = userEvent.setup();
		renderInbox();
		await user.click(await screen.findByText("Bob"));
		await user.type(await screen.findByPlaceholderText(/^reply/i), "On it");
		const send = () =>
			user.click(screen.getByRole("button", { name: /^send/i }));
		await send();
		await waitFor(() => expect(toast.error).toHaveBeenCalled());
		await send();
		return posts;
	};

	it("offers to send the email that never started", async () => {
		const posts = await sendTwice("unsent");
		await waitFor(() => expect(toast.warning).toHaveBeenCalled());
		const [title, options] = vi.mocked(toast.warning).mock.calls[0];
		expect(title).toBe("This reply was already saved");
		const action = options!.action as {
			label: string;
			onClick: () => void;
		};
		expect(action.label).toBe("Send the email");
		act(() => action.onClick());
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith("Email sent"),
		);
		expect(posts[2]).toEqual({
			path: `${posts[0].path}/email`,
			body: { replyId: (posts[0].body as { replyId: string }).replyId },
		});
	});

	it("offers nothing when the email is out", async () => {
		await sendTwice("sent");
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith("Reply sent"),
		);
		expect(toast.warning).not.toHaveBeenCalled();
	});
});

describe("InboxPage — internal-note mode routes to the notes endpoint, never /reply", () => {
	// THE S1 hazard test: if the composer's note mode ever fell through to the
	// reply mutation, the note would hit /reply — which emails the visitor when
	// an address is on file. The mode branch must target /notes exclusively.
	it("sends the draft to POST …/notes (and never touches …/reply) in note mode", async () => {
		const user = userEvent.setup();
		renderInbox();

		// Open the seeded conversation so the composer mounts.
		await user.click(await screen.findByText("Bob"));
		const noteTab = await screen.findByRole("button", {
			name: /internal note/i,
		});
		await user.click(noteTab);

		await user.type(
			await screen.findByPlaceholderText(/add an internal note/i),
			"VIP — comp the order",
		);
		await user.click(screen.getByRole("button", { name: /add note/i }));

		await waitFor(() =>
			expect(
				calls.some(
					(c) =>
						c.method === "POST" &&
						c.path === "/api/projects/p1/conversations/c1/notes",
				),
			).toBe(true),
		);
		expect(
			calls.some((c) => c.method === "POST" && c.path.endsWith("/reply")),
		).toBe(false);
	});
});
