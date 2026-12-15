import { runnerGroupName } from "./github-target.ts";
import type { GroupChoice, RunnerGroup } from "./types.ts";

export function groupAccess(group: RunnerGroup): string {
  if (group.visibility === "private") return "仅私有仓库";
  const scope = group.visibility === "selected" ? "指定仓库" : "所有仓库";
  return `${scope} · ${group.allowsPublic ? "允许公开仓库" : "不含公开仓库"}`;
}

export function groupSettingsUrl(org: string): string {
  return `https://github.com/organizations/${org}/settings/actions/runner-groups`;
}

export function validateGroupChoice(groups: RunnerGroup[], choice: GroupChoice): void {
  if ("id" in choice) {
    if (!groups.some((group) => group.id === choice.id)) throw new Error("请选择列表中的分组");
    return;
  }
  const name = runnerGroupName(choice.name);
  if (groups.some((group) => group.name.toLowerCase() === name.toLowerCase())) throw new Error("分组已存在，请直接选择已有分组");
  if (!["private", "selected", "all"].includes(choice.visibility) || typeof choice.allowsPublic !== "boolean" ||
      (choice.visibility === "private" && choice.allowsPublic)) throw new Error("分组访问范围无效");
  if (choice.visibility === "selected") {
    const repos = choice.repositories;
    if (!Array.isArray(repos) || !repos.length || repos.some((repo) => typeof repo !== "string" || !/^[\w.-]+$/.test(repo) || repo === "." || repo === "..")) {
      throw new Error("请填写当前组织的仓库名，多个用逗号隔开，不含组织前缀");
    }
  }
}
