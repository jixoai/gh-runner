import type { ReleaseInfo } from "./types.ts";
import { RUNNER_TARGETS, type RunnerPackageTarget } from "./runner-package.ts";

export interface DirectRunnerPackageUrl {
  kind: "asset";
  url: string;
  target: RunnerPackageTarget;
  version: string;
  assetName: string;
  githubRelease?: { owner: string; repo: string; tag: string };
}

/** 验证直接下载链接，并从标准 Runner 资产文件名推导平台和版本。 */
export function parseRunnerPackageUrl(input: string): DirectRunnerPackageUrl {
  if (input.length > 4096) throw new Error("安装包链接过长");
  let url: URL;
  try { url = new URL(input.trim()); }
  catch { throw new Error("请输入有效的 Runner 安装包链接"); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("安装包链接必须使用 HTTPS，且不能包含用户名、密码或片段");
  }
  const assetName = url.pathname.split("/").pop() ?? "";
  const match = /^actions-runner-(osx|win|linux)-(x86|x64|arm64|arm)-(\d+\.\d+\.\d+)\.(tar\.gz|zip)$/.exec(assetName);
  if (!match) throw new Error("链接需以标准 Runner 安装包文件名结尾，例如 actions-runner-linux-arm64-2.339.0.tar.gz");
  const target = `${match[1]}-${match[2]}` as RunnerPackageTarget;
  if (!RUNNER_TARGETS.some((entry) => entry.id === target)) throw new Error(`暂不支持链接中的 Runner 平台：${target}`);
  const version = match[3]!;
  const expectedExtension = target.startsWith("win-") ? "zip" : "tar.gz";
  if (match[4] !== expectedExtension) throw new Error("安装包文件扩展名与 Runner 平台不匹配");
  const path = /^\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\//.exec(url.pathname);
  const githubRelease = url.hostname === "github.com" && path
    ? { owner: path[1]!, repo: path[2]!, tag: decodeURIComponent(path[3]!) }
    : undefined;
  return { kind: "asset", url: url.href, target, version, assetName, githubRelease };
}

export function directRunnerPackageUrlError(input: string): string | null {
  try { parseRunnerPackageUrl(input); return null; }
  catch (error) { return error instanceof Error ? error.message : "Runner 安装包链接无效"; }
}

export function packageDownloadUrl(release: ReleaseInfo, template = ""): string {
  const source = template.trim();
  if (!source) return release.url;
  if (source.length > 2048 || !/\{(?:url|asset)\}/.test(source) || /[{}]/.test(source.replace(/\{(?:url|version|asset)\}/g, ""))) {
    throw new Error("加速地址模板必须包含 {url} 或 {asset}；支持 {url}、{version}、{asset}");
  }
  const expanded = source.replace(/\{(url|version|asset)\}/g, (_match, field: string) => ({ url: release.url, version: release.version, asset: release.assetName })[field]!);
  try {
    const url = new URL(expanded);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error();
    return url.href;
  } catch {
    throw new Error("加速源必须使用 HTTPS，且不能包含用户名、密码、查询参数或片段");
  }
}

export function downloadTemplateError(template: string): string | null {
  try {
    packageDownloadUrl({ tag: "v1.2.3", version: "1.2.3", assetName: "actions-runner-osx-arm64-1.2.3.tar.gz", url: "https://github.com/actions/runner/releases/download/v1.2.3/actions-runner-osx-arm64-1.2.3.tar.gz", sizeBytes: 0 }, template);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "加速地址模板无效";
  }
}

/** 代理与直链都限制 HTTPS 跳转，保留 GitHub 生成的签名查询参数。 */
export function checkedMirrorRequest(request: typeof fetch): typeof fetch {
  return async (input, init) => {
    let url = new URL(String(input));
    for (let redirects = 0; redirects <= 8; redirects++) {
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("下载链接跳转到不安全的地址，已停止下载");
      const response = await request(url.href, { ...init, redirect: "manual" });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error("下载服务器返回的重定向缺少目标地址");
      url = new URL(location, url);
    }
    throw new Error("下载链接重定向次数过多，请检查链接");
  };
}
