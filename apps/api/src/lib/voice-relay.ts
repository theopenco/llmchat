/**
 * The server's end of a voice call. The browser talks to us, we talk to LLM
 * Gateway, and only sound passes from the browser to the model. Model,
 * instructions, tools and every other session setting are sent from here, so a
 * visitor can neither read nor change them.
 */

export const REALTIME_MODEL = "gpt-realtime";
const REALTIME_VOICE = "marin";
/** Must be a model LLM Gateway lists for realtime transcription. */
const TRANSCRIPTION_MODEL = "gpt-4o-transcribe";
const PCM = { type: "audio/pcm", rate: 24_000 };

/** A support call that runs longer is stuck or abuse. */
export const MAX_CALL_MS = 10 * 60_000;
/** Nobody speaks. An open microphone sends frames in a silent room too, so
 * only the gateway's events count: it reports speech and answers. */
export const IDLE_MS = 2 * 60_000;
/** Base64 characters. The widget's largest frame is about half of it. */
export const MAX_FRAME_CHARS = 65_536;
/** One second of 24 kHz PCM16 in base64. */
const CHARS_PER_SECOND = 64_000;
/** Sound may run this far ahead of the clock, for bursts on a bad network. */
const AHEAD_SECONDS = 10;

/** workerd's WebSocket; the DOM type has no accept(). */
export interface ServerSocket {
	accept(): void;
	send(data: string): void;
	close(): void;
	addEventListener(
		type: "message" | "close" | "error",
		listener: (event: { data?: unknown }) => void,
	): void;
}

function parseEvent(data: unknown): Record<string, unknown> | null {
	if (typeof data !== "string") {
		return null;
	}
	try {
		const event: unknown = JSON.parse(data);
		return event && typeof event === "object"
			? (event as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** Open the call to LLM Gateway with the operator key. Null when refused. */
export async function connectRealtime(
	base: string,
	apiKey: string,
): Promise<ServerSocket | null> {
	const res = (await fetch(
		`${base}/realtime?model=${encodeURIComponent(REALTIME_MODEL)}`,
		{ headers: { upgrade: "websocket", authorization: `Bearer ${apiKey}` } },
	)) as Response & { webSocket?: ServerSocket | null };
	if (!res.webSocket) {
		console.error(
			`voice: realtime connect failed (${res.status})`,
			await res.text().catch(() => ""),
		);
		return null;
	}
	return res.webSocket;
}

export function relayVoiceCall(
	browser: ServerSocket,
	gateway: ServerSocket,
	instructions: string,
): void {
	const toGateway = (event: unknown) => gateway.send(JSON.stringify(event));
	let configured = false;
	let ended = false;
	const startedAt = Date.now();
	let audioChars = 0;
	const end = () => {
		if (ended) {
			return;
		}
		ended = true;
		clearTimeout(maxTimer);
		clearTimeout(idleTimer);
		for (const socket of [browser, gateway]) {
			try {
				socket.close();
			} catch {
				// Already closed.
			}
		}
	};

	const maxTimer = setTimeout(end, MAX_CALL_MS);
	let idleTimer = setTimeout(end, IDLE_MS);
	let speaking = false;
	const active = () => {
		clearTimeout(idleTimer);
		idleTimer = setTimeout(end, IDLE_MS);
	};

	browser.addEventListener("message", ({ data }) => {
		if (typeof data === "string" && data.length > MAX_FRAME_CHARS) {
			end();
			return;
		}
		const event = parseEvent(data);
		// Sound is the only thing a browser may send, rebuilt field by field.
		if (
			ended ||
			!configured ||
			event?.type !== "input_audio_buffer.append" ||
			typeof event.audio !== "string"
		) {
			return;
		}
		// Sound sent faster than it can be spoken would fit hours of paid audio
		// into the time limit.
		audioChars += event.audio.length;
		const seconds = (Date.now() - startedAt) / 1000 + AHEAD_SECONDS;
		if (audioChars > seconds * CHARS_PER_SECOND) {
			end();
			return;
		}
		toGateway({ type: "input_audio_buffer.append", audio: event.audio });
	});

	gateway.addEventListener("message", ({ data }) => {
		const event = parseEvent(data);
		if (ended || !event) {
			return;
		}
		if (event.type === "input_audio_buffer.speech_started") {
			speaking = true;
			clearTimeout(idleTimer);
		} else if (event.type === "input_audio_buffer.speech_stopped") {
			speaking = false;
		}
		// Late response events must not restart idle while the visitor speaks.
		if (!speaking) {
			active();
		}
		if (!String(event.type).startsWith("session.")) {
			browser.send(data as string);
			return;
		}
		// Session events echo the instructions, so the browser only learns that
		// the call is ready.
		if (event.type !== "session.updated" || configured) {
			return;
		}
		configured = true;
		browser.send(JSON.stringify({ type: "session.updated" }));
		// A separate update: if transcription is refused, the call still works.
		toGateway({
			type: "session.update",
			session: {
				type: "realtime",
				audio: {
					input: {
						format: PCM,
						turn_detection: { type: "server_vad" },
						transcription: { model: TRANSCRIPTION_MODEL },
					},
				},
			},
		});
		// The greeting.
		toGateway({ type: "response.create" });
	});

	for (const socket of [browser, gateway]) {
		socket.addEventListener("close", end);
		socket.addEventListener("error", end);
	}
	gateway.accept();
	browser.accept();

	toGateway({
		type: "session.update",
		session: {
			type: "realtime",
			instructions,
			tools: [],
			audio: {
				input: { format: PCM, turn_detection: { type: "server_vad" } },
				output: { format: PCM, voice: REALTIME_VOICE },
			},
		},
	});
}
