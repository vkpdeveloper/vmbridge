import { useEffect, useRef, useState } from "react";
import type { Overview, ProjectRoute, ProjectRule } from "@vmbridge/contracts";
import { FieldError } from "@/components/ui/field";
import { useAction } from "@/hooks/use-action";
import { api } from "./api.ts";
import { ProjectIcon, ProviderLogo } from "./brand.tsx";
import { Section } from "./Page.tsx";
import { RuleChoices } from "./Settings.tsx";

/** Every project T3 lists, with where its new threads go. */
export function ProjectRules({ overview }: { overview: Overview }) {
  if (!overview.projectRoutes.length) return null;
  return (
    <Section title="Projects">
      <div className="divide-y overflow-hidden rounded-xl border bg-card">
        {overview.projectRoutes.map((project) => (
          <ProjectRow key={project.id} overview={overview} project={project} />
        ))}
      </div>
    </Section>
  );
}

function ProjectRow({ overview, project }: { overview: Overview; project: ProjectRoute }) {
  const [rule, setRule] = useState(project.rule);
  const action = useAction();
  // Shown at once and saved one at a time, so a provider and its size picked quickly are saved in that order.
  const queue = useRef(Promise.resolve());
  const save = (next: ProjectRule | null) => {
    setRule(next);
    queue.current = queue.current.then(async () => {
      const saved = await action.run(() => api(`/projects/${encodeURIComponent(project.id)}/rule`, { method: "PUT", body: { rule: next } }));
      if (!saved) setRule(project.rule);
    });
  };
  // Changed elsewhere, such as in another tab, or by its VM being deleted.
  const live = JSON.stringify(project.rule);
  useEffect(() => {
    if (!action.busy) setRule(project.rule);
  }, [live]);
  const vms = overview.vms.filter((vm) => project.vmIds.includes(vm.id));
  const machine = rule && "provider" in rule ? rule : { provider: null, size: null };
  return (
    <div className="flex flex-col gap-2 p-3">
      <div className="flex flex-wrap items-center gap-3 sm:flex-nowrap">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted">
          <ProjectIcon icon={project.icon} className="size-5" />
        </span>
        <div className="min-w-0 flex-1 truncate font-medium" title={project.title}>
          {project.title}
        </div>
        <div className="grid w-full grid-cols-2 gap-2 sm:w-82 sm:shrink-0">
          {project.local ? (
            vms.map((vm) => (
              <div key={vm.id} className="col-span-2 flex h-7 min-w-0 items-center gap-1.5 px-2.5 text-sm">
                <ProviderLogo id={vm.provider} className="size-4 shrink-0 rounded" />
                <span className="truncate">{vm.name}</span>
              </div>
            ))
          ) : (
            <RuleChoices
              overview={overview}
              rule={machine}
              vms={{ offered: vms, picked: rule && "vmId" in rule ? rule.vmId : null, onPick: (vmId) => save({ vmId }) }}
              onChange={(change) => {
                const { provider, size } = { ...machine, ...change };
                save(provider && { provider, size });
              }}
            />
          )}
        </div>
      </div>
      {action.error && <FieldError>{action.error}</FieldError>}
    </div>
  );
}
