import { describe, expect, test } from "bun:test";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { awsApi, onDemandPrice, parseXml } from "../src/providers/aws-api.ts";
import { aws, bootScript } from "../src/providers/aws.ts";
import { providerEnabled } from "../src/providers/index.ts";
import type { Transport } from "../src/providers/ssh.ts";

interface FakeInstance {
  id: string;
  state: string;
  type?: string;
  platform?: string;
  spot?: boolean;
  /** The type of the spot request it came from. */
  spotRequest?: "one-time" | "persistent";
  publicIp?: string;
  tags: Record<string, string>;
}

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function instanceXml(instance: FakeInstance) {
  const tags = Object.entries(instance.tags).map(([key, value]) => `<item><key>${xml(key)}</key><value>${xml(value)}</value></item>`);
  return `<item>
    <instanceId>${instance.id}</instanceId>
    <instanceType>${instance.type ?? "t3.large"}</instanceType>
    <instanceState><code>16</code><name>${instance.state}</name></instanceState>
    <placement><availabilityZone>us-east-1a</availabilityZone></placement>
    ${instance.publicIp ? `<ipAddress>${instance.publicIp}</ipAddress>` : ""}
    <privateIpAddress>10.0.0.5</privateIpAddress>
    <platformDetails>${instance.platform ?? "Linux/UNIX"}</platformDetails>
    ${instance.spot ? "<instanceLifecycle>spot</instanceLifecycle>" : ""}
    ${instance.spotRequest ? `<spotInstanceRequestId>sir-${instance.id}</spotInstanceRequestId>` : ""}
    <architecture>arm64</architecture>
    <cpuOptions><coreCount>2</coreCount><threadsPerCore>1</threadsPerCore></cpuOptions>
    <launchTime>2026-12-01T10:00:00.000Z</launchTime>
    <tagSet>${tags.join("")}</tagSet>
  </item>`;
}

/** A fake EC2 and Price List API over `instances`. Started instances run on the next read, stopped ones stop. */
function fakeAws(instances: FakeInstance[]) {
  const actions: { action: string; params: URLSearchParams }[] = [];
  const fetch = async (request: Request) => {
    const host = new URL(request.url).host;
    const body = await request.text();
    if (host.startsWith("api.pricing")) {
      const { Filters } = JSON.parse(body) as { Filters: { Field: string; Value: string }[] };
      const storage = Filters.some((filter) => filter.Field === "productFamily");
      const price = storage ? "0.08" : "0.0832";
      const product = { terms: { OnDemand: { a: { priceDimensions: { b: { pricePerUnit: { USD: price } } } } } } };
      return Response.json({ PriceList: [JSON.stringify(product)] });
    }
    const params = new URLSearchParams(body);
    const action = params.get("Action") ?? "";
    actions.push({ action, params });
    const ids = [...params].filter(([key]) => key.startsWith("InstanceId.") || key.startsWith("ResourceId.")).map(([, value]) => value);
    const byId = (id: string) => instances.find((entry) => entry.id === id)!;
    if (action === "DescribeInstances") {
      const filters = new Map<string, string[]>();
      for (const [key, value] of params) {
        const match = /^Filter\.(\d+)\.Name$/.exec(key);
        if (match) filters.set(value, [...params].filter(([name]) => name.startsWith(`Filter.${match[1]}.Value.`)).map(([, entry]) => entry));
      }
      const shown = instances.filter(
        (entry) =>
          (!filters.has("instance-id") || filters.get("instance-id")!.includes(entry.id)) &&
          (!filters.has("tag-key") || filters.get("tag-key")!.some((key) => key in entry.tags)) &&
          (!filters.has("instance-state-name") || filters.get("instance-state-name")!.includes(entry.state)),
      );
      const answer = `<DescribeInstancesResponse><reservationSet><item><instancesSet>${shown.map(instanceXml).join("")}</instancesSet></item></reservationSet></DescribeInstancesResponse>`;
      // Transitions finish between reads.
      for (const entry of instances) {
        if (entry.state === "pending") entry.state = "running";
        if (entry.state === "stopping") entry.state = "stopped";
      }
      return new Response(answer);
    }
    if (action === "StartInstances") for (const id of ids) byId(id).state = "pending";
    if (action === "StopInstances") for (const id of ids) byId(id).state = "stopping";
    if (action === "CreateTags") for (const id of ids) byId(id).tags[params.get("Tag.1.Key")!] = params.get("Tag.1.Value")!;
    if (action === "DeleteTags") for (const id of ids) delete byId(id).tags[params.get("Tag.1.Key")!];
    if (action === "DescribeInstanceAttribute") {
      return new Response("<R><instanceInitiatedShutdownBehavior><value>stop</value></instanceInitiatedShutdownBehavior></R>");
    }
    if (action === "DescribeVolumes") {
      // One 100 GiB disk on each instance asked about.
      const owners = [...params].filter(([key]) => key.startsWith("Filter.1.Value.")).map(([, id]) => id);
      const volumes = owners.map((id) => `<item><size>100</size><volumeType>gp3</volumeType><attachmentSet><item><instanceId>${id}</instanceId></item></attachmentSet></item>`);
      return new Response(`<R><volumeSet>${volumes.join("")}</volumeSet></R>`);
    }
    if (action === "DescribeInstanceTypes") {
      return new Response("<R><instanceTypeSet><item><instanceType>t3.large</instanceType><vCpuInfo><defaultVCpus>2</defaultVCpus></vCpuInfo><memoryInfo><sizeInMiB>8192</sizeInMiB></memoryInfo></item></instanceTypeSet></R>");
    }
    if (action === "DescribeSpotInstanceRequests") {
      const requests = instances.filter((entry) => entry.spotRequest).map((entry) => `<item><spotInstanceRequestId>sir-${entry.id}</spotInstanceRequestId><type>${entry.spotRequest}</type></item>`);
      return new Response(`<R><spotInstanceRequestSet>${requests.join("")}</spotInstanceRequestSet></R>`);
    }
    if (action === "DescribeSpotPriceHistory") {
      return new Response("<R><spotPriceHistorySet><item><spotPrice>0.031200</spotPrice></item></spotPriceHistorySet></R>");
    }
    return new Response(`<${action}Response><return>true</return></${action}Response>`);
  };
  return { actions, fetch, done: (name: string) => actions.filter((entry) => entry.action === name).map((entry) => [...entry.params].filter(([key]) => /^(InstanceId|ResourceId)\./.test(key)).map(([, id]) => id)).flat() };
}

function recordingTransport() {
  const commands: string[] = [];
  const transport: Transport = {
    run: async (_id, command) => {
      commands.push(command);
      return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
    },
    forward: async (_id, port) => port + 10_000,
    close: () => {},
  };
  return { commands, transport };
}

const publicKey = async () => "ssh-ed25519 AAAAvmbridge vmbridge";
const timing = { pollMs: 1, startMs: 1_000, sshMs: 1_000, stopMs: 1_000 };

function setup(instances: FakeInstance[], picked = instances.map((entry) => entry.id)) {
  const api = fakeAws(instances);
  const { commands, transport } = recordingTransport();
  const provider = aws({ accessKeyId: "AKIAFAKE", secretAccessKey: "secret", region: "us-east-1", instances: picked, user: "ubuntu", fetch: api.fetch, transport, publicKey, timing });
  return { api, commands, provider };
}

const labels = { vmbridge: "b1", "sandbox-sdk": "1" };

describe("claiming instances", () => {
  test("a new VM claims the first free picked instance, starts it and sets it up", async () => {
    const instances: FakeInstance[] = [
      { id: "i-other", state: "stopped", tags: { vmbridge: JSON.stringify({ vmbridge: "b2", "sandbox-sdk-key": "vm-9" }) } },
      { id: "i-windows", state: "stopped", platform: "Windows", tags: {} },
      { id: "i-gone", state: "terminated", tags: {} },
      { id: "i-free", state: "stopped", tags: { Name: "dev box" } },
      { id: "i-unpicked", state: "stopped", tags: {} },
    ];
    const { api, commands, provider } = setup(instances, ["i-other", "i-windows", "i-gone", "i-free"]);
    const info = await provider.create({ key: "vm-1", labels });
    expect(info).toMatchObject({ id: "i-free", key: "vm-1", labels, state: "running" });
    expect(instances[3]!.tags.vmbridge).toBe(JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }));
    expect(api.done("StartInstances")).toEqual(["i-free"]);
    // A new claim clears what a VM that held the instance before left, and keeps VM Bridge's key.
    const boot = commands.find((command) => command.includes("authorized_keys"));
    expect(boot).toContain("rm -rf '/workspace/.vmbridge/t3' '/workspace/.vmbridge/t3-home'");
    expect(boot).toContain("AAAAvmbridge");
    expect(boot).toContain("vmbridge-idle.sh");
  });

  test("a retried create finds the instance it claimed, and setup clears nothing", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "stopped", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const { api, commands, provider } = setup(instances);
    expect((await provider.create({ key: "vm-1", labels })).id).toBe("i-a");
    expect(api.done("CreateTags")).toEqual([]);
    expect(commands.join("\n")).not.toContain("rm -rf");
  });

  test("two VMs created at once claim different instances, and a third finds none", async () => {
    const instances: FakeInstance[] = [
      { id: "i-a", state: "stopped", tags: {} },
      { id: "i-b", state: "running", tags: {} },
    ];
    const { provider } = setup(instances);
    const [a, b] = await Promise.all([provider.create({ key: "vm-1", labels }), provider.create({ key: "vm-2", labels })]);
    expect([a.id, b.id]).toEqual(["i-a", "i-b"]);
    const error = await provider.create({ key: "vm-3", labels }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).code).toBe("quota");
  });

  test("lists and finds the instances it holds by label", async () => {
    const instances: FakeInstance[] = [
      { id: "i-a", state: "stopped", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } },
      { id: "i-b", state: "running", tags: { vmbridge: JSON.stringify({ vmbridge: "b2", "sandbox-sdk": "1", "sandbox-sdk-key": "vm-2" }) } },
      { id: "i-c", state: "running", tags: {} },
    ];
    const { provider } = setup(instances);
    const listed = await provider.list({ vmbridge: "b1" });
    // Stopped reads as paused, so the SDK wakes it rather than taking it for gone.
    expect(listed).toEqual([{ id: "i-a", key: "vm-1", labels, state: "paused", createdAt: Date.parse("2026-12-01T10:00:00.000Z") }]);
    expect((await provider.find("vm-2"))?.id).toBe("i-b");
  });
});

describe("releasing instances", () => {
  test("deleting a VM stops its instance and removes VM Bridge's tag, and never terminates it", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", tags: { Name: "dev", vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const { api, provider } = setup(instances);
    await provider.destroy("i-a");
    expect(api.done("StopInstances")).toEqual(["i-a"]);
    expect(instances[0]!.tags).toEqual({ Name: "dev" });
    expect(api.actions.map((entry) => entry.action)).not.toContain("TerminateInstances");
  });

  test("an instance that was running before a failed claim is released and left running", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", tags: {} }];
    const api = fakeAws(instances);
    const transport: Transport = { run: async () => ({ exitCode: 1, stdout: new Uint8Array(), stderr: "boom" }), forward: async (_id, port) => port, close: () => {} };
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", instances: ["i-a"], user: "ubuntu", fetch: api.fetch, transport, publicKey, timing: { ...timing, sshMs: 5 } });
    await expect(provider.create({ key: "vm-1", labels })).rejects.toThrow("could not sign in");
    expect(api.done("StopInstances")).toEqual([]);
    expect(instances[0]!.tags).toEqual({});
  });
});

describe("prices", () => {
  test("an on-demand VM costs its type, its disks and its public address", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", publicIp: "203.0.113.5", tags: {} }];
    const { provider } = setup(instances);
    const disk = (100 * 0.08) / 730;
    expect(await provider.rates("i-a")).toEqual({ machine: "t3.large, on-demand", runningHourly: 0.0832 + disk + 0.005, asleepHourly: disk });
  });

  test("a spot VM costs the spot price", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "stopped", spot: true, tags: {} }];
    const rates = await setup(instances).provider.rates("i-a");
    expect(rates.machine).toBe("t3.large, spot");
    expect(rates.runningHourly).toBeCloseTo(0.0312 + (100 * 0.08) / 730, 9);
  });

  test("reads the on-demand price from a Price List product", () => {
    const product = { terms: { OnDemand: { x: { priceDimensions: { y: { pricePerUnit: { USD: "0.0000000000" } }, z: { pricePerUnit: { USD: "0.1664" } } } } } } };
    expect(onDemandPrice([JSON.stringify(product)])).toBe(0.1664);
    expect(onDemandPrice([])).toBeNull();
  });
});

describe("instance picker", () => {
  test("shows each instance's machine, addresses and price, and no price for spot instances", async () => {
    const instances: FakeInstance[] = [
      { id: "i-b", state: "running", publicIp: "203.0.113.5", tags: { Name: "web", vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } },
      { id: "i-a", state: "stopped", spot: true, spotRequest: "persistent", tags: { Name: "api" } },
      { id: "i-w", state: "stopped", platform: "Windows", tags: {} },
    ];
    const choices = await setup(instances).provider.choices();
    expect(choices.map((choice) => choice.value)).toEqual(["i-a", "i-b"]);
    expect(choices[1]!.instance).toEqual({
      name: "web",
      type: "t3.large",
      vcpus: 2,
      memoryGib: 8,
      arch: "arm64",
      state: "running",
      zone: "us-east-1a",
      publicIp: "203.0.113.5",
      privateIp: "10.0.0.5",
      ipv6: null,
      diskGib: 100,
      hourly: 0.0832,
      spot: false,
      inUse: true,
      runningSince: Date.parse("2026-12-01T10:00:00.000Z"),
      warning: null,
    });
    // Stopped, so no public IP yet, which is no reason to warn.
    expect(choices[0]!.instance).toMatchObject({ spot: true, hourly: null, runningSince: null, inUse: false, publicIp: null, warning: null });
  });

  test("warns about a running instance with no public address", async () => {
    const [choice] = await setup([{ id: "i-a", state: "running", tags: {} }]).provider.choices();
    expect(choice!.instance?.warning).toBe("No public IP, so VM Bridge can reach it only from inside its network.");
  });

  test("warns that a one-time spot instance could never sleep", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", publicIp: "203.0.113.5", spot: true, spotRequest: "one-time", tags: {} }];
    const [choice] = await setup(instances).provider.choices();
    expect(choice!.instance?.warning).toBe("AWS can't stop a one-time spot instance, so its VM could never sleep.");
  });
});

describe("AWS API", () => {
  test("parses EC2 XML, with entities", () => {
    const root = parseXml('<?xml version="1.0"?><A><b>x &amp; y</b><c/><d><e>1</e></d></A>');
    expect(root.name).toBe("A");
    expect(root.children.map((entry) => [entry.name, entry.text])).toEqual([["b", "x & y"], ["c", ""], ["d", ""]]);
  });

  test("a missing permission is an auth error without AWS's encoded blob", async () => {
    const fetch = async () =>
      new Response(
        "<Response><Errors><Error><Code>UnauthorizedOperation</Code><Message>You are not authorized to perform this operation. Encoded authorization failure message: abc123</Message></Error></Errors></Response>",
        { status: 403 },
      );
    const error = await awsApi({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", fetch }).ec2("StartInstances").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).code).toBe("auth");
    expect((error as Error).message).toBe("AWS: You are not authorized to perform this operation.");
  });
});

test("the boot script runs in bash", async () => {
  const script = bootScript("ssh-ed25519 AAAA test", true, false);
  const child = Bun.spawn(["bash", "-n", "-c", script], { stderr: "pipe" });
  expect(await child.exited).toBe(0);
});

test("AWS can be added only when VM Bridge starts with it enabled", () => {
  const saved = process.env.VMBRIDGE_ENABLE_AWS_PROVIDER;
  try {
    delete process.env.VMBRIDGE_ENABLE_AWS_PROVIDER;
    expect(providerEnabled("aws")).toBe(false);
    expect(providerEnabled("vast")).toBe(true);
    process.env.VMBRIDGE_ENABLE_AWS_PROVIDER = "true";
    expect(providerEnabled("aws")).toBe(false);
    process.env.VMBRIDGE_ENABLE_AWS_PROVIDER = "1";
    expect(providerEnabled("aws")).toBe(true);
  } finally {
    if (saved === undefined) delete process.env.VMBRIDGE_ENABLE_AWS_PROVIDER;
    else process.env.VMBRIDGE_ENABLE_AWS_PROVIDER = saved;
  }
});
