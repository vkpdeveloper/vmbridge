import { homedir } from "node:os";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { StartCommand } from "../mcp/proxy.ts";

/**
 * Runs an MCP server as a program on this computer, for `McpProxy`. It gets the variables the user gave it and a few
 * basics such as PATH and HOME, never VM Bridge's own, which can hold its encryption key.
 */
export const startMcpCommand: StartCommand = ({ command, args, env }) => {
  const transport = new StdioClientTransport({ command, args, env: { ...getDefaultEnvironment(), ...env }, cwd: homedir(), stderr: "pipe" });
  let last = "";
  transport.stderr?.on("data", (data: Buffer) => (last = (last + data.toString()).slice(-2_000)));
  return { transport, problem: () => last.trim().split("\n").slice(-4).join("\n") };
};
