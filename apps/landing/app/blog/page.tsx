import type { Metadata } from "next";
import Link from "next/link";
import { Footer, Nav } from "@/components/Chrome";
import { formatDate, posts } from "@/lib/posts";
import { openGraph } from "@/lib/site";
import { rails } from "@/lib/styles";

const title = "VM Bridge blog";
const description = "Release notes and write-ups from VM Bridge: what changed, why, and how to update.";

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: "/blog" },
  openGraph: { ...openGraph, url: "/blog", title, description },
};

export default function Blog() {
  return (
    <>
      <Nav />
      <main className={`${rails} py-14 lg:py-16`}>
        <div className="mx-auto max-w-[52rem]">
          <h1 className="title">Blog</h1>
          <ul className="mt-8 divide-y divide-white/10 border-y border-white/10">
            {posts.map((post) => (
              <li key={post.slug}>
                <Link href={`/blog/${post.slug}`} className="group block py-6">
                  <time dateTime={post.date} className="font-mono text-[13px] text-faint">
                    {formatDate(post.date)}
                  </time>
                  <h2 className="mt-2 text-xl font-medium text-foreground transition-colors duration-150 group-hover:text-foreground/80">{post.title}</h2>
                  <p className="mt-2 text-pretty text-muted-foreground">{post.description}</p>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </main>
      <Footer />
    </>
  );
}
