import { setTimeout as delay } from "node:timers/promises";
import { parseRunnerTarget } from "./github-target.ts";
import { applyRunnerGroup, type GroupAction } from "./github-groups.ts";
import { createPackageTransport } from "./package-network.ts";

declare const __GITHUB_APP_CLIENT_ID__: string;

export function githubClientId(): string {
  return process.env.GH_RUNNER_GITHUB_CLIENT_ID?.trim() ||
    (typeof __GITHUB_APP_CLIENT_ID__ === "string" ? __GITHUB_APP_CLIENT_ID__.trim() : "") ||
    "Iv23liwxZ2AQwKPeyeYF";
}

export interface DeviceCode {
  userCode: string;
  verificationUri: string;
  expiresAt: number;
}

interface AuthorizationOptions {
  clientId: string;
  targetUrl: string;
  signal: AbortSignal;
  onCode: (code: DeviceCode) => void;
  onAuthorized: () => void;
  count: number;
  purpose?: "register" | "remove";
  group?: GroupAction;
}

type Json = Record<string, unknown>;
const invalidResponse = "GitHub 返回了无法识别的响应，请稍后重试";

async function readJson(response: Response): Promise<Json> {
  try {
    const data: unknown = await response.json();
    if (typeof data === "object" && data !== null && !Array.isArray(data)) return data as Json;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new Error(invalidResponse);
}

export async function authorizeRunners(
  options: AuthorizationOptions,
  request?: typeof fetch,
): Promise<string[]> {
  const target = parseRunnerTarget(options.targetUrl);
  if (options.group && (target.kind !== "organization" || options.purpose === "remove")) throw new Error("只有组织级 runner 支持分组");
  if (!Number.isInteger(options.count) || options.count < 1 || options.count > 10) throw new Error("每批可创建 1–10 个 runner");
  if (!options.clientId.trim()) throw new Error("尚未配置 GitHub App Client ID，请联系应用维护者或使用手动 Token");
  let transport: Awaited<ReturnType<typeof createPackageTransport>> | undefined;
  try {
    options.signal.throwIfAborted();
    if (!request) transport = await createPackageTransport(options.signal);
    return await authorizeWithRequest(options, request ?? transport!.fetch, transport?.description ?? "自定义网络连接");
  } catch (error) {
    if (options.signal.aborted) throw new Error("授权已取消，本机临时凭据已清理");
    throw error;
  } finally {
    await transport?.close().catch(() => {});
  }
}

async function authorizeWithRequest(
  options: AuthorizationOptions,
  request: typeof fetch,
  network: string,
): Promise<string[]> {
  const { clientId, signal, onCode, onAuthorized } = options;
  const target = parseRunnerTarget(options.targetUrl);
  const removing = options.purpose === "remove";
  const requestJson = async (url: string, init: RequestInit, stage: string, activeSignal = signal) => {
    const timeout = AbortSignal.timeout(30_000);
    try {
      const response = await request(url, {
        ...init,
        signal: AbortSignal.any([activeSignal, timeout]),
        redirect: "error",
      });
      const data = response.status === 204 ? {} : await readJson(response);
      return { response, data };
    } catch (error) {
      if (signal.aborted) throw new Error("授权已取消，本机临时凭据已清理");
      if (activeSignal.aborted) throw new Error("验证码已过期，请重新发起授权");
      if (timeout.aborted || (error instanceof Error && error.name === "TimeoutError")) {
        throw new Error(`${stage}超时，请检查网络和代理后重试。连接方式：${network}`);
      }
      if (error instanceof Error && error.message === invalidResponse) throw error;
      throw new Error(`${stage}失败，请检查网络和代理后重试。连接方式：${network}`);
    }
  };
  const post = (path: string, values: Record<string, string>, stage: string, activeSignal = signal) => requestJson(`https://github.com${path}`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
  }, stage, activeSignal);
  const { response: codeResponse, data: code } = await post("/login/device/code", { client_id: clientId }, "申请 GitHub 设备验证码");
  if (!codeResponse.ok || code.error) {
    throw new Error("无法发起 GitHub 授权，请检查 Client ID，并在 GitHub App 设置中启用 Device Flow");
  }
  if (
    typeof code.device_code !== "string" || !code.device_code ||
    typeof code.user_code !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code.user_code) ||
    code.verification_uri !== "https://github.com/login/device" ||
    typeof code.expires_in !== "number" || code.expires_in <= 0 || code.expires_in > 3600 ||
    typeof code.interval !== "number" || code.interval < 1 || code.interval > 60
  ) {
    throw new Error("GitHub 设备授权响应无效，请重新发起授权");
  }
  const expiresAt = Date.now() + code.expires_in * 1000;
  const pollingSignal = AbortSignal.any([signal, AbortSignal.timeout(code.expires_in * 1000)]);
  onCode({ userCode: code.user_code, verificationUri: code.verification_uri, expiresAt });
  let interval = code.interval;
  let accessToken = "";
  const tokens: string[] = [];
  try {
    while (!accessToken) {
      await delay(interval * 1000, undefined, { signal: pollingSignal });
      const { response, data: result } = await post("/login/oauth/access_token", {
        client_id: clientId,
        device_code: code.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }, "等待 GitHub 授权确认", pollingSignal);
      if (result.error === "authorization_pending") continue;
      if (result.error === "slow_down") {
        interval += 5;
        continue;
      }
      if (result.error === "access_denied") throw new Error("你已拒绝授权；未执行操作，可以重新尝试");
      if (result.error === "expired_token") throw new Error("验证码已过期，请重新发起授权");
      if (!response.ok || result.error || typeof result.access_token !== "string" || !result.access_token) {
        throw new Error("GitHub 授权失败，请检查应用配置后重试");
      }
      accessToken = result.access_token;
      result.access_token = "";
      result.refresh_token = "";
    }
    signal.throwIfAborted();
    onAuthorized();
    if (options.group) {
      await applyRunnerGroup(target.name, options.group, async (path, stage, method = "GET", body) => {
        signal.throwIfAborted();
        const { response, data } = await requestJson(`https://api.github.com${path}`, {
          method,
          headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        }, stage);
        if (!response.ok) {
          const hint = path.startsWith("/repos/") ? "请检查仓库名及 GitHub App 的仓库访问权限"
            : response.status === 422 ? "请检查分组名称、访问范围和仓库设置"
            : "请检查组织套餐、管理权限和 GitHub App 的 Self-hosted runners: write 权限";
          throw new Error(`${stage}失败（HTTP ${response.status}），${hint}`);
        }
        return data;
      });
      if (options.group.move) return [];
    }
    for (let index = 0; index < options.count; index += 1) {
      signal.throwIfAborted();
      const apiPath = removing ? target.apiPath.replace(/registration-token$/, "remove-token") : target.apiPath;
      const { response, data: registration } = await requestJson(`https://api.github.com${apiPath}`, {
        method: "POST",
        headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${accessToken}` },
      }, `申请 runner ${removing ? "注销" : "注册"} Token `);
      if (!response.ok) {
        if (response.status === 403 || response.status === 404) {
          throw new Error(target.kind === "organization"
            ? "无法管理该组织的 runner：请确认你是组织管理员，GitHub App 已安装到该组织并获授 Self-hosted runners: write；如有 SSO，请先完成组织授权"
            : "无法管理该仓库的 runner：请确认你有仓库管理权限，GitHub App 已获授该仓库的 Administration: write；如有 SSO，请先完成组织授权");
        }
        throw new Error(`申请 runner ${removing ? "注销" : "注册"} Token 失败（HTTP ${response.status}），请稍后重试`);
      }
      if (typeof registration.token !== "string" || !registration.token) {
        throw new Error(`GitHub 未返回 runner ${removing ? "注销" : "注册"} Token，请重试`);
      }
      tokens.push(registration.token);
      registration.token = "";
    }
    signal.throwIfAborted();
    return tokens;
  } catch (error) {
    tokens.fill("");
    if (signal.aborted) throw new Error("授权已取消，本机临时凭据已清理");
    if (!accessToken && Date.now() >= expiresAt) throw new Error("验证码已过期，请重新发起授权");
    throw error;
  } finally {
    accessToken = "";
    code.device_code = "";
    code.user_code = "";
  }
}
