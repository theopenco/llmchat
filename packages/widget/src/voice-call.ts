/**
 * Live AI voice call over LLM Gateway's realtime API (Scale-only premium).
 *
 * The widget asks the api for a one-time ticket (`POST /v1/voice/session`,
 * plan-gated and rate-limited there) and opens a WebSocket to the api with it.
 * The api relays the call to the gateway and sets the whole session itself:
 * from here only microphone audio goes up. Audio is base64 PCM16 inside JSON
 * events, both directions.
 */

/** The realtime API's native PCM rate. Mic input is resampled to this before
 * appending; output deltas are decoded at this rate. */
export const REALTIME_SAMPLE_RATE = 24_000;

// ScriptProcessor block size: a power of two; ~85ms at 48kHz. Big enough to
// keep the event loop light, small enough for conversational latency.
const CAPTURE_BUFFER_SIZE = 4096;

// Half-duplex echo gate. The agent's voice plays through WebAudio, which
// Chrome's echo canceller does NOT cancel (it only covers WebRTC/media-element
// output) — so on speakers the mic hears the agent back, server VAD reads the
// echo as visitor speech, barges in on the answer, and the model ends up
// responding to a garbled recording of itself. While agent audio is playing,
// only frames at least this loud (RMS) pass — a deliberate, close-to-the-mic
// interruption clears it; speaker echo and room noise don't. Off-air (agent
// silent) every frame passes, so normal turns lose nothing.
const BARGE_IN_RMS = 0.07;

/** Root-mean-square level of a capture frame — the loudness measure behind the
 * barge-in gate. 0 for an empty frame. Exported for tests. */
export function frameRms(samples: Float32Array): number {
	if (samples.length === 0) {
		return 0;
	}
	let sum = 0;
	for (let i = 0; i < samples.length; i++) {
		sum += samples[i] * samples[i];
	}
	return Math.sqrt(sum / samples.length);
}

export interface VoiceSessionInfo {
	url: string;
	/** Opens this one call, within a minute. */
	clientSecret: string;
}

/** The api refused (or failed) to mint a session — carries the HTTP status so
 * the UI can distinguish "plan gate" (402), "budget hit" (429), and "gateway
 * down" (502) instead of blaming the microphone. */
export class VoiceSessionError extends Error {
	constructor(public readonly status: number) {
		super(`voice session request failed (${status})`);
	}
}

/** Mint a voice session via the api. Throws VoiceSessionError on any non-OK
 * response — including the 402 that means the plan lost voice between config
 * load and the click. */
export async function requestVoiceSession(
	apiUrl: string,
	body: { projectKey: string; clientId: string },
): Promise<VoiceSessionInfo> {
	const res = await fetch(`${apiUrl}/v1/voice/session`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		throw new VoiceSessionError(res.status);
	}
	const data = (await res.json()) as {
		url?: unknown;
		clientSecret?: unknown;
	};
	if (typeof data.url !== "string" || typeof data.clientSecret !== "string") {
		throw new Error("voice session response malformed");
	}
	return { url: data.url, clientSecret: data.clientSecret };
}

/** Float32 [-1,1] samples → base64 of little-endian PCM16 — the realtime
 * `input_audio_buffer.append` payload. Chunked btoa: a spread/apply over a
 * whole utterance would blow the argument limit. */
export function floatToPcm16Base64(samples: Float32Array): string {
	const pcm = new Int16Array(samples.length);
	for (let i = 0; i < samples.length; i++) {
		const s = Math.max(-1, Math.min(1, samples[i]));
		pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
	}
	const bytes = new Uint8Array(pcm.buffer);
	let binary = "";
	const CHUNK = 0x8000;
	for (let i = 0; i < bytes.length; i += CHUNK) {
		binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
	}
	return btoa(binary);
}

/** Base64 PCM16 (an output_audio delta) → Float32 [-1,1] samples. Typed over
 * a plain ArrayBuffer so the result feeds copyToChannel without a cast. */
export function pcm16Base64ToFloat(b64: string): Float32Array<ArrayBuffer> {
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	const pcm = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
	const out = new Float32Array(pcm.length);
	for (let i = 0; i < pcm.length; i++) {
		out[i] = pcm[i] / (pcm[i] < 0 ? 0x8000 : 0x7fff);
	}
	return out;
}

/** Linear resampler for the mic path. Browsers don't all honor a 24kHz
 * AudioContext, so capture runs at the context's native rate and lands here.
 * Identity when the rates already match. */
export function resampleLinear(
	samples: Float32Array<ArrayBuffer>,
	fromRate: number,
	toRate: number,
): Float32Array<ArrayBuffer> {
	if (fromRate === toRate || samples.length === 0) {
		return samples;
	}
	const outLength = Math.max(
		1,
		Math.round((samples.length * toRate) / fromRate),
	);
	const out = new Float32Array(outLength);
	const step = (samples.length - 1) / Math.max(1, outLength - 1);
	for (let i = 0; i < outLength; i++) {
		const pos = i * step;
		const lo = Math.floor(pos);
		const hi = Math.min(samples.length - 1, lo + 1);
		const frac = pos - lo;
		out[i] = samples[lo] * (1 - frac) + samples[hi] * frac;
	}
	return out;
}

// How long the client waits for the api's session.updated before declaring the
// call unusable. Generous against slow
// networks; the alternative to giving up is a live call with NO operator
// instructions, which is never acceptable.
export const SETUP_ACK_TIMEOUT_MS = 5_000;

// ── Call transcript ─────────────────────────────────────────────────────────

export interface TranscriptEntry {
	role: "user" | "assistant";
	content: string;
}

/**
 * Assembles the call transcript from realtime events, in CONVERSATION order —
 * which is not arrival order: the visitor's input transcription (Whisper) often
 * completes AFTER the agent's answer has already streamed its own transcript.
 * Items are therefore anchored when the conversation item is announced
 * (conversation.item.added/created) and their text filled in as transcripts
 * land. Output deltas are kept as a fallback so a call that ends mid-response
 * still captures the partial answer. Pure; exported for tests.
 */
export class TranscriptRecorder {
	private order: string[] = [];
	private items = new Map<
		string,
		{ role: "user" | "assistant"; text: string; deltas: string }
	>();

	/** Anchor (or fetch) an item slot. First sight fixes its position — an
	 * item announced late (transcript before item.added) appends at the end,
	 * which is the best remaining guess. */
	private ensure(itemId: string, role: "user" | "assistant") {
		let item = this.items.get(itemId);
		if (!item) {
			item = { role, text: "", deltas: "" };
			this.items.set(itemId, item);
			this.order.push(itemId);
		}
		return item;
	}

	addItem(itemId: string, role: "user" | "assistant") {
		this.ensure(itemId, role);
	}

	appendAssistantDelta(itemId: string, delta: string) {
		this.ensure(itemId, "assistant").deltas += delta;
	}

	setText(itemId: string, role: "user" | "assistant", text: string) {
		this.ensure(itemId, role).text = text;
	}

	/** The transcript so far: conversation order, final text where it exists,
	 * accumulated deltas otherwise, empty items dropped. */
	entries(): TranscriptEntry[] {
		return this.order
			.map((id) => this.items.get(id)!)
			.map((item) => ({
				role: item.role,
				content: (item.text || item.deltas).trim(),
			}))
			.filter((e) => e.content.length > 0);
	}
}

// keepalive fetch (the transport that survives page dismissal) caps the body
// at 64KB; stay safely under it. Recent turns win — on a support call the end
// (the resolution) matters more than a long middle.
const TRANSCRIPT_POST_MAX_ENTRY_CHARS = 2_000;
const TRANSCRIPT_POST_MAX_BYTES = 56_000;

/** Bound a transcript for the wire: per-entry cap, then drop OLDEST entries
 * until the JSON payload fits the keepalive budget. Pure; exported for tests. */
export function boundTranscriptForPost(
	entries: TranscriptEntry[],
): TranscriptEntry[] {
	let bounded = entries.map((e) => ({
		role: e.role,
		content:
			e.content.length > TRANSCRIPT_POST_MAX_ENTRY_CHARS
				? e.content.slice(0, TRANSCRIPT_POST_MAX_ENTRY_CHARS)
				: e.content,
	}));
	while (
		bounded.length > 1 &&
		new TextEncoder().encode(JSON.stringify(bounded)).length >
			TRANSCRIPT_POST_MAX_BYTES
	) {
		bounded = bounded.slice(1);
	}
	return bounded;
}

/** Best-effort POST of the finished call's transcript. keepalive so the
 * request survives the page being dismissed mid-flush (the pagehide path). */
export async function postVoiceTranscript(
	apiUrl: string,
	body: {
		projectKey: string;
		clientId: string;
		callId: string;
		entries: TranscriptEntry[];
	},
): Promise<void> {
	try {
		await fetch(`${apiUrl}/v1/voice/transcript`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				...body,
				entries: boundTranscriptForPost(body.entries),
			}),
			keepalive: true,
		});
	} catch {
		// Transcript delivery is best-effort — never surface an error for it.
	}
}

export type VoiceCallStatus =
	| "connecting"
	| "listening"
	| "speaking"
	| "ended"
	// Terminal: the session refused (or never acknowledged) the configuring
	// session.update that carries the operator's instructions. The call is
	// closed rather than run ungrounded — an absent feature is honest, a
	// hallucinating one is not.
	| "unavailable"
	| "error";

interface VoiceCallHandlers {
	onStatus: (status: VoiceCallStatus) => void;
	/** Fired exactly once, at call teardown (hang-up, server close, error) —
	 * with the full transcript in conversation order. Never fired for an empty
	 * transcript (e.g. a call that failed setup). */
	onTranscript?: (entries: TranscriptEntry[]) => void;
}

/**
 * One live call: mic → WebSocket up, audio deltas → speaker down. Server VAD
 * runs turn-taking (the gateway detects speech end and responds on its own);
 * a `speech_started` event is the visitor barging in, so scheduled playback is
 * cancelled immediately. `stop()` is idempotent and releases everything —
 * socket, mic, audio context.
 */
export class VoiceCallClient {
	private ws: WebSocket | null = null;
	private ctx: AudioContext | null = null;
	private stream: MediaStream | null = null;
	private processor: ScriptProcessorNode | null = null;
	private source: MediaStreamAudioSourceNode | null = null;
	private playing: AudioBufferSourceNode[] = [];
	private nextPlayTime = 0;
	private speakingUntil: ReturnType<typeof setTimeout> | null = null;
	private setupTimeout: ReturnType<typeof setTimeout> | null = null;
	/** True once session.updated confirmed the instructions were applied. Until
	 * then no greeting is requested and no mic audio is appended — the model
	 * must never take a turn before it is grounded. */
	private configured = false;
	private stopped = false;
	private micMuted = false;
	/** Everything said on the call, assembled from transcript events. */
	private recorder = new TranscriptRecorder();
	private transcriptFlushed = false;

	constructor(
		private session: VoiceSessionInfo,
		private handlers: VoiceCallHandlers,
	) {}

	async start(): Promise<void> {
		this.handlers.onStatus("connecting");
		// Mic first: a permission denial should fail the call before any socket
		// or gateway spend exists.
		this.stream = await navigator.mediaDevices.getUserMedia({
			audio: { echoCancellation: true, noiseSuppression: true },
		});
		// stop() may have run while the permission prompt was open — with no
		// stream to release yet, it couldn't stop these tracks. Without this
		// re-check the call would come up headless: live hot mic, open socket,
		// no UI owning either.
		if (this.stopped) {
			this.stream.getTracks().forEach((t) => t.stop());
			this.stream = null;
			return;
		}
		// Ask for the realtime rate; fall back to the device default and
		// resample in the capture callback (see resampleLinear).
		try {
			this.ctx = new AudioContext({ sampleRate: REALTIME_SAMPLE_RATE });
		} catch {
			this.ctx = new AudioContext();
		}

		await new Promise<void>((resolve, reject) => {
			const ws = new WebSocket(this.session.url, [
				"realtime",
				`openai-insecure-api-key.${this.session.clientSecret}`,
			]);
			this.ws = ws;
			ws.addEventListener("open", () => {
				// stop() during the connect handshake: close and bow out.
				if (this.stopped) {
					ws.close();
					resolve();
					return;
				}
				// The api configures the session. Nothing happens here until its
				// session.updated says the operator's instructions were applied:
				// the capture callback drops frames until then. If that never
				// comes, the call is torn down as "unavailable" instead of running
				// without them.
				this.setupTimeout = setTimeout(
					() => this.failSetup(),
					SETUP_ACK_TIMEOUT_MS,
				);
				this.startCapture();
				// Status stays "connecting" until the ack — the capture gate is
				// dropping every frame, and claiming "Listening…" here would be
				// a lie the visitor can see.
				resolve();
			});
			ws.addEventListener("message", (e) => this.handleEvent(e));
			ws.addEventListener("error", () => {
				if (!this.stopped) {
					this.handlers.onStatus("error");
				}
				reject(new Error("voice socket failed"));
			});
			ws.addEventListener("close", () => {
				if (!this.stopped) {
					this.stopped = true;
					this.releaseAudio();
					this.flushTranscript();
					// A server-side close BEFORE the session was configured is a
					// failed setup, not a finished call — "Call ended" would tell
					// the visitor a call happened.
					this.handlers.onStatus(this.configured ? "ended" : "unavailable");
				}
			});
		});
	}

	/** Mute keeps the socket + VAD session alive and simply stops appending
	 * mic audio — resuming is instant. */
	setMuted(muted: boolean) {
		this.micMuted = muted;
	}

	/** The transcript recorded so far (conversation order). */
	transcript(): TranscriptEntry[] {
		return this.recorder.entries();
	}

	/** Hand the transcript to the owner exactly once, at teardown. Empty
	 * transcripts (failed setup, silent call) are never delivered. */
	private flushTranscript() {
		if (this.transcriptFlushed) {
			return;
		}
		this.transcriptFlushed = true;
		const entries = this.recorder.entries();
		if (entries.length > 0) {
			this.handlers.onTranscript?.(entries);
		}
	}

	stop() {
		if (this.stopped) {
			return;
		}
		this.stopped = true;
		try {
			this.ws?.close();
		} catch {
			// Already closed/failed — releasing the audio below is what matters.
		}
		this.releaseAudio();
		this.flushTranscript();
		this.handlers.onStatus("ended");
	}

	/** Terminal setup failure: the configuring session.update was rejected or
	 * never acknowledged. Close everything and surface "unavailable" — the one
	 * state this client refuses to be in is a live, ungrounded call. */
	private failSetup() {
		if (this.stopped) {
			return;
		}
		this.stopped = true;
		try {
			this.ws?.close();
		} catch {
			// Already closed/failed — releasing the audio below is what matters.
		}
		this.releaseAudio();
		this.handlers.onStatus("unavailable");
	}

	private releaseAudio() {
		if (this.setupTimeout) {
			clearTimeout(this.setupTimeout);
			this.setupTimeout = null;
		}
		this.cancelPlayback();
		this.processor?.disconnect();
		this.source?.disconnect();
		this.stream?.getTracks().forEach((t) => t.stop());
		void this.ctx?.close().catch(() => {});
		this.processor = null;
		this.source = null;
		this.stream = null;
		this.ctx = null;
	}

	private startCapture() {
		if (!this.ctx || !this.stream) {
			return;
		}
		this.source = this.ctx.createMediaStreamSource(this.stream);
		// ScriptProcessor over AudioWorklet on purpose: a worklet needs a module
		// URL, which a single-file IIFE embed can't ship without Blob-URL
		// gymnastics that some CSPs block. Deprecated but universally supported.
		this.processor = this.ctx.createScriptProcessor(CAPTURE_BUFFER_SIZE, 1, 1);
		this.processor.onaudioprocess = (e) => {
			if (this.micMuted || this.ws?.readyState !== WebSocket.OPEN) {
				return;
			}
			// No audio before the session.updated ack: an unconfigured session
			// answering committed speech is an ungrounded turn (same reference
			// behavior as the gateway's own playground client, which drops mic
			// frames until the session is live).
			if (!this.configured) {
				return;
			}
			const captured = e.inputBuffer.getChannelData(0);
			// Echo gate (see BARGE_IN_RMS): while the agent is audibly speaking,
			// drop frames that aren't loud enough to be a deliberate barge-in —
			// otherwise the speaker echo of the agent's own voice re-enters the
			// pipeline as "visitor speech" and derails the conversation.
			const agentSpeaking = (this.ctx?.currentTime ?? 0) < this.nextPlayTime;
			if (agentSpeaking && frameRms(captured) < BARGE_IN_RMS) {
				return;
			}
			const resampled = resampleLinear(
				captured,
				this.ctx?.sampleRate ?? REALTIME_SAMPLE_RATE,
				REALTIME_SAMPLE_RATE,
			);
			this.ws.send(
				JSON.stringify({
					type: "input_audio_buffer.append",
					audio: floatToPcm16Base64(resampled),
				}),
			);
		};
		this.source.connect(this.processor);
		// Chrome requires ScriptProcessor to be connected to a destination to
		// fire; it outputs silence (1-in/1-out with no writes).
		this.processor.connect(this.ctx.destination);
	}

	private handleEvent(e: MessageEvent) {
		if (typeof e.data !== "string") {
			return; // binary frames are rejected by the gateway anyway
		}
		let event: {
			type?: string;
			audio?: string;
			delta?: string;
			transcript?: string;
			item_id?: string;
			item?: { id?: string; type?: string; role?: string };
		};
		try {
			event = JSON.parse(e.data);
		} catch {
			return;
		}
		switch (event.type) {
			case "session.updated": {
				if (this.configured) {
					break;
				}
				// Instructions/voice are confirmed applied — the call is grounded.
				// Only now do mic frames flow (see startCapture) and the greeting
				// get requested.
				this.configured = true;
				if (this.setupTimeout) {
					clearTimeout(this.setupTimeout);
					this.setupTimeout = null;
				}
				this.handlers.onStatus("listening");
				break;
			}
			// ── Transcript assembly (see TranscriptRecorder) ────────────────
			case "conversation.item.added":
			case "conversation.item.created": {
				// Anchor the item's conversation position the moment it exists —
				// its transcript may land much later (Whisper lag).
				const item = event.item;
				if (
					item?.type === "message" &&
					typeof item.id === "string" &&
					(item.role === "user" || item.role === "assistant")
				) {
					this.recorder.addItem(item.id, item.role);
				}
				break;
			}
			case "conversation.item.input_audio_transcription.completed": {
				if (
					typeof event.item_id === "string" &&
					typeof event.transcript === "string"
				) {
					this.recorder.setText(event.item_id, "user", event.transcript);
				}
				break;
			}
			case "response.output_audio_transcript.delta": {
				// Kept as a fallback so hanging up mid-answer still captures the
				// partial reply; the .done text replaces it when it arrives.
				if (
					typeof event.item_id === "string" &&
					typeof event.delta === "string"
				) {
					this.recorder.appendAssistantDelta(event.item_id, event.delta);
				}
				break;
			}
			case "response.output_audio_transcript.done": {
				if (
					typeof event.item_id === "string" &&
					typeof event.transcript === "string"
				) {
					this.recorder.setText(event.item_id, "assistant", event.transcript);
				}
				break;
			}
			case "response.output_audio.delta": {
				if (typeof event.delta === "string") {
					this.schedulePlayback(event.delta);
				}
				break;
			}
			case "input_audio_buffer.speech_started": {
				// Barge-in: the visitor started talking over the agent — cut the
				// agent's queued audio right away (the server cancels its side).
				this.cancelPlayback();
				this.handlers.onStatus("listening");
				break;
			}
			case "error": {
				console.warn(
					"clanker voice: realtime error event",
					(event as { error?: { message?: string } }).error?.message ?? e.data,
				);
				// Before the session.updated ack, an error event is the upstream
				// rejecting our configuring update (oversized/invalid instructions
				// — no ack will ever come): tear the call down instead of letting
				// it run without the operator's instructions. After the ack the
				// session is grounded, so later errors stay non-fatal (fatal ones
				// surface via onclose).
				if (!this.configured) {
					this.failSetup();
				}
				break;
			}
			default:
				break;
		}
	}

	private schedulePlayback(deltaB64: string) {
		const ctx = this.ctx;
		if (!ctx || this.stopped) {
			return;
		}
		const samples = pcm16Base64ToFloat(deltaB64);
		if (samples.length === 0) {
			return;
		}
		// AudioBuffers carry their own rate — the context resamples on play, so
		// this stays correct even when the 24kHz context request fell back.
		const buffer = ctx.createBuffer(1, samples.length, REALTIME_SAMPLE_RATE);
		buffer.copyToChannel(samples, 0);
		const node = ctx.createBufferSource();
		node.buffer = buffer;
		node.connect(ctx.destination);
		const startAt = Math.max(ctx.currentTime, this.nextPlayTime);
		node.start(startAt);
		this.nextPlayTime = startAt + buffer.duration;
		this.playing.push(node);
		node.addEventListener("ended", () => {
			this.playing = this.playing.filter((n) => n !== node);
		});

		this.handlers.onStatus("speaking");
		// Flip back to "listening" when the scheduled tail drains. Each new
		// delta pushes the deadline out, so only the last one fires.
		if (this.speakingUntil) {
			clearTimeout(this.speakingUntil);
		}
		this.speakingUntil = setTimeout(
			() => {
				if (!this.stopped) {
					this.handlers.onStatus("listening");
				}
			},
			Math.max(0, (this.nextPlayTime - ctx.currentTime) * 1000) + 150,
		);
	}

	private cancelPlayback() {
		if (this.speakingUntil) {
			clearTimeout(this.speakingUntil);
			this.speakingUntil = null;
		}
		for (const node of this.playing) {
			try {
				node.stop();
			} catch {
				// Already ended — nothing to cut.
			}
		}
		this.playing = [];
		this.nextPlayTime = 0;
	}
}
