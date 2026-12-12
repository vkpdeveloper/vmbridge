import type { Metadata } from "next";
import Link from "next/link";
import { type Benchmark, BenchmarkChart } from "@/components/BenchmarkChart";
import { Footer, Nav } from "@/components/Chrome";
import { Block, Code, List, Table } from "@/components/Prose";
import { github, install } from "@/lib/data";
import { formatDate, posts } from "@/lib/posts";
import { openGraph, site } from "@/lib/site";
import { rails } from "@/lib/styles";

const slug = "vm-bridge-1-1-33";
const post = posts.find((p) => p.slug === slug);
if (!post) throw new Error(`lib/posts.ts has no post ${slug}`);
const { title, description, date } = post;

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: `/blog/${slug}` },
  openGraph: { ...openGraph, type: "article", publishedTime: date, url: `/blog/${slug}`, title, description },
};

const structuredData = {
  "@context": "https://schema.org",
  "@type": "BlogPosting",
  headline: title,
  description,
  datePublished: date,
  url: `${site.url}/blog/${slug}`,
  publisher: { "@type": "Organization", name: site.name, url: site.url },
};

const benchmarks: Benchmark[] = [
  { label: "Reopen a thread the device already has", before: "78.6 ms", after: "0.02 ms", share: 0.02 / 78.6, gain: "3,900x faster" },
  { label: "Data sent to reopen it", before: "15.4 MB", after: "under 1 KB", share: 1 / 15_400, gain: "15,000x less" },
  { label: "Open the largest thread for the first time", before: "15.41 MB", after: "2.34 MB", share: 2.34 / 15.41, gain: "6.6x less" },
  { label: "Open a typical thread", before: "716 KB", after: "79 KB", share: 79 / 716, gain: "9.1x less" },
  { label: "Dashboard first load", before: "1,317 KB", after: "401 KB", share: 401 / 1317, gain: "3.3x less" },
  { label: "Send a message to a sleeping VM", before: "about 16 s", after: "at once", share: 0, gain: "no wait" },
];

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-14">
      <h2 className="title text-[1.5rem] sm:text-[1.75rem]">{title}</h2>
      <div className="mt-5 space-y-4">{children}</div>
    </section>
  );
}

export default function Post() {
  return (
    <>
      <script
        type="application/ld+json"
        // Escapes < so the JSON can never close the script tag early.
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData).replaceAll("<", "\\u003c") }}
      />
      <Nav />
      <main className={`${rails} py-14 lg:py-16`}>
        <article className="mx-auto max-w-[46rem] leading-7 text-pretty text-muted-foreground [&_strong]:font-medium [&_strong]:text-foreground">
          <div className="font-mono text-[13px] text-faint">
            <Link href="/blog" className="transition-colors duration-150 hover:text-foreground">
              Blog
            </Link>{" "}
            <span className="text-white/20">/</span> <time dateTime={date}>{formatDate(date)}</time>
          </div>
          <h1 className="display mt-4 text-foreground">{title}</h1>
          <p className="mt-6 text-[17px]">
            1.1.33 is a big one. VM Bridge can now run your agents on EC2 instances you already have, spot instances included, and it stays out
            of trouble when AWS takes them back. A sleeping VM no longer breaks the parts of T3 Code that don't need it awake. And the bridge itself got a lot
            lighter: a device reopening a thread now gets a few hundred bytes instead of the whole thread.
          </p>

          <Section title="At a glance">
            <List
              items={[
                <>
                  <strong>AWS, with spot instances</strong> (experimental): VMs on your own EC2 instances. Spot VMs wait out a lack of capacity,
                  save their work when AWS is about to take them back, and pick up where they left off.
                </>,
                <>
                  <strong>Sleeping VMs keep answering</strong>: thread images, pull request pages, worktree status, project icons, messages and
                  feedback answers all work while the VM is asleep.
                </>,
                <>
                  <strong>Faster</strong>: threads reopen about 3,900 times faster, the largest thread loads with 6.6 times less data, and the
                  dashboard downloads 3.3 times less.
                </>,
                <>
                  <strong>Dashboard</strong>: Tailscale HTTPS setup shows its progress and approval link, and device cards on the canvas no longer
                  overlap.
                </>,
              ]}
            />
          </Section>

          <Section title="Speed, before and after">
            <p>
              In a few places VM Bridge was the slow part between a device and its VM. Every time a device opened a thread, VM Bridge asked the
              VM for the whole thing and sent it on uncompressed, even when the device already had it. On a large thread that is 15.4 MB in each
              direction. The dashboard also shipped 1.3 MB of files uncompressed and redrew itself every second.
            </p>
            <p>
              Now VM Bridge remembers, for each device and thread, the newest event it passed on. A device that already holds a thread asks only
              for what came after. Everything else over the WebSocket from 1 KB up, and T3&apos;s JSON answers, is compressed. Dashboard files
              are compressed once and cached, only the Latin font files ship, and the live view sends an update only when something changed.
            </p>
            <BenchmarkChart rows={benchmarks} />
            <Table
              head={["", "Before", "1.1.33", "Change"]}
              rows={[
                ["Reopen the largest thread (15.4 MB)", "78.6 ms, 15.4 MB sent", "0.02 ms, a few hundred bytes", "about 3,900x faster"],
                ["Open the largest thread for the first time", "15.41 MB", "2.34 MB", "6.6x less data"],
                ["Open a typical thread", "716 KB", "79 KB", "9.1x less data"],
                ["Dashboard first load", "1,317 KB", "about 401 KB", "3.3x less data"],
                ["Dashboard live updates over 12 idle seconds", "one per fleet change", "1", "only when something changed"],
                ["Dashboard canvas redraws", "every second", "when a request leaves the view", "no idle redraws"],
                ["Reply to a message sent to a sleeping VM", "after the wake, about 16 s on AWS", "at once", "no slow-request warning"],
                ["Thread images while the VM sleeps", "broken", "shown", "new"],
              ]}
            />
            <p>
              Measured on a copy of a real, busy VM Bridge database, comparing 1.1.33 with the release before it. Forwarding a request was already
              0.03 ms and the sidebar&apos;s thread list under 1 ms, so those were left alone. Waking a VM is still the provider starting the
              machine and T3 booting on it; this release makes that wait matter less rather than shorter.
            </p>
          </Section>

          <Section title="New: AWS and spot instances">
            <p>
              AWS is a new provider, and experimental for now. It shows under <strong>Accounts</strong> only when VM Bridge starts with{" "}
              <Code>--enable-aws-provider</Code> (on <Code>vmbridge</Code> or <Code>vmbridge service install</Code>) or with{" "}
              <Code>VMBRIDGE_ENABLE_AWS_PROVIDER=1</Code>. It uses EC2 instances you already have and never launches or terminates one: a VM
              claims an instance, sleep stops it and wake starts it. SSH is opened only to the computer VM Bridge runs on, through a security group
              of its own, <Code>vmbridge-ssh</Code>.
            </p>
            <p>
              Each instance card shows its type, vCPUs, memory, zone, addresses and on-demand price, or a Spot badge. Costs are read on every
              wake: the on-demand price, or the zone&apos;s current spot price, plus its disks and public address.
            </p>
            <p>Spot instances are cheap, but AWS can take them back at any time. VM Bridge handles that for you:</p>
            <List
              items={[
                <>
                  <strong>No capacity?</strong> A wake AWS has no room for is tried again 3 times 5 seconds apart, then after 1 minute, then every 2
                  minutes, until it starts.
                </>,
                <>
                  <strong>The 2-minute warning.</strong> VM Bridge checks each awake spot instance every 15 seconds. When AWS marks it to be taken
                  back, VM Bridge saves its threads, branches and files and sends a notification in the browser, and through macOS on a Mac.
                </>,
                <>
                  <strong>Nothing is lost.</strong> Turns are not cut off: T3 continues them once the VM is back. Messages you send while the instance
                  is away wait in the thread and go out when it returns. Git lock files a stop left behind are cleared on boot.
                </>,
                <>
                  <strong>Instances that come back on their own.</strong> When AWS starts a spot instance again, VM Bridge notices within 30 seconds,
                  sets it up at its new address and connects.
                </>,
                <>
                  <strong>How likely is a stop?</strong> The instance cards and each VM show AWS&apos;s spot placement score for the zone, next to the
                  best zone in the region, and each VM shows the chance AWS stops it, from how often that happened in the last 7 days.
                </>,
                <>
                  <strong>Fair billing.</strong> A VM waiting for AWS to have room counts as asleep, not running.
                </>,
              ]}
            />
            <p>
              The access key needs the EC2 permissions listed in the provider notes. Three of them are optional:{" "}
              <Code>ec2:DescribeSpotInstanceRequests</Code> for the warning, and <Code>ec2:GetSpotPlacementScores</Code> with{" "}
              <Code>ec2:DescribeAvailabilityZones</Code> for the placement score. Without them everything else still works. The full list is in{" "}
              <a href={`${github}/blob/main/docs/PROVIDERS.md`} className="text-foreground underline decoration-white/30 underline-offset-4 hover:decoration-white">
                the provider notes
              </a>
              .
            </p>
            <p>
              A new repository shares an AWS VM another repository uses, asleep or not, instead of claiming another instance, and once every picked
              instance has a VM, new work goes to the least busy one. VMs take the instance&apos;s <Code>Name</Code> tag as their name, and
              releasing a VM stops its instance and frees it for the next one.
            </p>
          </Section>

          <Section title="Sleeping VMs">
            <p>
              Idle VMs sleep to save money, and the next message wakes them. Until now a few things broke in between, because they still went to
              the VM. They don&apos;t anymore:
            </p>
            <List
              items={[
                <>
                  <strong>Images in threads</strong> stay visible. The first time a thread shows an image, VM Bridge keeps a copy and serves it from
                  there, awake or asleep. It fetches it again only when the file changes, skips anything over 10 MB, and deletes copies nobody has
                  looked at for a day.
                </>,
                <>
                  <strong>Messages and feedback answers</strong> are answered at once. Before, VM Bridge replied only once the VM had woken, which
                  on AWS takes about 16 seconds, so T3 Code showed its &quot;Some requests are slow&quot; warning even though the message went
                  through. Now the thread shows the message waiting, and it is sent as soon as the VM is up.
                </>,
                <>
                  <strong>New threads wake the right VM early.</strong> Opening a composer wakes the VM the new thread will actually land on, so it
                  is usually up by the time you hit send.
                </>,
                <>
                  <strong>Pull request pages</strong> open (waking the VM if needed), <strong>worktree status</strong> reads as the thread&apos;s
                  branch, and <strong>project icons</strong> no longer error.
                </>,
              ]}
            />
          </Section>

          <Section title="Dashboard and network">
            <List
              items={[
                <>
                  <strong>Tailscale HTTPS</strong>: the first time you turn it on, Tailscale asks you to allow HTTPS for the machine. VM Bridge
                  gave up after 10 seconds. Now it shows the approval link and waits up to 10 minutes, and a reload or another tab shows the same
                  progress.
                </>,
                <>
                  <strong>Canvas</strong>: device cards no longer overlap when a status is long. It shows &quot;Last seen&quot; on one line, with the
                  full text on hover.
                </>,
              ]}
            />
          </Section>

          <Section title="How to update">
            <p>
              <strong>On macOS or Linux</strong>, run this. It downloads the release, checks its checksum, replaces the file and restarts the
              background service with the flags it was installed with, so the AWS provider stays on if you had it on:
            </p>
            <Block>vmbridge update</Block>
            <p>
              If VM Bridge runs as the background service, the dashboard&apos;s <strong>Update</strong> button does the same. If it runs in a
              terminal, run <Code>vmbridge</Code> again after updating. The install script also works and installs the latest release:
            </p>
            <Block>{install}</Block>
            <p>To turn on the AWS provider for the background service:</p>
            <Block>vmbridge service install --enable-aws-provider</Block>
            <p>
              <strong>On Cloudflare Workers</strong>, the dashboard shows <strong>VM Bridge 1.1.33 is available</strong> with a{" "}
              <strong>How to update</strong> button that gives the commands for your copy of the repository. Pushing them deploys the release.
              See{" "}
              <a href={`${github}/blob/main/docs/cloudflare.md#updating`} className="text-foreground underline decoration-white/30 underline-offset-4 hover:decoration-white">
                Updating on Cloudflare
              </a>
              . The AWS provider needs SSH from the machine VM Bridge runs on, so it is not available on Workers.
            </p>
            <p>
              <strong>T3 Code and OpenCode</strong> need no change, and paired devices stay paired. Your VMs keep running through the restart and
              reconnect within a few seconds.
            </p>
          </Section>

          <Section title="What changes in your database">
            <p>
              The update changes VM Bridge&apos;s database on its first start, by itself, with nothing for you to run. Every change adds to it;
              nothing is renamed or removed, and your accounts, keys, threads and settings are untouched.
            </p>
            <List
              items={[
                <>
                  <strong>VMs and usage</strong> get columns for an AWS VM&apos;s instance type and its hourly price awake and asleep, plus the spot
                  capacity state. They are empty for other providers.
                </>,
                <>
                  <strong>Two new tables</strong> hold the kept copies of thread images. Copies nobody has looked at for a day are deleted every hour.
                </>,
                <>
                  <strong>A new setting</strong> records when the database file was last compacted. A local install now compacts the file on start
                  and then at most every 3 days, only when at least a tenth of it is free space, so it gives back what deleted rows left behind. On a
                  large database the first start can take a few seconds longer.
                </>,
              ]}
            />
            <p>
              The full list of changes is in{" "}
              <a href={`${github}/releases/tag/v1.1.33`} className="text-foreground underline decoration-white/30 underline-offset-4 hover:decoration-white">
                the release notes
              </a>
              .
            </p>
          </Section>
        </article>
      </main>
      <Footer />
    </>
  );
}
