// How Pi Roam reaches a Substrate sandbox, shared by the server and the session workers (both run in the Pi Roam pod,
// with its pod certificate mounted). Imports Node and no Pi Roam value, so either facet can use it.
//
// - The actor: one per sandbox thing, named from the thing's id (`actorOf`), in the configured atespace, made at its
//   first connect from the template of the sandbox's size (over ate-api-server's gRPC API). Each call has a deadline
//   and ends with the connect's signal.
// - The sizes: Substrate sizes an actor by its template, so each size is a template of its own, all of one image. A
//   resize suspends the actor and points it at the other size's template (`placeActor`): it resumes at the new size on
//   the next connect, with its durable files and without its running programs (Substrate restores a memory snapshot
//   only under the template it was taken under).
// - The stream: TLS to atenet-router's CONNECT listener with the pod's SPIFFE certificate, `CONNECT <actor>:80` (the
//   router resumes a suspended actor), then `GET /pi-env` with pi-env's token, which the actor's bridge upgrades. The
//   router carries only HTTP through its tunnels but forwards an upgraded stream as opaque bytes, so what follows the
//   upgrade is the daemon's stdin and stdout in pi-env's own framing.

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { constants as http2, connect as http2Connect } from "node:http2";
import { type ConnectionOptions, type TLSSocket, connect as tlsConnect } from "node:tls";

/** A sandbox size: its name, its actor template, and the CPU and memory that template gives (unknown: not shown). */
export type SandboxSize = {
	readonly name: string;
	readonly template: string;
	readonly cpuMillicores?: number;
	readonly memoryBytes?: number;
};

/** Where Substrate is and how to reach it, from the server's environment. */
export type SubstrateConfig = {
	readonly atespace: string;
	/** The sizes offered, the default first. */
	readonly sizes: readonly SandboxSize[];
	readonly port: number;
	readonly router: string;
	readonly api: string;
	readonly credentials: string;
	readonly trust: string;
};

/**
 * The configuration: `PI_SUBSTRATE_*` variables, else the defaults of a Pi Roam pod next to Substrate. The sizes are
 * `PI_SUBSTRATE_SIZES`, a JSON list of `SandboxSize`s; without it, one size of `PI_SUBSTRATE_TEMPLATE`.
 */
export function substrateConfig(): SubstrateConfig {
	const env = process.env;
	return {
		atespace: env.PI_SUBSTRATE_ATESPACE ?? "pi-sandboxes",
		sizes: sizesOf(env.PI_SUBSTRATE_SIZES, env.PI_SUBSTRATE_TEMPLATE ?? "pi-sandbox"),
		port: Number(env.PI_SUBSTRATE_PORT ?? 80),
		router: env.PI_SUBSTRATE_ROUTER ?? "atenet-router.ate-system.svc:8444",
		api: env.PI_SUBSTRATE_API ?? "api.ate-system.svc:443",
		credentials: env.PI_SUBSTRATE_CREDENTIALS ?? "/run/podidentity.podcert.ate.dev/credential-bundle.pem",
		trust: env.PI_SUBSTRATE_TRUST ?? "/run/servicedns.podcert.ate.dev/trust-bundle.pem",
	};
}

function sizesOf(text: string | undefined, template: string): SandboxSize[] {
	if (text === undefined || text === "") return [{ name: "standard", template }];
	const sizes: unknown = JSON.parse(text);
	const valid = (size: unknown): size is SandboxSize => {
		const s = size as Record<string, unknown>;
		const positive = (v: unknown) => v === undefined || (Number.isSafeInteger(v) && (v as number) > 0);
		return (
			typeof s?.name === "string" &&
			s.name !== "" &&
			typeof s.template === "string" &&
			s.template !== "" &&
			positive(s.cpuMillicores) &&
			positive(s.memoryBytes)
		);
	};
	if (!Array.isArray(sizes) || sizes.length === 0 || !sizes.every(valid)) {
		throw new Error("substrate: PI_SUBSTRATE_SIZES is not a list of {name, template, cpuMillicores?, memoryBytes?}");
	}
	if (new Set(sizes.map((s) => s.name)).size !== sizes.length)
		throw new Error("substrate: PI_SUBSTRATE_SIZES repeats a name");
	return sizes;
}

/** The size named `name`; the default for none, or for a size no longer offered. */
export function sizeOf(config: SubstrateConfig, name: string | undefined): SandboxSize {
	return config.sizes.find((size) => size.name === name) ?? config.sizes[0]!;
}

/** The actor of sandbox `machine`: a DNS label, the same on the server and every worker. */
export function actorOf(machine: string): string {
	return `pi-${createHash("sha256").update(machine).digest("hex").slice(0, 24)}`;
}

/** The file namespace of sandbox `machine`'s environments: the same on the server and workers. */
export function filesOf(machine: string): string {
	return `ate.substrate:${machine}`;
}

/** The pod certificate's files, read at each connect: the kubelet rotates them in place. */
function tlsOptions(config: SubstrateConfig, address: string): ConnectionOptions & { host: string; port: number } {
	// `host:port`, the host possibly an IPv6 address in brackets.
	const colon = address.lastIndexOf(":");
	const host = (colon < 0 ? address : address.slice(0, colon)).replace(/^\[(.*)\]$/, "$1");
	const port = colon < 0 ? "443" : address.slice(colon + 1);
	const bundle = readFileSync(config.credentials, "utf8");
	const key = bundle.match(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/)?.[0];
	const cert = bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)?.join("\n");
	if (key === undefined || cert === undefined)
		throw new Error(`substrate: no key or certificate in ${config.credentials}`);
	return {
		host,
		port: Number(port),
		servername: host,
		key,
		cert,
		ca: readFileSync(config.trust),
		minVersion: "TLSv1.3",
	};
}

// --- ate-api-server: three RPCs, their few fields encoded by hand (protobuf wire format, gRPC framing) ---

function varint(n: number): number[] {
	const out: number[] = [];
	while (n > 0x7f) {
		out.push((n & 0x7f) | 0x80);
		n >>>= 7;
	}
	out.push(n);
	return out;
}

/** A length-delimited field: a string or an embedded message. */
function field(number: number, value: string | Uint8Array): Uint8Array {
	const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
	return Uint8Array.from([...varint((number << 3) | 2), ...varint(bytes.length), ...bytes]);
}

const concat = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [...p]));

/** A varint field. */
function varintField(number: number, value: number): Uint8Array {
	return Uint8Array.from([...varint(number << 3), ...varint(value)]);
}

/** The fields of a message: each field number's values, a length-delimited one as bytes, a varint as a number. */
function fields(bytes: Uint8Array): Map<number, (Uint8Array | number)[]> {
	const found = new Map<number, (Uint8Array | number)[]>();
	let at = 0;
	const readVarint = (): number => {
		let value = 0;
		for (let shift = 1; ; shift *= 128) {
			if (at >= bytes.length) throw new Error("substrate: a truncated answer");
			const byte = bytes[at++]!;
			value += (byte & 0x7f) * shift;
			if (byte < 0x80) return value;
		}
	};
	const take = (length: number): Uint8Array => {
		const taken = bytes.subarray(at, at + length);
		at += length;
		return taken;
	};
	const readValue = (wire: number): Uint8Array | number => {
		switch (wire) {
			case 0:
				return readVarint();
			case 1:
				return take(8);
			case 2:
				return take(readVarint());
			case 5:
				return take(4);
			default:
				throw new Error(`substrate: an answer with wire type ${wire}`);
		}
	};
	while (at < bytes.length) {
		const key = readVarint();
		const number = Math.floor(key / 8);
		const value = readValue(key & 7);
		found.set(number, [...(found.get(number) ?? []), value]);
	}
	return found;
}

/** Field `number`'s first value of `message`, as a message, a string or a number. */
const sub = (message: Map<number, (Uint8Array | number)[]>, number: number) => {
	const value = message.get(number)?.[0];
	return value instanceof Uint8Array ? fields(value) : new Map<number, (Uint8Array | number)[]>();
};
const text = (message: Map<number, (Uint8Array | number)[]>, number: number) => {
	const value = message.get(number)?.[0];
	return value instanceof Uint8Array ? new TextDecoder().decode(value) : "";
};
const count = (message: Map<number, (Uint8Array | number)[]>, number: number) => {
	const value = message.get(number)?.[0];
	return typeof value === "number" ? value : 0;
};

/** `ObjectRef { atespace = 1; name = 2 }` (`ResourceMetadata` starts with the same two fields). */
const ref = (atespace: string, name: string): Uint8Array => concat(field(1, atespace), field(2, name));

const GRPC = { OK: 0, NOT_FOUND: 5, ALREADY_EXISTS: 6, FAILED_PRECONDITION: 9, ABORTED: 10 } as const;

/** How long one call to the API may take. */
const CALL_MS = 15_000;

/** `grpc-message`, percent-decoded as gRPC sends it; as it came when it isn't valid percent-encoding. */
function grpcMessage(value: unknown): string {
	const text = String(value ?? "");
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

/** Calls `Control/<method>` with `message`; its gRPC status, message and answer. Ends at `signal` or after `CALL_MS`. */
async function call(
	config: SubstrateConfig,
	method: string,
	message: Uint8Array,
	signal?: AbortSignal,
): Promise<{ code: number; text: string; body: Uint8Array }> {
	const deadline = AbortSignal.timeout(CALL_MS);
	const ended = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
	ended.throwIfAborted();
	const tls = tlsOptions(config, config.api);
	const session = http2Connect(`https://${tls.host}:${tls.port}`, tls);
	let abort = () => {};
	try {
		return await new Promise((resolve, reject) => {
			session.once("error", reject);
			const frame = new Uint8Array(5 + message.length);
			new DataView(frame.buffer).setUint32(1, message.length);
			frame.set(message, 5);
			const stream = session.request({
				":method": "POST",
				":path": `/substrate.ateapi.v1.Control/${method}`,
				"content-type": "application/grpc",
				te: "trailers",
			});
			abort = () => {
				stream.close(http2.NGHTTP2_CANCEL);
				reject(new Error(`substrate: ${method}: ${deadline.aborted ? `no answer in ${CALL_MS} ms` : "aborted"}`));
			};
			ended.addEventListener("abort", abort, { once: true });
			let headers: Record<string, unknown> = {};
			stream.on("response", (h) => {
				headers = h;
			});
			stream.on("trailers", (t) => {
				headers = { ...headers, ...t };
			});
			const chunks: Buffer[] = [];
			stream.on("data", (chunk: Buffer) => chunks.push(chunk));
			stream.on("error", reject);
			stream.on("end", () => {
				const code = Number(headers["grpc-status"] ?? -1);
				// One gRPC frame: a flag byte, a 4-byte length, the message.
				const body = Buffer.concat(chunks).subarray(5);
				resolve({ code, text: grpcMessage(headers["grpc-message"]), body });
			});
			stream.end(frame);
		});
	} finally {
		ended.removeEventListener("abort", abort);
		session.destroy();
	}
}

/** Makes actor `actor` from `template` unless it exists (one call: an existing one answers ALREADY_EXISTS). */
export async function ensureActor(
	config: SubstrateConfig,
	actor: string,
	template: string,
	signal?: AbortSignal,
): Promise<void> {
	const made = await call(
		config,
		"CreateActor",
		field(1, concat(field(1, ref(config.atespace, actor)), field(2, ref(config.atespace, template)))),
		signal,
	);
	if (made.code !== GRPC.OK && made.code !== GRPC.ALREADY_EXISTS) {
		throw new Error(`substrate: CreateActor ${actor} from ${template}: ${made.code} ${made.text}`);
	}
}

/** Actor `actor`'s template and the uid and version an update names; undefined when there is none. */
export async function readActor(
	config: SubstrateConfig,
	actor: string,
	signal?: AbortSignal,
): Promise<{ template: string; uid: string; version: number } | undefined> {
	const got = await call(config, "GetActor", field(1, ref(config.atespace, actor)), signal);
	if (got.code === GRPC.NOT_FOUND) return undefined;
	if (got.code !== GRPC.OK) throw new Error(`substrate: GetActor ${actor}: ${got.code} ${got.text}`);
	const found = fields(got.body);
	const metadata = sub(found, 1);
	return { template: text(sub(found, 2), 2), uid: text(metadata, 3), version: count(metadata, 4) };
}

/**
 * Puts actor `actor` on `template`: made from it when missing; else, on another template, suspended and moved to this
 * one (Substrate changes only a suspended actor's template), so it resumes on it at the next connect. Something can
 * resume the actor between the two (a connection reconnecting through the router) or move it first (another connect
 * placing it): each try reads the actor again, and a few tries settle it.
 */
export async function placeActor(
	config: SubstrateConfig,
	actor: string,
	template: string,
	signal?: AbortSignal,
): Promise<void> {
	let refused = "";
	for (let attempt = 0; attempt < 5; attempt++) {
		if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
		const current = await readActor(config, actor, signal);
		if (current === undefined) return ensureActor(config, actor, template, signal);
		if (current.template === template) return;
		// A suspended actor answers FAILED_PRECONDITION.
		const suspended = await call(config, "SuspendActor", field(1, ref(config.atespace, actor)), signal);
		if (suspended.code !== GRPC.OK && suspended.code !== GRPC.FAILED_PRECONDITION) {
			throw new Error(`substrate: SuspendActor ${actor}: ${suspended.code} ${suspended.text}`);
		}
		// The suspend changed the actor's version: the update names the one after it.
		const after = await readActor(config, actor, signal);
		if (after === undefined) return ensureActor(config, actor, template, signal);
		if (after.template === template) return;
		// Update replaces the whole actor; the ones made here set nothing past their template.
		const metadata = concat(ref(config.atespace, actor), field(3, after.uid), varintField(4, after.version));
		const updated = await call(
			config,
			"UpdateActor",
			field(1, concat(field(1, metadata), field(2, ref(config.atespace, template)))),
			signal,
		);
		if (updated.code === GRPC.OK) return;
		if (updated.code !== GRPC.FAILED_PRECONDITION && updated.code !== GRPC.ABORTED) {
			throw new Error(`substrate: UpdateActor ${actor} to ${template}: ${updated.code} ${updated.text}`);
		}
		refused = `${updated.code} ${updated.text}`;
	}
	throw new Error(`substrate: UpdateActor ${actor} to ${template} kept being refused: ${refused}`);
}

/** Whether actor `actor` exists. */
export async function actorExists(config: SubstrateConfig, actor: string): Promise<boolean> {
	const got = await call(config, "GetActor", field(1, ref(config.atespace, actor)));
	if (got.code === GRPC.OK) return true;
	if (got.code === GRPC.NOT_FOUND) return false;
	throw new Error(`substrate: GetActor ${actor}: ${got.code} ${got.text}`);
}

/** Deletes actor `actor`; one already gone is fine. */
export async function deleteActor(config: SubstrateConfig, actor: string): Promise<void> {
	const done = await call(config, "DeleteActor", field(1, ref(config.atespace, actor)));
	if (done.code !== GRPC.OK && done.code !== GRPC.NOT_FOUND) {
		throw new Error(`substrate: DeleteActor ${actor}: ${done.code} ${done.text}`);
	}
}

// --- atenet-router: the CONNECT tunnel and the bridge's upgrade ---

/**
 * Reads an HTTP response head from `socket`, after `seen` (bytes already read past an earlier head): the head, and the
 * bytes that arrived after it. Leaves the socket paused.
 */
function readHead(socket: TLSSocket, seen: Buffer = Buffer.alloc(0)): Promise<{ head: string; rest: Buffer }> {
	const split = (bytes: Buffer) => {
		const end = bytes.indexOf("\r\n\r\n");
		return { head: bytes.subarray(0, end).toString("latin1"), rest: bytes.subarray(end + 4) };
	};
	if (seen.includes("\r\n\r\n")) return Promise.resolve(split(seen));
	return new Promise((resolve, reject) => {
		const done = (error?: Error) => {
			socket.off("data", onData);
			socket.off("error", done);
			socket.off("end", onEnd);
			socket.off("close", onEnd);
			if (error !== undefined) return reject(error);
			resolve(split(seen));
		};
		const onData = (chunk: Buffer) => {
			seen = Buffer.concat([seen, chunk]);
			if (seen.includes("\r\n\r\n")) {
				socket.pause();
				done();
			} else if (seen.length > 64 * 1024) done(new Error("substrate: an HTTP head over 64 KiB"));
		};
		const onEnd = () =>
			done(new Error(`substrate: the connection closed mid-answer: ${seen.toString("latin1").slice(0, 300)}`));
		socket.on("data", onData);
		socket.once("error", done);
		socket.once("end", onEnd);
		socket.once("close", onEnd);
		socket.resume();
	});
}

/**
 * A byte stream to a pi-env daemon serving `token` in `actor`: a CONNECT tunnel through the router to the actor's port
 * (the router resumes a suspended actor), then `GET /pi-env` upgraded by the bridge. What follows the upgrade is the
 * daemon's stdin and stdout (`rest`: what arrived with the bridge's answer).
 */
export async function openTunnel(
	config: SubstrateConfig,
	actor: string,
	token: string,
	signal: AbortSignal,
): Promise<{ socket: TLSSocket; rest: Buffer }> {
	signal.throwIfAborted();
	const socket = tlsConnect(tlsOptions(config, config.router));
	const abort = () => socket.destroy(new Error("substrate: the tunnel's open was aborted"));
	signal.addEventListener("abort", abort, { once: true });
	try {
		await new Promise<void>((resolve, reject) => {
			socket.once("secureConnect", resolve);
			socket.once("error", reject);
		});
		const target = `${actor}:${config.port}`;
		socket.write(
			`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nate-target-actor: ${config.atespace}/${actor}\r\n\r\n`,
		);
		const connected = await readHead(socket);
		if (!/^HTTP\/1\.[01] 2\d\d/.test(connected.head)) {
			throw new Error(`substrate: the router refused ${target}: ${connected.head}`);
		}
		// The bridge's 101 is checked by its status alone, so the key need only be well formed.
		const key = randomBytes(16).toString("base64");
		socket.write(
			`GET /pi-env HTTP/1.1\r\nHost: ${actor}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
				`Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\nX-Pi-Env-Token: ${token}\r\n\r\n`,
		);
		// What came after the router's answer is the start of the bridge's.
		const upgraded = await readHead(socket, connected.rest);
		if (!/^HTTP\/1\.1 101/.test(upgraded.head)) {
			throw new Error(`substrate: ${actor}'s bridge refused the upgrade: ${upgraded.head}`);
		}
		return { socket, rest: upgraded.rest };
	} catch (error) {
		socket.destroy();
		throw error;
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

/** The parts of pi-env's transport events the transport uses (types only: each facet passes its own). */
type TransportEvents = {
	data(chunk: Uint8Array): void;
	log(text: string): void;
	end(reason: string): void;
};

/**
 * pi-env's `transport` for sandbox `machine`: the actor made from `template` if missing (the server's places it on its
 * size's template), a stream to a daemon in it through the router, then the daemon's bytes both ways.
 */
export function sandboxTransport(
	config: SubstrateConfig,
	machine: string,
	prepare: (actor: string, signal: AbortSignal) => Promise<void> = (actor, signal) =>
		ensureActor(config, actor, config.sizes[0]!.template, signal),
) {
	const actor = actorOf(machine);
	return async (token: string, events: TransportEvents, signal: AbortSignal) => {
		await prepare(actor, signal);
		const { socket, rest } = await openTunnel(config, actor, token, signal);
		let ended = false;
		const end = (reason: string) => {
			if (ended) return;
			ended = true;
			events.end(reason);
		};
		socket.on("data", (chunk: Buffer) => events.data(chunk));
		socket.on("error", (error) => end(`substrate: ${error.message}`));
		socket.on("close", () => end(`substrate: the stream to ${actor} closed`));
		if (rest.length > 0) events.data(rest);
		socket.resume();
		return {
			write: (data: Uint8Array) => void socket.write(data),
			close: () =>
				new Promise<void>((resolve) => {
					if (socket.destroyed) return resolve();
					socket.once("close", () => resolve());
					socket.end();
					setTimeout(() => socket.destroy(), 2000).unref();
				}),
		};
	};
}
