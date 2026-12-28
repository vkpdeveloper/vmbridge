import { expect, test } from "bun:test";
import { addressTransport, commandTransport, splitCommand } from "./mcp-transport.ts";

test("splits on any run of spaces", () => {
  expect(splitCommand("  npx -y\t@modelcontextprotocol/server-github  ")).toEqual(["npx", "-y", "@modelcontextprotocol/server-github"]);
  expect(splitCommand("   ")).toEqual([]);
});

test("quotes keep spaces, join with the text beside them, and can be empty", () => {
  expect(splitCommand(`server "/Users/me/My Files" --name='two words' "" 'a "b"'`)).toEqual(["server", "/Users/me/My Files", "--name=two words", "", 'a "b"']);
});

test("a backslash keeps the next character, except in single quotes", () => {
  expect(splitCommand(String.raw`run /My\ Files "say \"hi\"" "\d+" '\d+'`)).toEqual(["run", "/My Files", 'say "hi"', String.raw`\d+`, String.raw`\d+`]);
});

test("a quote that never closes is refused", () => {
  expect(splitCommand(`npx "server`)).toBeNull();
  expect(commandTransport(`npx "server`, {})).toBeNull();
});

test("the first word is the program", () => {
  expect(commandTransport("npx -y server", { TOKEN: "x" })).toEqual({ type: "command", command: "npx", args: ["-y", "server"], env: { TOKEN: "x" } });
  expect(commandTransport(" ", {})).toBeNull();
});

test("an address is http unless its path ends in /sse", () => {
  const type = (url: string) => addressTransport(url, {})?.type;
  expect(type("https://mcp.linear.app/mcp")).toBe("http");
  expect(type(" https://mcp.linear.app/sse?team=1 ")).toBe("sse");
  expect(type("https://example.com/mcp?next=/sse")).toBe("http");
});

test("only web addresses count", () => {
  for (const address of ["", "mcp.linear.app", "localhost:3000/mcp", "file:///etc/passwd"]) expect(addressTransport(address, {})).toBeNull();
});
