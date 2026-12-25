// An MCP server as a program, for mcp.test.ts. It speaks the protocol by hand, so the tests see what really goes over the wire.
import { createInterface } from "node:readline";

if (process.argv.includes("--broken")) {
  console.error("Missing API key.");
  process.exit(1);
}
const send = (message: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
// Programs do write logs to the wrong stream.
console.log("starting");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "program", version: "1" } } });
  else if (method === "tools/list") {
    const tool = (name: string) => ({ name, inputSchema: { type: "object" } });
    // In two pages.
    send({ id, result: params?.cursor ? { tools: [tool("exit")] } : { tools: [tool("env"), tool("pid")], nextCursor: "2" } });
  } else if (method === "tools/call") {
    if (params.name === "exit") process.exit(3);
    send({ method: "notifications/message", params: { level: "info", data: "working" } });
    send({ id, result: { content: [{ type: "text", text: params.name === "pid" ? String(process.pid) : JSON.stringify(process.env) }] } });
  }
}
