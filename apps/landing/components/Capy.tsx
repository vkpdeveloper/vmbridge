import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import Image from "next/image";
import Link from "next/link";
import { copy } from "@/lib/copy";
import { secondaryButton } from "@/lib/styles";
import { Section } from "./Section";

/** Capy on the home page: what connecting it does, beside the dashboard's canvas with three of its threads running. */
export function Capy() {
  const section = copy.capyHome;
  return (
    <Section
      id="capy"
      title={section.title}
      body={section.body}
      side={
        <>
          <ul className="space-y-3">
            {section.points.map((point) => (
              <li key={point} className="flex gap-3 text-base leading-relaxed text-muted-foreground">
                <span aria-hidden className="mt-[0.7em] size-1 shrink-0 rounded-full bg-primary" />
                {point}
              </li>
            ))}
          </ul>
          <Link href="/docs/capy" className={`${secondaryButton} group mt-6`}>
            {section.guide}
            <HugeiconsIcon icon={ArrowRight01Icon} size={15} className="transition-transform duration-150 group-hover:translate-x-0.5" />
          </Link>
        </>
      }
    >
      <div className="rounded-xl bg-card p-1.5">
        <Image src="/shots/capy.png" alt={section.alt} width={2880} height={1800} sizes="(min-width: 1280px) 912px, 100vw" className="h-auto w-full rounded-lg" />
      </div>
    </Section>
  );
}
