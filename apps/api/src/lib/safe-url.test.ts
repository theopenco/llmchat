import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchUrlContent } from "./fetch-url";
import { assertSafeUrl, safeFetch } from "./safe-url";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("assertSafeUrl", () => {
	it.each([
		"http://169.254.169.254/latest/meta-data",
		"http://metadata.google.internal/",
		"http://metadata.google.internal./",
		"http://metadata/",
		"http://localhost:8080/",
		"http://localhost./",
		"http://db.local/",
		"http://127.0.0.1/",
		"http://2130706433/",
		"http://0x7f.1/",
		"http://0177.0.0.1/",
		"http://10.1.2.3/",
		"http://100.100.100.200/",
		"http://172.16.0.1/",
		"http://192.168.1.1/",
		"http://198.18.0.1/",
		"http://255.255.255.255/",
		"http://[::1]/",
		"http://[::]/",
		"http://[::ffff:169.254.169.254]/",
		"http://[64:ff9b::7f00:1]/",
		"http://[fd00:ec2::254]/",
		"http://[fe80::1]/",
		"http://[2002:7f00:1::]/",
		"ftp://example.com/",
		"file:///etc/passwd",
		"nonsense",
	])("refuses %s", (url) => {
		expect(() => assertSafeUrl(url)).toThrow();
	});

	it.each([
		"https://example.com/a?b=c",
		"http://8.8.8.8/",
		"https://172.32.0.1/",
		"https://[2606:4700::1111]/",
		"https://internal.example.com/",
	])("allows %s", (url) => {
		expect(assertSafeUrl(url).toString()).toBe(new URL(url).toString());
	});
});

describe("redirects", () => {
	const redirect = (location: string) =>
		new Response(null, { status: 302, headers: { location } });

	it("follows a redirect to a public page", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(redirect("/next"))
			.mockResolvedValueOnce(new Response("ok"));
		vi.stubGlobal("fetch", fetchMock);
		const res = await safeFetch("https://example.com/a", {});
		expect(await res.text()).toBe("ok");
		expect(fetchMock.mock.calls[1]![0]).toBe("https://example.com/next");
	});

	it("a knowledge source that redirects inside is refused, unfetched", async () => {
		const fetchMock = vi.fn(async (_url: string) =>
			redirect("http://169.254.169.254/latest/meta-data"),
		);
		vi.stubGlobal("fetch", fetchMock);
		await expect(fetchUrlContent("https://example.com/a")).rejects.toThrow(
			"blocked IP",
		);
		for (const [url] of fetchMock.mock.calls) {
			expect(url).toMatch(/^https:\/\/example\.com\//);
		}
	});

	it("gives up on a redirect loop", async () => {
		vi.stubGlobal("fetch", async () => redirect("https://example.com/a"));
		await expect(safeFetch("https://example.com/a", {})).rejects.toThrow(
			"too many redirects",
		);
	});
});
