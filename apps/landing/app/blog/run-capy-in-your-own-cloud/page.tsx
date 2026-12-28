import type { Metadata } from "next";
import Link from "next/link";
import { Footer, Nav } from "@/components/Chrome";
import { Block, Code, List } from "@/components/Prose";
import { github, install } from "@/lib/data";
import { formatDate, posts } from "@/lib/posts";
import { openGraph, site } from "@/lib/site";
import { rails } from "@/lib/styles";

const slug = "run-capy-in-your-own-cloud";
const post = posts.find((p) => p.slug === slug);
if (!post) throw new Error(`lib/posts.ts has no post ${slug}`);
const { title, description, date } = post;

const assets = "https://pub-db5cc934f02943a19d855c11f462c1e9.r2.dev/vmbridge/blog/capy";
const poster = `${assets}/launch-430183d50c.jpg`;
const film = `${assets}/launch-f7a3774987.mp4`;
const link = "text-foreground underline decoration-white/30 underline-offset-4 hover:decoration-white";

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: `/blog/${slug}` },
  openGraph: {
    ...openGraph,
    type: "article",
    publishedTime: date,
    url: `/blog/${slug}`,
    title,
    description,
    images: [{ url: poster, width: 1280, height: 720, alt: "Capy on VM Bridge" }],
  },
};

const structuredData = {
  "@context": "https://schema.org",
  "@type": "BlogPosting",
  headline: title,
  image: poster,
  description,
  datePublished: date,
  url: `${site.url}/blog/${slug}`,
  publisher: { "@type": "Organization", name: site.name, url: site.url },
};

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-14">
      <h2 className="title text-[1.5rem] sm:text-[1.75rem]">{title}</h2>
      <div className="mt-5 space-y-4">{children}</div>
    </section>
  );
}

function Shot({ file, alt, width, height, className = "w-full" }: { file: string; alt: string; width: number; height: number; className?: string }) {
  return <img src={`${assets}/${file}`} alt={alt} width={width} height={height} loading="lazy" className={`my-6 h-auto rounded-xl border border-white/10 ${className}`} />;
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
        <article className="mx-auto max-w-[46rem] leading-7 text-pretty text-muted-foreground [overflow-wrap:anywhere] [&_strong]:font-medium [&_strong]:text-foreground">
          <div className="font-mono text-[13px] text-faint">
            <Link href="/blog" className="transition-colors duration-150 hover:text-foreground">
              Blog
            </Link>{" "}
            <span className="text-white/20">/</span> <time dateTime={date}>{formatDate(date)}</time>
          </div>
          <h1 className="display mt-4 text-foreground">{title}</h1>
          <p className="mt-6 text-[17px]">
            Capy just launched Docks, which lets its agents run on your own compute. The setup it shows you is for a Linux host with Docker.
            You install a tool, save a token on the host, then keep a service running.
          </p>
          <p className="mt-4">
            That’s great if you have a server. If you don’t, renting one that stays on all day for a few threads is a waste. So VM Bridge now
            does it with cloud VMs. Each Capy thread gets its own VM on your Instabox, Daytona or boxd account. The VM goes to sleep after the
            work stops, and your next message wakes it up.
          </p>
          <p className="mt-4">VM Bridge is free and open source. You pay your VM provider for what runs.</p>
          <video
            className="mt-8 aspect-video w-full rounded-xl"
            aria-label="Capy on VM Bridge launch film with on-screen examples and instrumental music"
            controls
            playsInline
            preload="none"
            poster={poster}
            src={film}
          >
            <a href={film}>Watch the 55-second launch film</a>
          </video>

          <Section title="What you need">
            <List
              items={[
                "A paid Capy plan. Docks need one.",
                <>
                  An account at Instabox, Daytona or boxd. Instabox sponsors VM Bridge and is the one we recommend.{" "}
                  <a className={link} href="https://go.instabox.sh/vmbridge">
                    Sign up for Instabox
                  </a>
                  .
                </>,
                "A Mac or a Linux machine to run VM Bridge on. Your laptop is fine to start with.",
              ]}
            />
          </Section>

          <Section title="1. Install VM Bridge">
            <p>Run this in a terminal.</p>
            <Block>{install}</Block>
            <p>Then start it.</p>
            <Block>vmbridge</Block>
            <p>If your terminal can’t find it, the installer printed a line to add to your PATH.</p>
            <p>
              Open the setup link it prints. Choose a password, then add your provider and its API key. If you only want Capy, you can skip
              the agent, GitHub and T3 Code steps. Capy uses its own agents, so it doesn’t need them.
            </p>
            <p>
              Already have VM Bridge? Run <Code>vmbridge update</Code>. You need 1.1.63 or later.
            </p>
          </Section>

          <Section title="2. Add a dock in Capy">
            <p>
              Open Capy’s{" "}
              <a className={link} href="https://capy.ai/settings/org/docks">
                dock settings
              </a>{" "}
              and click <strong>Add a dock</strong>. Any name works. “VM Bridge” is easy to find later.
            </p>
            <Shot file="add-a-dock-53d20bc0e4.png" alt="Capy’s Add a dock form with the name VM Bridge" width={1600} height={900} />
            <p>Capy shows you a token. Copy it now, because Capy won’t show it again.</p>
            <p>
              Below the token are three commands to run on a host. <strong>Skip all three.</strong> VM Bridge installs and runs Capy’s
              connector for you.
            </p>
            <Shot file="copy-token-72167ff09f.png" alt="Capy’s dock token, with the three commands below it faded out" width={1600} height={900} />
          </Section>

          <Section title="3. Paste the token in VM Bridge">
            <p>
              In the VM Bridge dashboard, open <strong>Accounts</strong>, then <strong>Capy</strong>. Pick your provider, paste the token and
              click <strong>Connect</strong>.
            </p>
            <Shot file="paste-token-1de836b021.png" alt="The Capy page in VM Bridge, with Instabox picked and a token pasted" width={1600} height={694} />
            <p>
              When it says <strong>Connected</strong>, the setup is finished.
            </p>
            <Shot file="connected-ed3f30432e.png" alt="The Capy page in VM Bridge, showing Connected" width={1600} height={694} />
          </Section>

          <Section title="4. Start a thread">
            <p>
              Go back to Capy and start a new thread. Open the machine menu above the message box, go to <strong>Docks</strong> and pick
              yours. Then write your message as usual.
            </p>
            <p>
              The first thread is slow. Capy’s image is a 1.7 GB download, and the new VM has to fetch it. VM Bridge then saves a snapshot, so
              later VMs start sooner.
            </p>
            <p>Start a few threads and they run side by side, each in its own VM. You can watch them show up in the dashboard.</p>
            <Shot file="canvas-49eae8acb1.png" alt="The VM Bridge canvas with Capy connected to three running VMs" width={1600} height={1000} />
          </Section>

          <Section title="What happens when you walk away">
            <p>
              About 5 minutes after a thread stops working, Capy puts its VM to sleep. Send another message and it wakes with its files still
              there. If a VM sleeps for 14 days, Capy deletes it, so push work you care about.
            </p>
            <p>The cost of these VMs counts toward your usage and monthly budget in VM Bridge, next to everything else you run.</p>
            <p>On a Mac you can check on them from the menu bar.</p>
            <Block>vmbridge menubar</Block>
            <Shot file="mac-app-a1fbe2bfbb.png" alt="The VM Bridge menu bar app listing running VMs, two of them managed by Capy" width={800} height={1240} className="mx-auto w-full max-w-[22rem]" />
          </Section>

          <Section title="Keep it running">
            <p>
              VM Bridge has to be on for Capy to start or wake a VM. Threads that are already running keep going without it, but new ones
              can’t start.
            </p>
            <p>Once setup is done, press Ctrl+C and run it in the background instead.</p>
            <Block>vmbridge service install</Block>
            <p>
              A sleeping laptop can’t answer Capy. If you want threads to start at any hour, put VM Bridge on a computer that stays on.
              Cloudflare Workers can’t run Capy’s connector, so that way of hosting VM Bridge doesn’t work for this.
            </p>
          </Section>

          <Section title="A few limits to know first">
            <List
              items={[
                <>
                  <strong>Instabox’s free plan</strong> has room for one machine, even when it’s asleep. One Capy thread takes it, and no
                  snapshot is saved, so every new VM starts slowly.
                </>,
                <>
                  <strong>Daytona’s new accounts</strong> have 10 GiB of memory in total. That’s one 8 GB VM at a time.
                </>,
                <>
                  <strong>Port previews</strong> in Capy don’t work on your own dock.
                </>,
                <>
                  <strong>Disconnecting Capy</strong> in VM Bridge deletes its VMs and their files. Push first.
                </>,
                <>
                  <strong>To limit how many VMs are awake at once</strong>, open the dock’s menu in Capy, go to{" "}
                  <strong>Policy and sandboxes</strong>, then <strong>Capacity and features</strong>, and set <strong>Max sandboxes</strong>.
                </>,
              ]}
            />
            <p>
              The{" "}
              <a className={link} href={`${github}/blob/main/docs/capy.md`}>
                Capy guide on GitHub
              </a>{" "}
              has the rest. The integration is new, so if you get stuck,{" "}
              <a className={link} href={`${github}/issues`}>
                open an issue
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
