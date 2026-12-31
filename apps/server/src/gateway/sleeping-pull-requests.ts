// The pull requests of projects whose VM is asleep, read from GitHub in place of the VM's T3 and answered as T3 would.
import { githubHeaders, type GitHubToken } from "../github.ts";
import { str, type Row, type Wire } from "./types.ts";

export interface PullRequestList {
  viewers: Record<string, string>;
  providers: (Wire & { host: string; projectCount: number; projectIds?: string[]; configured: boolean; detail: string | null })[];
  entries: (Wire & { updatedAt: string })[];
  errors: Wire[];
  truncated: boolean;
  nextCursors: Record<string, string>;
}

/** What T3's `pullRequests.list` asks for, but for its projects. */
interface Asked {
  state?: string;
  involvement?: string;
  filters?: { draft?: string; review?: string; checks?: string; labels?: string[][]; excludedLabels?: string[]; author?: string };
  host?: string;
  limit?: number;
  cursors?: Record<string, string>;
  query?: string;
}

interface Nodes<T> {
  nodes: (T | null)[] | null;
}

interface Pull {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  mergeable: string;
  reviewDecision: string | null;
  createdAt: string;
  updatedAt: string;
  headRefName: string;
  baseRefName: string;
  author: { __typename: string; login: string; name?: string | null; avatarUrl: string } | null;
  labels: Nodes<{ name: string; color: string; description: string | null }> | null;
  reviewRequests: Nodes<{ requestedReviewer: { login?: string; slug?: string } | null }> | null;
  latestOpinionatedReviews: Nodes<{ state: string; isMinimized: boolean }> | null;
  statusCheckRollup: { state: string } | null;
  stack: { number: number; size: number; baseRefName: string } | null;
  stackEntry: { position: number } | null;
}

/** A repository's pull requests in one state as far as they were read, the last updated first. */
interface Listing {
  viewer: string;
  at: number;
  pulls: Pull[];
  /** Where GitHub goes on. Null at the end. */
  after: string | null;
}

const host = "github.com";
/** T3's page asks for the same pull requests in several ways at once, and all of them are answered from one read. */
const maxAgeMs = 60_000;
/** GitHub gives up on a request after 10 seconds, which 100 pull requests can take. */
const pageRows = 50;
/** How many pull requests one request looks through for those it asks for, before it leaves the rest to the next page. */
const scannedRows = 150;
const maxRows = 1_000;
/** T3's limit when a request has none. */
const defaultLimit = 99;

const listQuery = `query($owner: String!, $name: String!, $states: [PullRequestState!], $first: Int!, $after: String) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequests(first: $first, after: $after, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url state isDraft mergeable reviewDecision createdAt updatedAt headRefName baseRefName
        author { __typename login avatarUrl ... on User { name } }
        labels(first: 20) { nodes { name color description } }
        reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } }
        latestOpinionatedReviews(first: 20) { nodes { state isMinimized } }
        statusCheckRollup { state }
        stack { number size baseRefName }
        stackEntry { position }
      }
    }
  }
}`;

const present = <T>(list: Nodes<T> | null) => (list?.nodes ?? []).filter((node) => node !== null);
const fold = (text: string) => text.trim().toLowerCase();

const decisions: Record<string, string> = { APPROVED: "approved", CHANGES_REQUESTED: "changes-requested", REVIEW_REQUIRED: "review-required" };
const checks: Record<string, string> = { SUCCESS: "passing", FAILURE: "failing", ERROR: "failing", PENDING: "pending", EXPECTED: "pending" };
const checksOf = (pull: Pull) => checks[pull.statusCheckRollup?.state ?? ""];

/** GitHub only decides where a branch needs reviews. Elsewhere T3 goes by the reviews themselves. */
function reviewOf(pull: Pull) {
  const decision = decisions[pull.reviewDecision ?? ""];
  if (decision === "approved" || decision === "changes-requested") return decision;
  const given = present(pull.latestOpinionatedReviews).flatMap((review) => (review.isMinimized ? [] : [review.state]));
  if (given.includes("CHANGES_REQUESTED")) return "changes-requested";
  return decision ?? (given.includes("APPROVED") ? "approved" : undefined);
}

const requestedFrom = (pull: Pull, viewer: string) => present(pull.reviewRequests).some(({ requestedReviewer }) => fold(requestedReviewer?.login ?? "") === fold(viewer));

/** T3's own rules for a repository GitHub's search does not cover (`matchesUnsortedListing`), and for text on a host without search. */
function matches(pull: Pull, repository: string, viewer: string, { involvement, filters = {}, query }: Asked) {
  const author = fold(pull.author?.login ?? "");
  if (involvement === "authored" && author !== fold(viewer)) return false;
  // GitHub does not say here whose teams these are, so T3 counts them all.
  if (involvement === "reviewing" && !requestedFrom(pull, viewer) && !present(pull.reviewRequests).some(({ requestedReviewer }) => requestedReviewer?.slug)) return false;
  if (filters.draft && pull.isDraft !== (filters.draft === "only")) return false;
  if (filters.review && (reviewOf(pull) ?? "none") !== filters.review) return false;
  if (filters.checks && checksOf(pull) !== filters.checks) return false;
  if (filters.author && author !== fold(/^@?me$/i.test(filters.author.trim()) ? viewer : filters.author)) return false;
  const labels = new Set(present(pull.labels).map(({ name }) => fold(name)));
  if (filters.labels?.some((group) => !group.some((label) => labels.has(fold(label))))) return false;
  if (filters.excludedLabels?.some((label) => labels.has(fold(label)))) return false;
  const text = fold(`#${pull.number} ${pull.title} ${repository} ${pull.headRefName} ${author}`);
  return fold(query ?? "").split(/\s+/).every((word) => text.includes(word));
}

function toEntry(pull: Pull, project: Row, repository: string, { viewer, at }: Listing) {
  const { author, stack, stackEntry } = pull;
  const reviewDecision = reviewOf(pull);
  const checksState = checksOf(pull);
  return {
    ...(stack && stackEntry ? { stack: { number: stack.number, size: stack.size, base: stack.baseRefName, position: stackEntry.position } } : {}),
    viewer,
    provider: "github",
    host,
    projectId: project.id,
    projectTitle: str(project.title) || "Project",
    repository,
    number: pull.number,
    title: pull.title,
    url: pull.url,
    author: author && { login: author.login, name: author.name || null, avatarUrl: author.avatarUrl || null, ...(author.__typename === "Bot" ? { isBot: true } : {}) },
    headBranch: pull.headRefName,
    baseBranch: pull.baseRefName,
    state: pull.state.toLowerCase(),
    isDraft: pull.isDraft,
    mergeability: pull.mergeable === "MERGEABLE" || pull.mergeable === "CONFLICTING" ? pull.mergeable.toLowerCase() : "unknown",
    // As in T3's lists, which leave line counts to `pullRequests.listStats`.
    additions: 0,
    deletions: 0,
    createdAt: pull.createdAt,
    updatedAt: pull.updatedAt,
    observedAt: at,
    viewerReviewRequested: requestedFrom(pull, viewer),
    labels: present(pull.labels).map(({ name, color, description }) => ({ name, color, description })),
    ...(reviewDecision ? { reviewDecision } : {}),
    ...(checksState ? { checksState } : {}),
  };
}

/**
 * GitHub is asked rather than each VM's last answer kept: that would miss what was opened or merged since, and have
 * nothing for a list nobody opened while the VM was awake. VM Bridge reads with the credentials it gives the VMs.
 */
export class SleepingPullRequests {
  private readonly held = new Map<string, { at: number; listing: Promise<Listing | null> }>();

  constructor(private readonly token: GitHubToken) {}

  /** Asks GitHub again next time, as someone pressed refresh or saw a pull request change. */
  forget() {
    this.held.clear();
  }

  /** The list for these projects, each with its repository on GitHub, and the IDs of those it is complete without an error for. */
  async list(projects: { project: Row; repository: string }[], payload: Wire): Promise<{ answer: PullRequestList; listed: Set<string> }> {
    const asked = payload as Asked;
    const answer: PullRequestList = { viewers: {}, providers: [], entries: [], errors: [], truncated: false, nextCursors: {} };
    const listed = new Set<string>();
    await Promise.all(
      projects.map(async ({ project, repository }) => {
        // T3's name for a repository in its cursors.
        const key = `${host} ${repository.toLowerCase()}`;
        const cursor = asked.cursors?.[key];
        // A next page is only of the repositories that have one.
        if ((asked.host && fold(asked.host) !== host) || (asked.cursors && !cursor)) {
          listed.add(project.id);
          return;
        }
        const page = await this.page(project, repository, asked, cursor).catch(() => null);
        if (page) {
          listed.add(project.id);
          answer.viewers[host] ??= page.viewer;
          answer.entries.push(...page.entries);
        }
        // As T3 does, a page that failed is tried again from the same place.
        const next = page ? page.next : cursor;
        if (next) answer.nextCursors[key] = next;
        answer.truncated ||= page ? page.more : cursor !== undefined;
      }),
    );
    if (answer.viewers[host]) answer.providers.push({ host, kind: "github", searchesOnHost: true, projectCount: projects.length, configured: true, detail: null });
    return { answer, listed };
  }

  /** Line counts of pull requests, without those GitHub does not give. */
  async stats(refs: { projectId: string; repository: string; number: number }[]) {
    const chunks: (typeof refs)[] = [];
    for (const group of Map.groupBy(refs, (ref) => ref.repository).values()) {
      for (let start = 0; start < group.length; start += pageRows) chunks.push(group.slice(start, start + pageRows));
    }
    const answers = await Promise.all(
      chunks.map(async (chunk) => {
        const fields = [...new Set(chunk.map((ref) => ref.number))].map((number) => `p${number}: pullRequest(number: ${number}) { additions deletions }`);
        const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`;
        const counts = await this.ask<Record<string, { additions: number; deletions: number } | null>>(chunk[0]!.repository, query).catch(() => null);
        return chunk.flatMap((ref) => {
          const count = counts?.repository[`p${ref.number}`];
          return count ? [{ ...ref, host, additions: count.additions, deletions: count.deletions }] : [];
        });
      }),
    );
    return answers.flat();
  }

  /**
   * One repository's part of the list, from T3's cursor on: `<updated at>|<rows sent>|<numbers sent of that time>`. The
   * VM can wake before the next page, whose T3 then goes on from it, or have been awake for the one before.
   */
  private async page(project: Row, repository: string, asked: Asked, cursor: string | undefined) {
    const [before, sent = "0", seen = ""] = cursor?.split("|") ?? [];
    const seenNumbers = seen.split(",").filter(Boolean).map(Number);
    const limit = Math.min(500, Math.max(1, Math.trunc(Number(asked.limit ?? defaultLimit)) || defaultLimit));
    const unsent = ({ pulls }: Listing) =>
      before ? pulls.filter((pull) => pull.updatedAt < before || (pull.updatedAt === before && !seenNumbers.includes(pull.number))) : pulls;
    const wanted = (listing: Listing) => unsent(listing).filter((pull) => matches(pull, repository, listing.viewer, asked));
    const listing = await this.read(repository, asked.state ?? "open", (read) => unsent(read).length >= scannedRows || wanted(read).length >= limit);

    const rows = unsent(listing);
    const found = wanted(listing);
    const page = found.slice(0, limit);
    const cut = found.length > limit;
    const more = cut || listing.after !== null;
    const last = cut ? page.at(-1) : rows.at(-1);
    let next: string | undefined;
    if (more && last) {
      const numbers = rows.slice(0, rows.indexOf(last) + 1).flatMap((pull) => (pull.updatedAt === last.updatedAt ? [pull.number] : []));
      next = [last.updatedAt, Number(sent) + page.length, [...(before === last.updatedAt ? seenNumbers : []), ...numbers].join(",")].join("|");
    }
    return { viewer: listing.viewer, entries: page.map((pull) => toEntry(pull, project, repository, listing)), more, next };
  }

  /** A repository's pull requests in one state, read on from what is held until there are enough. */
  private read(repository: string, state: string, enough: (listing: Listing) => boolean): Promise<Listing> {
    const key = `${repository} ${state}`;
    for (const [old, { at }] of this.held) if (Date.now() - at >= maxAgeMs) this.held.delete(old);
    const { at, listing: start } = this.held.get(key) ?? { at: Date.now(), listing: Promise.resolve(null) };
    const reading = start.then(async (held) => {
      let listing: Listing | null = held;
      while (!listing || (listing.after !== null && listing.pulls.length < maxRows && !enough(listing))) {
        const { viewer, repository: found } = await this.ask<{ pullRequests: { pageInfo: { hasNextPage: boolean; endCursor: string | null } } & Nodes<Pull> }>(repository, listQuery, {
          states: state === "all" ? null : [state.toUpperCase()],
          first: pageRows,
          after: listing?.after ?? null,
        });
        const { pageInfo } = found.pullRequests;
        listing = { viewer: viewer.login, at, pulls: [...(listing?.pulls ?? []), ...present(found.pullRequests)], after: pageInfo.hasNextPage ? pageInfo.endCursor : null };
      }
      return listing;
    });
    this.held.set(key, { at, listing: reading });
    reading.catch(() => {
      if (this.held.get(key)?.listing === reading) this.held.delete(key);
    });
    return reading;
  }

  private async ask<T>(repository: string, query: string, variables: Wire = {}): Promise<{ viewer: { login: string }; repository: T }> {
    const token = await this.token(repository);
    if (!token) throw new Error(`VM Bridge has no GitHub token for ${repository}.`);
    const [owner, name] = repository.split("/");
    const response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { ...githubHeaders(token), "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { ...variables, owner, name } }),
      signal: AbortSignal.timeout(10_000),
    });
    const { data } = (await response.json()) as { data?: { viewer: { login: string }; repository: T | null } };
    if (!data?.repository) throw new Error(`GitHub did not show ${repository}.`);
    return { viewer: data.viewer, repository: data.repository };
  }
}
