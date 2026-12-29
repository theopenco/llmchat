const MAX_REDIRECTS = 5;

const PRIVATE_SUFFIXES = [
	".localhost",
	".local",
	".internal",
	".intranet",
	".lan",
	".corp",
	".home.arpa",
];

/**
 * Refuse a URL that points into a private network: loopback, link-local (cloud
 * metadata), private and reserved addresses, and internal names. It reads the
 * name only. A public name that resolves to a private address is refused by
 * Ploy, whose workers can reach public addresses only.
 */
export function assertSafeUrl(input: string | URL): URL {
	let u: URL;
	try {
		u = new URL(input);
	} catch {
		throw new Error("invalid URL");
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") {
		throw new Error(`unsupported protocol: ${u.protocol}`);
	}
	const host = u.hostname.toLowerCase().replace(/\.$/, "");

	if (host.startsWith("[")) {
		// Only global unicast, without the 6to4 and Teredo ranges, which carry an
		// IPv4 address inside.
		if (!/^\[[23]/.test(host) || /^\[(2002:|2001:0?:)/.test(host)) {
			throw new Error("blocked IP");
		}
		return u;
	}

	// The URL parser has already turned forms like 0x7f.1 or 2130706433 into
	// four decimal parts.
	const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/);
	if (v4) {
		const [a, b, c] = v4.slice(1).map(Number) as [number, number, number];
		if (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			a >= 224 ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 192 && b === 0 && c === 0) ||
			(a === 198 && (b === 18 || b === 19))
		) {
			throw new Error("blocked IP");
		}
		return u;
	}

	if (!host.includes(".") || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) {
		throw new Error("blocked host");
	}
	return u;
}

/** fetch() for a URL a user typed in: every redirect is checked like the first
 * address. */
export async function safeFetch(
	input: string,
	init: RequestInit,
): Promise<Response> {
	let url = assertSafeUrl(input);
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const res = await fetch(url.toString(), { ...init, redirect: "manual" });
		const location = res.headers.get("location");
		if (res.status < 300 || res.status > 399 || !location) {
			return res;
		}
		url = assertSafeUrl(new URL(location, url));
	}
	throw new Error("too many redirects");
}
