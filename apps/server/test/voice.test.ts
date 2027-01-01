import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { DeviceAccess } from "@vmbridge/contracts";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { Encryption } from "../src/encryption.ts";
import { databasePath, start } from "../src/index.ts";

interface Asked {
  host: string;
  path: string;
  headers: Headers;
  /** A form's fields in the order they were sent, without the file. */
  fields: [string, string][];
  /** The last field's name, which must be the file: xAI ignores what follows it. */
  last?: string;
  audio?: { bytes: Uint8Array; type: string; name: string };
  json?: Record<string, unknown>;
}

/** Stands in for the four speech providers. Requests to any other host fail, so no test can reach a real one. */
const providerHosts = new Set(["api.openai.com", "api.x.ai", "openrouter.ai", "api.elevenlabs.io"]);
const realFetch = globalThis.fetch;
let asked: Asked[] = [];
let answer: (asked: Asked) => Response | Promise<Response> = () => Response.json({ text: "hello world" });
const providers = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const [, host = "", ...path] = new URL(request.url).pathname.split("/");
    const entry: Asked = { host, path: `/${path.join("/")}${new URL(request.url).search}`, headers: request.headers, fields: [] };
    if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
      // Bun's own parser names a file's type after its extension, not after what was sent.
      const type = /name="file"[^]*?content-type: (\S+)/i.exec(await request.clone().text())?.[1] ?? "";
      for (const [name, value] of await request.formData()) {
        entry.last = name;
        if (typeof value === "string") entry.fields.push([name, value]);
        else entry.audio = { bytes: new Uint8Array(await value.arrayBuffer()), type, name: value.name };
      }
    } else if (request.body) entry.json = (await request.json()) as Record<string, unknown>;
    asked.push(entry);
    return answer(entry);
  },
});

const devices = {
  full: { level: "full", projects: null },
  project: { level: "full", projects: ["a"] },
  view: { level: "view", projects: null },
  ci: { level: "vms", projects: null },
} satisfies Record<string, DeviceAccess>;
type Device = keyof typeof devices;

const dir = mkdtempSync(join(tmpdir(), "vmbridge-voice-"));
const tokens = {} as Record<Device, string>;
let bridge: Awaited<ReturnType<typeof start>>;
let db: ReturnType<typeof openDatabase>;
let base: string;

beforeAll(async () => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (providerHosts.has(url.host)) return realFetch(`http://127.0.0.1:${providers.port}/${url.host}${url.pathname}${url.search}`, init);
    if (url.hostname !== "127.0.0.1") throw new Error(`No test may reach ${url.host}.`);
    return realFetch(input, init);
  }) as typeof fetch;
  bridge = await start({ dir, host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${bridge.port}`;
  db = openDatabase(databasePath(dir));
  const clients = new Clients(db);
  for (const name of Object.keys(devices) as Device[]) tokens[name] = clients.exchange(clients.createLink(name, false, devices[name]).token)!;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  db.close();
  await bridge.stop();
  await providers.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  asked = [];
  answer = () => Response.json({ text: "hello world" });
});

const call = (path: string, init: RequestInit = {}, device: Device | null = "full") =>
  realFetch(`${base}/api/voice/${path}`, { ...init, headers: { ...(device ? { authorization: `Bearer ${tokens[device]}` } : {}), ...init.headers } });
const post = (path: string, body: unknown, device?: Device) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, device);
const setKey = (provider: string, key: unknown, device?: Device) => post(`cloud/${provider}/key`, { key }, device);

const options = { speechLanguage: "auto", speechTranslateToEnglish: false, speechCustomWords: [], speechRemoveFillerWords: true, speechSilenceFiltering: true };
const flags = { float32: 0, pcm16: 0x8000_0000, m4a: 0x4000_0000 };
/** A recording framed as T3's `encodeSpeechPcmRequest` does. */
function recording(audio: Uint8Array, encoding: keyof typeof flags = "pcm16", more: Record<string, unknown> = {}) {
  const metadata = new TextEncoder().encode(JSON.stringify({ ...options, ...more }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(metadata.byteLength + flags[encoding]);
  return Buffer.concat([header, metadata, audio]);
}
const transcribe = (provider: string, body: Uint8Array, { device, model }: { device?: Device; model?: string } = {}) =>
  call(`cloud/${provider}/transcribe${model ? `?model=${encodeURIComponent(model)}` : ""}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(body) }, device);

const samples = new Uint8Array(new Int16Array([0, 1000, -1000, 32767, -32768]).buffer);
const m4a = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypM4A audio bytes")]);

/** The samples of a 16 kHz mono 16-bit WAV file. */
function wavSamples(bytes: Uint8Array) {
  const wav = Buffer.from(bytes);
  expect([wav.toString("latin1", 0, 4), wav.toString("latin1", 8, 16), wav.toString("latin1", 36, 40)]).toEqual(["RIFF", "WAVEfmt ", "data"]);
  expect([wav.readUInt32LE(4), wav.readUInt16LE(20), wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34), wav.readUInt32LE(40)]).toEqual([wav.length - 8, 1, 1, 16_000, 16, wav.length - 44]);
  return new Uint8Array(wav.subarray(44));
}

test("offers cloud dictation and the audio formats it takes, but no local model", async () => {
  const { capabilities } = (await (await realFetch(`${base}/.well-known/t3/environment`)).json()) as { capabilities: Record<string, unknown> };
  expect(capabilities).toMatchObject({ cloudVoiceTranscription: true, voicePcm16: true, voiceM4a: "passthrough" });
  expect(capabilities.voiceTranscription).toBeUndefined();
  const status = await call("status");
  expect(status.status).toBe(200);
  expect(await status.json()).toEqual({ supported: false, reason: expect.stringContaining("Settings") });
  expect(await (await call("models")).json()).toEqual({ models: [] });
});

/** The database and what SQLite keeps beside it. */
function databaseFiles() {
  const files = readdirSync(dir).filter((file) => file.startsWith(basename(databasePath(dir))));
  expect(files.length).toBeGreaterThan(0);
  return files;
}

describe("provider keys", () => {
  test("are saved encrypted, only ever shown as present, and removed", async () => {
    expect(await (await call("cloud/keys")).json()).toEqual({ openai: false, xai: false, openrouter: false, elevenlabs: false });
    expect((await setKey("openai", "  sk-test-secret-value  ")).status).toBe(204);
    const listed = await (await call("cloud/keys?warm=openrouter")).text();
    expect(JSON.parse(listed)).toEqual({ openai: true, xai: false, openrouter: false, elevenlabs: false });
    const saved = db.all<{ name: string; value: string }>("SELECT name, value FROM secrets WHERE name LIKE 'voice.%'");
    expect(saved.map((row) => [row.name, Encryption.isSealed(row.value)])).toEqual([["voice.openai", true]]);
    for (const file of databaseFiles()) expect(readFileSync(join(dir, file)).includes("sk-test-secret-value")).toBe(false);
    expect((await setKey("openai", null)).status).toBe(204);
    expect(await (await call("cloud/keys")).json()).toMatchObject({ openai: false });
  });

  test("refuses what is no key, and an unknown provider", async () => {
    for (const key of ["", "  ", "op://vault/item", "two words", "k".repeat(4097), 7, { provider: "onepassword", reference: "x" }]) expect((await setKey("openai", key)).status).toBe(400);
    expect((await post("cloud/openai/key", {})).status).toBe(400);
    expect((await setKey("acme", "sk-x")).status).toBe(404);
    expect(await (await call("cloud/keys")).json()).toMatchObject({ openai: false });
  });
});

describe("transcribing", () => {
  const providerNames = ["openai", "xai", "openrouter", "elevenlabs"];
  beforeAll(async () => {
    for (const provider of providerNames) await setKey(provider, `key-of-${provider}`);
  });

  test("sends each provider its own request, with the recording as a WAV file", async () => {
    const more = { speechLanguage: "de", speechHints: ["vmbridge"], speechCustomWords: [{ term: "Durable Object", aliases: [] }] };
    for (const provider of providerNames) {
      const response = await transcribe(provider, recording(samples, "pcm16", more), provider === "openrouter" ? { model: "openai/whisper-large-v3-turbo" } : {});
      expect([provider, response.status, await response.json()]).toEqual([provider, 200, { text: "hello world" }]);
    }
    const [openai, xai, openrouter, elevenlabs] = asked as [Asked, Asked, Asked, Asked];
    expect([openai.host + openai.path, openai.headers.get("authorization")]).toEqual(["api.openai.com/v1/audio/transcriptions", "Bearer key-of-openai"]);
    expect(openai.fields).toEqual([["model", "gpt-transcribe"], ["languages[]", "de"], ["keywords[]", "vmbridge"], ["keywords[]", "Durable Object"]]);
    expect([xai.host + xai.path, xai.headers.get("authorization")]).toEqual(["api.x.ai/v1/stt", "Bearer key-of-xai"]);
    expect(xai.fields).toEqual([["model", "grok-voice-transcribe-2.0"], ["language", "de"], ["keyterm", "vmbridge"], ["keyterm", "Durable Object"], ["format", "true"], ["filler_words", "false"]]);
    expect([elevenlabs.host + elevenlabs.path, elevenlabs.headers.get("xi-api-key"), elevenlabs.headers.get("authorization")]).toEqual(["api.elevenlabs.io/v1/speech-to-text", "key-of-elevenlabs", null]);
    expect(elevenlabs.fields).toEqual([["model_id", "scribe_v3"], ["language_code", "de"], ["keyterms", "vmbridge"], ["keyterms", "Durable Object"], ["tag_audio_events", "false"]]);
    for (const { audio, last } of [openai, xai, elevenlabs]) {
      expect([last, audio!.type, audio!.name]).toEqual(["file", "audio/wav", "dictation.wav"]);
      expect(wavSamples(audio!.bytes)).toEqual(samples);
    }
    expect([openrouter.host + openrouter.path, openrouter.headers.get("authorization")]).toEqual(["openrouter.ai/api/v1/audio/transcriptions", "Bearer key-of-openrouter"]);
    const { input_audio, ...rest } = openrouter.json as { input_audio: { data: string; format: string } };
    // Only providers that keep nothing, which is what T3's settings page promises.
    expect(rest).toEqual({ model: "openai/whisper-large-v3-turbo", language: "de", provider: { zdr: true } });
    expect(input_audio.format).toBe("wav");
    expect(wavSamples(Buffer.from(input_audio.data, "base64"))).toEqual(samples);
  });

  test("takes the other formats T3's apps send: phones' M4A as it is, and older apps' Float32", async () => {
    expect((await transcribe("openai", recording(m4a, "m4a"))).status).toBe(200);
    expect(asked[0]!.audio).toEqual({ bytes: new Uint8Array(m4a), type: "audio/mp4", name: "dictation.m4a" });
    expect((await transcribe("openai", recording(new Uint8Array(new Float32Array([0, 0.5, -1, 2]).buffer), "float32"))).status).toBe(200);
    expect(wavSamples(asked[1]!.audio!.bytes)).toEqual(new Uint8Array(new Int16Array([0, 16384, -32768, 32767]).buffer));
  });

  test("a recording of ten minutes gets through, and one over the limit does not", async () => {
    const minutes = (count: number) => recording(new Uint8Array(count * 60 * 32_000));
    expect((await transcribe("openai", minutes(10))).status).toBe(200);
    expect(asked[0]!.audio!.bytes.length).toBe(44 + 10 * 60 * 32_000);
    const refused = await transcribe("openai", minutes(11));
    expect([refused.status, ((await refused.json()) as { reason: string }).reason]).toEqual([400, "invalid_audio"]);
    expect(asked).toHaveLength(1);
  });

  test("refuses what is not a recording without asking the provider", async () => {
    const bad = [
      new Uint8Array(3),
      recording(new Uint8Array()),
      recording(new Uint8Array(3)),
      recording(new Uint8Array(6), "float32"),
      recording(Buffer.from("not an m4a file"), "m4a"),
      recording(samples, "pcm16", { speechLanguage: 5 }),
      recording(samples, "pcm16", { speechCustomWords: [{ term: "x".repeat(51), aliases: [] }] }),
      Buffer.from([255, 255, 255, 63, 1, 2]),
    ];
    for (const body of bad) expect((await transcribe("openai", body)).status).toBe(400);
    expect(asked).toEqual([]);
  });

  test("says why in the form T3's apps show, and never what the provider answered", async () => {
    const failure = async (provider: string) => {
      const response = await transcribe(provider, recording(samples));
      return [response.status, await response.json()];
    };
    const error = (provider: string, reason: string) => [422, { _tag: "CloudSpeechError", provider, reason }];
    for (const [status, reason] of [[401, "rejected-key"], [402, "rejected-key"], [429, "rate-limit"], [500, "unavailable"], [302, "unavailable"]] as const) {
      answer = () => new Response("Incorrect API key provided: key-of-openai", { status, headers: { location: "https://example.com/" } });
      expect(await failure("openai")).toEqual(error("openai", reason));
    }
    answer = () => Response.json({ unexpected: true });
    expect(await failure("openai")).toEqual(error("openai", "unavailable"));
    asked = [];
    expect(await failure("openrouter")).toEqual(error("openrouter", "model-unavailable"));
    await setKey("elevenlabs", null);
    expect(await failure("elevenlabs")).toEqual(error("elevenlabs", "missing-key"));
    await setKey("elevenlabs", "key-of-elevenlabs");
    expect(asked).toEqual([]);
  });

  test("ends the provider's request when the device goes away", async () => {
    const reached = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<void>();
    answer = () =>
      new Response(
        new ReadableStream({
          pull: () => (reached.resolve(), new Promise(() => {})),
          cancel: () => ended.resolve(),
        }),
      );
    const leaving = new AbortController();
    const response = call("cloud/openai/transcribe", { method: "POST", body: new Uint8Array(recording(samples)), signal: leaving.signal }).catch(() => "left");
    await reached.promise;
    leaving.abort();
    expect(await response).toBe("left");
    await ended.promise;
  });

  test("spells the person's words their way and leaves out hesitation sounds", async () => {
    answer = () => Response.json({ text: " Uh, deploy vm bridge to, hmm, the durable objects. Hmm. " });
    const speechCustomWords = [{ term: "VM Bridge", aliases: ["VM bridge"] }, { term: "Durable Object", aliases: ["durable objects"] }];
    const text = async (more: object) => ((await (await transcribe("openai", recording(samples, "pcm16", { speechCustomWords, ...more }))).json()) as { text: string }).text;
    expect(await text({})).toBe("deploy VM Bridge to, the Durable Object.");
    answer = () => Response.json({ text: "Uh-uh, see hmm.ai.\nUh, um dois" });
    expect(await text({})).toBe("Uh-uh, see hmm.ai.\num dois");
    answer = () => Response.json({ text: " Uh, deploy vm bridge to, hmm, the durable objects. Hmm. " });
    expect(await text({ speechRemoveFillerWords: false })).toBe("Uh, deploy VM Bridge to, hmm, the Durable Object. Hmm.");
  });

  test("leaves out several hesitation sounds in a row as one", async () => {
    const said = { "Hello, uh, world": "Hello, world", "Hello, uh, um, world": "Hello, world", "Uh, um, hello": "hello", "Go, uh, hmm. Um uh next": "Go. next" };
    for (const [text, wanted] of Object.entries(said)) {
      answer = () => Response.json({ text });
      expect(await (await transcribe("openai", recording(samples, "pcm16", { speechLanguage: "en" }))).json()).toEqual({ text: wanted });
    }
  });

  test("keeps words ElevenLabs refuses out of its request, but still spells them the person's way", async () => {
    answer = () => Response.json({ text: "return a list of t and a durable object" });
    const speechCustomWords = [{ term: "List<T>", aliases: ["list of t"] }, { term: "a\\b", aliases: [] }, { term: "x[0]", aliases: [] }, { term: "{id}", aliases: [] }, { term: "Durable Object", aliases: [] }];
    const response = await transcribe("elevenlabs", recording(samples, "pcm16", { speechCustomWords }));
    expect(asked[0]!.fields.filter(([name]) => name === "keyterms")).toEqual([["keyterms", "Durable Object"]]);
    expect(await response.json()).toEqual({ text: "return a List<T> and a Durable Object" });
  });

  test("keeps nothing of a recording or its text", async () => {
    const spoken = "a sentence nobody else may read";
    answer = () => Response.json({ text: spoken });
    const marked = new Uint8Array(Buffer.from("samples that must not be kept!!!"));
    expect((await transcribe("openai", recording(marked))).status).toBe(200);
    for (const file of databaseFiles()) {
      const bytes = readFileSync(join(dir, file));
      expect([file, bytes.includes(spoken), bytes.includes(Buffer.from(marked))]).toEqual([file, false, false]);
    }
  });
});

test("a device for some projects can dictate but not change a key, and one that only views can do neither", async () => {
  await setKey("openai", "key-of-openai");
  expect((await transcribe("openai", recording(samples), { device: "project" })).status).toBe(200);
  expect((await call("cloud/keys", {}, "project")).status).toBe(200);
  asked = [];
  for (const device of ["project", "view", "ci"] as const) {
    expect((await setKey("openai", "sk-other", device)).status).toBe(403);
    expect((await post("cloud/openrouter/sign-in", { callbackUrl: null }, device)).status).toBe(403);
  }
  for (const device of ["view", "ci"] as const) {
    expect((await transcribe("openai", recording(samples), { device })).status).toBe(403);
    expect((await call("cloud/keys", {}, device)).status).toBe(403);
  }
  expect((await call("cloud/keys", {}, null)).status).toBe(401);
  expect((await call("cloud/openai/transcribe", { method: "POST", body: new Uint8Array(recording(new Uint8Array(4_000_000))) }, null)).status).toBe(401);
  expect(asked).toEqual([]);
});

describe("OpenRouter", () => {
  test("lists its transcription models that keep nothing", async () => {
    answer = () => Response.json({ data: [{ id: "openai/whisper-large-v3-turbo", name: "Whisper" }, { id: "openrouter/auto", name: "Auto" }, { id: "acme/plain" }] });
    expect(await (await call("cloud/openrouter/models")).json()).toEqual({ models: [{ id: "openai/whisper-large-v3-turbo", name: "Whisper" }, { id: "acme/plain", name: "acme/plain" }] });
    expect(asked[0]!.path).toBe("/api/v1/models?output_modalities=transcription&zdr=true");
    answer = () => new Response(null, { status: 503 });
    const failed = await call("cloud/openrouter/models");
    expect([failed.status, await failed.json()]).toEqual([422, { _tag: "CloudSpeechError", provider: "openrouter", reason: "unavailable" }]);
  });

  const challengeOf = async (verifier: string) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  const begin = async (callbackUrl: string | null) => {
    const { authorizationUrl, state } = (await (await post("cloud/openrouter/sign-in", { callbackUrl })).json()) as { authorizationUrl: string; state: string };
    const url = new URL(authorizationUrl);
    expect([url.origin + url.pathname, url.searchParams.get("state"), url.searchParams.get("code_challenge_method"), url.searchParams.get("callback_url")]).toEqual(["https://openrouter.ai/auth", state, "S256", callbackUrl]);
    return { state, challenge: url.searchParams.get("code_challenge")! };
  };
  const status = async (state: string) => ((await (await post("cloud/openrouter/sign-in/status", { state })).json()) as { status: string }).status;

  test("signing in saves the key OpenRouter makes, once OpenRouter returns to VM Bridge", async () => {
    await setKey("openrouter", null);
    const { state, challenge } = await begin("https://bridge.example/api/voice/cloud/openrouter/callback");
    expect(await status(state)).toBe("pending");
    answer = () => Response.json({ key: "sk-or-made-for-this" });
    // The browser that returns has no token of VM Bridge's: the state is what it proves itself with.
    const page = await call(`cloud/openrouter/callback?state=${state}&code=the-code`, {}, null);
    expect([page.status, page.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
    expect(await page.text()).not.toContain("sk-or-made-for-this");
    expect(asked[0]!.path).toBe("/api/v1/auth/keys");
    expect(asked[0]!.json).toMatchObject({ code: "the-code", code_challenge_method: "S256" });
    expect(await challengeOf(asked[0]!.json!.code_verifier as string)).toBe(challenge);
    expect(await status(state)).toBe("signed-in");
    expect(await (await call("cloud/keys")).json()).toMatchObject({ openrouter: true });
    // A second use of the same link asks nothing and changes nothing.
    expect((await call(`cloud/openrouter/callback?state=${state}&code=again`, {}, null)).status).toBe(400);
    expect(asked).toHaveLength(1);
    expect(await status(state)).toBe("signed-in");
  });

  test("a code can be pasted instead, and a refused or unknown one says so", async () => {
    await setKey("openrouter", null);
    const finish = async (state: string, code: string) => {
      const response = await post("cloud/openrouter/sign-in/code", { state, code });
      return [response.status, response.status === 204 ? null : await response.json()];
    };
    const refused = await begin(null);
    answer = () => new Response(null, { status: 403 });
    expect(await finish(refused.state, "wrong")).toEqual([422, { _tag: "OpenRouterSignInError", reason: "rejected" }]);
    expect(await status(refused.state)).toBe("rejected");
    answer = () => Response.json({ key: "sk-or-pasted" });
    expect(await finish("made-up", "code")).toEqual([422, { _tag: "OpenRouterSignInError", reason: "expired" }]);
    expect(await status("made-up")).toBe("expired");
    expect(await (await call("cloud/keys")).json()).toMatchObject({ openrouter: false });
    expect(await finish((await begin(null)).state, "right")).toEqual([204, null]);
    expect(await (await call("cloud/keys")).json()).toMatchObject({ openrouter: true });
  });

  test("returns only to VM Bridge's own callback", async () => {
    for (const callbackUrl of ["https://bridge.example/elsewhere", "http://bridge.example/api/voice/cloud/openrouter/callback", "https://me@bridge.example/api/voice/cloud/openrouter/callback", "nonsense", 5]) {
      expect((await post("cloud/openrouter/sign-in", { callbackUrl })).status).toBe(400);
    }
  });
});

test("what VM Bridge cannot do with voice, T3's apps can show in words", async () => {
  const cleanup = await post("post-process", {});
  expect([cleanup.status, await cleanup.json()]).toEqual([500, { _tag: "EnvironmentInternalError", code: "internal_error", reason: "internal_error", detail: expect.any(String), traceId: expect.any(String) }]);
  const readAloud = (await (await call("synthesis/xai/models")).json()) as { models: unknown[]; error: string };
  expect([readAloud.models, typeof readAloud.error]).toEqual([[], "string"]);
});
