import { HugeiconsIcon } from "@hugeicons/react";
import { GitBranchIcon, GithubIcon, GitlabIcon } from "@hugeicons/core-free-icons";
import { hostKind, repoParts, type GitHostAccount } from "@vmbridge/contracts";

/** The mark of a git service. A host whose service is not known gets a branch. */
export function HostIcon({ kind, className }: { kind: ReturnType<typeof hostKind>; className?: string }) {
  if (kind === "bitbucket") {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className={className}>
        <path fillRule="evenodd" d="M2.7 3a.7.7 0 0 0-.7.82l2.94 16.5a.96.96 0 0 0 .94.68h12.3a.7.7 0 0 0 .7-.58L22 3.83A.7.7 0 0 0 21.3 3Zm11.4 12.05H9.95L8.8 9.06h6.3Z" />
      </svg>
    );
  }
  return <HugeiconsIcon icon={kind === "github" ? GithubIcon : kind === "gitlab" ? GitlabIcon : GitBranchIcon} className={className} strokeWidth={1.75} />;
}

export const RepoIcon = ({ repo, accounts, className }: { repo: string; accounts: GitHostAccount[]; className?: string }) => <HostIcon kind={hostKind(repoParts(repo).host, accounts)} className={className} />;

/** A repository's name. One on another host than GitHub has where it is below, as that can be longer than there is room for. */
export function RepoName({ repo }: { repo: string }) {
  const at = repo.lastIndexOf("/");
  if (repoParts(repo).host === "github.com") {
    return (
      <span className="block truncate">
        <span className="text-muted-foreground">{repo.slice(0, at + 1)}</span>
        <span className="font-medium">{repo.slice(at + 1)}</span>
      </span>
    );
  }
  return (
    <span className="block break-words">
      <span className="block font-medium">{repo.slice(at + 1)}</span>
      <span className="block text-[13px] text-muted-foreground">{repo.slice(0, at)}</span>
    </span>
  );
}
