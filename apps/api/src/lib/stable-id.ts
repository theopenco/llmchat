export async function sha256Hex(...parts: string[]) {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(parts.join("\n")),
	);
	return [...new Uint8Array(digest)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/** A row id that is the same whenever the same thing arrives again, so the
 * primary key refuses to store it twice. */
export async function stableRowId(...parts: string[]) {
	const hex = await sha256Hex(...parts);
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		hex.slice(12, 16),
		hex.slice(16, 20),
		hex.slice(20, 32),
	].join("-");
}
