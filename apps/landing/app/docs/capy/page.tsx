import { ArrowRight01Icon, GithubIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { Metadata } from "next";
import Link from "next/link";
import { Footer, Nav } from "@/components/Chrome";
import type { DocsGroup } from "@/components/DocsNav";
import { DocsAside, DocsContents, DocsSection, sectionNumbers } from "@/components/DocsPage";
import { Block, Code, List, Table } from "@/components/Prose";
import { copy } from "@/lib/copy";
import { agent37PricingUrl, github, instaboxSignUpUrl } from "@/lib/data";
import { openGraph } from "@/lib/site";
import { innerPad, primaryButton, railShell, secondaryButton } from "@/lib/styles";

const title = "Run Capy threads on your own VMs";
const description =
  "Connect Capy to VM Bridge and each Capy thread runs in its own VM at Instabox, Agent37, boxd or Daytona. The setup steps, how sleep works, and the limits.";

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: "/docs/capy" },
  openGraph: { ...openGraph, url: "/docs/capy", title, description },
};

// The same guide for people reading the repository is docs/capy.md: change both.
const groups: DocsGroup[] = [
  {
    label: "Start",
    sections: [
      { id: "before", title: "Before you start" },
      { id: "connect", title: "Connect Capy" },
      { id: "thread", title: "Start a thread" },
    ],
  },
  {
    label: "How it works",
    sections: [
      { id: "sleep", title: "Sleep and wake" },
      { id: "see", title: "See Capy's VMs" },
      { id: "separate", title: "Apart from your other VMs" },
    ],
  },
  {
    label: "Reference",
    sections: [
      { id: "providers", title: "Providers" },
      { id: "running", title: "Keep VM Bridge running" },
      { id: "limits", title: "Limits" },
      { id: "disconnect", title: "Disconnect" },
    ],
  },
];

const numbers = sectionNumbers(groups);
const link = "text-foreground underline underline-offset-4";
const dockSettings = "https://capy.ai/settings/org/docks";

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <DocsSection id={id} number={numbers.get(id)} title={title}>
      {children}
    </DocsSection>
  );
}

export default function CapyGuide() {
  return (
    <>
      <Nav />
      <div className={railShell}>
        <header className={`${innerPad} py-14 lg:py-20`}>
          <div className="font-mono text-[13px] text-faint">
            <Link href="/docs" className="transition-colors duration-150 hover:text-foreground">
              {copy.docs.eyebrow}
            </Link>{" "}
            <span className="text-white/20">/</span> Capy
          </div>
          <h1 className="display mt-4">{title}</h1>
          <p className="mt-4 max-w-[40rem] text-pretty text-[17px] text-muted-foreground">
            You connect Capy once. After that everything happens in Capy: start a thread there, and VM Bridge makes a VM for it at your own
            provider.
          </p>
          <div className="mt-8 flex flex-wrap gap-2">
            <a href={dockSettings} target="_blank" rel="noopener noreferrer" className={primaryButton}>
              Open Capy
            </a>
            <a href={github} className={secondaryButton}>
              <HugeiconsIcon icon={GithubIcon} size={15} />
              {copy.nav.github}
            </a>
          </div>
        </header>

        <div className="border-t border-white/10 lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
          <DocsAside groups={groups} />

          <main className="min-w-0 divide-y divide-white/10">
            <DocsContents groups={groups} />

            <Section id="before" title="Before you start">
              <List
                items={[
                  "A paid Capy plan, since Capy's docks need one.",
                  <>
                    An account at{" "}
                    <a href={instaboxSignUpUrl} target="_blank" rel="noreferrer" className={link}>
                      Instabox
                    </a>{" "}
                    (recommended),{" "}
                    <a href={agent37PricingUrl} target="_blank" rel="noreferrer" className={link}>
                      Agent37
                    </a>
                    , boxd or Daytona, added in VM Bridge.
                  </>,
                  <>
                    VM Bridge{" "}
                    <Link href="/docs#install" className={link}>
                      installed
                    </Link>{" "}
                    on macOS or Linux, version 1.1.64 or later. <Code>vmbridge update</Code> gets the latest.
                  </>,
                ]}
              />
              <p>
                Capy uses its own agents, so you can skip the agent, GitHub and T3 Code steps of the VM Bridge setup if you only want Capy.
              </p>
            </Section>

            <Section id="connect" title="Connect Capy">
              <ol className="list-decimal space-y-2 pl-5">
                <li>
                  In Capy, open the{" "}
                  <a href={dockSettings} target="_blank" rel="noopener noreferrer" className={link}>
                    dock settings
                  </a>
                  , click <strong>Add a dock</strong> and give it any name.
                </li>
                <li>
                  Copy the token, which Capy shows only once. Skip the commands below it: VM Bridge installs and runs Capy&apos;s connector itself.
                </li>
                <li>
                  In the VM Bridge dashboard, open <strong>Accounts</strong>, <strong>Capy</strong>. Pick the provider, paste the token and click{" "}
                  <strong>Connect</strong>.
                </li>
              </ol>
              {/* eslint-disable-next-line @next/next/no-img-element -- hosted with the blog's shots */}
              <img
                src="https://pub-db5cc934f02943a19d855c11f462c1e9.r2.dev/vmbridge/blog/capy/paste-token-1de836b021.png"
                alt="The Capy page in VM Bridge, with Instabox picked and a token pasted"
                width={1600}
                height={694}
                loading="lazy"
                className="h-auto w-full rounded-md border border-white/10"
              />
              <p>
                The setup is done when the page says <strong>Connected</strong>.
              </p>
            </Section>

            <Section id="thread" title="Start a thread">
              <p>
                In Capy, start a new thread. Open the machine menu above the message box, go to <strong>Docks</strong> and pick yours. Then write your
                message as usual.
              </p>
              <p>
                The first thread is slow, because the new VM downloads Capy&apos;s 1.7 GB image. VM Bridge then saves a snapshot with it for each
                size, so later threads start sooner. That needs room for one more VM for a few minutes, and the snapshot takes storage at your
                provider.
              </p>
              <p>
                Each thread gets a VM of its own, whatever its project, and they run side by side. To limit how many are awake at once, open the
                dock&apos;s menu in Capy, then <strong>Policy and sandboxes</strong>, <strong>Capacity and features</strong>, and set{" "}
                <strong>Max sandboxes</strong>.
              </p>
            </Section>

            <Section id="sleep" title="Sleep and wake">
              <p>
                Capy puts a VM to sleep about 5 minutes after its thread stops working, and the next message wakes it with its files. These keep it
                awake:
              </p>
              <List
                items={[
                  "a command the agent still waits for",
                  "an open terminal, desktop or preview tab in Capy",
                  <>
                    <strong>Keep awake</strong> in Capy
                  </>,
                ]}
              />
              <p>
                A dev server left running does not. Capy deletes a VM that has slept for 14 days, so push the work you want to keep.
              </p>
            </Section>

            <Section id="see" title="See Capy's VMs">
              <p>
                They are marked <strong>Managed by Capy</strong> on the canvas, in the VM list, in the macOS app and in <Code>vmbridge ls</Code>.
                Capy also has its own card on the canvas, and light moves along the lines when it starts, checks, sleeps or deletes a VM. Logs
                lists each of those requests.
              </p>
              <p>
                Capy does not tell VM Bridge the dock&apos;s name, the project or the thread, so a VM is named after the end of its sandbox ID.
              </p>
            </Section>

            <Section id="separate" title="Apart from your other VMs">
              <List
                items={[
                  "Only Capy puts these VMs to sleep or deletes them.",
                  "Your GitHub token, agent sign-ins, environment variables and skills in VM Bridge do not go to them.",
                  <>
                    Their cost counts toward <strong>Usage</strong> and your monthly budget.
                  </>,
                ]}
              />
            </Section>

            <Section id="providers" title="Providers">
              <p>
                Capy uses one provider at a time. When you change it, new threads go to the new one and the threads you have stay where they are.
              </p>
              <Table
                head={["Provider", "With Capy"]}
                rows={[
                  [
                    "Instabox",
                    "Recommended. The free plan has room for one machine, asleep or not. A Capy thread takes it, so VM Bridge can't make other VMs there or save a snapshot.",
                  ],
                  [
                    "Agent37",
                    "Capy needs its full virtual machines, where CPU and memory cost 2.5 times as much as for your other VMs there. VMs that are awake share 32 GB of memory until your first top-up, then 40 GB. A thread that does not fit fails to start.",
                  ],
                  ["boxd", "Nothing extra to set up."],
                  ["Daytona", "New accounts have 10 GiB of memory in all, which is room for one 8 GB VM at a time."],
                ]}
              />
              <p>
                A VM gets the size Capy asks for, or the next larger one the provider has. If your plan does not offer it, it gets the largest one it
                does.
              </p>
            </Section>

            <Section id="running" title="Keep VM Bridge running">
              <p>
                While VM Bridge is off, Capy can&apos;t start, wake or delete a VM. Threads that run go on for a while, but the provider can put
                their VM to sleep, after 30 minutes on Instabox and an hour on the others. To run VM Bridge in the background and at login:
              </p>
              <Block>vmbridge service install</Block>
              <p>A sleeping laptop can&apos;t answer Capy. For threads at any hour, run VM Bridge on a computer that stays on.</p>
            </Section>

            <Section id="limits" title="Limits">
              <List
                items={[
                  <>
                    <strong>Cloudflare Workers</strong> and Linux without glibc, such as Alpine, can&apos;t run Capy&apos;s connector. It also needs{" "}
                    <Code>curl</Code> and <Code>tar</Code>.
                  </>,
                  <>
                    <strong>Port previews</strong>: Capy does not offer them on your own dock.
                  </>,
                ]}
              />
            </Section>

            <Section id="disconnect" title="Disconnect">
              <p>
                <strong>Disconnect</strong>, on the Capy page in VM Bridge, deletes every Capy VM with its files. Push your work first.
              </p>
              <p>
                Rotating the dock&apos;s token in Capy moves its threads to new, empty VMs. VM Bridge puts the old ones to sleep, and Capy deletes
                them about 14 days later. Push first here too.
              </p>
            </Section>

            <section className={`${innerPad} py-12 lg:py-14 xl:grid xl:grid-cols-[minmax(0,15rem)_minmax(0,46rem)] xl:gap-x-12`}>
              <h2 className="title xl:text-[1.75rem]">Next</h2>
              <div className="mt-4 xl:mt-1">
                <p className="text-pretty text-muted-foreground">
                  The docs cover the rest of VM Bridge. If something doesn&apos;t work, open an issue on GitHub.
                </p>
                <div className="mt-5 flex flex-wrap gap-2">
                  <Link href="/docs" className={`${primaryButton} group`}>
                    {copy.install.docs}
                    <HugeiconsIcon icon={ArrowRight01Icon} size={15} className="transition-transform duration-150 group-hover:translate-x-0.5" />
                  </Link>
                  <a href={`${github}/issues/new`} className={secondaryButton}>
                    <HugeiconsIcon icon={GithubIcon} size={15} />
                    {copy.docs.issue}
                  </a>
                </div>
              </div>
            </section>
          </main>
        </div>
      </div>
      <Footer />
    </>
  );
}
