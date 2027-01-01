import type { GitHostLogin } from "../git-hosts.ts";
import { gitUser } from "../gateway/repos.ts";
import { quote, root } from "./paths.ts";

/**
 * What a VM holds to reach GitLab and Bitbucket. Apart from the files for GitHub, whose helper picks a token by owner:
 * here each host has one. Git and glab read them on every run, so nothing restarts when they change.
 */
const dir = `${root}/git-hosts`;
const helperPath = `${dir}/helper`;
const glabInstallPath = `${dir}/install-glab`;
const glabDir = `${root}/glab`;
const glabWrapperPath = `${root}/github-bin/glab`;

/** In lower case and without a port's colon, so it is a file name and needs no quotes in git's config. */
const authorPath = (host: string) => `${dir}/author-${host.replaceAll(":", "-")}`;

const helper = `[ "$1" = get ] || exit 0
protocol= host=
while IFS='=' read -r key value && [ -n "$key" ]; do
  case "$key" in protocol) protocol=$value ;; host) host=$value ;; esac
done
[ "$protocol" = https ] || exit 0
while IFS=$'\\t' read -r name login password; do
  if [ "$name" = "$host" ]; then printf 'username=%s\\npassword=%s\\n' "$login" "$password"; exit 0; fi
done < ${dir}/credentials
`;

/** GitLab's own CLI, which T3 opens and reads merge requests with. A pinned release with GitLab's published hashes. */
const glabVersion = "1.141.0";
const installGlab = `#!/bin/bash
set -euo pipefail
ready() { [ -x ${glabDir}/bin/glab ] && ${glabDir}/bin/glab --version 2>/dev/null | grep -Fq "glab ${glabVersion} "; }
exec 9> ${glabDir}.lock
if command -v flock >/dev/null; then flock 9; fi
! ready || exit 0
case "$(uname -m)" in
  x86_64) arch=amd64 sum=0147da1669cc0833533cc31d444294a9cac14577637eb181a327383c7a063893 ;;
  aarch64|arm64) arch=arm64 sum=0ecd71faac5a744fbf0abd35224d2bda3a008f6211effd7190020c1f461d0e5e ;;
  *) echo "GitLab has no CLI for this CPU." >&2; exit 1 ;;
esac
new="$(mktemp -d ${glabDir}.XXXXXX)"
trap 'rm -rf "$new"' EXIT
url="https://gitlab.com/gitlab-org/cli/-/releases/v${glabVersion}/downloads/glab_${glabVersion}_linux_$arch.tar.gz"
if command -v curl >/dev/null; then curl -fsSL --connect-timeout 10 --max-time 120 -o "$new/glab.tar.gz" "$url"; else timeout 120 wget -qO "$new/glab.tar.gz" "$url"; fi
printf '%s  %s\\n' "$sum" "$new/glab.tar.gz" | sha256sum -c - >/dev/null
tar -xzf "$new/glab.tar.gz" -C "$new"
rm -rf ${glabDir} "$new/glab.tar.gz"
mv "$new" ${glabDir}
`;

/**
 * Gives glab the tokens in its settings file rather than GITLAB_TOKEN, which it would send to any host a command names.
 * The folder of its own leaves the settings of a person who signed in to glab on the VM themselves alone.
 */
const glabWrapper = `#!/bin/bash
[ -x ${glabDir}/bin/glab ] || bash ${glabInstallPath} >&2 || exit 127
export GLAB_CONFIG_DIR="\${GLAB_CONFIG_DIR:-${dir}/glab}"
exec ${glabDir}/bin/glab "$@"
`;

/** JSON, which YAML readers take. */
function glabSettings(logins: GitHostLogin[]) {
  const hosts = Object.fromEntries(logins.map(({ host, login, token }) => [host, { token, user: login, api_host: host, api_protocol: "https", git_protocol: "https" }]));
  // The host for commands outside a checkout.
  const host = logins.find((login) => login.host === "gitlab.com")?.host ?? logins[0]!.host;
  return `${JSON.stringify({ git_protocol: "https", check_update: false, telemetry: false, host, hosts }, null, 2)}\n`;
}

/** A git config value, quoted so names with spaces, quotes or \`#\` survive. */
export const gitValue = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/** Lines for the VM's git config. The empty helper drops any the image has for that host, so its token goes to no other. */
export function hostGitConfig(logins: GitHostLogin[]) {
  return logins.flatMap(({ host }) => {
    const name = host.replace(/:\d+$/, "");
    return [
      `[credential "https://${host}"]`,
      "\thelper =",
      `\thelper = !bash ${helperPath}`,
      // As for GitHub: VMs have no SSH key.
      `[url "https://${host}/"]`,
      `\tinsteadOf = git@${name}:`,
      `\tinsteadOf = ssh://git@${name}/`,
      // Commits there are by the account there, whatever the VM commits as elsewhere. A git before 2.36 skips it. It goes by
      // the address as the checkout has it, which can be an SSH one.
      ...[`https://${host}/**`, `git@${name}:*/**`, `ssh://git@${name}/**`].flatMap((remote) => [`[includeIf "hasconfig:remote.*.url:${remote}"]`, `\tpath = ${authorPath(host)}`]),
    ];
  });
}

/** The files a VM gets for `logins`, and shell lines that delete earlier ones and that start what follows from them. */
export function hostSignIns(logins: GitHostLogin[]): { files: Record<string, string>; cleanup: string; start: string } {
  const gitlab = logins.filter(({ kind }) => kind === "gitlab");
  const files: Record<string, string> = {};
  if (logins.length) {
    files[helperPath] = helper;
    files[`${dir}/credentials`] = logins.map(({ host, token }) => `${host}\t${gitUser(host)}\t${token}\n`).join("");
    for (const { host, name, email } of logins) files[authorPath(host)] = `[user]\n\tname = ${gitValue(name)}\n\temail = ${gitValue(email)}\n`;
  }
  if (gitlab.length) {
    files[`${dir}/glab/config.yml`] = glabSettings(gitlab);
    files[glabInstallPath] = installGlab;
    files[glabWrapperPath] = glabWrapper;
  }
  return {
    files,
    cleanup: gitlab.length ? "" : `rm -rf ${logins.length ? `${dir}/glab` : dir} ${glabWrapperPath}`,
    // In the background, as nothing waits for it: git works without it, and the wrapper waits for a running install.
    start: gitlab.length ? `setsid nohup bash ${quote(glabInstallPath)} > ${glabDir}.log 2>&1 < /dev/null &` : "",
  };
}
