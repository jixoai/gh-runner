/*
 * 原始需求（2026-10-26）：注册新实例时可选择分发包——从 GitHub 官方源（actions/runner releases）
 * 下载最新包、导入本地已有包，或选用此前下载/导入的包。
 *
 * 正交意图：
 * 1. 包清单：下载缓存目录 ∪ 用户导入路径（config.importedPackages），标注平台兼容性。
 * 2. 最新版探测（GitHub API）与带进度的流式下载（tmp→rename 原子落盘）。
 * 3. 纯函数资产名映射（platform.ts）的单测入口不在此处。
 */

import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { configDir } from "./config.ts";
import { ARCH, PLATFORM, packageCompatible } from "./platform.ts";
import { createPackageTransport, type PackageTransport } from "./package-network.ts";
import { fetchGitHubReleaseAsset, fetchReleaseInfo } from "./runner-release.ts";
import { recommendedRunnerTarget, resolvePackageSelection, type RunnerPackageSelection } from "./runner-package.ts";
import { checkedMirrorRequest, downloadTemplateError, packageDownloadUrl, parseRunnerPackageUrl } from "./download-source.ts";
import type { DownloadState, PackageInfo, ReleaseInfo } from "./types.ts";

export type { DownloadState, PackageInfo, ReleaseInfo };
export { fetchLatestReleaseInfo } from "./runner-release.ts";

function packageSourceKey(kind: string, identity: string): string {
  if (kind === "official") return "official";
  const slug = identity.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "source";
  const digest = createHash("sha256").update(`${kind}:${identity}`).digest("hex").slice(0, 10);
  return `${kind}-${slug}-${digest}`;
}

/** 下载缓存目录（下载的包与导入清单都归工具所有）。 */
export function packagesDir(): string {
  return join(configDir(), "packages");
}

const PKG_RE = /^actions-runner-(osx|win|linux)-(x86|x64|arm64|arm)-\d+\.\d+\.\d+\.(tar\.gz|zip)$/;

function toInfo(path: string, st: { size: number; mtimeMs: number }, source: string, sourceId: string): PackageInfo {
  const name = path.split(/[\\/]+/).pop() ?? path;
  return { path, name, source, sourceId, sizeBytes: st.size, mtimeMs: st.mtimeMs, compatible: packageCompatible(name) };
}

async function packageSource(path: string, fallback: { label: string; id: string }): Promise<{ label: string; id: string }> {
  try {
    const relativePath = relative(packagesDir(), path);
    const metadataPath = join(configDir(), "package-sources", `${createHash("sha256").update(relativePath).digest("hex")}.json`);
    const value = JSON.parse(await readFile(metadataPath, "utf8")) as { path?: unknown; label?: unknown; sourceId?: unknown };
    if (value.path === relativePath && typeof value.label === "string" && value.label.trim()) {
      return { label: value.label.slice(0, 200), id: typeof value.sourceId === "string" && value.sourceId ? value.sourceId : fallback.id };
    }
  } catch { /* legacy cache or missing metadata */ }
  return fallback;
}

async function savePackageSource(path: string, label: string | undefined, sourceId: string | undefined): Promise<void> {
  if (!label) return;
  const relativePath = relative(packagesDir(), path);
  const metadataDir = join(configDir(), "package-sources");
  await mkdir(metadataDir, { recursive: true });
  const metadataPath = join(metadataDir, `${createHash("sha256").update(relativePath).digest("hex")}.json`);
  await writeFile(metadataPath, `${JSON.stringify({ path: relativePath, label: label.slice(0, 200), sourceId })}\n`, "utf8");
}

export async function removePackageSourceMetadata(path: string): Promise<void> {
  const relativePath = relative(packagesDir(), path);
  const metadataPath = join(configDir(), "package-sources", `${createHash("sha256").update(relativePath).digest("hex")}.json`);
  await rm(metadataPath, { force: true });
}

/** 包清单：下载缓存目录里的包 + config 导入的外部路径（去重、新者在前）。 */
export async function listPackages(importedPaths: string[]): Promise<PackageInfo[]> {
  const out = new Map<string, PackageInfo>();
  const dir = packagesDir();
  if (existsSync(dir)) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const entryPath = join(dir, entry.name);
      if (entry.isFile() && PKG_RE.test(entry.name)) {
        try {
          const st = await stat(entryPath);
          const source = await packageSource(entryPath, { label: "GitHub 官方", id: "official" });
          if (st.isFile()) out.set(entryPath, toInfo(entryPath, st, source.label, source.id));
        } catch { /* 竞态消失 */ }
      } else if (entry.isDirectory()) {
        const sourceId = entry.name;
        const fallback = { label: sourceId === "official" ? "GitHub 官方" : `Runner 来源 · ${sourceId}`, id: sourceId };
        for (const name of await readdir(entryPath)) {
          if (!PKG_RE.test(name)) continue;
          const path = join(entryPath, name);
          try {
            const st = await stat(path);
            const source = await packageSource(path, fallback);
            if (st.isFile()) out.set(path, toInfo(path, st, source.label, source.id));
          } catch { /* 竞态消失 */ }
        }
      }
    }
  }
  for (const path of importedPaths) {
    try {
      const st = await stat(path);
      if (st.isFile() && !out.has(path)) out.set(path, toInfo(path, st, "本地导入", "local-import"));
    } catch {
      /* 导入的文件已不存在：跳过，config 清理交给调用方 */
    }
  }
  return [...out.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function packageChecksum(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  signal?.throwIfAborted();
  return hash.digest("hex");
}

/** 流式下载到包缓存目录（tmp→rename 原子替换）；onProgress 以 0-100 汇报。 */
export interface DownloadCheckpoint {
  validator?: string;
  totalBytes?: number;
  directory?: string;
}

export async function downloadPackage(
  release: ReleaseInfo,
  onProgress: (pct: number, downloadedBytes: number, totalBytes: number) => void,
  signal?: AbortSignal,
  checkpoint?: DownloadCheckpoint,
  request = fetch,
): Promise<string> {
  signal?.throwIfAborted();
  if (release.sourceKey && !/^[a-z0-9][a-z0-9.-]{0,119}$/.test(release.sourceKey)) throw new Error("安装包来源标识无效");
  let sourceKey = release.sourceKey;
  const rootDest = join(packagesDir(), release.assetName);
  if (sourceKey) {
    const rootExists = (await stat(rootDest).catch(() => null))?.isFile() ?? false;
    const existingSource = rootExists ? await packageSource(rootDest, { label: "GitHub 官方", id: "official" }) : null;
    if (!rootExists || existingSource?.id === sourceKey) sourceKey = undefined;
  }
  const destDir = sourceKey ? join(packagesDir(), sourceKey) : packagesDir();
  if (checkpoint) checkpoint.directory = destDir;
  await mkdir(destDir, { recursive: true });
  const dest = sourceKey ? join(destDir, release.assetName) : rootDest;
  await savePackageSource(dest, release.sourceLabel, release.sourceKey ?? "official");
  const tmp = `${dest}.part`;
  if (release.sha256) {
    const cached = await stat(dest).catch(() => null);
    if (cached?.isFile() && (!release.sizeBytes || cached.size === release.sizeBytes) && await packageChecksum(dest, signal) === release.sha256) {
      await savePackageSource(dest, release.sourceLabel, release.sourceKey ?? "official");
      onProgress(100, cached.size, cached.size);
      return dest;
    }
    const partial = await stat(tmp).catch(() => null);
    const expectedSize = release.sizeBytes || checkpoint?.totalBytes;
    if (partial?.isFile() && expectedSize && partial.size === expectedSize && await packageChecksum(tmp, signal) === release.sha256) {
      signal?.throwIfAborted();
      await rename(tmp, dest);
      await savePackageSource(dest, release.sourceLabel, release.sourceKey ?? "official");
      onProgress(100, partial.size, partial.size);
      return dest;
    }
  }
  const partialSize = checkpoint?.validator ? (await stat(tmp).catch(() => null))?.size ?? 0 : 0;
  const offset = release.sizeBytes > 0 && partialSize >= release.sizeBytes ? 0 : partialSize;
  const stalled = new AbortController();
  let timer: NodeJS.Timeout;
  const resetTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(new Error("下载连接超时（30 秒未收到数据），请检查代理后重试")), 30_000);
    timer.unref?.();
  };
  const requestSignal = AbortSignal.any([...(signal ? [signal] : []), stalled.signal]);
  resetTimeout();
  try {
    const headers: Record<string, string> = { "User-Agent": "jixoai-gh-runner", "Accept-Encoding": "identity" };
    if (offset > 0) {
      headers.Range = `bytes=${offset}-`;
      headers["If-Range"] = checkpoint!.validator!;
    }
    const res = await request(release.url, { headers, redirect: "follow", signal: requestSignal });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(res.status === 403
        ? "包下载服务器返回 HTTP 403（不是版本查询 API 限流）；请更换代理节点、使用可信加速源或导入已有包"
        : `下载失败：HTTP ${res.status}`);
    }
    let received = 0;
    let total = release.sizeBytes || Number(res.headers.get("content-length")) || 0;
    if (res.status === 206) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
      if (!offset || !range || Number(range[1]) !== offset || Number(range[2]) + 1 !== Number(range[3]) || (release.sizeBytes > 0 && Number(range[3]) !== release.sizeBytes)) {
        await res.body.cancel();
        throw new Error("下载续传响应无效，请重新下载");
      }
      received = offset;
      total = Number(range[3]);
    }
    if (checkpoint) {
      const etag = res.headers.get("etag");
      checkpoint.validator = etag && !etag.startsWith("W/") ? etag : res.headers.get("last-modified") ?? undefined;
      checkpoint.totalBytes = total;
    }
    let lastPct = -1;
    const progress = () => {
      const pct = total > 0 ? Math.min(99, Math.floor(received / total * 100)) : 0;
      if (pct !== lastPct) {
        lastPct = pct;
        onProgress(pct, received, total);
      }
    };
    progress();
    const source = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    source.on("data", (chunk: Buffer) => {
      received += chunk.length;
      resetTimeout();
      progress();
    });
    await pipeline(source, createWriteStream(tmp, { flags: received > 0 ? "a" : "w" }), { signal: requestSignal });
    requestSignal.throwIfAborted();
    clearTimeout(timer!);
    if (total > 0 && received !== total) throw new Error(`下载不完整：${received}/${total} 字节`);
    if (release.sha256 && await packageChecksum(tmp, signal) !== release.sha256) throw new Error("分发包 SHA-256 与下载来源提供的校验值不一致，已拒绝使用；请检查链接和下载源后重试");
    signal?.throwIfAborted();
    await rename(tmp, dest);
    await savePackageSource(dest, release.sourceLabel, release.sourceKey ?? "official");
    onProgress(100, received, total);
    return dest;
  } catch (error) {
    if (!checkpoint || !signal?.aborted) await rm(tmp, { force: true });
    if (stalled.signal.aborted) throw stalled.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer!);
  }
}

export class PackageDownload {
  #state: DownloadState = { status: "running", pct: 0, message: "准备下载分发包…" };
  #controller: AbortController | null = null;
  #paused = false;
  #cancelled = false;
  #settled = false;
  #wake: (() => void) | null = null;
  #network: string | undefined;
  #source = "GitHub 官方";

  constructor(private readonly onState: (state: DownloadState) => void, private readonly sourceTemplate = "", private readonly selection: RunnerPackageSelection = {}, private readonly packageUrl = "") {}

  #publish(status: DownloadState["status"], message: string, pct = this.#state.pct, packagePath?: string): void {
    this.#state = { status, message, pct, network: this.#network, source: this.#source, packagePath };
    this.onState(this.#state);
  }

  pause(): void {
    if (this.#settled || this.#cancelled || this.#paused) return;
    this.#paused = true;
    this.#controller?.abort();
    this.#publish("paused", "已暂停；继续时优先断点续传，服务器不支持时重新下载");
  }

  resume(): void {
    if (this.#settled || this.#cancelled || !this.#paused) return;
    this.#paused = false;
    this.#publish("running", "正在继续下载…");
    this.#wake?.();
  }

  cancel(): void {
    if (this.#settled || this.#cancelled) return;
    this.#cancelled = true;
    this.#controller?.abort();
    this.#publish("cancelling", "正在取消并清理未完成的下载…");
    this.#wake?.();
  }

  async run(): Promise<string | null> {
    let release: ReleaseInfo | undefined;
    let transport: PackageTransport | undefined;
    const checkpoint: DownloadCheckpoint = {};
    this.onState(this.#state);
    try {
      let selection = resolvePackageSelection(this.selection, recommendedRunnerTarget(PLATFORM, ARCH));
      const direct = this.packageUrl.trim() ? parseRunnerPackageUrl(this.packageUrl) : undefined;
      if (direct && this.sourceTemplate.trim()) throw new Error("请在直接链接和加速地址模板中选择一种下载方式");
      if (direct && direct.target !== selection.target) throw new Error(`链接中的平台是 ${direct.target}，请将下载平台切换为 ${direct.target}`);
      if (direct && selection.version !== "latest" && selection.version !== direct.version) throw new Error(`链接中的版本是 ${direct.version}，与所选版本 ${selection.version} 不一致`);
      if (direct) selection = { ...selection, version: direct.version };
      const problem = direct ? null : downloadTemplateError(this.sourceTemplate);
      if (problem) throw new Error(problem);
      while (!this.#cancelled) {
        if (this.#paused) await new Promise<void>((resolve) => { this.#wake = resolve; });
        this.#wake = null;
        if (this.#cancelled) break;
        const controller = new AbortController();
        this.#controller = controller;
        try {
          if (!transport) {
            transport = await createPackageTransport(controller.signal);
            this.#network = transport.description;
          }
          this.#publish("running", release ? "正在继续下载…" : `查询${selection.version === "latest" ? "最新版本" : `版本 ${selection.version}`} · ${selection.target}…`);
          if (!release) {
            if (direct?.githubRelease) {
              try {
                release = await fetchGitHubReleaseAsset(direct.githubRelease, selection.target, direct.version, controller.signal, transport.fetch);
                if (release.assetName !== direct.assetName) throw new Error(`链接中的文件 ${direct.assetName} 与 GitHub Release 资产不一致`);
                if (new URL(release.url).pathname !== new URL(direct.url).pathname) throw new Error("链接路径与 GitHub Release 中登记的资产不一致");
              } catch {
                controller.signal.throwIfAborted();
                release = {
                  tag: direct.githubRelease.tag,
                  version: direct.version,
                  assetName: direct.assetName,
                  url: direct.url,
                  sizeBytes: 0,
                  metadataSource: "GitHub Release 信息不可用，按提供的链接直接下载",
                };
              }
            } else if (direct) {
              release = { tag: `v${direct.version}`, version: direct.version, assetName: direct.assetName, url: direct.url, sizeBytes: 0, metadataSource: "自定义 Runner 包链接" };
            } else {
              release = await fetchReleaseInfo(selection, controller.signal, transport.fetch);
            }
          }
          controller.signal.throwIfAborted();
          const mirror = Boolean(this.sourceTemplate.trim());
          const directLink = Boolean(direct);
          if (mirror && !release.sha256) throw new Error("无法获取 GitHub 官方 SHA-256，不能安全使用加速源；请选择官方下载或导入已有包");
          const assetUrl = direct?.url ?? packageDownloadUrl(release, this.sourceTemplate);
          let sourceKind = "official";
          let sourceIdentity = "actions/runner";
          let sourceLabel = "GitHub 官方";
          if (direct?.githubRelease) {
            sourceIdentity = `${direct.githubRelease.owner}/${direct.githubRelease.repo}`.toLowerCase();
            if (sourceIdentity !== "actions/runner") {
              sourceKind = "github-release";
              sourceLabel = `GitHub Release · ${sourceIdentity}`;
            }
          } else if (direct) {
            sourceKind = "direct-link";
            const directUrl = new URL(assetUrl);
            const directory = directUrl.pathname.split("/").slice(0, -1).join("/");
            sourceIdentity = `${directUrl.origin}${directory}`;
            sourceLabel = `HTTPS 直链 · ${directUrl.hostname}${directory === "/" ? "" : directory}`.slice(0, 160);
          } else if (mirror) {
            sourceKind = "mirror";
            sourceIdentity = this.sourceTemplate.trim();
            sourceLabel = `自定义加速源 · ${this.sourceTemplate.trim()}`.slice(0, 160);
          }
          release = { ...release, sourceKey: packageSourceKey(sourceKind, sourceIdentity), sourceLabel };
          const checksumLabel = release.sha256 ? "SHA-256 校验" : "来源未提供 SHA-256";
          this.#source = `${sourceLabel} · ${checksumLabel}`;
          const description = `${release.metadataSource ? `${release.metadataSource}；` : ""}${release.sha256 ? "下载并校验" : "下载"} ${release.assetName}`;
          this.#publish("running", description);
          const dest = await downloadPackage({ ...release, url: assetUrl }, (pct) => {
            if (!this.#paused && !this.#cancelled) this.#publish("running", description, pct);
          }, controller.signal, checkpoint, mirror || directLink ? checkedMirrorRequest(transport.fetch) : transport.fetch);
          this.#settled = true;
          this.#publish("ok", `已下载 ${dest}`, 100, dest);
          return dest;
        } catch (error) {
          if (controller.signal.aborted) continue;
          throw error;
        }
      }
      return null;
    } catch (error) {
      this.#publish("error", error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      this.#settled = true;
      this.#controller = null;
      try { await transport?.close(); }
      catch { this.#publish("error", "下载连接清理失败，请退出应用后重试"); }
      if (release) {
        const partDirs = new Set([packagesDir(), ...(checkpoint.directory ? [checkpoint.directory] : [])]);
        for (const partDir of partDirs) {
          try { await rm(join(partDir, `${release.assetName}.part`), { force: true }); }
          catch { this.#publish("error", "无法清理未完成的下载文件，请检查缓存目录权限"); }
        }
        if (checkpoint.directory && checkpoint.directory !== packagesDir()) await rmdir(checkpoint.directory).catch(() => {});
      }
      if (this.#cancelled && this.#state.status !== "error" && this.#state.status !== "ok") this.#publish("cancelled", "已取消，未完成的下载已清理");
    }
  }
}
