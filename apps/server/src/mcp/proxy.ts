import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import { SSEClientTransport } from "@modelcontextprotocol/client";
import type { McpTransport } from "@vmbridge/contracts";
import { McpServers, mcpTarget } from "./servers.ts";

type CommandTransport = Extract<McpTransport, { type: "command" }>;
type AddressTransport = Exclude<McpTransport, CommandTransport>;
/** Starts a program on the machine VM Bridge runs on. `problem` gives what it last wrote to stderr. */
export type StartCommand = (transport: CommandTransport) => { transport: Transport; problem: () => string };

const maxBytes = 16 * 1024 * 1024;
/** An agent that ends without saying so leaves its session. The next request on one that is gone starts another. */
const idleSessionMs = 2 * 60 * 60_000;
/** For each VM. Every one can be a program on the user's computer. */
const maxSessions = 32;
/** Agents send one message at a time. Older ones may send a few together. */
const maxMessages = 100;
const startMs = 30_000;
/** A program may first have to download itself, as with npx. */
const checkMs = 90_000;

type Message = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: unknown; result?: unknown; error?: unknown };

const isRequest = (message: Message) => message.method !== undefined && message.id !== undefined && message.id !== null;
const isAnswer = (message: Message) => message.method === undefined && message.id !== undefined;

/**
 * An answer the agent shows its user. As an MCP error rather than an HTTP status: on a 401 an agent would try to sign in
 * to the VM's own address.
 */
function refuse(messages: Message[], text: string) {
  const answers = messages.filter(isRequest).map(({ id }) => ({ jsonrpc: "2.0", id, error: { code: -32000, message: text } }));
  if (!answers.length) return new Response(null, { status: 202 });
  return Response.json(answers.length === 1 ? answers[0] : answers);
}

/**
 * One agent's connection to a server that is not spoken to over plain requests: a program, or an older server that
 * streams events. Each agent gets its own, as they start with a handshake that is for one client only.
 */
class Session {
  readonly id = crypto.randomUUID();
  private readonly waiting = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  /** Gives up on messages the server has not taken yet. A program that stopped reading never does. */
  private readonly unsent = new Set<(reason: Error) => void>();
  private failure = "";
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  usedAt = Date.now();

  constructor(
    readonly name: string,
    readonly vmId: string | null,
    private readonly transport: Transport,
    private readonly ended: (session: Session, closed: Promise<void>) => void,
    /** What a program wrote as it ended. */
    private readonly problem?: () => string,
  ) {
    transport.onmessage = (message) => this.receive(message as Message);
    transport.onclose = () => this.close();
    transport.onerror = (error) => {
      // A program's line that is not a message, such as a log on the wrong stream. It goes on.
      if (problem) return;
      // An event stream that dropped lost the answers on their way, though its client connects again.
      this.failure = error.message;
      this.close();
    };
    this.touch();
  }

  get busy() {
    return this.waiting.size > 0;
  }

  start(signal: AbortSignal) {
    return this.settle(this.transport.start(), AbortSignal.any([signal, AbortSignal.timeout(startMs)]));
  }

  /** `work`, unless the session ends or whoever asked leaves first. */
  private settle(work: Promise<void>, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const giveUp = () => reject(new Error(`${this.name} did not answer in time.`));
      if (this.closed) reject(new Error(this.reason));
      else if (signal?.aborted) giveUp();
      this.unsent.add(reject);
      signal?.addEventListener("abort", giveUp, { once: true });
      void work.then(resolve, reject).finally(() => {
        this.unsent.delete(reject);
        signal?.removeEventListener("abort", giveUp);
      });
    });
  }

  /** Why it ended. Only the dashboard gets the details, which can name files and addresses of the user's computer. */
  private get reason() {
    return (this.vmId === null && (this.problem?.() || this.failure)) || `${this.name} ended.`;
  }

  private touch() {
    this.usedAt = Date.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => (this.busy ? this.touch() : this.close()), idleSessionMs);
    this.timer.unref?.();
  }

  private write(stream: ReadableStreamDefaultController<Uint8Array>, message: Message) {
    stream.enqueue(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`));
  }

  private receive(message: Message) {
    this.touch();
    if (isAnswer(message)) {
      const key = JSON.stringify(message.id);
      const stream = this.waiting.get(key);
      if (stream) this.write(stream, message);
      return this.release([key]);
    }
    // Progress, logs and questions for the user go with the latest request, the only stream agents have open here.
    const latest = [...this.waiting.values()].at(-1);
    if (latest) return this.write(latest, message);
    if (isRequest(message)) void this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Nobody is there to answer." } }).catch(() => {});
  }

  /** Nobody waits for these requests any more. A stream with no others on it ends. */
  private release(keys: string[]) {
    const streams = new Set(keys.map((key) => this.waiting.get(key)));
    for (const key of keys) this.waiting.delete(key);
    for (const waiting of this.waiting.values()) streams.delete(waiting);
    for (const stream of streams) {
      try {
        stream?.close();
      } catch {
        // The agent left already.
      }
    }
  }

  private send(message: Message, signal?: AbortSignal) {
    return this.settle(this.transport.send(message as JSONRPCMessage), signal);
  }

  /** Sends what an agent posted and streams the answers back. */
  async post(messages: Message[], signal: AbortSignal): Promise<Response> {
    this.touch();
    // An agent that gave up on a call gets no answer to it, so its stream would never end.
    for (const { method, params } of messages) {
      if (method === "notifications/cancelled") this.release([JSON.stringify((params as { requestId?: unknown } | undefined)?.requestId)]);
    }
    const headers = { "mcp-session-id": this.id, "cache-control": "no-store" };
    const asked = messages.filter(isRequest).map(({ id }) => JSON.stringify(id));
    if (!asked.length) {
      for (const message of messages) await this.send(message, signal);
      return new Response(null, { status: 202, headers });
    }
    const body = new ReadableStream<Uint8Array>({
      start: (stream) => {
        for (const key of asked) this.waiting.set(key, stream);
      },
      cancel: () => this.release(asked),
    });
    signal.addEventListener("abort", () => this.release(asked), { once: true });
    try {
      for (const message of messages) await this.send(message, signal);
    } catch (error) {
      this.release(asked);
      throw error;
    }
    return new Response(body, { headers: { ...headers, "content-type": "text/event-stream" } });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    for (const [key, stream] of this.waiting) this.write(stream, { jsonrpc: "2.0", id: JSON.parse(key) as string | number, error: { code: -32000, message: this.reason } });
    this.release([...this.waiting.keys()]);
    for (const giveUp of this.unsent) giveUp(new Error(this.reason));
    this.ended(this, this.transport.close().catch(() => {}));
  }
}

/**
 * Answers the agents' MCP requests with the servers the user added. VMs never get a key or a sign-in: an agent talks to
 * an address on its own VM (see tunnels.ts), and VM Bridge adds them as it passes the request on.
 */
export class McpProxy {
  private readonly sessions = new Map<string, Session>();
  /** Programs on their way out. */
  private readonly closing = new Set<Promise<void>>();

  constructor(
    private readonly servers: McpServers,
    private readonly startCommand?: StartCommand,
  ) {
    servers.check = (name) => this.check(name);
    servers.onRemove = (name) => this.end({ name });
    // Cut short as VM Bridge stopped.
    for (const { name, state } of servers.list()) if (state === "checking") void this.check(name);
  }

  /** Ends the sessions of a VM that is gone or asleep, or those of a server that was removed. */
  end(whose: { vmId: string } | { name: string }) {
    for (const session of [...this.sessions.values()]) if ("vmId" in whose ? session.vmId === whose.vmId : session.name === whose.name) session.close();
  }

  /** Done once every program ended. The SDK asks nicely, and kills one that is still there after 4 seconds. */
  async close() {
    for (const session of [...this.sessions.values()]) session.close();
    await Promise.all(this.closing);
  }

  /** `vmId` is null when VM Bridge itself asks. */
  async handle(vmId: string | null, name: string, request: Request): Promise<Response> {
    const transport = this.servers.transport(name);
    const { method } = request;
    // No stream of its own for a server's news, which the protocol allows. One per agent and server would use up the
    // requests a VM can have open at once.
    if (method !== "POST" && method !== "DELETE") return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
    const id = request.headers.get("mcp-session-id");
    // Another VM's session is as good as none.
    const known = id ? this.sessions.get(id) : undefined;
    const session = known?.vmId === vmId && known.name === name ? known : undefined;
    if (method === "DELETE") {
      if (transport?.type === "http") return this.forward(name, transport, request, undefined, []).catch(() => new Response(null, { status: 502 }));
      session?.close();
      return new Response(null, { status: session ? 200 : 404 });
    }
    const body = await request.arrayBuffer();
    if (body.byteLength > maxBytes) return new Response(null, { status: 413 });
    let messages: Message[];
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body)) as Message | Message[];
      messages = Array.isArray(parsed) ? parsed : [parsed];
      if (!messages.every((message) => message !== null && typeof message === "object")) throw new Error();
    } catch {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Send JSON." } }, { status: 400 });
    }
    if (messages.length > maxMessages) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send fewer messages at once." } }, { status: 400 });
    if (!transport) return refuse(messages, `${name} was removed from VM Bridge.`);
    try {
      if (transport.type === "http") return await this.forward(name, transport, request, body, messages);
      if (session) return await session.post(messages, request.signal);
      if (id) return new Response(null, { status: 404 });
      if (!messages.some((message) => message.method === "initialize")) return Response.json({ jsonrpc: "2.0", id: messages[0]?.id ?? null, error: { code: -32600, message: "Send initialize first." } }, { status: 400 });
      return await this.open(vmId, name, transport, messages, request.signal);
    } catch (error) {
      if (this.servers.state(name) === "sign-in") return refuse(messages, `${name} needs a sign-in. Open VM Bridge's dashboard, then Accounts, MCP servers.`);
      // Only the dashboard gets the details, which can name files and addresses of the user's computer.
      return refuse(messages, vmId === null && error instanceof Error ? error.message : `VM Bridge could not reach ${name}.`);
    }
  }

  private async open(vmId: string | null, name: string, transport: Exclude<McpTransport, { type: "http" }>, messages: Message[], signal: AbortSignal) {
    const own = [...this.sessions.values()].filter((session) => session.vmId === vmId);
    if (own.length >= maxSessions) {
      const idle = own.filter((session) => !session.busy).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (!idle) return refuse(messages, "Too many agents on this VM use MCP servers at once.");
      idle.close();
    }
    let problem: (() => string) | undefined;
    let upstream: Transport;
    if (transport.type === "command") {
      if (!this.startCommand) throw new Error("There is no computer to run it on.");
      const started = this.startCommand(transport);
      upstream = started.transport;
      problem = started.problem;
    } else upstream = new SSEClientTransport(new URL(transport.url), {
        fetch: async (url, init) => {
          const response = await this.fetch(name, transport, String(url), init ?? {});
          return new Response(response.body?.pipeThrough(limitEvents()), { status: response.status, headers: response.headers });
        },
      });
    const ended = ({ id }: Session, closed: Promise<void>) => {
      this.sessions.delete(id);
      this.closing.add(closed);
      void closed.then(() => this.closing.delete(closed));
    };
    const session = new Session(name, vmId, upstream, ended, problem);
    this.sessions.set(session.id, session);
    try {
      await session.start(signal);
      return await session.post(messages, signal);
    } catch (error) {
      session.close();
      throw new Error(problem?.() || (error instanceof Error ? error.message : String(error)));
    }
  }

  private async forward(name: string, transport: AddressTransport, request: Request, body: ArrayBuffer | undefined, messages: Message[]) {
    const headers = new Headers();
    for (const [key, value] of request.headers) if (["accept", "content-type", "last-event-id"].includes(key) || key.startsWith("mcp-")) headers.set(key, value);
    const result = await this.fetch(name, transport, transport.url, { method: request.method, headers, body, signal: request.signal });
    if (result.status === 401) {
      await result.body?.cancel();
      throw new Error(`${mcpTarget(transport)} asks for a sign-in.`);
    }
    // It works again for an agent. A check decides for itself, from what the answer says.
    if (result.ok && this.servers.state(name) !== "checking" && messages.some((message) => message.method === "initialize")) this.servers.report(name, { state: "ready" });
    const output = new Headers({ "cache-control": "no-store" });
    for (const [key, value] of result.headers) if (key === "content-type" || key.startsWith("mcp-")) output.set(key, value);
    return new Response(result.body, { status: result.status, headers: output });
  }

  /** A request with the server's own headers and sign-in. A 401 means that no sign-in helps but the user's. */
  private async fetch(name: string, transport: AddressTransport, url: string, init: RequestInit): Promise<Response> {
    const send = async (token: string | undefined) => {
      const headers = new Headers(init.headers);
      for (const [key, value] of Object.entries(transport.headers)) headers.set(key, value);
      if (token) headers.set("authorization", `Bearer ${token}`);
      let target = new URL(url);
      for (let hops = 0; ; hops++) {
        const response = await fetch(target, { ...init, headers, redirect: "manual" });
        const location = response.status >= 300 && response.status < 400 && response.headers.get("location");
        if (!location) return response;
        await response.body?.cancel();
        const next = new URL(location, target);
        // Keys are for this server only.
        if (next.origin !== target.origin || hops === 3) throw new Error(`${mcpTarget(transport)} sends requests to another address.`);
        target = next;
      }
    };
    const token = await this.servers.bearer(name);
    const response = await send(token);
    if (response.status !== 401) return response;
    const fresh = token && (await this.servers.refresh(name, token));
    if (fresh && fresh !== token) {
      await response.body?.cancel();
      const again = await send(fresh);
      if (again.status !== 401) return again;
      this.servers.report(name, { state: "sign-in" });
      return again;
    }
    const refusedKey = Object.keys(transport.headers).some((key) => key.toLowerCase() === "authorization");
    this.servers.report(name, refusedKey ? { state: "failed", error: `${mcpTarget(transport)} did not accept the Authorization header.` } : { state: "sign-in" });
    return response;
  }

  /** Connects as an agent would and counts the tools, so the dashboard shows whether agents can use it. Never fails. */
  async check(name: string): Promise<void> {
    // Such as when VM Bridge stopped meanwhile, so there is nowhere to note how it went.
    await this.inspect(name).catch(() => {});
  }

  private async inspect(name: string) {
    const transport = this.servers.transport(name);
    if (!transport) return;
    this.servers.report(name, { state: "checking" });
    const signal = AbortSignal.timeout(checkMs);
    let session: string | null = null;
    let version: string | undefined;
    const send = (message: object, method = "POST") => {
      const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
      if (session) headers["mcp-session-id"] = session;
      if (version) headers["mcp-protocol-version"] = version;
      return new Request("http://vmbridge/", { method, headers, signal, ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", ...message }) } : {}) });
    };
    const ask = async (request: Request): Promise<Record<string, unknown>> => {
      const response = await this.handle(null, name, request);
      session = response.headers.get("mcp-session-id") ?? session;
      const answer = await readAnswer(response, signal);
      if (answer.error) throw new Error((answer.error as { message?: string }).message ?? "It answered with an error.");
      return (answer.result ?? {}) as Record<string, unknown>;
    };
    try {
      const info = { name: "vmbridge", version: "1" };
      const hello = await ask(send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: info } }));
      // It goes into a header, so only what is a version.
      if (/^\d{4}-\d\d-\d\d$/.test(String(hello.protocolVersion))) version = String(hello.protocolVersion);
      const noted = await this.handle(null, name, send({ method: "notifications/initialized" }));
      await noted.body?.cancel();
      let tools = 0;
      let cursor: unknown;
      // Servers list them in pages.
      for (let page = 0; page < 20 && (page === 0 || cursor); page++) {
        const listed = (hello.capabilities as { tools?: object } | undefined)?.tools ? await ask(send({ id: page + 2, method: "tools/list", params: cursor ? { cursor } : {} })) : {};
        tools += Array.isArray(listed.tools) ? listed.tools.length : 0;
        cursor = listed.nextCursor;
      }
      this.servers.report(name, { state: "ready", tools });
    } catch (error) {
      // A refused sign-in or key was noted as it happened.
      const state = this.servers.state(name);
      if (state !== "checking") return;
      const reason = signal.aborted ? "It did not answer in time." : error instanceof Error ? error.message : String(error);
      this.servers.report(name, { state: "failed", error: reason.slice(0, 400) });
    } finally {
      if (session) await this.handle(null, name, send({}, "DELETE")).then((response) => response.body?.cancel(), () => {});
    }
  }
}

/** Ends an event stream with an event that never does, which its client would keep in memory. */
function limitEvents() {
  let size = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, stream) {
      // An event ends with an empty line.
      const end = Math.max(chunk.findLastIndex((byte, at) => byte === 10 && chunk[at - 1] === 10), chunk.findLastIndex((byte, at) => byte === 10 && chunk[at - 1] === 13 && chunk[at - 2] === 10));
      size = end === -1 ? size + chunk.length : chunk.length - end;
      if (size > maxBytes) stream.error(new Error("An event is too long."));
      else stream.enqueue(chunk);
    },
  });
}

/** The answer in a response that is either JSON or a stream, which may stay open after it. */
async function readAnswer(response: Response, signal: AbortSignal): Promise<Message> {
  if (!response.ok || !response.body) throw new Error(`It answered ${response.status}.`);
  const streams = response.headers.get("content-type")?.includes("text/event-stream");
  const reader = response.body.pipeThrough(new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>).getReader();
  const stop = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", stop, { once: true });
  try {
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (buffer.length + (value?.length ?? 0) > maxBytes) throw new Error("Its answer is too long.");
      if (!streams) {
        buffer += value ?? "";
        if (done) return JSON.parse(buffer) as Message;
        continue;
      }
      buffer += (value ?? "").replaceAll("\r\n", "\n") + (done ? "\n\n" : "");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const data = buffer.slice(0, end).split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
        buffer = buffer.slice(end + 2);
        const message = data ? (JSON.parse(data) as Message) : undefined;
        if (message && isAnswer(message)) return message;
      }
      if (done) throw new Error("It closed the connection without an answer.");
    }
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}
