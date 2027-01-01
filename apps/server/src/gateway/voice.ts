import { htmlPage } from "../html-page.ts";
import { Secrets } from "../settings.ts";
import type { Hub } from "./hub.ts";
import { isOpenRouterCallback, OpenRouterSignIn, type SignInFailure } from "./openrouter-sign-in.ts";
import type { Wire } from "./types.ts";
import { applyCustomWords, removeHesitations, type CustomWord } from "./voice-text.ts";

export const voicePrefix = "/api/voice/";
const transcribeRoute = /^\/api\/voice\/cloud\/([^/]+)\/transcribe$/;
export const isTranscribe = (path: string) => transcribeRoute.test(path);
/** What dictating takes, for a device paired for some projects. The rest of voice changes a key or a sign-in. */
export const dictationRoute = /^\/api\/voice\/(?:status|models|post-process|cloud\/keys|cloud\/openrouter\/models|cloud\/[^/]+\/transcribe|synthesis\/[^/]+\/models)$/;

const providers = {
  openai: { name: "OpenAI", url: "https://api.openai.com/v1/audio/transcriptions" },
  xai: { name: "xAI", url: "https://api.x.ai/v1/stt" },
  openrouter: { name: "OpenRouter", url: "https://openrouter.ai/api/v1/audio/transcriptions" },
  elevenlabs: { name: "ElevenLabs", url: "https://api.elevenlabs.io/v1/speech-to-text" },
};
type Provider = keyof typeof providers;
const isProvider = (id: string): id is Provider => Object.hasOwn(providers, id);

/** OpenRouter's transcription models at providers that keep no data, as T3 lists them. */
const modelsUrl = "https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true";
/** An exact `author/model`. Router shortcuts, such as `openrouter/auto`, are not models. */
const modelId = /^(?!openrouter\/)[a-z\d][a-z\d.-]*\/[a-z\d][a-z\d._-]*$/i;
/** The languages every provider takes as a hint. They detect others themselves. */
const languages = new Set("ar bg ca cs da de el en es fa fi fr hi hr hu id it ja ko mk ms nl pl pt ro ru sk sv th tr uk ur vi zh".split(" "));

/**
 * Nearly 11 minutes in the format T3's web app sends. The recording is held in memory, a few times over for
 * OpenRouter, and a Durable Object has 128 MB for everything.
 */
const maxBodyBytes = 20 * 1024 * 1024;
const maxOptionsBytes = 300_000;
/** For the upload and the provider together. T3's apps give up after 130 seconds. */
export const transcribeMs = 120_000;

const json = (value: unknown, status = 200) => Response.json(value, { status });
const done = () => new Response(null, { status: 204 });
/** T3's own error shapes, which its apps turn into words. */
const invalid = (reason: "invalid_command" | "invalid_audio") => json({ _tag: "EnvironmentRequestInvalidError", code: "invalid_request", reason, traceId: crypto.randomUUID() }, 400);
const signInFailed = (reason: SignInFailure) => json({ _tag: "OpenRouterSignInError", reason }, 422);
type Failure = "missing-key" | "rejected-key" | "rate-limit" | "model-unavailable" | "unavailable";
const failed = (provider: Provider, reason: Failure) => json({ _tag: "CloudSpeechError", provider, reason }, 422);

class InvalidAudio extends Error {}

/**
 * The bytes of a request. Throws when there are too many, or when `signal` ends. One that is too long is still read to
 * its end, without keeping it: Workers loses an answer sent while a body arrives. Both hosts stop a body at 100 MB.
 */
async function readBody(request: Request, signal: AbortSignal) {
  signal.throwIfAborted();
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const stop = () => void reader?.cancel().catch(() => {});
  signal.addEventListener("abort", stop);
  try {
    for (;;) {
      const { done, value } = (await reader?.read()) ?? { done: true };
      signal.throwIfAborted();
      if (done || !value) break;
      size += value.byteLength;
      if (size > maxBodyBytes) chunks.length = 0;
      else chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
  if (size > maxBodyBytes) throw new InvalidAudio();
  return Buffer.concat(chunks);
}

interface Options {
  language: string;
  words: CustomWord[];
  hints: string[];
  removeHesitations: boolean;
  correctionWord: string;
  silenceFiltering: boolean;
}

const isWord = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.length <= 50;
const isWords = (value: unknown, most: number): value is string[] => Array.isArray(value) && value.length <= most && value.every(isWord);

/** T3's `SpeechTranscriptionOptions`, as far as a cloud provider can follow them. */
function readOptions(sent: Wire): Options {
  const { speechLanguage, speechCustomWords, speechHints = [], speechRemoveFillerWords, speechCorrectionWord = "", speechSilenceFiltering = true } = sent;
  const words = speechCustomWords as Wire[];
  if (
    typeof speechLanguage !== "string" ||
    !Array.isArray(words) || words.length > 100 || !words.every((word) => isWord(word?.term) && isWords(word.aliases, 8)) ||
    !isWords(speechHints, 8) ||
    typeof speechCorrectionWord !== "string" || speechCorrectionWord.length > 50
  ) throw new InvalidAudio();
  return {
    language: languages.has(speechLanguage) ? speechLanguage : "auto",
    words: words as unknown as CustomWord[],
    hints: speechHints,
    removeHesitations: speechRemoveFillerWords === true,
    correctionWord: speechCorrectionWord,
    silenceFiltering: speechSilenceFiltering !== false,
  };
}

/** 16 kHz mono 16-bit samples as a WAV file. */
function wav(samples: Uint8Array) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + samples.byteLength, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(samples.byteLength, 40);
  return Buffer.concat([header, samples]);
}

function pcm16(float32: Uint8Array) {
  // Copied, as a view of floats must start at a multiple of four.
  const samples = new Float32Array(new Uint8Array(float32).buffer);
  const rounded = Int16Array.from(samples, (sample) => Math.round(Math.max(-1, Math.min(1, sample)) * (sample < 0 ? 32768 : 32767)));
  return new Uint8Array(rounded.buffer);
}

/**
 * Reads a recording as T3's `encodeSpeechPcmRequest` frames it: the length of the options, the options as JSON, then
 * the audio. The length's two highest bits say what the audio is: 16-bit samples, M4A, or neither for Float32 samples.
 */
function readRecording(body: Buffer<ArrayBuffer>) {
  if (body.length < 4) throw new InvalidAudio();
  const header = body.readUInt32LE(0);
  const [isPcm16, isM4a] = [header >= 0x8000_0000, header >= 0x4000_0000 && header < 0x8000_0000];
  const length = header - (isPcm16 ? 0x8000_0000 : isM4a ? 0x4000_0000 : 0);
  if (length > maxOptionsBytes || 4 + length >= body.length) throw new InvalidAudio();
  let sent: Wire;
  try {
    sent = JSON.parse(body.toString("utf8", 4, 4 + length)) as Wire;
  } catch {
    throw new InvalidAudio();
  }
  const options = readOptions(sent ?? {});
  const audio = body.subarray(4 + length);
  if (isM4a) {
    if (audio.toString("latin1", 4, 8) !== "ftyp") throw new InvalidAudio();
    return { options, audio, format: "m4a" as const };
  }
  if (audio.length % (isPcm16 ? 2 : 4) !== 0) throw new InvalidAudio();
  return { options, audio: wav(isPcm16 ? audio : pcm16(audio)), format: "wav" as const };
}
type Recording = ReturnType<typeof readRecording>;

/** The request each provider takes, with the options T3 gives it. */
function providerBody(provider: Provider, { options, audio, format }: Recording, model: string | null): Blob | FormData {
  const { language } = options;
  const chosen = language === "auto" ? null : language;
  if (provider === "openrouter") {
    // The audio goes between the two halves of the JSON, which saves a copy of it as text.
    const [before, after] = JSON.stringify({ model, ...(chosen ? { language: chosen } : {}), provider: { zdr: true }, input_audio: { format, data: "@" } }).split("@") as [string, string];
    return new Blob([before, audio.toString("base64"), after], { type: "application/json" });
  }
  const form = new FormData();
  const terms = (name: string, accepts: (term: string) => boolean = () => true) => {
    for (const term of [...new Set([...options.hints, ...options.words.map((word) => word.term)])].filter(accepts).slice(0, 100)) form.append(name, term);
  };
  if (provider === "openai") {
    form.set("model", "gpt-transcribe");
    if (chosen) form.set("languages[]", chosen);
    terms("keywords[]", (term) => !/[<>\r\n]/.test(term));
  } else if (provider === "xai") {
    form.set("model", "grok-voice-transcribe-2.0");
    if (chosen) form.set("language", chosen);
    terms("keyterm");
    if (chosen) form.set("format", "true");
    form.set("filler_words", String(!options.removeHesitations || options.correctionWord !== ""));
    if (!options.silenceFiltering) form.set("vad_threshold", "0");
  } else {
    form.set("model_id", "scribe_v3");
    if (chosen) form.set("language_code", chosen);
    terms("keyterms", (term) => term.split(/\s+/).length <= 5 && !/[<>{}[\]\\]/.test(term));
    form.set("tag_audio_events", "false");
  }
  // Last: xAI ignores the options after it.
  form.set("file", new File([audio], `dictation.${format}`, { type: format === "m4a" ? "audio/mp4" : "audio/wav" }));
  return form;
}

/**
 * Dictation for T3's apps. VM Bridge sends a recording to the speech provider the person chose, with a key it keeps,
 * so no VM has to be awake. A recording and its text only pass through: neither is saved or logged.
 *
 * T3 can also transcribe on its own machine and read replies aloud. VM Bridge does neither.
 */
export class Voice {
  constructor(private readonly hub: Hub) {}

  private get secrets() {
    return new Secrets(this.hub.store.db, this.hub.store.encryption);
  }

  private get signIn() {
    return new OpenRouterSignIn(this.secrets, (key) => this.secrets.set("voice.openrouter", key));
  }

  /** Answers a voice route for a device that may use it. Null for one VM Bridge does not serve. */
  async fetch(request: Request, url: URL, seen: { failure?: string }): Promise<Response | null> {
    const route = `${request.method} ${url.pathname.slice(voicePrefix.length)}`;
    if (route === "GET status") return json({ supported: false, reason: "VM Bridge has no speech model of its own. Choose a cloud provider in Settings → Voice." });
    if (route === "GET models") return json({ models: [] });
    if (route === "GET cloud/keys") return json(Object.fromEntries(Object.keys(providers).map((id) => [id, this.secrets.has(`voice.${id}`)])));
    if (route === "GET cloud/openrouter/models") return this.models(seen);
    if (route === "POST cloud/openrouter/sign-in") return this.startSignIn(await body(request));
    if (route === "POST cloud/openrouter/sign-in/code") {
      const { state, code } = await body(request);
      if (typeof state !== "string" || typeof code !== "string" || !code.trim() || code.length > 4096) return invalid("invalid_command");
      const failure = await this.signIn.finish(state, code.trim());
      return failure ? signInFailed(failure) : done();
    }
    if (route === "POST cloud/openrouter/sign-in/status") {
      const { state } = await body(request);
      return typeof state === "string" ? json({ status: this.signIn.status(state) }) : invalid("invalid_command");
    }
    if (route === "POST post-process") {
      seen.failure = "VM Bridge does not clean up transcripts";
      return json({ _tag: "EnvironmentInternalError", code: "internal_error", reason: "internal_error", detail: "VM Bridge cannot clean up transcripts.", traceId: crypto.randomUUID() }, 500);
    }
    if (/^GET synthesis\/[^/]+\/models$/.test(route)) {
      return json({ defaultModel: "", apiKeyProvider: null, supportsModelSelection: false, supportsVoiceSelection: false, speedAppliedByProvider: false, models: [], error: "VM Bridge cannot read replies aloud. Choose System voices instead." });
    }
    const [, provider = "", action] = /^POST cloud\/([^/]+)\/(key|transcribe)$/.exec(route) ?? [];
    if (!isProvider(provider)) return null;
    return action === "key" ? this.setKey(provider, await body(request)) : this.transcribe(provider, request, url.searchParams.get("model"), seen);
  }

  /** Where OpenRouter returns the browser to. It has no token, and the random `state` stands for the sign-in it ends. */
  async callback(url: URL) {
    const [state, code] = [url.searchParams.get("state"), url.searchParams.get("code")];
    const failure = state && code ? await this.signIn.finish(state, code) : "rejected";
    if (!failure) return htmlPage(200, "Signed in to OpenRouter", "<p>Go back to T3 Code. You can close this tab.</p>");
    const reasons = { expired: "This sign-in expired or was already used.", rejected: "OpenRouter did not accept this sign-in.", unavailable: "VM Bridge could not reach OpenRouter." };
    return htmlPage(400, "OpenRouter sign-in did not finish", `<p>${reasons[failure]} Go back to T3 Code and sign in again.</p>`);
  }

  private async startSignIn({ callbackUrl }: Wire) {
    if (callbackUrl !== null && !(typeof callbackUrl === "string" && isOpenRouterCallback(callbackUrl))) return invalid("invalid_command");
    return json(await this.signIn.start(callbackUrl, `T3 Code (${this.hub.settings.get("machineName")})`));
  }

  private setKey(provider: Provider, { key }: Wire) {
    const trimmed = typeof key === "string" ? key.trim() : key;
    // Printable characters, and no `op://` reference: VM Bridge cannot look one up.
    if (trimmed !== null && !(typeof trimmed === "string" && trimmed.length <= 4096 && /^(?![a-z][a-z\d+.-]*:\/\/)[!-~]+$/i.test(trimmed))) return invalid("invalid_command");
    this.secrets.set(`voice.${provider}`, trimmed);
    return done();
  }

  private async models(seen: { failure?: string }) {
    try {
      const response = await fetch(modelsUrl, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`OpenRouter answered HTTP ${response.status}`);
      const { data } = (await response.json()) as { data: { id: string; name?: string }[] };
      return json({ models: data.filter(({ id }) => modelId.test(id)).map(({ id, name }) => ({ id, name: name?.trim() || id })) });
    } catch (error) {
      seen.failure = error instanceof Error ? error.message : "OpenRouter did not answer";
      return failed("openrouter", "unavailable");
    }
  }

  private async transcribe(provider: Provider, request: Request, model: string | null, seen: { failure?: string }) {
    const { name, url } = providers[provider];
    // Also ends when the device goes away, so nobody pays for a transcript no one gets.
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(transcribeMs)]);
    const ended = (late: string) => (request.signal.aborted ? "the device went away" : late);
    const fail = (reason: Failure, why: string) => {
      seen.failure = why;
      return failed(provider, reason);
    };
    let recording: Recording;
    try {
      recording = readRecording(await readBody(request, signal));
    } catch (error) {
      if (!(error instanceof InvalidAudio) && !signal.aborted) throw error;
      seen.failure = signal.aborted ? ended("the recording did not arrive in time") : "not a recording VM Bridge can read, or too long";
      return invalid("invalid_audio");
    }
    if (provider === "openrouter" && !(model && model.length <= 160 && modelId.test(model))) return fail("model-unavailable", "no OpenRouter model chosen");
    // Read once the recording is here, so a key removed meanwhile is not used.
    const key = this.secrets.get(`voice.${provider}`);
    if (!key) return fail("missing-key", `no ${name} key`);
    let text: unknown;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: provider === "elevenlabs" ? { "xi-api-key": key } : { authorization: `Bearer ${key}` },
        body: providerBody(provider, recording, model),
        redirect: "manual",
        signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const { status } = response;
        const reason = status === 429 ? "rate-limit" : [401, 402, 403].includes(status) ? "rejected-key" : status === 404 && provider === "openrouter" ? "model-unavailable" : "unavailable";
        return fail(reason, `${name} answered HTTP ${status}`);
      }
      ({ text } = (await response.json()) as { text?: unknown });
    } catch {
      return fail("unavailable", signal.aborted ? ended(`${name} did not answer in time`) : `${name} could not be reached or gave no transcript`);
    }
    if (typeof text !== "string") return fail("unavailable", `${name} gave no transcript`);
    const { words, language, correctionWord } = recording.options;
    const spelled = applyCustomWords(text, words);
    return json({ text: recording.options.removeHesitations ? removeHesitations(spelled, language, correctionWord) : spelled.trim() });
  }
}

const body = async (request: Request) => ((await request.json().catch(() => null)) ?? {}) as Wire;
