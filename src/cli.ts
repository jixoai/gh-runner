import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import QRCode from "qrcode";
import { Fleet } from "./fleet.ts";
import { githubClientId } from "./github-auth.ts";
import { isOrganizationUrl, parseRunnerTarget } from "./github-target.ts";
import { groupAccess, groupSettingsUrl, validateGroupChoice } from "./runner-groups.ts";
import type { GroupChoice, GroupSelection, RegistrationGroup } from "./types.ts";
import { ARCH, defaultLabels, PLATFORM } from "./platform.ts";
import { recommendedRunnerTarget } from "./runner-package.ts";
import type { RunnerPackageTarget } from "./runner-package.ts";
import { parseRunnerPackageUrl } from "./download-source.ts";

const NAME_RE = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;
const PLATFORM_NAMES: Record<string, string> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
};

export function formatHostPlatform(platform: string = PLATFORM, arch: string = ARCH): string {
  return `${PLATFORM_NAMES[platform] ?? platform} · ${arch.toUpperCase()}`;
}

export async function formatDeviceAuthorization(uri: string, userCode: string): Promise<string> {
  const qr = await QRCode.toString(uri, { type: "terminal", small: true });
  return [
    "┌─ GitHub 设备授权 ───────────────────────────────",
    qr,
    `│ 扫码后输入验证码：${userCode}`,
    `│ 或手动打开：${uri}`,
    "│ 等待 GitHub 确认…",
    "└────────────────────────────────────────────────",
  ].join("\n");
}

function help(): void {
  console.log(`GH Runner CLI

Usage:
  gh-runner [cli] [command]

Commands:
  (no command)                 Interactive setup/menu
  register                     Register one or more runners interactively
  packages [--json]            List cached Runner packages and sources
  packages delete-source <id> [--yes] Delete all packages from one source
  group <name|id>              Move an organization runner to an existing or new group
  list [--json]                List runner/package versions and package source
  start <name|id>              Start a runner
  stop <name|id>               Stop a runner
  remove <name|id>             Unregister a runner from GitHub
  autostart enable <name|id>   Auto-start runner when GH Runner launches
  autostart disable <name|id>  Disable auto-start when GH Runner launches

Registration supports GitHub device authorization (phone/browser) or a short-lived
runner registration token entered interactively. Do not pass tokens as arguments.`);
}

async function ask(prompt: string, fallback?: string, signal?: AbortSignal): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const suffix = fallback ? ` [${fallback}]` : "";
    const answer = (await rl.question(`${prompt}${suffix}: `, { signal })).trim();
    return answer || fallback || "";
  } finally {
    rl.close();
  }
}

async function promptGroup(selection: GroupSelection, signal: AbortSignal): Promise<GroupChoice | null> {
  const { groups, organization } = selection;
  const question = (text: string, fallback?: string) => ask(text, fallback, signal);
  console.log(`\n${organization} 的 Runner 分组：${groupSettingsUrl(organization)}`);
  groups.forEach((group, i) => console.log(`${i + 1}) ${group.name}${group.isDefault ? "（默认）" : ""} · ${groupAccess(group)}`));
  while (true) {
    const answer = await question("选择分组序号，输入 new 新建，留空取消");
    if (!answer) return null;
    const selected = groups[Number(answer) - 1];
    if (selected) {
      if (selected.allowsPublic && (await question("该组允许公开仓库，外部 PR 可能执行不可信代码。输入 yes 确认加入", "no")) !== "yes") continue;
      return { id: selected.id };
    }
    if (answer !== "new") continue;
    const name = await question("新分组名称");
    const scope = await question("仓库范围：1) 仅私有  2) 指定仓库  3) 所有仓库", "1");
    if (!["1", "2", "3"].includes(scope)) continue;
    const visibility = scope === "2" ? "selected" : scope === "3" ? "all" : "private";
    const repositories = visibility === "selected" ? (await question("仓库名（不含组织前缀，逗号分隔）")).split(/[,，\s]+/).filter(Boolean) : undefined;
    const allowsPublic = visibility !== "private" && (await question("允许公开仓库使用该组？外部 PR 可能执行不可信代码。输入 yes 允许", "no")) === "yes";
    const choice: GroupChoice = { name, visibility, repositories, allowsPublic };
    try { validateGroupChoice(groups, choice); return choice; }
    catch (error) { console.error((error as Error).message); }
  }
}

function watchGroupSelection(fleet: Fleet): () => void {
  const controller = new AbortController();
  let lastId = "";
  const unsubscribe = fleet.onSnapshot(({ authorization }) => {
    const selection = authorization?.selection;
    if (!selection || selection.selectionId === lastId) return;
    lastId = selection.selectionId;
    void promptGroup(selection, controller.signal).then((choice) => {
      if (choice) fleet.selectGroup(selection.selectionId, choice);
      else fleet.cancelAuthorization();
    }).catch(() => { if (!controller.signal.aborted) fleet.cancelAuthorization(); });
  });
  return () => { unsubscribe(); controller.abort(); };
}

async function askSecret(prompt: string): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("安全输入 Token 需要交互式 TTY；请改用 GitHub 设备授权");
  }
  stdout.write(`${prompt}: `);
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  try {
    for await (const chunk of stdin) {
      const text = String(chunk);
      for (const char of text) {
        if (char === "\u0003") throw new Error("已取消");
        if (char === "\r" || char === "\n") {
          stdout.write("\n");
          return value;
        }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    }
    return value;
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
  }
}

function printSnapshot(snapshot: ReturnType<Fleet["snapshot"]>, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(snapshot.instances.map((item) => ({
      id: item.id,
      name: item.name,
      runnerVersion: item.runnerVersion ?? null,
      packageVersion: item.packageVersion ?? null,
      packageSource: item.packageSource ?? "来源未知",
      dir: item.dir,
      target: item.orgUrl,
      group: isOrganizationUrl(item.orgUrl) ? item.runnerGroup ?? null : null,
      status: item.processState,
      connectionState: item.connectionState,
      configured: item.configured,
      autoStart: item.autoStart,
      pid: item.pid,
      job: item.currentJob?.job ?? null,
      lastResult: item.lastResult,
      error: item.lastError,
    })), null, 2));
    return;
  }
  if (!snapshot.instances.length) {
    console.log("没有发现 runner。运行 `gh-runner register` 开始配置。 ");
    return;
  }
  console.log("NAME\tRUNNER VERSION\tPACKAGE VERSION\tSOURCE\tSTATUS\tAUTO-START\tID\tDIRECTORY\tGROUP");
  for (const item of snapshot.instances) {
    const group = isOrganizationUrl(item.orgUrl) ? item.runnerGroup : null;
    console.log(`${item.name}\t${item.runnerVersion ?? "unknown"}\t${item.packageVersion ?? "unknown"}\t${item.packageSource ?? "unknown"}\t${item.processState}${item.currentJob ? ` (${item.currentJob.job})` : ""}\t${item.autoStart ? "yes" : "no"}\t${item.id}\t${item.dir}\t${group || "-"}`);
  }
}

function findRunner(fleet: Fleet, selector: string) {
  const matches = fleet.snapshot().instances.filter((item) => item.id === selector || item.name === selector || item.dir === selector);
  if (matches.length !== 1) throw new Error(matches.length ? `名称不唯一，请使用 ID：${selector}` : `找不到 runner：${selector}`);
  return matches[0]!;
}

function printPackages(fleet: Fleet, json: boolean): void {
  const packages = fleet.snapshot().packages;
  if (json) {
    console.log(JSON.stringify(packages.map((pkg) => ({
      name: pkg.name,
      version: /-(\d+\.\d+\.\d+)\.(?:tar\.gz|zip)$/.exec(pkg.name)?.[1] ?? null,
      source: pkg.source ?? "来源未知",
      sourceId: pkg.sourceId ?? null,
      compatible: pkg.compatible,
      path: pkg.path,
    })), null, 2));
    return;
  }
  if (!packages.length) { console.log("没有缓存的 Runner 安装包。"); return; }
  console.log("VERSION\tSOURCE\tSOURCE ID\tCOMPATIBLE\tPACKAGE");
  for (const pkg of packages) {
    const version = /-(\d+\.\d+\.\d+)\.(?:tar\.gz|zip)$/.exec(pkg.name)?.[1] ?? "unknown";
    console.log(`${version}\t${pkg.source ?? "来源未知"}\t${pkg.sourceId ?? "unknown"}\t${pkg.compatible ? "yes" : "no"}\t${pkg.name}`);
  }
}

async function downloadPackageForCli(fleet: Fleet, packageUrl: string, target: RunnerPackageTarget): Promise<string> {
  console.log(`\n[1/3] 下载 Runner 安装包（${target}）`);
  const done = fleet.downloadLatest("", { target, version: "latest" }, packageUrl);
  let lastProgress = "";
  let lastNonTtyProgress = "";
  const stop = fleet.onSnapshot((snapshot) => {
    const state = snapshot.download;
    if (!state) return;
    const line = `${state.message}${state.status === "running" ? ` · ${state.pct}%` : ""}`;
    if (stdout.isTTY) {
      if (line !== lastProgress) stdout.write(`\r\x1b[2K${line}`);
      lastProgress = line;
    } else {
      const bucket = Math.floor(state.pct / 10) * 10;
      const key = `${state.status}:${state.message}:${bucket}`;
      if (key !== lastNonTtyProgress) {
        console.log(`  ${line}`);
        lastNonTtyProgress = key;
      }
    }
  });
  try { await done; }
  finally {
    stop();
    if (stdout.isTTY && lastProgress) stdout.write("\r\x1b[2K");
  }
  const state = fleet.snapshot().download;
  if (state?.status !== "ok" || !state.packagePath) throw new Error(state?.message || "Runner 包下载失败");
  return state.packagePath;
}

function describePackage(pkg: { name: string; source?: string }): string {
  const version = /-(\d+\.\d+\.\d+)\.(?:tar\.gz|zip)$/.exec(pkg.name)?.[1] ?? "未知版本";
  return `v${version} · ${pkg.source ?? "来源未知"} · ${pkg.name}`;
}

async function registerInteractive(fleet: Fleet): Promise<void> {
  const targetUrl = await ask("GitHub 组织或仓库名称/地址（例如 jixoai 或 jixoai/gh-runner）");
  const target = parseRunnerTarget(targetUrl);
  const countRaw = await ask("要配置几个 runner（1–10）", "1");
  const count = Number(countRaw);
  if (!Number.isInteger(count) || count < 1 || count > 10) throw new Error("runner 数量必须为 1–10");
  const defaultRoot = join(homedir(), "actions-runners");
  const root = resolve(await ask("runner 根目录", defaultRoot));
  const base = await ask("runner 名称前缀", hostname().replace(/[^a-zA-Z0-9_-]/g, "-") || "runner");
  const runners = [];
  for (let index = 0; index < count; index++) {
    const suggested = count === 1 ? base : `${base}-${String(index + 1).padStart(2, "0")}`;
    const name = await ask(`第 ${index + 1} 个 runner 名称`, suggested);
    if (!NAME_RE.test(name)) throw new Error(`runner 名称不合法：${name}`);
    const dir = resolve(await ask(`${name} 安装目录`, join(root, name)));
    const workFolder = resolve(await ask(`${name} Work 目录`, join(root, `${name}-work`)));
    const labels = await ask(`${name} labels`, defaultLabels());
    runners.push({ name, dir, workFolder, labels });
  }

  const compatiblePackages = fleet.snapshot().packages.filter((pkg) => pkg.compatible);
  let packagePath = "";
  if (compatiblePackages.length > 0) {
    console.log("\n本机已有 Runner 安装包");
    compatiblePackages.forEach((pkg, index) => console.log(`  ${index + 1}) ${describePackage(pkg)}`));
    const answer = await ask("选择包编号，或输入 d 下载新包", compatiblePackages.length === 1 ? "1" : undefined);
    if (/^\d+$/.test(answer) && compatiblePackages[Number(answer) - 1]) packagePath = compatiblePackages[Number(answer) - 1]!.path;
    else if (answer.toLowerCase() !== "d") throw new Error("请选择列表中的编号，或输入 d 下载新包");
  }
  if (!packagePath) {
    const source = await ask("下载来源：1) GitHub 官方最新版  2) 输入 Runner 包链接", "1");
    let packageUrl = "";
    let target = recommendedRunnerTarget(PLATFORM, ARCH);
    if (source === "2") {
      packageUrl = (await ask("Runner 包 HTTPS 链接")).trim();
      const direct = parseRunnerPackageUrl(packageUrl);
      if (target && direct.target !== target) throw new Error(`链接对应 ${direct.target}，与本机 ${target} 不匹配`);
      target = direct.target;
    } else if (source !== "1") throw new Error("请选择 1 或 2");
    if (!target) throw new Error("当前系统没有受支持的 Runner 平台，请提供受支持平台的包链接");
    packagePath = await downloadPackageForCli(fleet, packageUrl, target);
  }
  const selectedPackage = fleet.snapshot().packages.find((pkg) => pkg.path === packagePath);
  console.log(`  ✓ 安装包已选：${selectedPackage ? describePackage(selectedPackage) : packagePath.split(/[\\/]/).pop()}`);

  const method = (await ask("授权方式：1) 手机/浏览器 GitHub 授权  2) 输入 runner 注册 Token", "1")) === "2" ? "token" : "github";
  let group: RegistrationGroup | undefined;
  if (method === "token") console.log("\n[2/3] 输入短期 Runner registration token");
  const token = method === "token" ? await askSecret("输入短期 runner registration token（非 PAT）") : "";
  if (target.kind === "organization" && method === "token") {
    const name = await ask("已有 Runner 分组名（注册 Token 无法列出分组，留空使用默认组）");
    if (name) group = { mode: "named", name };
  }
  const input = {
    method,
    group,
    clientId: githubClientId(),
    token,
    targetUrl,
    packagePath,
    runners,
  } as const;
  if (method === "token") console.log("\n[3/3] 正在配置 Runner");
  let previousCode = "";
  let previousAuthorizationStatus = "";
  const previousItemLines = new Map<string, string>();
  let authorizationPanelPending = false;
  const stopProgress = fleet.onSnapshot((snapshot) => {
    const auth = snapshot.authorization;
    if (auth?.userCode && auth.userCode !== previousCode && !authorizationPanelPending) {
      previousCode = auth.userCode;
      authorizationPanelPending = true;
      void formatDeviceAuthorization(auth.verificationUri ?? "https://github.com/login/device", auth.userCode)
        .then((panel) => console.log(`\n[2/3] GitHub 授权\n${panel}`))
        .catch(() => console.log(`\n[2/3] GitHub 授权：打开 ${auth.verificationUri} 并输入验证码 ${auth.userCode}`))
        .finally(() => { authorizationPanelPending = false; });
    }
    if (auth?.status && auth.status !== previousAuthorizationStatus) {
      previousAuthorizationStatus = auth.status;
      if (auth.status === "requesting") console.log("\n[2/3] 正在申请 GitHub 设备授权…");
      if (auth.status === "exchanging") console.log(`  ✓ 已确认，${auth.message}`);
      if (auth.status === "registering") console.log("\n[3/3] 正在配置 Runner");
    }
    for (const item of snapshot.registrationBatch?.items ?? []) {
      if (item.status === "pending") continue;
      const line = `${item.name}: ${item.status} — ${item.message}`;
      if (line !== previousItemLines.get(item.name)) {
        const icon = item.status === "ok" ? "✓" : item.status === "error" ? "✗" : "·";
        console.log(`  ${icon} ${line}`);
        previousItemLines.set(item.name, line);
      }
    }
  });
  const stopGroups = watchGroupSelection(fleet);
  try {
    await fleet.registerBatch({ ...input, runners: [...runners] });
  } finally {
    stopGroups();
    stopProgress();
  }
  const task = fleet.snapshot().task;
  if (task.status === "error" && fleet.snapshot().authorization?.status !== "cleared") throw new Error(task.message ?? "注册失败");
  const result = fleet.snapshot().registrationBatch;
  if (result?.items.some((item) => item.status === "error")) process.exitCode = 1;
  const registered = result?.items.filter((item) => item.status === "ok") ?? [];
  if (registered.length > 0 && (await ask("GH Runner 启动时自动启动这些 runner？", "no")).toLowerCase() === "yes") {
    for (const item of registered) {
      try {
        await configureAutostart(fleet, item.dir, true);
      } catch (error) {
        console.error(`${item.name} 自启动配置失败：${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    }
  }
}

async function configureAutostart(fleet: Fleet, selector: string, enable: boolean): Promise<void> {
  const runner = findRunner(fleet, selector);
  if (!runner.configured) throw new Error("Runner 尚未注册，无法配置自启动");
  await fleet.setAutoStart(runner.id, enable);
  console.log(enable
    ? `已启用 ${runner.name}：下次启动 GH Runner 时自动启动此 Runner。`
    : `已停用 ${runner.name} 的自动启动。`);
}

async function runAction(fleet: Fleet, id: string, action: "start" | "stop"): Promise<void> {
  await (action === "start" ? fleet.start(id) : fleet.stop(id));
  const runner = fleet.view(id);
  if (runner?.lastError && (action === "start" && runner.processState === "stopped" || action === "stop" && runner.processState !== "stopped")) {
    throw new Error(runner.lastError);
  }
}

async function removeRunner(fleet: Fleet, selector: string): Promise<void> {
  const runner = findRunner(fleet, selector);
  if (runner.currentJob) throw new Error("Runner 正在执行作业，请等作业结束后再注销");
  if (runner.autoStart) await configureAutostart(fleet, selector, false);
  if (runner.processState === "running" || runner.processState === "starting") {
    const answer = await ask(`Runner 当前正在运行。先停止再注销？输入 yes 确认`);
    if (answer.toLowerCase() !== "yes") return;
    await fleet.stop(runner.id);
  }
  const method = (await ask("注销授权方式：1) GitHub 手机/浏览器授权  2) 输入 remove token", "1")) === "2" ? "token" : "github";
  console.log(method === "token" ? "\n[2/3] 输入短期 Runner remove token" : "\n[2/3] 请求 GitHub 注销授权");
  const token = method === "token" ? await askSecret("输入短期 runner remove token（非 PAT）") : "";
  const deleteFiles = (await ask("注销后同时删除本地 runner 和 Work 文件？（不可恢复）输入 yes 确认", "no")).toLowerCase() === "yes";
  if (method === "token") console.log("\n[3/3] 正在注销 Runner");
  let previousCode = "";
  let previousMessage = "";
  let unregisterStarted = method === "token";
  const stopProgress = fleet.onSnapshot((snapshot) => {
    const auth = snapshot.authorization;
    if (auth?.status === "registering" && !unregisterStarted) {
      unregisterStarted = true;
      console.log("\n[3/3] 正在注销 Runner");
    }
    if (auth?.userCode && auth.userCode !== previousCode) {
      previousCode = auth.userCode;
      void formatDeviceAuthorization(auth.verificationUri ?? "https://github.com/login/device", auth.userCode)
        .then((panel) => console.log(`\n${panel}`))
        .catch(() => console.log(`\n打开 ${auth.verificationUri} 并输入验证码 ${auth.userCode}`));
    }
    const state = snapshot.runnerOperation;
    if (state?.id === runner.id && state.message !== previousMessage) {
      console.log(`  · ${state.message}`);
      previousMessage = state.message;
    }
  });
  try {
    await fleet.operateRunner({ requestId: `cli-${Date.now()}`, id: runner.id, action: "unregister", method, token, deleteLocalFiles: deleteFiles });
  } finally {
    stopProgress();
  }
  const state = fleet.snapshot().runnerOperation;
  if (state?.status === "error") throw new Error(state.message);
  console.log(`Runner ${runner.name} 已从 GitHub 注销${deleteFiles ? "并删除本地文件" : "；本地文件已保留"}`);
}

async function moveRunner(fleet: Fleet, selector: string): Promise<void> {
  const runner = findRunner(fleet, selector);
  if (!runner.configured || !isOrganizationUrl(runner.orgUrl)) throw new Error("只有已注册的组织级 runner 支持切换分组");
  console.log(`切换分组：${runner.name} · ${runner.orgUrl} · 本地记录：${runner.runnerGroup || "未知"}`);
  let previousCode = "";
  const stopGroups = watchGroupSelection(fleet);
  const stop = fleet.onSnapshot(({ authorization: auth }) => {
    if (!auth?.userCode || auth.userCode === previousCode) return;
    previousCode = auth.userCode;
    void formatDeviceAuthorization(auth.verificationUri!, auth.userCode).then(console.log)
      .catch(() => console.log(`打开 ${auth.verificationUri} 并输入验证码 ${auth.userCode}`));
  });
  try {
    await fleet.operateRunner({ requestId: `cli-${Date.now()}`, id: runner.id, action: "move-group", method: "github", token: "" });
    const state = fleet.snapshot().runnerOperation;
    if (state?.status !== "ok") throw new Error(state?.message ?? "切换失败");
    console.log(state.message);
  } finally { stop(); stopGroups(); }
}

async function interactiveMenu(fleet: Fleet): Promise<void> {
  while (true) {
    console.log("\n1) 列出 runners  2) 注册 runners  3) 启动  4) 停止  5) 注销/删除  6) 配置自启动  7) 切换分组  0) 退出");
    const choice = await ask("请选择", "1");
    if (choice === "0") return;
    if (choice === "1") printSnapshot(fleet.snapshot(), false);
    else if (choice === "2") await registerInteractive(fleet);
    else if (["3", "4", "5", "6", "7"].includes(choice)) {
      printSnapshot(fleet.snapshot(), false);
      const selector = await ask("输入 runner 名称或 ID");
      if (choice === "3") await runAction(fleet, findRunner(fleet, selector).id, "start");
      if (choice === "4") await runAction(fleet, findRunner(fleet, selector).id, "stop");
      if (choice === "5") await removeRunner(fleet, selector);
      if (choice === "7") await moveRunner(fleet, selector);
      if (choice === "6") {
        const action = (await ask("自启动操作：enable / disable", "enable")).toLowerCase();
        await configureAutostart(fleet, selector, action === "enable");
      }
    } else console.log("无法识别的选项");
  }
}

export async function runCli(args: string[] = process.argv.slice(2)): Promise<void> {
  const [command = "", ...rest] = args;
  if (command === "help" || command === "--help" || command === "-h") return help();
  const fleet = new Fleet();
  await fleet.boot({ autoStart: false });
  try {
    if (!command) return await interactiveMenu(fleet);
    if (command === "register") return await registerInteractive(fleet);
    if (command === "packages") {
      if (rest[0] !== "delete-source") return printPackages(fleet, rest.includes("--json"));
      const sourceId = rest[1];
      if (!sourceId) throw new Error("用法：gh-runner packages delete-source <sourceId>");
      const sourcePackages = fleet.snapshot().packages.filter((pkg) => pkg.sourceId === sourceId);
      if (!sourcePackages.length) throw new Error(`找不到安装包来源：${sourceId}`);
      const source = sourcePackages[0]!.source ?? "来源未知";
      console.log(`将移除 ${sourcePackages.length} 个包记录：${source} · ${sourceId}`);
      console.log(sourceId === "local-import" ? "本地文件会保留，仅从 Runner 包清单中移除。" : "这些缓存安装包文件会被删除，已解包的 Runner 实例不会受影响。");
      if (!rest.includes("--yes") && (await ask("输入 yes 确认删除，其他输入取消", "no")).toLowerCase() !== "yes") return console.log("已取消。");
      const result = await fleet.deletePackageSource(sourceId);
      console.log(result.imports
        ? `已从清单移除 ${result.imports} 个本地导入包记录，原文件未删除。`
        : `已删除 ${result.packages} 个 Runner 安装包。`);
      return;
    }
    if (command === "group") {
      if (!rest[0]) throw new Error("用法：gh-runner group <name|id>");
      return await moveRunner(fleet, rest[0]);
    }
    if (command === "list" || command === "ls") return printSnapshot(fleet.snapshot(), rest.includes("--json"));
    if (command === "start" || command === "stop") {
      if (!rest[0]) throw new Error(`用法：gh-runner ${command} <name|id>`);
      const runner = findRunner(fleet, rest[0]);
      await runAction(fleet, runner.id, command);
      console.log(`${runner.name}: ${command} 请求已提交`);
      return;
    }
    if (command === "remove" || command === "unregister") {
      if (!rest[0]) throw new Error("用法：gh-runner remove <name|id>");
      return await removeRunner(fleet, rest[0]);
    }
    if (command === "autostart") {
      const [action, selector] = rest;
      if ((action !== "enable" && action !== "disable") || !selector) throw new Error("用法：gh-runner autostart <enable|disable> <name|id>");
      return await configureAutostart(fleet, selector, action === "enable");
    }
    help();
    throw new Error(`未知命令：${command}`);
  } finally {
    await fleet.destroy();
  }
}
