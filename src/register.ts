/*
 * 原始需求（2026-10-24 表单注册；2026-10-26 扩展）：表单配置必要信息后，把一个 runner 注册为实例——
 * 分发包支持：选定的本地/已下载包 → 解包 →（darwin）去 quarantine → 注册（config.sh 或
 * Windows 下 Listener configure 动词）→ 校验 .runner。每步产出进度行回传 UI。
 *
 * 正交意图：
 * 1. 注册流水线（平台分支收敛在 platform.ts）。
 * 2. 统一 tar 解包（bsdtar 同时支持 tar.gz 与 zip，macOS/Linux/Win10+ 均内置）。
 */

import { spawn } from "node:child_process";
import { lstat, mkdir, readdir, rm, rmdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readRunnerMeta } from "./discover.ts";
import { parseRunnerTarget, runnerGroupName } from "./github-target.ts";
import {
  IS_WIN,
  PLATFORM,
  registerSpawn,
  unregisterSpawn,
  defaultLabels,
  basenameOf,
  isAbsolutePath,
  packageCompatible,
} from "./platform.ts";

export interface RegisterRequest {
  dir: string;
  name: string;
  token: string;
  labels: string;
  orgUrl: string;
  runnerGroup?: string;
  workFolder: string;
  /** 选定的分发包（下载缓存或导入的本地路径）；null 时回退旧版自动探测（searchDirs 内）。 */
  packagePath: string | null;
  reusePackage?: boolean;
  requireNew?: boolean;
}

export type ProgressSink = (line: string) => void;

export interface RegisterResult {
  ok: boolean;
  error: string | null;
  runnerDir: string;
}

async function runStep(
  title: string,
  file: string,
  args: string[],
  cwd: string,
  onProgress: ProgressSink,
  token = "",
): Promise<void> {
  const timeoutMs = 300_000;
  onProgress(`$ ${title}`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: token ? { ...process.env, ACTIONS_RUNNER_INPUT_TOKEN: token } : process.env,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    for (const stream of [child.stdout!, child.stderr!]) {
      let partial = "";
      stream.on("data", (chunk: string) => {
        partial += chunk;
        const lines = partial.split(/\r?\n/);
        partial = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) onProgress(`  ${token ? line.trim().replaceAll(token, "[已隐藏]") : line.trim()}`);
        }
      });
    }
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`${title} 启动失败: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`${title} 超时（${timeoutMs / 1000}s）`));
      else if (code === 0) resolve();
      else reject(new Error(`${title} 退出码 ${code}`));
    });
  });
}

// 只回滚全新安装。Work 目录可能已有用户数据；中间父目录只允许删除空目录。
async function prepareDirectory(path: string, install: boolean): Promise<(() => Promise<void>) | null> {
  const dir = resolve(path);
  const firstCreated = await mkdir(dir, { recursive: true });
  if (!firstCreated && !install) return null;
  const original = await lstat(dir);
  if (!original.isDirectory()) throw new Error(`请使用实际目录：${dir}`);
  const existing = await readdir(dir);
  if (existing.some((name) => name !== ".DS_Store")) throw new Error(`目录已被占用：${dir}`);
  return async () => {
    const current = await lstat(dir).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (current) {
      if (current.dev !== original.dev || current.ino !== original.ino || !current.isDirectory()) {
        throw new Error(`目录已被替换，跳过清理：${dir}`);
      }
      const remove = (entry: string) => rm(entry, { recursive: true, force: true, maxRetries: 3 });
      if (firstCreated) await remove(dir);
      else {
        for (const name of await readdir(dir)) {
          if (!existing.includes(name)) await remove(join(dir, name));
        }
      }
    }
    if (firstCreated) {
      for (let parent = dirname(dir); parent !== dirname(firstCreated) && parent !== dirname(parent); parent = dirname(parent)) {
        try { await rmdir(parent); }
        catch (error) {
          if (["ENOTEMPTY", "EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) break;
          throw error;
        }
      }
    }
  };
}

/** 旧版回退：在 searchDirs 的约定位置（actions-runner/）探测既有分发包。 */
export async function findTarball(searchDirs: string[]): Promise<string | null> {
  for (const parent of searchDirs) {
    for (const sub of ["actions-runner", "."]) {
      const dir = join(parent, sub);
      try {
        const names = await readdir(dir);
        const hit = names
          .filter((name) => packageCompatible(name))
          .sort()
          .at(-1);
        if (hit) return join(dir, hit);
      } catch {
        /* 目录不存在 */
      }
    }
  }
  return null;
}

export async function validateNewRunner(req: RegisterRequest, searchDirs: string[]): Promise<string> {
  if (!req.dir || !isAbsolutePath(req.dir)) throw new Error("实例目录必须是绝对路径");
  if (!req.name.trim()) throw new Error("缺少实例名称");
  if (!req.workFolder.trim() || !isAbsolutePath(req.workFolder)) throw new Error("Work 目录必须是独立的绝对路径");
  if (existsSync(req.dir)) {
    const entries = await readdir(req.dir);
    if (entries.some((entry) => entry !== ".DS_Store")) {
      throw new Error(`目录非空且无可用于全新注册的空目录（${req.dir}）：无法安全解包。已有实例请使用「导入 runner 目录」；否则请选择空目录。`);
    }
  }
  const pkg = req.packagePath?.trim() || await findTarball(searchDirs);
  if (!pkg || !existsSync(pkg)) throw new Error("未选定分发包：请下载最新版或导入本地包");
  if (!packageCompatible(basenameOf(pkg))) throw new Error("所选分发包不兼容当前系统或 CPU 架构，请选择本机适配包");
  return pkg;
}

export async function registerRunner(
  req: RegisterRequest,
  searchDirs: string[],
  onProgress: ProgressSink,
): Promise<RegisterResult> {
  const dir = req.dir;
  const rollback: (() => Promise<void>)[] = [];
  try {
    if (!dir || !isAbsolutePath(dir)) {
      throw new Error("实例目录必须是绝对路径");
    }

    // Attach 路径：目录已含 .runner（此前注册过的实例）→ 直接接入清单，
    // 不解包不重注册，也不需要 Token/名称/Work 目录（恢复丢失清单的官方路径）。
    if (existsSync(join(dir, ".runner"))) {
      if (req.requireNew || req.reusePackage) throw new Error("目录已被其他进程注册，请刷新后重试");
      onProgress(`检测到已注册实例（${dir}）→ 接入管理清单`);
      const meta = await readRunnerMeta(dir);
      if (!meta.configured) throw new Error(".runner 存在但无法解析（损坏？）");
      onProgress(
        `✔ 接入成功：${meta.agentName}（agentId=${meta.agentId}）` +
          (meta.workFolder ? `，work 目录已恢复：${meta.workFolder}` : ""),
      );
      return { ok: true, error: null, runnerDir: dir };
    }

    if (!req.token.trim()) throw new Error("缺少 runner 注册 Token（有效期 1 小时）");
    const group = req.runnerGroup?.trim() ? runnerGroupName(req.runnerGroup) : "";
    const pkg = req.reusePackage ? null : await validateNewRunner(req, searchDirs);
    const target = parseRunnerTarget(req.orgUrl);
    if (group && target.kind !== "organization") throw new Error("只有组织级 runner 支持分组");

    if (pkg) {
      if (!existsSync(dir)) onProgress(`创建目录 ${dir}`);
      const undo = await prepareDirectory(dir, true);
      if (undo) rollback.push(undo);
      onProgress(`使用分发包 ${basenameOf(pkg)}`);

      // bsdtar 自动识别 tar.gz/zip（macOS、Linux、Win10+ 内置）
      await runStep("解包分发包", "tar", ["-xf", pkg], dir, onProgress);
      if (PLATFORM === "darwin") {
        // quarantine 仅存在于 macOS；Linux 无 xattr 命令，Windows 无此概念
        await runStep(
          "移除 quarantine 隔离标记",
          "xattr",
          ["-rd", "com.apple.quarantine", "."],
          dir,
          onProgress,
        );
      }
    }

    const reg = registerSpawn(dir);
    if (!existsSync(join(dir, reg.file.replace("./", ""))) && !IS_WIN) {
      throw new Error("解包结果缺少 config.sh：包内容与预期不符");
    }
    if (pkg) {
      const undo = await prepareDirectory(req.workFolder.trim(), false);
      if (undo) rollback.push(undo);
    }
    await runStep(
      IS_WIN ? "Listener configure 注册" : "config.sh 注册",
      reg.file,
      [
        ...reg.prefixArgs,
        "--url",
        target.url,
        "--name",
        req.name.trim(),
        ...(group ? ["--runnergroup", group] : []),
        "--labels",
        req.labels.trim() || defaultLabels(),
        "--work",
        req.workFolder.trim(),
        "--unattended",
      ],
      dir,
      onProgress,
      req.token.trim(),
    );

    const meta = await readRunnerMeta(dir);
    if (!meta.configured || !Number.isSafeInteger(meta.agentId) || (meta.agentId ?? 0) <= 0 ||
        typeof meta.agentName !== "string" || !meta.agentName.trim()) {
      throw new Error("注册后未找到有效的 .runner，请检查 GitHub 上的注册状态");
    }
    rollback.length = 0;
    onProgress(`✔ 注册成功：${meta.agentName}（agentId=${meta.agentId}）`);
    return { ok: true, error: null, runnerDir: dir };
  } catch (err) {
    let message = err instanceof Error ? err.message : String(err);
    if (rollback.length) {
      const errors: string[] = [];
      for (const undo of rollback.reverse()) {
        try { await undo(); }
        catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
      }
      message += errors.length ? `；本地清理未完成：${errors.join("；")}` : "；已清理本次创建的本地文件";
    }
    onProgress(`✘ 注册失败：${message}`);
    return { ok: false, error: message, runnerDir: dir };
  }
}

export async function unregisterRunner(dir: string, token: string, onProgress: ProgressSink): Promise<void> {
  if (!isAbsolutePath(dir)) throw new Error("实例目录必须是绝对路径");
  if (!token.trim()) throw new Error("缺少 runner 注销 Token（不是注册 Token 或 PAT）");
  if (!existsSync(join(dir, ".runner"))) throw new Error("本机注册配置已缺失，请在 GitHub 设置中确认或移除线上 runner");
  const command = unregisterSpawn(dir);
  await runStep("注销 GitHub runner", command.file, [...command.prefixArgs, "--unattended"], dir, onProgress, token.trim());
  if (existsSync(join(dir, ".runner")) || existsSync(join(dir, ".credentials")) || existsSync(join(dir, ".credentials_rsaparams"))) {
    throw new Error("注销命令未清理本机连接配置，请检查日志；工作文件已保留");
  }
}
