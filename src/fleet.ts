/*
 * 原始需求（2026-10-24）：多开 runner 的统一管理——发现、启动、关闭、按日志实时分析最近动作成败，
 * 并把全量快照推给 UI。本模块是无托盘依赖的领域编排器（可无头测试）。
 *
 * 正交意图：
 * 1. 实例注册表：配置实例 ∪ 磁盘发现实例，autoStart 持久化。
 * 2. 进程面：受控 spawn/stop（supervisor）与外部 Runner.Listener 进程对账（pgrep/lsof）。
 * 3. 日志面：_diag/Runner_*.log 跟随 → parseConsoleLine 事件 → currentJob/lastResult 状态机 + 日志环。
 * 4. 快照发射：变更去抖后全量推送（seq 单调递增）。
 */

import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, hostname } from "node:os";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { realpath, rm, rmdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { DirTail } from "./tailer.ts";
import { normalizeLine, parseConnectionLine, parseConsoleLine, stripDiagPrefix } from "./logparse.ts";
import { acquireRunnerStartLock } from "./runner-start-lock.ts";
import {
  discoverRunnerDirs,
  findListenerProcesses,
  instanceIdOf,
  pidIdentity,
  processStartedAt,
  readRunnerMeta,
  readRunnerVersion,
  type RunnerMeta,
} from "./discover.ts";
import {
  pidExists,
  startRunner,
  stopProcessGroup,
  type SpawnedRunner,
} from "./supervisor.ts";
import { configDir, loadConfig, saveConfig, upsertInstance } from "./config.ts";
import { registerRunner, unregisterRunner, validateNewRunner, type RegisterRequest } from "./register.ts";
import { authorizeRunners, githubClientId } from "./github-auth.ts";
import { parseRunnerTarget, runnerGroupName, type RunnerTarget } from "./github-target.ts";
import type { GroupAction } from "./github-groups.ts";
import {
  listPackages,
  PackageDownload,
  packagesDir,
  removePackageSourceMetadata,
  type DownloadState,
} from "./packages.ts";
import { ARCH, PLATFORM, isAbsolutePath, registerSpawn } from "./platform.ts";
import type { RunnerPackageSelection } from "./runner-package.ts";
import type {
  CurrentJob,
  FleetTask,
  GroupChoice,
  RegistrationGroup,
  RunnerGroup,
  InstanceView,
  ProcessState,
  ConnectionState,
  Snapshot,
  ToolConfig,
  AuthorizationState,
  BatchRegistrationRequest,
  RegistrationBatchState,
  RunnerOperationRequest,
  RunnerOperationState,
} from "./types.ts";

const LOG_RING_MAX = 400;
const DEDUP_MAX = 2400;
const TICK_MS = 2000;
const DEBOUNCE_MS = 200;

async function canonicalRegistrationPath(path: string): Promise<string> {
  const absolute = resolve(path);
  const existing = await realpath(absolute).catch(() => null);
  if (existing) return existing.replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();
  const parent = dirname(absolute);
  if (parent === absolute) return absolute.toLowerCase();
  return `${await canonicalRegistrationPath(parent)}/${basename(absolute).toLowerCase()}`;
}

function pathsOverlap(first: string, second: string): boolean {
  return first === second || first.startsWith(`${second}/`) || second.startsWith(`${first}/`);
}

function pathContains(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

function runnerVersionFromLine(line: string): string | undefined {
  return /Current runner version:\s*['"]?(\d+\.\d+\.\d+)/i.exec(line)?.[1];
}

function registrationGroup(target: RunnerTarget, method: string, group?: RegistrationGroup): string | undefined {
  if (!group) return;
  if (target.kind !== "organization") throw new Error("只有组织级 runner 支持分组");
  if (group.mode === "named" && method === "token") return runnerGroupName(group.name);
  if (method === "github" && group.mode !== "choose") throw new Error("请在 GitHub 授权后选择分组");
  if (group.mode !== "choose" || method !== "github") throw new Error("选择或创建分组需要 GitHub 设备授权");
}

export interface BootOptions {
  /** 启动时自动拉起 autoStart 实例；--dry-run/--smoke 等验证模式必须传 false（保持无副作用）。 */
  autoStart?: boolean;
  /** 允许写回 config.json；验证模式传 false（只读）。 */
  persist?: boolean;
}

interface Rt {
  id: string;
  dir: string;
  meta: RunnerMeta | null;
  processState: ProcessState;
  runnerVersion: string | undefined;
  packageVersion: string | undefined;
  packageSource: string | undefined;
  versionLookupStarted: boolean;
  connectionState: ConnectionState;
  connectionSinceMs: number;
  connectionUpdatedMs: number;
  startGeneration: number;
  external: boolean;
  autoStart: boolean;
  pid: number | null;
  child: SpawnedRunner | null;
  currentJob: CurrentJob | null;
  lastResult: InstanceView["lastResult"];
  lastError: string | null;
  log: string[];
  /** 日志绝对追加计数（环绕挤出也计数），供增量推送对位。 */
  logTotal: number;
  seen: Set<string>;
  tail: DirTail | null;
  stoppingUntilMs: number;
}

export type SnapshotListener = (snapshot: Snapshot) => void;

export class Fleet {
  #rts = new Map<string, Rt>();
  #config: ToolConfig | null = null;
  #listeners = new Set<SnapshotListener>();
  #seq = 0;
  #dirty = false;
  #debounceTimer: NodeJS.Timeout | null = null;
  #tickTimer: NodeJS.Timeout | null = null;
  #task: FleetTask = { kind: "none", status: "ok", message: null };
  #ticking = false;
  #persist = true;
  #destroyed = false;
  #download: DownloadState | null = null;
  #downloadJob: PackageDownload | null = null;
  #downloadPromise: Promise<void> | null = null;
  #downloadClearTimer: NodeJS.Timeout | null = null;
  #authorization: AuthorizationState | null = null;
  #registrationBatch: RegistrationBatchState | null = null;
  #authController: AbortController | null = null;
  #runnerOperation: RunnerOperationState | null = null;
  #operationId: string | null = null;
  #pendingGroup: { id: string; resolve: (choice: GroupChoice) => void } | null = null;
  #installing: string | null = null;

  async boot(options: BootOptions = {}): Promise<void> {
    this.#persist = options.persist ?? true;
    this.#config = await loadConfig();
    await this.#syncInstances();
    // 先同步对账一轮：外部进程归位后，autoStart 才不会与已在跑的实例打架。
    await this.#tick();
    this.#tickTimer = setInterval(() => void this.#tick(), TICK_MS);
    this.#tickTimer.unref?.();
    if (options.autoStart ?? true) {
      // autoStart：配置了自启且未在跑的受管实例
      for (const rt of this.#rts.values()) {
        if (rt.autoStart && rt.meta?.configured && rt.processState === "stopped") {
          void this.start(rt.id);
        }
      }
    }
  }

  onSnapshot(listener: SnapshotListener): () => void {
    this.#listeners.add(listener);
    listener(this.snapshot());
    return () => this.#listeners.delete(listener);
  }

  /** 宿主侧选择器（ext-dialog）失败的可见反馈：写进 task 通道，UI 以 toast 呈现。
   *  此前只 console.error——受限环境（无 GUI 会话/osascript 被禁）下用户点按钮毫无响应。 */
  reportPickerFailure(what: string, err: unknown, hint?: string): void {
    const detail = err instanceof Error ? err.message : String(err);
    this.#task = {
      kind: "register",
      status: "error",
      message: hint ? `${what}失败：${detail}。${hint}` : `${what}失败：${detail}`,
    };
    this.#emit();
  }

  snapshot(): Snapshot {
    this.#seq += 1;
    return {
      seq: this.#seq,
      now: new Date().toISOString(),
      platform: PLATFORM,
      arch: ARCH,
      instances: [...this.#rts.values()]
        .map((rt) => this.#view(rt))
        .sort((a, b) => a.name.localeCompare(b.name)),
      task: this.#task,
      packages: this.#packages,
      download: this.#download,
      authorization: this.#authorization ? structuredClone(this.#authorization) : null,
      registrationBatch: this.#registrationBatch ? structuredClone(this.#registrationBatch) : null,
      runnerOperation: this.#runnerOperation ? { ...this.#runnerOperation } : null,
      registrationDefaults: {
        parentDir: join(homedir(), "actions-runners"),
        name: hostname().replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40) || "runner",
        clientId: githubClientId(),
      },
    };
  }

  #packages: Snapshot["packages"] = [];

  /** 刷新包清单（下载目录 ∪ 导入清单），变更时推送。 */
  async #refreshPackages(): Promise<void> {
    try {
      const before = JSON.stringify(this.#packages);
      const stale: string[] = [];
      this.#packages = await listPackages(this.#config?.importedPackages ?? []);
      const paths = new Set(this.#packages.map((p) => p.path));
      for (const imported of this.#config?.importedPackages ?? []) {
        if (!paths.has(imported)) stale.push(imported);
      }
      if (stale.length > 0 && this.#config) {
        // 导入的包文件已被删除：从清单登记中移除（下载缓存目录里的由 listPackages 自行过滤）。
        this.#config.importedPackages = (this.#config.importedPackages ?? []).filter(
          (p) => !stale.includes(p),
        );
        if (this.#persist) await saveConfig(this.#config);
      }
      if (JSON.stringify(this.#packages) !== before) this.#emitSoon();
    } catch {
      /* 清单刷新失败不拖垮 tick */
    }
  }

  /** 下载 actions/runner 最新平台的包（进度写入 snapshot.download，完成后刷新清单）。 */
  downloadLatest(sourceTemplate = "", selection?: RunnerPackageSelection, packageUrl = ""): Promise<void> {
    if (this.#downloadPromise) return this.#downloadPromise;
    if (this.#downloadClearTimer) clearTimeout(this.#downloadClearTimer);
    const job = new PackageDownload((state) => {
      this.#download = state;
      this.#emitSoon();
    }, sourceTemplate, selection, packageUrl);
    this.#downloadJob = job;
    this.#downloadPromise = (async () => {
      try {
        if (await job.run()) await this.#refreshPackages();
      } finally {
        this.#downloadJob = null;
        this.#downloadPromise = null;
        this.#emitSoon();
        if (this.#download?.status === "ok") {
          this.#downloadClearTimer = setTimeout(() => {
            this.#downloadClearTimer = null;
            this.#download = null;
            this.#emitSoon();
          }, 8000);
          this.#downloadClearTimer.unref?.();
        }
      }
    })();
    return this.#downloadPromise;
  }

  pauseDownload(): void { this.#downloadJob?.pause(); }
  resumeDownload(): void { this.#downloadJob?.resume(); }
  cancelDownload(): void { this.#downloadJob?.cancel(); }

  /** 通过系统文件选择对话框导入本地包路径（登记进 config，不复制）。 */
  async importPackage(path: string): Promise<void> {
    if (!this.#config || !isAbsolutePath(path)) return;
    if (!this.#config.importedPackages.includes(path)) {
      this.#config.importedPackages = [...this.#config.importedPackages, path];
      if (this.#persist) await saveConfig(this.#config);
    }
    await this.#refreshPackages();
  }

  async deletePackageSource(sourceId: string): Promise<{ packages: number; imports: number }> {
    if (!this.#config) throw new Error("配置尚未加载");
    if (this.#downloadPromise || this.#task.status === "running") throw new Error("当前有下载或注册任务，请完成后再删除来源");
    const matches = this.#packages.filter((pkg) => pkg.sourceId === sourceId);
    if (!matches.length) throw new Error("找不到该来源的 Runner 安装包");
    if (sourceId === "local-import") {
      const removed = new Set(matches.map((pkg) => pkg.path));
      const count = removed.size;
      this.#config.importedPackages = this.#config.importedPackages.filter((path) => !removed.has(path));
      if (this.#persist) await saveConfig(this.#config);
      await this.#refreshPackages();
      return { packages: 0, imports: count };
    }
    const root = packagesDir();
    for (const pkg of matches) {
      const path = resolve(pkg.path);
      const within = relative(root, path);
      if (!within || within.startsWith("..") || isAbsolute(within)) throw new Error("安装包路径超出缓存目录，已停止删除");
      await rm(path, { force: true });
      await rm(`${path}.part`, { force: true });
      await removePackageSourceMetadata(path);
      const folder = dirname(path);
      if (folder !== root) await rmdir(folder).catch(() => {});
    }
    const sourceFolder = join(root, sourceId);
    const ownsSourceFolder = matches.some((pkg) => dirname(resolve(pkg.path)) === sourceFolder);
    if (ownsSourceFolder && /^[a-z0-9][a-z0-9.-]{0,119}$/.test(sourceId)) {
      await rm(sourceFolder, { recursive: true, force: true });
    }
    await this.#refreshPackages();
    return { packages: matches.length, imports: 0 };
  }

  /** 页面加载完成后的主动重推（对齐 hello）。 */
  ping(): void {
    this.#emit();
  }

  view(id: string): InstanceView | null {
    const rt = this.#rts.get(id);
    return rt ? this.#view(rt) : null;
  }

  async start(id: string): Promise<void> {
    if (this.#destroyed) return;
    if (this.#operationId === id) return;
    const rt = this.#rts.get(id);
    if (!rt) return;
    if (rt.processState !== "stopped") return;
    if (!rt.meta?.configured) {
      rt.lastError = "实例尚未注册（目录缺 .runner），先走注册表单";
      this.#emit();
      return;
    }
    rt.lastError = null;
    const generation = ++rt.startGeneration;
    rt.processState = "starting";
    rt.connectionState = "connecting";
    rt.connectionSinceMs = Date.now();
    rt.connectionUpdatedMs = 0;
    this.#emitSoon();
    let releaseLock: (() => Promise<void>) | null = null;
    try {
      releaseLock = await acquireRunnerStartLock(rt.dir);
      if (rt.startGeneration !== generation) return;
      const listeners = await findListenerProcesses(true);
      if (rt.startGeneration !== generation) return;
      const normalizePath = async (path: string): Promise<string> => {
        const canonical = await realpath(path).catch(() => path);
        return PLATFORM === "win32" ? canonical.replace(/\\/g, "/").toLowerCase() : canonical;
      };
      const directory = await normalizePath(rt.dir);
      for (const [pid, runningDir] of listeners) {
        if (await normalizePath(runningDir) === directory) {
          if (rt.startGeneration !== generation) return;
          await this.#attachExternal(rt, pid);
          this.#pushLog(rt, `已接入现有 Runner 进程 PID=${pid}，未重复启动`);
          this.#emitSoon();
          return;
        }
        const runningMeta = await readRunnerMeta(runningDir);
        if (rt.meta.agentId !== null && rt.meta.gitHubUrl && runningMeta.agentId === rt.meta.agentId &&
          runningMeta.gitHubUrl?.replace(/\/$/, "").toLowerCase() === rt.meta.gitHubUrl.replace(/\/$/, "").toLowerCase()) {
          throw new Error(`同一 Runner 注册身份已在 ${runningDir} 运行（PID=${pid}）。请停止重复实例，或为不同目录分别注册`);
        }
      }
      if (rt.startGeneration !== generation) return;
      let spawnError: Error | null = null;
      const spawned = startRunner(
        rt.dir,
        (stream, line) => this.#onManagedLine(rt, stream, line),
        (err) => { spawnError = err; },
      );
      if (!spawned) {
        rt.processState = "stopped";
        rt.connectionState = "disconnected";
        rt.lastError = "无法启动 runner（检查 run.sh / Runner.Listener.exe 是否存在且有执行权限）";
        this.#emit();
        return;
      }
      rt.child = spawned;
      rt.pid = spawned.pid;
      rt.external = false;
      rt.processState = "starting";
      spawned.child.on("close", (code, signal) => {
        if (rt.child !== spawned) return;
        const graceful = rt.processState === "stopping" || signal === "SIGTERM" || code === 0;
        const sessionConflict = rt.connectionState === "conflict";
        rt.child = null;
        rt.pid = null;
        rt.processState = "stopped";
        rt.connectionState = "disconnected";
        rt.currentJob = null;
        rt.lastError = spawnError
          ? `启动失败：${spawnError.message}`
          : graceful
            ? null
            : sessionConflict
              ? "Runner 会话冲突重试失败，请检查 Windows 服务、其他 GH Runner 窗口或使用相同注册凭据的机器"
              : `进程退出 code=${code} signal=${signal ?? "none"}（详见日志）`;
        this.#emitSoon();
      });
      this.#emitSoon();
      await spawned.ready;
      if (rt.startGeneration === generation && rt.child === spawned) {
        rt.pid = spawned.pid;
        this.#emitSoon();
      }
    } catch (error) {
      if (rt.startGeneration !== generation) return;
      if (rt.child) {
        if (!await stopProcessGroup(rt.child.pid)) {
          rt.lastError = `启动未就绪且停止失败：${error instanceof Error ? error.message : String(error)}`;
          this.#emitSoon();
          return;
        }
        rt.child = null;
        rt.pid = null;
      }
      rt.processState = "stopped";
      rt.connectionState = "disconnected";
      rt.lastError = `启动已取消：${error instanceof Error ? error.message : String(error)}`;
      this.#emitSoon();
    } finally {
      await releaseLock?.().catch(() => {});
    }
  }

  async stop(id: string): Promise<void> {
    const rt = this.#rts.get(id);
    if (!rt) return;
    if (rt.processState !== "running" && rt.processState !== "starting") return;
    rt.startGeneration += 1;
    if (rt.pid == null) {
      rt.processState = "stopped";
      rt.connectionState = "disconnected";
      rt.lastError = null;
      this.#emitSoon();
      return;
    }
    rt.processState = "stopping";
    rt.stoppingUntilMs = Date.now() + (PLATFORM === "win32" ? 90_000 : 15_000);
    this.#emit();
    const pid = rt.pid;
    const wasExternal = rt.external;
    const previousConnection = rt.connectionState;
    if (wasExternal && PLATFORM !== "win32") {
      // pid 复用防护：终止前核对该 pid 的身份（cwd/可执行路径）仍是本实例目录。
      const identity = await pidIdentity(pid);
      const rtDirReal = await realpath(rt.dir).catch(() => rt.dir);
      const same = (a: string | null, b: string): boolean => {
        if (a === null) return false;
        if (PLATFORM === "win32") return a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();
        return a === b || a === rtDirReal;
      };
      if (identity === null) {
        if (pidExists(pid) !== "dead") {
          // 读不到身份（可能是 root 属主），但进程还活着：继续尝试，失败会以 EPERM 暴露。
        } else {
          rt.pid = null;
          rt.external = false;
          rt.processState = "stopped";
          rt.connectionState = "disconnected";
          rt.currentJob = null;
          this.#emit();
          return;
        }
      } else if (!same(identity, rt.dir)) {
        rt.lastError = "停止已取消：该 pid 已不属于本实例（等待重新对账）";
        rt.pid = null;
        rt.external = false;
        rt.processState = "stopped";
        rt.connectionState = "disconnected";
        this.#emit();
        return;
      }
    }
    let ok: boolean;
    let remainingPid = pid;
    let stopError: string | null = null;
    if (PLATFORM === "win32") {
      try {
        const remaining = await this.#stopWindowsRunner(rt, pid, wasExternal ? 6000 : 8000);
        ok = remaining === null;
        remainingPid = remaining ?? pid;
      } catch (error) {
        ok = false;
        stopError = `停止失败：${error instanceof Error ? error.message : String(error)}`;
      }
    } else {
      ok = await stopProcessGroup(pid, wasExternal ? 6000 : 8000);
    }
    rt.stoppingUntilMs = 0;
    if (PLATFORM === "win32") {
      if (ok || rt.child?.pid !== remainingPid) rt.child = null;
      rt.external = !ok && rt.child === null;
      rt.pid = ok ? null : remainingPid;
      rt.processState = ok ? "stopped" : "running";
      rt.connectionState = ok ? "disconnected" : previousConnection;
      rt.lastError = ok ? null : stopError ?? "停止失败：Runner 仍在运行、无权限或被系统服务重新拉起，请以相同权限检查后重试";
      if (ok) rt.currentJob = null;
    } else if (wasExternal) {
      // 外部进程：无 child 事件，需手动收尾。
      rt.external = !ok;
      rt.pid = ok ? null : pid;
      rt.processState = ok ? "stopped" : "running";
      rt.connectionState = ok ? "disconnected" : previousConnection;
      if (ok) rt.lastError = null;
      if (!ok) rt.lastError = "停止失败：进程无响应或无权限（可能由 sudo 启动）";
      if (ok) rt.currentJob = null;
    } else if (!ok && rt.child?.pid === pid && rt.processState === "stopping") {
      rt.processState = "running";
      rt.stoppingUntilMs = 0;
      rt.lastError = "停止失败：进程无响应或无权限（可能由 sudo 启动）";
    }
    this.#emit();
  }

  async #stopWindowsRunner(rt: Rt, preferredPid: number, graceMs: number): Promise<number | null> {
    const normalize = async (path: string): Promise<string> =>
      (await realpath(path).catch(() => path)).replace(/\\/g, "/").toLowerCase();
    const directory = await normalize(rt.dir);
    const matching = async (processes: Map<number, string>): Promise<number[]> => {
      const entries = await Promise.all([...processes].map(async ([pid, path]) => ({ pid, directory: await normalize(path) })));
      return entries.filter((entry) => entry.directory === directory).map((entry) => entry.pid);
    };
    const processes = await findListenerProcesses(true);
    const targets = await matching(processes);
    if (targets.length === 0 && !processes.has(preferredPid) && pidExists(preferredPid) !== "dead") {
      throw new Error("无法确认 Runner 进程身份，请以相同权限运行 GH Runner，停止操作已取消");
    }
    for (const targetPid of targets) {
      const live = await findListenerProcesses(true);
      const identity = live.get(targetPid);
      if (!identity || await normalize(identity) !== directory) continue;
      rt.stoppingUntilMs = Date.now() + 90_000;
      if (!await stopProcessGroup(targetPid, graceMs)) return targetPid;
    }
    return (await matching(await findListenerProcesses(true)))[0] ?? null;
  }

  async setAutoStart(id: string, value: boolean): Promise<void> {
    if (this.#operationId === id) return;
    const rt = this.#rts.get(id);
    if (!rt || !this.#config) return;
    rt.autoStart = value;
    this.#config = upsertInstance(this.#config, {
      ...this.#config.instances.find((item) => item.id === id),
      id: rt.id,
      dir: rt.dir,
      autoStart: value,
    });
    await saveConfig(this.#config);
    this.#emitSoon();
  }

  async register(req: RegisterRequest): Promise<void> {
    if (this.#task.status === "running" || this.#operationId !== null) { req.token = ""; return; }
    this.#registrationBatch = null;
    this.#authorization = null;
    this.#task = { kind: "register", status: "running", message: null };
    this.#emit();
    const existing = this.#rts.get(instanceIdOf(req.dir));
    this.#installing = instanceIdOf(req.dir);
    const result = await registerRunner(req, this.#config?.searchDirs ?? [], (line) => {
      this.#task = { kind: "register", status: "running", message: line };
      if (existing) this.#pushLog(existing, line);
      this.#emitSoon();
    }).finally(() => { this.#installing = null; });
    if (result.ok) {
      const id = instanceIdOf(result.runnerDir);
      const rt = this.#ensureRt(result.runnerDir, true);
      rt.meta = await readRunnerMeta(result.runnerDir);
      const provenance = this.#packageProvenance(req.packagePath ?? "");
      rt.packageVersion = provenance.packageVersion;
      rt.packageSource = provenance.packageSource;
      if (this.#config) {
        this.#config = upsertInstance(this.#config, {
          id,
          dir: result.runnerDir,
          autoStart: false,
          ...provenance,
        });
        await saveConfig(this.#config);
      }
      this.#task = { kind: "register", status: "ok", message: `${rt.meta.agentName ?? id} 注册成功` };
      await this.start(id);
    } else {
      this.#task = { kind: "register", status: "error", message: result.error };
    }
    this.#emit();
  }

  cancelAuthorization(): void {
    if (this.#authorization?.status === "registering") return;
    this.#authController?.abort();
  }

  selectGroup(selectionId: string, choice: GroupChoice): void {
    if (this.#pendingGroup && this.#pendingGroup.id === selectionId) this.#pendingGroup.resolve(choice);
  }

  async #chooseGroup(organization: string, groups: RunnerGroup[], signal: AbortSignal): Promise<GroupChoice> {
    signal.throwIfAborted();
    const selectionId = randomUUID();
    const waiting = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
    try {
      const choice = await new Promise<GroupChoice>((resolve, reject) => {
        const cancel = () => reject(new Error("分组选择超时或已取消，请重新授权"));
        waiting.addEventListener("abort", cancel, { once: true });
        this.#pendingGroup = { id: selectionId, resolve: (value) => {
          waiting.removeEventListener("abort", cancel);
          resolve(value);
        } };
        this.#authorization = { status: "selecting", selection: { selectionId, organization, groups }, message: "选择 Runner 分组" };
        this.#emit();
      });
      signal.throwIfAborted();
      this.#authorization = { status: "registering", message: "正在应用 Runner 分组…" };
      this.#emit();
      return choice;
    } finally {
      this.#pendingGroup = null;
    }
  }

  async #authorize(target: RunnerTarget, signal: AbortSignal, options: {
    count: number; clientId?: string; removing?: boolean; move?: GroupAction["move"];
  }) {
    this.#authorization = { status: "requesting", message: "正在申请设备验证码…" };
    this.#emit();
    let runnerGroup: string | undefined;
    const chooseGroup = target.kind === "organization" && !options.removing;
    const tokens = await authorizeRunners({
      clientId: options.clientId?.trim() || githubClientId(), targetUrl: target.url, count: options.count, signal,
      purpose: options.removing ? "remove" : "register",
      group: chooseGroup ? {
        choose: (groups) => this.#chooseGroup(target.name, groups, signal),
        move: options.move,
        onApplied: (group) => { runnerGroup = group.name; },
      } : undefined,
      onCode: (code) => {
        this.#authorization = { status: "waiting", ...code, message: "请在手机或浏览器上确认授权" };
        this.#emit();
      },
      onAuthorized: () => {
        this.#authorization = { status: "exchanging", message: chooseGroup ? `正在读取 ${target.name} 的 Runner 分组…` : `正在申请${options.removing ? "注销" : "注册"} Token…` };
        this.#emit();
      },
    });
    return { tokens, runnerGroup };
  }

  async registerBatch(input: BatchRegistrationRequest): Promise<void> {
    if (this.#task.status === "running" || this.#operationId !== null) {
      input.token = "";
      return;
    }
    this.#task = { kind: "register", status: "running", message: "检查配置与目录…" };
    this.#authorization = null;
    this.#registrationBatch = { requestId: input.requestId, credentialsCleared: false, items: [] };
    const controller = new AbortController();
    this.#authController = controller;
    let tokens: string[] = [];
    this.#emit();
    try {
      if (!Array.isArray(input.runners) || input.runners.length < 1 || input.runners.length > 10) {
        throw new Error("每批可创建 1–10 个 runner");
      }
      if (input.method !== "github" && input.method !== "token") throw new Error("请选择授权方式");
      const target = parseRunnerTarget(input.targetUrl);
      let runnerGroup = registrationGroup(target, input.method, input.group);
      const requests = input.runners.map((runner) => ({
        labels: runner.labels,
        dir: runner.dir.trim(),
        name: runner.name.trim(),
        workFolder: runner.workFolder.trim(),
        token: "",
        requireNew: true,
        orgUrl: target.url,
        packagePath: input.packagePath,
      }));
      const names = new Set<string>();
      const paths: { path: string; owner: string }[] = [];
      for (const req of requests) {
        if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(req.name)) throw new Error("实例名称仅支持字母、数字、短横线、下划线和点，且不能以点开头");
        if (names.has(req.name.toLowerCase())) throw new Error(`实例名称重复：${req.name}`);
        names.add(req.name.toLowerCase());
        for (const path of [req.dir, req.workFolder]) {
          const canonical = await canonicalRegistrationPath(path);
          if (paths.some((used) => used.path === canonical || (used.owner !== req.name && pathsOverlap(used.path, canonical)))) {
            throw new Error("每个 runner 必须使用独立且不与其他实例嵌套的实例目录和 Work 目录");
          }
          paths.push({ path: canonical, owner: req.name });
        }
        for (const rt of this.#rts.values()) {
          if (rt.meta?.gitHubUrl?.replace(/\/$/, "").toLowerCase() === target.url.toLowerCase() && rt.meta.agentName?.toLowerCase() === req.name.toLowerCase()) {
            throw new Error(`已有同名 runner：${req.name}，请更换名称`);
          }
          const work = rt.meta?.workFolder;
          for (const existing of [rt.dir, ...(work ? [isAbsolutePath(work) ? work : join(rt.dir, work)] : [])]) {
            const canonical = await canonicalRegistrationPath(existing);
            if (paths.filter((path) => path.owner === req.name).some((path) => pathsOverlap(path.path, canonical))) {
              throw new Error(`目录与 ${rt.meta?.agentName ?? rt.id} 使用的目录重叠，请选择独立目录`);
            }
          }
        }
        await validateNewRunner(req, this.#config?.searchDirs ?? []);
      }
      this.#registrationBatch.items = requests.map((req) => ({ name: req.name, dir: req.dir, status: "pending", message: "等待注册" }));
      if (input.method === "github") {
        const auth = await this.#authorize(target, controller.signal, {
          clientId: input.clientId, count: requests.length,
        });
        tokens = auth.tokens;
        runnerGroup = auth.runnerGroup ?? runnerGroup;
        controller.signal.throwIfAborted();
        this.#authorization = { status: "registering", message: "账号访问凭据已从本次会话释放，正在注册 runner" };
      } else {
        if (!input.token.trim()) throw new Error("请填写 runner 注册 Token，而不是 PAT 或账号访问 Token");
        tokens = requests.map(() => input.token.trim());
      }
      input.token = "";
      this.#emit();
      for (const [index, req] of requests.entries()) {
        const item = this.#registrationBatch.items[index]!;
        item.status = "registering";
        item.message = "解包并配置…";
        const registration = { ...req, token: tokens[index]!, runnerGroup };
        tokens[index] = "";
        this.#installing = instanceIdOf(req.dir);
        this.#emit();
        try {
          const result = await registerRunner(registration, this.#config?.searchDirs ?? [], (message) => {
            item.message = message;
            this.#task.message = `${index + 1}/${requests.length} · ${req.name}：${message}`;
            this.#emitSoon();
          });
          if (!result.ok) throw new Error(result.error ?? "注册失败");
          const rt = this.#ensureRt(result.runnerDir, true);
          rt.meta = await readRunnerMeta(result.runnerDir);
          const provenance = this.#packageProvenance(input.packagePath);
          rt.packageVersion = provenance.packageVersion;
          rt.packageSource = provenance.packageSource;
          if (this.#config && this.#persist) {
            this.#config = upsertInstance(this.#config, { id: rt.id, dir: rt.dir, autoStart: false, ...provenance });
            await saveConfig(this.#config);
          }
          await this.start(rt.id);
          item.status = "ok";
          item.message = (rt.lastError ? `已注册；启动失败，请从实例卡片重试：${rt.lastError}` : "已注册并启动") + (runnerGroup ? ` · ${runnerGroup}` : "");
        } catch (error) {
          item.status = "error";
          item.message = error instanceof Error ? error.message : "注册失败，请检查目录和网络后重试";
        } finally {
          this.#installing = null;
          registration.token = "";
          this.#emit();
        }
      }
      const failed = this.#registrationBatch.items.filter((item) => item.status === "error").length;
      this.#task = { kind: "register", status: failed ? "error" : "ok", message: `${requests.length - failed}/${requests.length} 个 runner 注册成功${failed ? `，${failed} 个失败；成功项不受影响` : ""}` };
      if (this.#authorization) this.#authorization = { status: "cleared", message: "本机临时凭据已清理；GitHub 上的应用授权仍保留" };
    } catch (error) {
      const message = controller.signal.aborted ? "授权已取消，本机临时凭据已清理" : error instanceof Error ? error.message : "注册失败，请稍后重试";
      this.#authorization = { status: controller.signal.aborted ? "cancelled" : "error", message };
      this.#task = { kind: "register", status: "error", message };
      for (const item of this.#registrationBatch.items) {
        if (item.status === "pending") {
          item.status = "error";
          item.message = controller.signal.aborted ? "已取消，未创建" : "未创建，请修正授权或配置后重试";
        }
      }
    } finally {
      input.token = "";
      tokens.fill("");
      this.#registrationBatch.credentialsCleared = true;
      this.#authController = null;
      this.#emit();
    }
  }

  async operateRunner(input: RunnerOperationRequest): Promise<void> {
    if (this.#task.status === "running" || this.#operationId !== null) { input.token = ""; return; }
    const removing = input.action === "unregister";
    const moving = input.action === "move-group";
    const title = moving ? "切换分组" : removing ? "注销" : "重新注册";
    const controller = new AbortController();
    this.#authController = controller;
    this.#operationId = input.id;
    this.#authorization = null;
    this.#runnerOperation = { requestId: input.requestId, id: input.id, action: input.action, status: "running", message: "检查实例…" };
    this.#task = { kind: input.action, status: "running", message: `正在${title}…` };
    let token = "";
    let registration: RegisterRequest | null = null;
    let removed = false;
    this.#emit();
    const progress = (message: string) => {
      this.#runnerOperation!.message = message;
      this.#task.message = message;
      this.#emitSoon();
    };
    try {
      while (this.#ticking) await delay(25, undefined, { signal: controller.signal });
      if (!moving && !removing && input.action !== "reregister") throw new Error("不支持的 runner 操作");
      if (input.method !== "github" && input.method !== "token") throw new Error("请选择授权方式");
      if (!this.#persist || !this.#config) throw new Error(`只读模式不能${title}`);
      const rt = this.#rts.get(input.id);
      if (!rt?.meta) throw new Error("实例不存在，请刷新后重试");
      if (rt.currentJob) throw new Error("实例正在执行作业，请等待完成后再操作");
      if (rt.processState === "starting" || rt.processState === "stopping") throw new Error("实例正在切换状态，请稍后重试");
      const target = parseRunnerTarget(rt.meta.gitHubUrl ?? "");
      if (moving) {
        const agentId = rt.meta.agentId;
        if (!rt.meta.configured || !agentId || !Number.isSafeInteger(agentId) || agentId < 1) throw new Error("实例未注册或缺少有效的 Runner ID");
        if (target.kind !== "organization") throw new Error("只有组织级 runner 支持切换分组");
        if (input.method !== "github") throw new Error("切换分组需要 GitHub 设备授权");
        const originalDir = await realpath(rt.dir);
        const checkIdentity = async () => {
          const current = await readRunnerMeta(rt.dir);
          if (await realpath(rt.dir) !== originalDir || !current.configured || current.agentId !== agentId || current.gitHubUrl !== rt.meta?.gitHubUrl) {
            throw new Error("授权期间 runner 注册配置发生变化，请刷新后重试");
          }
          if (rt.currentJob) throw new Error("授权期间实例开始执行作业，请等待完成后重试");
        };
        const { runnerGroup } = await this.#authorize(target, controller.signal, { count: 1, move: { agentId, checkIdentity } });
        if (!runnerGroup) throw new Error("GitHub 未确认分组变更");
        const saved = this.#config.instances.find((item) => item.id === rt.id);
        this.#config = upsertInstance(this.#config, {
          ...saved, id: rt.id, dir: rt.dir, autoStart: rt.autoStart,
          group: { agentId, targetUrl: target.url, name: runnerGroup },
        });
        let message = `已切换到分组 ${runnerGroup}`;
        try { await saveConfig(this.#config); }
        catch { message += "；本地分组记录保存失败，请以 GitHub 为准"; }
        this.#runnerOperation.status = "ok";
        this.#runnerOperation.message = message;
        this.#task = { kind: input.action, status: "ok", message };
        this.#authorization = { status: "cleared", message: "本次临时凭据已清理" };
        return;
      }
      if (rt.external) throw new Error("请先停止外部终端或系统服务中的 runner，再操作");
      const saved = this.#config.instances.find((item) => item.id === rt.id)?.unregistered;
      if (removing && !rt.meta.configured) throw new Error("实例未注册，无需注销");
      if (!removing && (rt.meta.configured || !saved)) throw new Error("仅支持重新注册本工具保留的已注销实例");
      const entry = registerSpawn(rt.dir);
      const entryPath = isAbsolutePath(entry.file) ? entry.file : resolve(rt.dir, entry.file);
      if (!existsSync(entryPath)) throw new Error("安装文件已缺失，请重新下载分发包并添加实例；工作文件可继续保留");
      let runnerGroup = removing ? undefined : registrationGroup(target, input.method, input.group);
      const originalDir = await realpath(rt.dir);
      const workFolder = rt.meta.workFolder ? resolve(rt.dir, rt.meta.workFolder) : "";
      if (removing && input.deleteLocalFiles === true) {
        const canonicalRunner = await canonicalRegistrationPath(originalDir);
        const protectedDirs = await Promise.all([homedir(), process.cwd(), configDir()].map(canonicalRegistrationPath));
        const otherRunnerDirs = await Promise.all([...this.#rts.values()].filter((item) => item.id !== rt.id).map((item) => canonicalRegistrationPath(item.dir)));
        for (const path of protectedDirs) {
          if (pathContains(canonicalRunner, path)) {
            throw new Error("实例目录包含用户目录或应用目录，不能自动清理；请取消勾选后注销并手动检查文件");
          }
        }
        for (const path of otherRunnerDirs) {
          if (pathContains(canonicalRunner, path)) {
            throw new Error("实例目录包含其他实例，不能自动清理；请取消勾选后注销并手动检查文件");
          }
        }
        if (workFolder) {
          const canonicalWork = await canonicalRegistrationPath(workFolder);
          if (!pathContains(canonicalRunner, canonicalWork)) {
            if (pathsOverlap(canonicalWork, canonicalRunner)) {
              throw new Error("Work 目录包含 Runner 实例目录，不能自动清理；请取消勾选后注销并手动检查文件");
            }
            for (const path of protectedDirs) {
              if (pathContains(canonicalWork, path)) {
                throw new Error("Work 目录包含用户目录或应用目录，不能自动清理；请取消勾选后注销并手动检查文件");
              }
            }
            for (const path of otherRunnerDirs) {
              if (pathsOverlap(canonicalWork, path)) {
                throw new Error("Work 目录与其他 Runner 实例重叠，不能自动清理；请取消勾选后注销并手动检查文件");
              }
            }
          }
        }
      }
      const originalAgentId = rt.meta.agentId;
      if (!workFolder) throw new Error("实例缺少工作目录配置，请先检查 .runner");
      const retained = { name: rt.meta.agentName ?? rt.id, targetUrl: target.url, workFolder };
      if (input.method === "github") {
        const auth = await this.#authorize(target, controller.signal, {
          count: 1, removing,
        });
        token = auth.tokens[0] ?? "";
        auth.tokens.fill("");
        runnerGroup = auth.runnerGroup ?? runnerGroup;
      } else {
        token = input.token.trim();
      }
      input.token = "";
      if (!token) throw new Error(`缺少 runner ${removing ? "注销" : "注册"} Token（不是 PAT）`);
      controller.signal.throwIfAborted();
      if (rt.currentJob) throw new Error("授权期间实例开始执行作业，请等待完成后重试");
      if (rt.external || await realpath(rt.dir) !== originalDir) throw new Error("授权期间实例状态或目录发生变化，请重新检查后重试");
      const currentMeta = await readRunnerMeta(rt.dir);
      if (removing && (!currentMeta.configured || currentMeta.agentId !== originalAgentId || currentMeta.gitHubUrl !== rt.meta.gitHubUrl)) {
        throw new Error("授权期间 runner 注册配置发生变化，请刷新后重试");
      }
      if (!removing && currentMeta.configured) throw new Error("目录已被其他进程注册，请刷新后重试");
      this.#authorization = { status: "registering", message: `临时账号凭据已释放，正在${title}` };
      this.#emit();
      if (removing) {
        progress("正在停止 runner…");
        await this.stop(rt.id);
        const deadline = Date.now() + 12_000;
        while (rt.pid !== null && Date.now() < deadline) await delay(100);
        const processes = await findListenerProcesses();
        const runnerDir = await realpath(rt.dir);
        const normalize = (path: string) => PLATFORM === "win32" ? path.replace(/\\/g, "/").toLowerCase() : path;
        if (rt.pid !== null || [...processes.values()].some((path) => normalize(path) === normalize(runnerDir))) {
          throw new Error("runner 尚未完全停止，请先停止系统服务或外部进程后重试");
        }
        await unregisterRunner(rt.dir, token, progress);
        removed = true;
        rt.meta = { ...rt.meta, configured: false, agentId: null };
        rt.processState = "stopped";
        rt.pid = null;
        rt.child = null;
        rt.autoStart = false;
        rt.lastError = null;
        const previous = this.#config.instances.find((item) => item.id === rt.id);
        this.#config = upsertInstance(this.#config, { ...previous, id: rt.id, dir: rt.dir, autoStart: false, unregistered: retained });
      } else {
        registration = { dir: rt.dir, name: retained.name, orgUrl: target.url, workFolder, token, labels: "", packagePath: null, reusePackage: true, runnerGroup };
        const result = await registerRunner(registration, [], progress);
        if (!result.ok) throw new Error(result.error ?? "重新注册失败");
        rt.meta = await readRunnerMeta(rt.dir);
        if (!rt.meta.configured) throw new Error("重新注册后未找到有效配置");
        rt.lastError = null;
        const previous = this.#config.instances.find((item) => item.id === rt.id);
        this.#config = upsertInstance(this.#config, {
          id: rt.id, dir: rt.dir, autoStart: false,
          packageVersion: previous?.packageVersion, packageSource: previous?.packageSource,
        });
      }
      await saveConfig(this.#config);
      if (removing && input.deleteLocalFiles === true) {
        progress("GitHub 已注销，正在清理本地实例文件…");
        if (await realpath(rt.dir) !== originalDir || (await readRunnerMeta(rt.dir)).configured) {
          throw new Error("实例目录或注册配置发生变化，已取消文件清理，请手动检查");
        }
        rt.tail?.stop();
        if (workFolder && !pathContains(await canonicalRegistrationPath(originalDir), await canonicalRegistrationPath(workFolder))) {
          await rm(workFolder, { recursive: true, force: true });
        }
        await rm(rt.dir, { recursive: true });
        this.#rts.delete(rt.id);
        this.#config = { ...this.#config, instances: this.#config.instances.filter((item) => item.id !== rt.id) };
        await saveConfig(this.#config);
      }
      this.#runnerOperation.status = "ok";
      this.#runnerOperation.message = removing
        ? input.deleteLocalFiles === true ? "已从 GitHub 注销并删除本地 Runner 与 Work 目录" : "已从 GitHub 注销；本地安装包、工作文件和日志已保留"
        : "已重新注册；工作文件保持不变，可点击启动";
      this.#task = { kind: input.action, status: "ok", message: this.#runnerOperation.message };
      this.#authorization = { status: "cleared", message: "本次临时凭据已清理" };
    } catch (error) {
      const message = controller.signal.aborted ? `授权已取消，未执行${title}` : error instanceof Error ? error.message : String(error);
      const detail = removed ? `GitHub 已注销，但本地清理或记录保存未完成：${message}。请打开目录检查剩余文件，无需再次注销` : message;
      this.#runnerOperation.status = "error";
      this.#runnerOperation.message = detail;
      this.#task = { kind: input.action, status: "error", message: detail };
      this.#authorization = { status: controller.signal.aborted ? "cancelled" : "error", message: detail };
    } finally {
      token = "";
      input.token = "";
      if (registration) registration.token = "";
      this.#authController = null;
      this.#operationId = null;
      this.#emit();
    }
  }

  async destroy(): Promise<void> {
    this.#destroyed = true;
    for (const rt of this.#rts.values()) rt.startGeneration += 1;
    await Promise.all([...this.#rts.values()].map((rt) => rt.child?.ready?.catch(() => {})));
    this.#authController?.abort();
    this.#downloadJob?.cancel();
    await this.#downloadPromise;
    if (this.#downloadClearTimer) clearTimeout(this.#downloadClearTimer);
    if (this.#debounceTimer) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = null;
    if (this.#tickTimer) clearInterval(this.#tickTimer);
    this.#tickTimer = null;
    for (const rt of this.#rts.values()) rt.tail?.stop();
    // 受管 runner 以 detached 拉起：工具退出后继续存活（与"终端里跑"等价），下次启动自动重连。
  }

  // ---------- 内部 ----------

  #ensureRt(dir: string, create: boolean): Rt {
    const id = instanceIdOf(dir);
    let rt = this.#rts.get(id);
    if (!rt && create) {
      rt = {
        id,
        dir,
        meta: null,
        processState: "stopped",
        runnerVersion: undefined,
        packageVersion: undefined,
        packageSource: undefined,
        versionLookupStarted: false,
        connectionState: "disconnected",
        connectionSinceMs: Date.now(),
        connectionUpdatedMs: 0,
        startGeneration: 0,
        external: false,
        autoStart: false,
        pid: null,
        child: null,
        currentJob: null,
        lastResult: null,
        lastError: null,
        log: [],
        logTotal: 0,
        seen: new Set(),
        tail: null,
        stoppingUntilMs: 0,
      };
      this.#rts.set(id, rt);
    }
    return rt!;
  }

  async #syncInstances(): Promise<void> {
    const config = this.#config;
    if (!config) return;
    const discovered = await discoverRunnerDirs(config.searchDirs);
    const dirs = new Set<string>([...discovered, ...config.instances.map((i) => i.dir)]);
    let changed = false;
    const versionReads: Promise<void>[] = [];
    for (const dir of dirs) {
      try {
        if (this.#operationId === instanceIdOf(dir) || this.#installing === instanceIdOf(dir)) continue;
        const rt = this.#ensureRt(dir, true);
        const meta = await readRunnerMeta(dir);
        if (this.#operationId === rt.id || this.#installing === rt.id) continue;
        rt.meta = meta;
        const cfgAuto = config.instances.find((i) => i.dir === dir || i.id === rt.id);
        if (!rt.meta.configured && cfgAuto?.unregistered) {
          rt.meta = { ...rt.meta, agentName: cfgAuto.unregistered.name, gitHubUrl: cfgAuto.unregistered.targetUrl, workFolder: cfgAuto.unregistered.workFolder };
        }
        rt.autoStart = cfgAuto?.autoStart ?? false;
        rt.packageVersion = cfgAuto?.packageVersion;
        rt.packageSource = cfgAuto?.packageSource ?? (meta.configured ? "GitHub 官方" : undefined);
        if (meta.configured && !rt.versionLookupStarted) {
          rt.versionLookupStarted = true;
          versionReads.push(readRunnerVersion(dir).then((version) => {
            if (!version || this.#destroyed || !this.#rts.has(rt.id) || rt.runnerVersion) return;
            if (version !== rt.runnerVersion) {
              rt.runnerVersion = version;
              this.#emitSoon();
            }
          }));
        }
        if (!cfgAuto && this.#persist) {
          config.instances = upsertInstance(config, { id: rt.id, dir, autoStart: false, packageSource: meta.configured ? "GitHub 官方" : undefined }).instances;
          changed = true;
        } else if (cfgAuto && meta.configured && !cfgAuto.packageSource && this.#persist) {
          config.instances = upsertInstance(config, { ...cfgAuto, packageSource: "GitHub 官方" }).instances;
          changed = true;
        }
        if (!rt.tail) {
          rt.tail = new DirTail(join(dir, "_diag"), "Runner_");
          rt.tail.start((lines) => this.#onDiagLines(rt, lines));
        }
      } catch {
        /* 单个坏目录跳过，不拖垮整体同步 */
      }
    }
    if (changed && this.#persist) await saveConfig(config);
    await Promise.all(versionReads);
  }

  #onDiagLines(rt: Rt, lines: string[]): void {
    for (const line of lines) {
      const version = runnerVersionFromLine(line);
      if (version) rt.runnerVersion = version;
      this.#applyDiagConnectionLine(rt, line);
      const event = parseConsoleLine(line);
      if (event) this.#applyJobEvent(rt, event);
      // 归一化后再入环：diag 形态与 stdout 形态的同一事件归并为一行，去重才能命中。
      this.#pushLog(rt, normalizeLine(line) ?? stripDiagPrefix(line));
    }
    this.#emitSoon();
  }

  #applyDiagConnectionLine(rt: Rt, line: string): void {
    const timestamp = /^\[?(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})Z/.exec(line)?.[1];
    const atMs = timestamp ? Date.parse(timestamp.replace(" ", "T") + "Z") : NaN;
    if (atMs >= Math.floor(rt.connectionSinceMs / 1000) * 1000 && atMs >= rt.connectionUpdatedMs) {
      this.#applyConnectionLine(rt, line, atMs);
    }
  }

  #onManagedLine(rt: Rt, stream: "stdout" | "stderr", line: string): void {
    const version = runnerVersionFromLine(line);
    if (version) rt.runnerVersion = version;
    this.#applyConnectionLine(rt, line, Date.now());
    // 受管实例：stdout 即时回显；作业状态仍以 diag 为权威（归一化后去重避免双计）。
    const event = parseConsoleLine(line);
    if (!event) {
      this.#pushLog(rt, (stream === "stderr" ? "[stderr] " : "") + line);
      this.#emitSoon();
    }
    if (rt.processState === "starting") {
      rt.processState = "running";
      this.#emitSoon();
    }
  }

  #applyConnectionLine(rt: Rt, line: string, atMs: number): void {
    if (rt.processState === "stopped" || rt.processState === "stopping") return;
    const connection = parseConnectionLine(line);
    if (!connection || connection === "connecting" && rt.connectionState === "conflict") return;
    rt.connectionState = connection;
    rt.connectionUpdatedMs = atMs;
    if (connection === "conflict") {
      rt.currentJob = null;
      rt.lastError = "Runner 会话已被占用，正在每 30 秒自动重试。刚停止过可等待旧会话释放；持续冲突请检查 Windows 服务、其他 GH Runner 窗口或共用注册凭据的机器。不要反复重启";
    } else if (connection === "online") {
      rt.lastError = null;
    }
    this.#emitSoon();
  }

  #applyJobEvent(
    rt: Rt,
    event: ReturnType<typeof parseConsoleLine>,
  ): void {
    if (!event) return;
    if (event.kind === "job-start") {
      rt.currentJob = { job: event.job!, startedAt: event.at };
    } else if (event.kind === "job-end") {
      const startedAtMs = rt.currentJob ? Date.parse(rt.currentJob.startedAt) : NaN;
      rt.lastResult = {
        job: event.job!,
        outcome: event.outcome!,
        at: event.at,
        durationMs:
          Number.isFinite(startedAtMs) ? Math.max(0, Date.parse(event.at) - startedAtMs) : 0,
      };
      rt.currentJob = null;
    } else {
      rt.currentJob = null;
    }
  }

  #pushLog(rt: Rt, line: string): void {
    // 整行做 key（config.sh 长输出常同前缀不同尾，截断 key 会误判重复丢行）。
    if (rt.seen.has(line)) return;
    rt.seen.add(line);
    if (rt.seen.size > DEDUP_MAX) {
      // 重新收缩：保留最近的（Set 迭代序=插入序）。
      rt.seen = new Set([...rt.seen].slice(-DEDUP_MAX / 2));
    }
    rt.log.push(line);
    rt.logTotal += 1;
    if (rt.log.length > LOG_RING_MAX) rt.log.splice(0, rt.log.length - LOG_RING_MAX);
  }

  async #tick(): Promise<void> {
    if (this.#ticking || this.#operationId !== null) return;
    this.#ticking = true;
    try {
      await this.#syncInstances();
      await this.#reconcileExternal();
      await this.#refreshPackages();
    } catch {
      /* 轮询容错 */
    } finally {
      this.#ticking = false;
    }
  }

  async #reconcileExternal(): Promise<void> {
    const listeners = await findListenerProcesses();
    // win32 身份（ExecutablePath 推导）与实例目录的大小写/分隔符可能不一致，归一后对账。
    const norm = (p: string): string =>
      PLATFORM === "win32" ? p.replace(/\\/g, "/").toLowerCase() : p;
    const cwdByPid = new Map(await Promise.all([...listeners].map(async ([pid, cwd]) =>
      [pid, norm(await realpath(cwd).catch(() => cwd))] as const,
    )));
    const dirsRunning = new Set([...cwdByPid.values()].map(norm));
    for (const rt of this.#rts.values()) {
      if (rt.stoppingUntilMs > Date.now()) continue;
      if (rt.child) continue; // 受管：child 事件负责
      // 双侧 realpath 归一（/var ↔ /private/var 等 symlink 差异）。
      const rtDir = norm(await realpath(rt.dir).catch(() => rt.dir));
      const externalPid =
        [...cwdByPid.entries()].find(([, cwd]) => norm(cwd) === rtDir)?.[0] ?? null;
      if (externalPid !== null) {
        if (rt.processState !== "running" || rt.external !== true || rt.pid !== externalPid) {
          await this.#attachExternal(rt, externalPid);
        }
      } else if (rt.external && rt.processState === "running" && !dirsRunning.has(rtDir)) {
        if (rt.pid !== null && !cwdByPid.has(rt.pid) && pidExists(rt.pid) !== "dead") continue;
        rt.processState = "stopped";
        rt.connectionState = "disconnected";
        rt.external = false;
        rt.pid = null;
        rt.currentJob = null;
        this.#emitSoon();
      }
    }
  }

  async #attachExternal(rt: Rt, pid: number): Promise<void> {
    const generation = rt.startGeneration;
    rt.processState = "running";
    rt.connectionState = "unknown";
    rt.connectionSinceMs = Date.now();
    rt.connectionUpdatedMs = 0;
    rt.external = true;
    rt.pid = pid;
    rt.lastError = null;
    this.#emitSoon();
    const startedAt = await processStartedAt(pid);
    if (this.#destroyed || rt.startGeneration !== generation || rt.child || rt.pid !== pid || !rt.external || rt.processState !== "running") return;
    if (startedAt !== null && startedAt <= Date.now()) {
      rt.connectionSinceMs = startedAt;
      for (const line of rt.log) this.#applyDiagConnectionLine(rt, line);
    }
    this.#emitSoon();
  }

  #view(rt: Rt): InstanceView {
    const config = this.#config?.instances.find((item) => item.id === rt.id);
    const group = config?.group;
    return {
      id: rt.id,
      dir: rt.dir,
      name: rt.meta?.agentName ?? rt.id,
      runnerVersion: rt.runnerVersion,
      packageVersion: rt.packageVersion ?? config?.packageVersion,
      packageSource: rt.packageSource ?? config?.packageSource ?? (rt.meta?.configured ? "GitHub 官方" : undefined),
      agentId: rt.meta?.agentId ?? null,
      orgUrl: rt.meta?.gitHubUrl ?? null,
      runnerGroup: group && group.agentId === rt.meta?.agentId && group.targetUrl === rt.meta.gitHubUrl?.replace(/\/$/, "") ? group.name : rt.meta?.poolName,
      workFolder: rt.meta?.workFolder ? resolve(rt.dir, rt.meta.workFolder) : null,
      configured: rt.meta?.configured ?? false,
      unregistered: !rt.meta?.configured && Boolean(config?.unregistered),
      processState: rt.processState,
      connectionState: rt.connectionState,
      external: rt.external,
      autoStart: rt.autoStart,
      pid: rt.pid,
      currentJob: rt.currentJob,
      lastResult: rt.lastResult,
      lastError: rt.lastError,
      log: rt.log,
      logTotal: rt.logTotal,
    };
  }

  #packageProvenance(path: string): { packageVersion?: string; packageSource?: string } {
    const pkg = this.#packages.find((item) => item.path === path);
    return {
      packageVersion: pkg?.name.match(/-(\d+\.\d+\.\d+)\.(?:tar\.gz|zip)$/)?.[1],
      packageSource: pkg?.source ?? "GitHub 官方",
    };
  }

  #emit(): void {
    const snap = this.snapshot();
    for (const listener of this.#listeners) listener(snap);
  }

  #emitSoon(): void {
    this.#dirty = true;
    if (this.#debounceTimer) return;
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = null;
      if (!this.#dirty) return;
      this.#dirty = false;
      this.#emit();
    }, DEBOUNCE_MS);
    this.#debounceTimer.unref?.();
  }
}
