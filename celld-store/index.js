// Pi Roam's Chord stores on cellDST: one Durable Object cell per store (the server's, each session's).
//
// The Pi Roam process keeps a local SQLite copy of each store for reads and sends every commit's writes here before
// it commits locally (apps/roam/src/celld-store.ts in the Pi fork). This cell is the store of record: a commit is
// acknowledged only once celld made it durable (its output gate), and each commit names the sequence number it builds
// on, so a second writer is fenced out.
//
// HTTP API (every request carries `Authorization: Bearer <STORE_TOKEN>`):
//   GET  /cells/<name>                -> { seq }
//   GET  /cells/<name>/dump[?cursor=] -> { seq, writes, next }: the statements that rebuild the cell from nothing, a page
//                                        at a time (about PAGE_BYTES of JSON); `next` is the following page's cursor, or
//                                        null after the last
//   POST /cells/<name>/stage          { id, base, writes } -> { seq } | 409: holds part of a commit too large for one
//                                        request (celld buffers 8 MiB of a body); a new id drops another's parts
//   POST /cells/<name>/commit         { base, writes?, staged?, replace? } -> { seq } | 409 { seq } | 422: applies the
//                                        staged parts of id `staged`, then `writes`, in one transaction; `replace`
//                                        drops every table, index, trigger and view first
//
// A write is { sql, params }; values travel as JSON: null, numbers, strings, and { "$b": base64 } for blobs.

const META = "__celld_meta";
const STAGE = "__celld_stage";
const PAGE_BYTES = 4 * 1024 * 1024;
const PAGE_ROWS = 500;

/** The objects a dump carries and a replace drops: neither SQLite's, nor celld's, nor this module's. */
const OWN_OBJECTS = `sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
	AND name NOT LIKE '\\_litestream%' ESCAPE '\\' AND name NOT LIKE '\\_\\_celld\\_%' ESCAPE '\\'`;

const quote = (name) => `"${name.replaceAll('"', '""')}"`;

export class Store {
	constructor(ctx, env) {
		this.ctx = ctx;
		this.sql = ctx.storage.sql;
		this.sql.exec(`CREATE TABLE IF NOT EXISTS ${META} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), seq INTEGER NOT NULL)`);
		this.sql.exec(`INSERT OR IGNORE INTO ${META} (singleton, seq) VALUES (1, 0)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS ${STAGE} (id TEXT NOT NULL, n INTEGER NOT NULL, sql TEXT NOT NULL,
			params TEXT NOT NULL, PRIMARY KEY (id, n))`);
	}

	seq() {
		return this.sql.exec(`SELECT seq FROM ${META}`).one().seq;
	}

	async fetch(request) {
		const url = new URL(request.url);
		const action = url.pathname.split("/")[3] ?? "";
		if (request.method === "GET" && action === "") return Response.json({ seq: this.seq() });
		if (request.method === "GET" && action === "dump") return Response.json(this.dump(url.searchParams.get("cursor")));
		if (request.method === "POST" && action === "stage") return this.stage(await request.json());
		if (request.method === "POST" && action === "commit") return this.commit(await request.json());
		return new Response("not found", { status: 404 });
	}

	moved(base) {
		const current = this.seq();
		if (base === current) return undefined;
		return Response.json({ seq: current, error: `base ${base} is not the cell's ${current}` }, { status: 409 });
	}

	stage({ id, base, writes }) {
		const refused = this.moved(base);
		if (refused) return refused;
		this.ctx.storage.transactionSync(() => {
			this.sql.exec(`DELETE FROM ${STAGE} WHERE id <> ?`, id);
			let n = this.sql.exec(`SELECT count(*) AS n FROM ${STAGE}`).one().n;
			for (const { sql, params } of writes) {
				this.sql.exec(`INSERT INTO ${STAGE} (id, n, sql, params) VALUES (?, ?, ?, ?)`, id, n++, sql, JSON.stringify(params));
			}
		});
		return Response.json({ seq: this.seq() });
	}

	commit({ base, writes = [], staged, replace = false }) {
		const refused = this.moved(base);
		if (refused) return refused;
		const apply = (sql, params) => {
			// `exec` without bindings may hold several statements (a migration's DDL); consume every cursor.
			this.sql.exec(sql, ...params.map(decode)).toArray();
		};
		try {
			this.ctx.storage.transactionSync(() => {
				if (replace) this.drop();
				if (staged !== undefined) {
					for (const row of this.sql.exec(`SELECT sql, params FROM ${STAGE} WHERE id = ? ORDER BY n`, staged).toArray()) {
						apply(row.sql, JSON.parse(row.params));
					}
				}
				for (const { sql, params } of writes) apply(sql, params);
				this.sql.exec(`DELETE FROM ${STAGE}`);
				this.sql.exec(`UPDATE ${META} SET seq = seq + 1`);
			});
		} catch (error) {
			return Response.json({ seq: base, error: String(error?.message ?? error) }, { status: 422 });
		}
		return Response.json({ seq: base + 1 });
	}

	/** Drops every table and view of the store (their indexes and triggers go with them). */
	drop() {
		for (const { type, name } of this.objects().filter((o) => o.type === "view" || o.type === "table")) {
			this.sql.exec(`DROP ${type === "view" ? "VIEW" : "TABLE"} IF EXISTS ${quote(name)}`);
		}
	}

	objects() {
		return this.sql
			.exec(`SELECT type, name, sql FROM sqlite_master WHERE ${OWN_OBJECTS} ORDER BY type <> 'table', rowid`)
			.toArray();
	}

	/**
	 * One page of the statements that rebuild the store: the first creates every table, then rows table by table, the
	 * last the indexes, triggers and views. `cursor` is "<table index>:<row offset>".
	 */
	dump(cursor) {
		const objects = this.objects();
		const tables = objects.filter((o) => o.type === "table");
		const writes = [];
		let [table, offset] = cursor ? cursor.split(":").map(Number) : [0, 0];
		if (!cursor) for (const t of tables) writes.push({ sql: t.sql, params: [] });
		let size = 0;
		while (table < tables.length) {
			const name = quote(tables[table].name);
			const cursorRows = this.sql.exec(`SELECT * FROM ${name} LIMIT ? OFFSET ?`, PAGE_ROWS, offset);
			const columns = cursorRows.columnNames;
			const insert = `INSERT INTO ${name} (${columns.map(quote).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
			let read = 0;
			for (const row of cursorRows.raw()) {
				const write = { sql: insert, params: row.map(encode) };
				writes.push(write);
				size += JSON.stringify(write).length;
				read++;
			}
			offset += read;
			if (read < PAGE_ROWS) {
				table++;
				offset = 0;
			}
			if (size >= PAGE_BYTES) return { seq: this.seq(), writes, next: `${table}:${offset}` };
		}
		for (const o of objects.filter((o) => o.type !== "table")) writes.push({ sql: o.sql, params: [] });
		return { seq: this.seq(), writes, next: null };
	}
}

function decode(value) {
	if (value !== null && typeof value === "object" && typeof value.$b === "string") {
		const binary = atob(value.$b);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes.buffer;
	}
	return value;
}

function encode(value) {
	if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
		const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		let binary = "";
		for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		return { $b: btoa(binary) };
	}
	return value;
}

/** Whether strings `a` and `b` are equal, in time that depends only on their lengths. */
function sameSecret(a, b) {
	let differ = a.length ^ b.length;
	for (let i = 0; i < Math.max(a.length, b.length); i++) differ |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
	return differ === 0;
}

export default {
	async fetch(request, env) {
		const [, root, name] = new URL(request.url).pathname.split("/");
		if (root === "healthz") return new Response("ok");
		if (!env.STORE_TOKEN || !sameSecret(request.headers.get("authorization") ?? "", `Bearer ${env.STORE_TOKEN}`)) {
			return new Response("unauthorized", { status: 401 });
		}
		if (root !== "cells" || !name) return new Response("not found", { status: 404 });
		return env.STORE.get(env.STORE.idFromName(decodeURIComponent(name))).fetch(request);
	},
};
