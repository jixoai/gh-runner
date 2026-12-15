import { validateGroupChoice } from "./runner-groups.ts";
import type { GroupChoice, RunnerGroup } from "./types.ts";

type Json = Record<string, unknown>;
type GroupApi = (path: string, stage: string, method?: "GET" | "POST" | "PUT", body?: Json) => Promise<Json>;

export interface GroupAction {
  choose: (groups: RunnerGroup[]) => Promise<GroupChoice>;
  move?: { agentId: number; checkIdentity: () => Promise<void> };
  onApplied: (group: RunnerGroup) => void;
}

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseGroup(value: unknown): RunnerGroup {
  const raw = value as Json;
  if (!raw || !validId(raw.id) || typeof raw.name !== "string" || !raw.name.trim() ||
      (raw.visibility !== "private" && raw.visibility !== "all" && raw.visibility !== "selected") ||
      typeof raw.allows_public_repositories !== "boolean") throw new Error("GitHub 返回的分组信息不完整，请重试");
  return { id: raw.id, name: raw.name, visibility: raw.visibility, allowsPublic: raw.allows_public_repositories, isDefault: raw.default === true };
}

export async function applyRunnerGroup(org: string, action: GroupAction, api: GroupApi): Promise<void> {
  const path = `/orgs/${org}/actions/runner-groups`;
  const groups: RunnerGroup[] = [];
  for (let page = 1; ; page++) {
    const data = await api(`${path}?per_page=100&page=${page}`, "获取 Runner 分组");
    if (!Array.isArray(data.runner_groups)) throw new Error("GitHub 未返回 Runner 分组列表");
    // 企业继承的组不能用组织级接口分配 Runner。
    for (const raw of data.runner_groups) {
      if (!raw?.inherited) groups.push(parseGroup(raw));
    }
    if (data.runner_groups.length < 100 || Number(data.total_count) <= page * 100) break;
  }
  const choice = await action.choose(groups);
  validateGroupChoice(groups, choice);
  let group: RunnerGroup;
  if ("id" in choice) {
    group = groups.find((item) => item.id === choice.id)!;
  } else {
    const body: Json = { name: choice.name.trim(), visibility: choice.visibility, allows_public_repositories: choice.allowsPublic };
    if (choice.visibility === "selected") {
      const ids = new Set<number>();
      for (const repo of new Set(choice.repositories)) {
        const fullName = `${org}/${repo}`;
        const data = await api(`/repos/${fullName}`, `读取仓库 ${fullName}`);
        if (!validId(data.id) || typeof data.full_name !== "string" || data.full_name.toLowerCase() !== fullName.toLowerCase()) {
          throw new Error(`无法确认仓库 ${fullName} 的身份`);
        }
        if (data.visibility === "public" && !choice.allowsPublic) throw new Error(`${fullName} 是公开仓库，请明确允许公开仓库或移除该仓库`);
        ids.add(data.id);
      }
      body.selected_repository_ids = [...ids];
    }
    await action.move?.checkIdentity();
    group = parseGroup(await api(path, "创建 Runner 分组", "POST", body));
    if (group.name !== body.name || group.visibility !== choice.visibility || group.allowsPublic !== choice.allowsPublic) {
      throw new Error("新分组与请求的名称或权限不符，未加入 Runner，请在 GitHub 中检查分组");
    }
  }
  if (action.move) {
    await action.move.checkIdentity();
    await api(`${path}/${group.id}/runners/${action.move.agentId}`, "切换 Runner 分组", "PUT");
  }
  action.onApplied(group);
}
