export interface RunnerTarget {
  url: string;
  apiPath: string;
  settingsUrl: string;
  kind: "organization" | "repository";
  name: string;
}

export function isOrganizationUrl(url: string | null): boolean {
  try { return parseRunnerTarget(url ?? "").kind === "organization"; }
  catch { return false; }
}

export function runnerGroupName(value: string): string {
  const name = value.trim();
  if (!name || name.startsWith("--") || /[\x00-\x1f\x7f]/.test(name)) throw new Error("请输入有效的 Runner 分组名称");
  return name;
}

export function parseRunnerTarget(value: string): RunnerTarget {
  const input = value.trim();
  const bare = /^github\.com\//i.test(input)
    ? `https://${input}`
    : /^[\w.-]+(?:\/[\w.-]+)?$/.test(input)
      ? `https://github.com/${input}`
      : input;
  let url: URL;
  try {
    url = new URL(bare);
  } catch {
    throw new Error("请输入组织或仓库地址，可填写名称或完整 GitHub 地址");
  }
  const parts = url.pathname.replace(/\/$/, "").split("/").slice(1);
  if (
    url.origin !== "https://github.com" || url.username || url.password || url.search || url.hash ||
    parts.length < 1 || parts.length > 2 ||
    parts.some((part) => !/^[\w.-]+$/.test(part) || part === "." || part === "..")
  ) {
    throw new Error("仅支持 GitHub 组织/仓库名称、组织地址 https://github.com/组织 或仓库地址 https://github.com/所有者/仓库");
  }
  const name = parts.join("/");
  const organization = parts.length === 1;
  return {
    url: `https://github.com/${name}`,
    apiPath: organization ? `/orgs/${name}/actions/runners/registration-token` : `/repos/${name}/actions/runners/registration-token`,
    settingsUrl: organization ? `https://github.com/organizations/${name}/settings/actions/runners/new` : `https://github.com/${name}/settings/actions/runners/new`,
    kind: organization ? "organization" : "repository",
    name,
  };
}
