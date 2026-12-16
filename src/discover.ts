/*
 * 原始需求（2026-10-24）：本机已有多台按约定目录部署的 runner（actions-runner*），
 * 工具要能自动发现并把它们的运行状态（含外部终端启动的）纳入统一视图。
 *
 * 正交意图：
 * 1. 读 .runner 元数据、扫描父目录发现实例目录。
 * 2. 通过 ps+lsof 探测 Runner.Listener 进程与其 cwd，识别"外部在跑"的实例。
 */

import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, win32 } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { IS_WIN } from "./platform.ts";
import { windowsRunnerHostDirectory } from "./windows-runner.ts";
import { windowsProcessQuery } from "./windows-process.ts";
import type { InstanceConfig } from "./types.ts";

const exec = promisify(execFile);

export interface RunnerMeta {
  agentId: number | null;
  agentName: string | null;
  poolName?: string;
  gitHubUrl: string | null;
  workFolder: string | null;
  configured: boolean;
}

/** 读取 <dir>/.runner；缺失或损坏时返回未配置态。注意 GitHub 写入的文件带 UTF-8 BOM。 */
export async function readRunnerMeta(dir: string): Promise<RunnerMeta> {
  try {
    const raw = (await readFile(join(dir, ".runner"), "utf8")).replace(/^\uFEFF/, "");
    const json = JSON.parse(raw) as {
      agentId?: number;
      agentName?: string;
      poolName?: string;
      gitHubUrl?: string;
      workFolder?: string;
    };
    return {
      agentId: typeof json.agentId === "number" ? json.agentId : null,
      agentName: json.agentName ?? null,
      poolName: typeof json.poolName === "string" ? json.poolName : undefined,
      gitHubUrl: json.gitHubUrl ?? null,
      workFolder: json.workFolder ?? null,
      configured: true,
    };
  } catch {
    return {
      agentId: null,
      agentName: null,
      gitHubUrl: null,
      workFolder: null,
      configured: false,
    };
  }
}

/** Read the current version from the newest runner diagnostic log's startup record. */
export async function readRunnerVersion(dir: string): Promise<string | null> {
  let entries: string[];
  try { entries = (await readdir(join(dir, "_diag"))).filter((name) => name.startsWith("Runner_") && name.endsWith(".log")); }
  catch { return null; }
  const candidates = await Promise.all(entries.map(async (name) => {
    const path = join(dir, "_diag", name);
    try { return { path, mtimeMs: (await stat(path)).mtimeMs }; }
    catch { return null; }
  }));
  const latest = candidates.filter((entry): entry is { path: string; mtimeMs: number } => entry !== null).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  if (!latest) return null;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(latest.path, "r");
    const size = Math.min(512 * 1024, (await handle.stat()).size);
    const buffer = Buffer.alloc(size);
    await handle.read(buffer, 0, size, 0);
    return /Current runner version:\s*['"]?(\d+\.\d+\.\d+)/i.exec(buffer.toString("utf8"))?.[1] ?? null;
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}

/** 扫描父目录集合，返回含 .runner 的一层子目录（绝对路径）。 */
export async function discoverRunnerDirs(searchDirs: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const parent of searchDirs) {
    let names: string[];
    try {
      const entries = await readdir(parent, { withFileTypes: true });
      names = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      continue;
    }
    for (const name of names) {
      const dir = join(parent, name);
      try {
        await readFile(join(dir, ".runner"), "utf8");
        found.push(dir);
      } catch {
        /* 无 .runner，忽略 */
      }
    }
  }
  return found.sort();
}

/**
 * 全部 Runner.Listener 进程 → pid 身份（darwin/linux = cwd；win32 = 由 ExecutablePath 推导的
 * runner 目录）。身份与实例目录对账。
 */
export async function findListenerProcesses(strict = false): Promise<Map<number, string>> {
  if (IS_WIN) {
    const result = new Map<number, string>();
    const hosts = new Map<number, string>();
    try {
      const query = windowsProcessQuery();
      const { stdout } = await exec(query.file, query.args, {
        timeout: 15_000,
        windowsHide: true,
      });
      const processes = JSON.parse(stdout.replace(/^\uFEFF/, "").trim()) as Array<{
        ProcessId: number; Name: string; ExecutablePath: string | null; CommandLine: string | null;
      }>;
      for (const process of processes) {
        if (process.Name.toLowerCase() === "powershell.exe") {
          const directory = windowsRunnerHostDirectory(process.CommandLine ?? "");
          if (directory) hosts.set(process.ProcessId, directory);
        } else {
          if (!process.ExecutablePath || !process.CommandLine) {
            if (strict) throw new Error("无法读取 Runner 进程身份，请以相同权限运行 GH Runner");
            continue;
          }
          if (!/(?:^|\s)(?:"[^"]*Runner\.Listener\.exe"|\S*Runner\.Listener\.exe)\s+run(?:\s|$)/i.test(process.CommandLine)) continue;
          result.set(process.ProcessId, win32.dirname(win32.dirname(process.ExecutablePath)));
        }
      }
    } catch (error) {
      if (strict) throw error;
    }
    return new Map([...hosts, ...result]);
  }

  const result = new Map<number, string>();
  try {
    const { stdout } = await exec("pgrep", ["-f", "Runner.Listener run|/run.sh"], { timeout: 5000 });
    const pids = stdout
      .split("\n")
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n > 0);
    await Promise.all(
      pids.map(async (pid) => {
        try {
          const { stdout: out } = await exec("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { timeout: 5000 });
          for (const line of out.split("\n")) {
            if (line.startsWith("n/")) {
              // lsof 报告解析后的真实路径（/private/var/...）；统一 realpath 后与实例目录对账。
              const raw = line.slice(1);
              result.set(pid, await realpath(raw).catch(() => raw));
            }
          }
        } catch {
          if (strict) {
            try { process.kill(pid, 0); } catch { return; }
            throw new Error(`无法确认存活的 Runner 进程 PID=${pid} 的目录，已取消启动以避免会话冲突`);
          }
        }
      }),
    );
  } catch (error) {
    if (strict && (error as { code?: number }).code !== 1) throw error;
  }
  return result;
}

/** 实例默认 id：目录名。 */
export function instanceIdOf(dir: string, _cfg?: InstanceConfig): string {
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? dir;
}

/** 单个 pid 的身份（同 findListenerProcesses 口径；读不到返回 null）。供停止前的 pid 复用核验。 */
export async function pidIdentity(pid: number): Promise<string | null> {
  const all = await findListenerProcesses();
  return all.get(pid) ?? null;
}

export async function processStartedAt(pid: number): Promise<number | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (IS_WIN) {
      const query = windowsProcessQuery(pid);
      const { stdout } = await exec(query.file, query.args, { timeout: 5000, windowsHide: true });
      const timestamp = Number(stdout.replace(/^\uFEFF/, "").trim());
      return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : null;
    }
    const { stdout } = await exec("ps", ["-p", String(pid), "-o", "lstart="], { timeout: 5000, env: { ...process.env, LC_ALL: "C" } });
    const timestamp = Date.parse(stdout.trim());
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
  } catch {
    return null;
  }
}
