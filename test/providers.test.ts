import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { encodeWav, RemoteProvider } from "../src/providers.ts";

let url = "";
let last: { path: string; auth?: string; body: Buffer } | undefined;
let status = 200;
const server = createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (c) => chunks.push(c));
	req.on("end", () => {
		last = { path: req.url ?? "", auth: req.headers.authorization, body: Buffer.concat(chunks) };
		if (req.url?.endsWith("/models")) {
			res.writeHead(req.headers.authorization === "Bearer good" ? 200 : 401).end("{}");
			return;
		}
		res.writeHead(status, { "content-type": "application/json" }).end(status === 200 ? JSON.stringify({ text: " hola " }) : JSON.stringify({ error: { message: "quota exceeded" } }));
	});
});
before(async () => {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
after(() => server.close());

const opts = { language: "es-MX", languages: ["es"], style: "clean" as const };
const provider = (key: string | undefined, env?: string, keyPattern?: RegExp) =>
	new RemoteProvider({ kind: "custom", label: "test", baseUrl: `${url}/`, model: "whisper-1", apiKeyEnv: env, piProvider: "openai", keyPattern, keyRequired: true }, async () => key);

test("wav: 16 kHz mono PCM16 with a valid header", () => {
	const wav = Buffer.from(encodeWav(new Float32Array([0, 1, -1])));
	assert.equal(wav.toString("ascii", 0, 4), "RIFF");
	assert.equal(wav.readUInt32LE(24), 16000);
	assert.equal(wav.readUInt16LE(22), 1);
	assert.equal(wav.readInt16LE(46), 32767);
	assert.equal(wav.readInt16LE(48), -32768);
});

test("credentials: pi's key, or the environment variable; missing is a setup state, never a crash", async () => {
	const none = provider(undefined);
	assert.equal(none.missing(), undefined, "unknown until looked up");
	await none.refresh();
	assert.equal(none.missing(), "credentials");
	const fromPi = provider("good");
	await fromPi.refresh();
	assert.equal(fromPi.missing(), undefined);
	assert.match(fromPi.keySource, /pi credentials/);
	process.env.PI_YAP_TEST_KEY = "from-env";
	const fromEnv = provider(undefined, "PI_YAP_TEST_KEY");
	await fromEnv.refresh();
	assert.equal(fromEnv.keySource, "$PI_YAP_TEST_KEY");
	delete process.env.PI_YAP_TEST_KEY;
});

test("decode posts multipart audio with model, language and the key; never the key in errors", async () => {
	const p = provider("good");
	await p.refresh();
	const text = await p.decode(new Float32Array(1600), opts, new AbortController().signal);
	assert.equal(text, "hola");
	assert.equal(last!.path, "/v1/audio/transcriptions");
	assert.equal(last!.auth, "Bearer good");
	const body = last!.body.toString("latin1");
	assert.match(body, /name="model"\r\n\r\nwhisper-1/);
	assert.match(body, /name="language"\r\n\r\nes\r\n/, "ISO 639-1, as the API expects");
	assert.match(body, /filename="speech.wav"/);
	status = 429;
	await assert.rejects(p.decode(new Float32Array(1600), opts, new AbortController().signal), (e: Error) => /HTTP 429 · quota exceeded/.test(e.message) && !e.message.includes("good"));
	status = 200;
});

test("prepare proves transcription works (a key that only lists models is not enough)", async () => {
	status = 401;
	const rejected = provider("good");
	await assert.rejects(rejected.prepare(new AbortController().signal), /rejected the API key for transcription/);
	assert.equal(last!.path, "/v1/audio/transcriptions");
	status = 200;
	const good = provider("good");
	await good.prepare(new AbortController().signal);
	const none = provider(undefined);
	await assert.rejects(none.prepare(new AbortController().signal), /no API key/);
});

test("a subscription login in pi is never sent as an API key", async () => {
	const oauth = provider("eyJhbGciOi.jwt.token", undefined, /^sk-/);
	await oauth.refresh();
	assert.equal(oauth.missing(), "credentials");
	assert.equal(oauth.piLoginOnly, true);
	assert.match(oauth.keySource, /subscription, not an API key/);
	await assert.rejects(oauth.prepare(new AbortController().signal), /subscription, which cannot transcribe/);
	const real = provider("sk-test", undefined, /^sk-/);
	await real.refresh();
	assert.equal(real.missing(), undefined);
});

test("a server that does not answer fails with a timeout (retry), not processing forever", async (t) => {
	const { REQUEST_TIMEOUT_MS } = await import("../src/providers.ts");
	const hang = createServer(() => {}); // accepts, never answers
	await new Promise<void>((r) => hang.listen(0, "127.0.0.1", () => r()));
	const p = new RemoteProvider({ kind: "custom", label: "slow", baseUrl: `http://127.0.0.1:${(hang.address() as { port: number }).port}/v1`, model: "m", keyRequired: false }, async () => undefined);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const pending = p.decode(new Float32Array(160), opts, new AbortController().signal);
	t.mock.timers.tick(REQUEST_TIMEOUT_MS + 1);
	t.mock.timers.reset();
	await assert.rejects(pending, (e: Error) => /did not answer|aborted|timeout/i.test(e.message));
	hang.closeAllConnections();
	hang.close();
	void REQUEST_TIMEOUT_MS;
});

test("unreachable and non-JSON answers give readable errors; the key never appears", async () => {
	const probe = createServer();
	await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
	const freePort = (probe.address() as { port: number }).port;
	await new Promise<void>((r) => probe.close(() => r())); // nothing listens there now
	const closed = new RemoteProvider({ kind: "custom", label: "srv", baseUrl: `http://127.0.0.1:${freePort}/v1`, model: "m", keyRequired: false }, async () => undefined);
	await assert.rejects(closed.decode(new Float32Array(160), opts, new AbortController().signal), /srv unreachable \(ECONNREFUSED\)/);
	const echo = createServer((_req, res) => res.writeHead(500).end("bad key sk-secret-123 rejected"));
	await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
	const p = new RemoteProvider({ kind: "custom", label: "srv", baseUrl: `http://127.0.0.1:${(echo.address() as { port: number }).port}/v1`, model: "m", apiKeyEnv: "PI_YAP_SECRET", keyRequired: true }, async () => undefined);
	process.env.PI_YAP_SECRET = "sk-secret-123";
	await p.refresh();
	await assert.rejects(p.decode(new Float32Array(160), opts, new AbortController().signal), (e: Error) => !e.message.includes("sk-secret-123") && e.message.includes("[key]"));
	delete process.env.PI_YAP_SECRET;
	echo.close();
	const html = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<html>"));
	await new Promise<void>((r) => html.listen(0, "127.0.0.1", () => r()));
	const h = new RemoteProvider({ kind: "custom", label: "srv", baseUrl: `http://127.0.0.1:${(html.address() as { port: number }).port}/v1`, model: "m", keyRequired: false }, async () => undefined);
	await assert.rejects(h.decode(new Float32Array(160), opts, new AbortController().signal), /not a transcription \(text\/html\)/);
	html.close();
});

test("a server on this machine or the LAN is not counted as cloud", async () => {
	const { isLocalUrl } = await import("../src/providers.ts");
	assert.ok(isLocalUrl("http://localhost:8080/v1"));
	assert.ok(isLocalUrl("http://192.168.1.20:8000/v1"));
	assert.ok(!isLocalUrl("https://api.openai.com/v1"));
});
