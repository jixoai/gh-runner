import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fleet } from "../src/fleet.ts";
import { authorizeRunners } from "../src/github-auth.ts";
import { registerRunner, unregisterRunner } from "../src/register.ts";
import { instanceIdOf, findListenerProcesses } from "../src/discover.ts";
import { loadConfig, saveConfig } from "../src/config.ts";
import type { RunnerOperationRequest, ToolConfig } from "../src/types.ts";

const tail = vi.hoisted(() => ({ onLines: null as ((lines: string[]) => void) | null }));

vi.mock("../src/config.ts", async (original) => ({ ...await original<typeof import("../src/config.ts")>(), loadConfig: vi.fn(), saveConfig: vi.fn() }));
vi.mock("../src/github-auth.ts", () => ({ githubClientId: () => "Iv1.test", authorizeRunners: vi.fn() }));
vi.mock("../src/register.ts", () => ({ registerRunner: vi.fn(), unregisterRunner: vi.fn(), validateNewRunner: vi.fn() }));
vi.mock("../src/discover.ts", async (original) => ({ ...await original<typeof import("../src/discover.ts")>(), findListenerProcesses: vi.fn(async () => new Map()) }));
vi.mock("../src/tailer.ts", () => ({ DirTail: class { start(onLines: (lines: string[]) => void) { tail.onLines = onLines; } stop() {} } }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

let fleet: Fleet;
let dir: string;
let config: ToolConfig;
const metadata = { agentId: 42, agentName: "test-runner", gitHubUrl: "https://github.com/alice/project", workFolder: "_work" };
const input = (action: RunnerOperationRequest["action"] = "unregister"): RunnerOperationRequest => ({ requestId: "test-operation", id: instanceIdOf(dir), action, method: "github", token: "" });

beforeEach(async () => {
  vi.clearAllMocks();
  dir = await mkdtemp(join(tmpdir(), "rf-fleet-remove-"));
  await mkdir(join(dir, "_work"));
  await writeFile(join(dir, "_work", "keep.txt"), "WORK");
  await writeFile(join(dir, ".runner"), JSON.stringify(metadata));
  await writeFile(join(dir, "config.sh"), "#!/bin/sh\n");
  config = { searchDirs: [], importedPackages: [], instances: [{ id: instanceIdOf(dir), dir, autoStart: false }] };
  vi.mocked(loadConfig).mockImplementation(async () => structuredClone(config));
  vi.mocked(saveConfig).mockImplementation(async (next) => { config = structuredClone(next); });
  vi.mocked(findListenerProcesses).mockResolvedValue(new Map());
  vi.mocked(authorizeRunners).mockImplementation(async () => ["REMOVE_SECRET"]);
  vi.mocked(unregisterRunner).mockImplementation(async () => { await rm(join(dir, ".runner")); });
  vi.mocked(registerRunner).mockImplementation(async () => {
    await writeFile(join(dir, ".runner"), JSON.stringify({ ...metadata, agentId: 43 }));
    return { ok: true, error: null, runnerDir: dir };
  });
  fleet = new Fleet();
  await fleet.boot({ autoStart: false });
});
afterEach(async () => { await fleet.destroy(); await rm(dir, { recursive: true, force: true }); });

describe("注销及原目录复用", () => {
  it("仓库级 runner 拒绝切换分组", async () => {
    await fleet.operateRunner(input("move-group"));
    expect(fleet.snapshot().runnerOperation?.message).toContain("组织级");
    expect(authorizeRunners).not.toHaveBeenCalled();
  });

  it.each([false, true])("原地切换分组，提交前复核 Runner 身份，配置变更=%s", async (replaced) => {
    await fleet.destroy();
    const org = { ...metadata, gitHubUrl: "https://github.com/acme", poolName: "Default" };
    await writeFile(join(dir, ".runner"), JSON.stringify(org));
    config.instances[0]!.autoStart = true;
    fleet = new Fleet();
    await fleet.boot({ autoStart: false });
    vi.mocked(authorizeRunners).mockImplementation(async ({ group }) => {
      if (replaced) await writeFile(join(dir, ".runner"), JSON.stringify({ ...org, agentId: 43 }));
      await group!.move!.checkIdentity();
      group!.onApplied({ id: 7, name: "Build", visibility: "private", allowsPublic: false, isDefault: false });
      return [];
    });
    await fleet.operateRunner(input("move-group"));
    expect(vi.mocked(authorizeRunners).mock.calls[0]![0].group?.move?.agentId).toBe(42);
    expect(registerRunner).not.toHaveBeenCalled();
    expect(unregisterRunner).not.toHaveBeenCalled();
    expect(await readFile(join(dir, "_work", "keep.txt"), "utf8")).toBe("WORK");
    expect(fleet.snapshot().runnerOperation?.status).toBe(replaced ? "error" : "ok");
    expect(config.instances[0]?.group?.name).toBe(replaced ? undefined : "Build");
    expect(fleet.view(instanceIdOf(dir))).toMatchObject({ runnerGroup: replaced ? "Default" : "Build", autoStart: true });
    if (!replaced) expect(JSON.parse(await readFile(join(dir, ".runner"), "utf8"))).toEqual(org);
  });

  it("作业中不申请授权，不强停作业", async () => {
    tail.onLines!(["2026-10-31 00:00:00Z: Running job: test-build"]);
    await fleet.operateRunner(input());
    expect(authorizeRunners).not.toHaveBeenCalled();
    expect(unregisterRunner).not.toHaveBeenCalled();
    expect(fleet.snapshot().runnerOperation?.message).toContain("作业");
  });

  it("外部终端或系统服务管理的实例必须先停止", async () => {
    await fleet.destroy();
    vi.mocked(findListenerProcesses).mockResolvedValue(new Map([[12345, await realpath(dir)]]));
    fleet = new Fleet();
    await fleet.boot({ autoStart: false });
    await fleet.operateRunner(input());
    expect(authorizeRunners).not.toHaveBeenCalled();
    expect(unregisterRunner).not.toHaveBeenCalled();
    expect(fleet.snapshot().runnerOperation?.message).toContain("外部");
  });

  it("授权过程中开始作业时停止后续注销", async () => {
    vi.mocked(authorizeRunners).mockImplementation(async () => {
      tail.onLines!(["2026-10-31 00:00:00Z: Running job: test-build"]);
      return ["REMOVE_SECRET"];
    });
    await fleet.operateRunner(input());
    expect(unregisterRunner).not.toHaveBeenCalled();
    expect(fleet.snapshot().runnerOperation?.message).toContain("授权期间");
  });

  it("授权期间注册配置被替换时不注销其他 runner", async () => {
    vi.mocked(authorizeRunners).mockImplementation(async () => {
      await writeFile(join(dir, ".runner"), JSON.stringify({ ...metadata, agentId: 999 }));
      return ["REMOVE_SECRET"];
    });
    await fleet.operateRunner(input());
    expect(unregisterRunner).not.toHaveBeenCalled();
    expect(fleet.snapshot().runnerOperation?.message).toContain("配置发生变化");
  });

  it.each([undefined, false])("未选择清理时（%s）仍注销并保留文件、重注册信息，禁用自启且不泄露凭据", async (deleteLocalFiles) => {
    const snapshots: string[] = [];
    fleet.onSnapshot((snapshot) => snapshots.push(JSON.stringify(snapshot)));
    await fleet.operateRunner({ ...input(), deleteLocalFiles });
    expect(vi.mocked(authorizeRunners).mock.calls[0]![0]).toMatchObject({ purpose: "remove", count: 1, targetUrl: metadata.gitHubUrl });
    expect(unregisterRunner).toHaveBeenCalledWith(dir, "REMOVE_SECRET", expect.any(Function));
    expect(fleet.view(instanceIdOf(dir))).toMatchObject({ configured: false, unregistered: true, autoStart: false, name: "test-runner" });
    expect(config.instances[0]?.unregistered).toEqual({ name: "test-runner", targetUrl: metadata.gitHubUrl, workFolder: join(dir, "_work") });
    expect(fleet.snapshot().runnerOperation).toMatchObject({ status: "ok", action: "unregister" });
    expect(snapshots.join("\n")).not.toContain("REMOVE_SECRET");
    expect(await readFile(join(dir, "_work", "keep.txt"), "utf8")).toBe("WORK");
  });

  it("勾选清理后先注销再删除实例目录，并移除持久化记录", async () => {
    vi.mocked(unregisterRunner).mockImplementationOnce(async () => {
      expect(await readFile(join(dir, "_work", "keep.txt"), "utf8")).toBe("WORK");
      await rm(join(dir, ".runner"));
    });
    await fleet.operateRunner({ ...input(), deleteLocalFiles: true });
    expect(unregisterRunner).toHaveBeenCalledOnce();
    expect(fleet.snapshot().runnerOperation).toMatchObject({ status: "ok", message: expect.stringContaining("删除本地 Runner 与 Work 目录") });
    await expect(realpath(dir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(fleet.view(instanceIdOf(dir))).toBeNull();
    expect(config.instances).toEqual([]);
    await fleet.destroy();
    fleet = new Fleet();
    await fleet.boot({ autoStart: false });
    expect(fleet.snapshot().instances).toEqual([]);
  });

  it("注销失败时即使勾选清理，也保留本地文件和注册记录", async () => {
    vi.mocked(unregisterRunner).mockRejectedValueOnce(new Error("GitHub 请求失败"));
    await fleet.operateRunner({ ...input(), deleteLocalFiles: true });
    expect(fleet.snapshot().runnerOperation?.status).toBe("error");
    expect(await readFile(join(dir, "_work", "keep.txt"), "utf8")).toBe("WORK");
    expect(fleet.view(instanceIdOf(dir))?.configured).toBe(true);
    expect(config.instances).toHaveLength(1);
  });

  it("注销成功但清理失败时准确提示，不宣称 GitHub 注销失败", async () => {
    vi.mocked(unregisterRunner).mockImplementationOnce(async () => {
      await rm(join(dir, ".runner"));
      vi.mocked(rm).mockRejectedValueOnce(new Error("文件被占用"));
    });
    await fleet.operateRunner({ ...input(), deleteLocalFiles: true });
    expect(fleet.snapshot().runnerOperation).toMatchObject({ status: "error", message: expect.stringContaining("GitHub 已注销") });
    expect(fleet.snapshot().runnerOperation?.message).toContain("无需再次注销");
    expect(fleet.view(instanceIdOf(dir))).toMatchObject({ configured: false, unregistered: true });
    expect(await readFile(join(dir, "_work", "keep.txt"), "utf8")).toBe("WORK");
  });

  it("勾选清理时会删除实例目录外单独配置的 Work 目录", async () => {
    const externalWork = await mkdtemp(join(tmpdir(), "rf-external-work-"));
    try {
      await writeFile(join(externalWork, "keep.txt"), "EXTERNAL");
      await writeFile(join(dir, ".runner"), JSON.stringify({ ...metadata, workFolder: externalWork }));
      await fleet.destroy();
      fleet = new Fleet();
      await fleet.boot({ autoStart: false });
      await fleet.operateRunner({ ...input(), deleteLocalFiles: true });
      expect(fleet.snapshot().runnerOperation?.status).toBe("ok");
      await expect(realpath(externalWork)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(externalWork, { recursive: true, force: true }); }
  });

  it("实例目录包含其他实例时拒绝自动清理，不申请授权", async () => {
    const nested = join(dir, "another-runner");
    await mkdir(nested);
    await writeFile(join(nested, ".runner"), JSON.stringify({ ...metadata, agentId: 99 }));
    config.instances.push({ id: instanceIdOf(nested), dir: nested, autoStart: false });
    await fleet.destroy();
    fleet = new Fleet();
    await fleet.boot({ autoStart: false });
    await fleet.operateRunner({ ...input(), deleteLocalFiles: true });
    expect(authorizeRunners).not.toHaveBeenCalled();
    expect(unregisterRunner).not.toHaveBeenCalled();
    expect(fleet.snapshot().runnerOperation?.message).toContain("不能自动清理");
    expect(await readFile(join(nested, ".runner"), "utf8")).toContain("99");
  });

  it("重启管理器后仍可打开原工作目录、重新授权注册，注册完保持停止", async () => {
    await fleet.operateRunner(input());
    await fleet.destroy();
    fleet = new Fleet();
    await fleet.boot({ autoStart: false });
    expect(fleet.view(instanceIdOf(dir))).toMatchObject({ unregistered: true, workFolder: join(dir, "_work"), orgUrl: metadata.gitHubUrl });
    await fleet.operateRunner(input("reregister"));
    expect(registerRunner).toHaveBeenCalledWith(expect.objectContaining({ dir, reusePackage: true, packagePath: null, workFolder: join(dir, "_work") }), [], expect.any(Function));
    expect(vi.mocked(registerRunner).mock.calls[0]![0].token).toBe("");
    expect(config.instances[0]?.unregistered).toBeUndefined();
    expect(fleet.view(instanceIdOf(dir))).toMatchObject({ configured: true, unregistered: false, processState: "stopped", agentId: 43 });
  });

  it("取消授权不停止、不注销，也不遗留验证码", async () => {
    const stop = vi.spyOn(fleet, "stop");
    vi.mocked(authorizeRunners).mockImplementation(async (options) => {
      options.onCode({ userCode: "ABCD-1234", verificationUri: "https://github.com/login/device", expiresAt: Date.now() + 900_000 });
      await new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
      return [];
    });
    const pending = fleet.operateRunner(input());
    await vi.waitFor(() => expect(fleet.snapshot().authorization?.status).toBe("waiting"));
    fleet.cancelAuthorization();
    await pending;
    expect(stop).not.toHaveBeenCalled();
    expect(unregisterRunner).not.toHaveBeenCalled();
    expect(fleet.snapshot().authorization).toMatchObject({ status: "cancelled" });
    expect(fleet.snapshot().authorization?.userCode).toBeUndefined();
  });

  it("重复点击与并发注册共用互斥保护，丢弃请求的 Token 也会清除", async () => {
    let finish!: (tokens: string[]) => void;
    vi.mocked(authorizeRunners).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = fleet.operateRunner(input());
    await vi.waitFor(() => expect(authorizeRunners).toHaveBeenCalledOnce());
    const duplicate = { ...input(), token: "DO_NOT_KEEP" };
    await fleet.operateRunner(duplicate);
    expect(duplicate.token).toBe("");
    const start = vi.spyOn(fleet, "start");
    await fleet.start(instanceIdOf(dir));
    expect(fleet.view(instanceIdOf(dir))?.processState).toBe("stopped");
    start.mockRestore();
    finish(["REMOVE_SECRET"]);
    await pending;
    expect(unregisterRunner).toHaveBeenCalledOnce();
  });

  it("手动注销 Token 模式不使用账号授权", async () => {
    const request = { ...input(), method: "token" as const, token: "MANUAL_REMOVE" };
    await fleet.operateRunner(request);
    expect(authorizeRunners).not.toHaveBeenCalled();
    expect(unregisterRunner).toHaveBeenCalledWith(dir, "MANUAL_REMOVE", expect.any(Function));
    expect(request.token).toBe("");
  });

  it("注销失败仍保留注册记录，不展示成功，也不启用重新注册", async () => {
    vi.mocked(unregisterRunner).mockRejectedValueOnce(new Error("必须先卸载系统服务"));
    await fleet.operateRunner(input());
    expect(fleet.snapshot().runnerOperation).toMatchObject({ status: "error", message: "必须先卸载系统服务" });
    expect(fleet.view(instanceIdOf(dir))?.configured).toBe(true);
    expect(config.instances[0]?.unregistered).toBeUndefined();
  });

  it("已运行的受管 runner 在执行注销命令前确实停止", async () => {
    await writeFile(join(dir, "run.sh"), "#!/bin/sh\ntrap 'exit 0' TERM INT\necho '2026-10-31 00:00:00Z: Listening for Jobs'\nwhile true; do sleep 0.1; done\n");
    await chmod(join(dir, "run.sh"), 0o755);
    const id = instanceIdOf(dir);
    try {
      await fleet.start(id);
      await vi.waitFor(() => expect(fleet.view(id)?.processState).toBe("running"));
      expect(fleet.view(id)?.pid).not.toBeNull();
      vi.mocked(unregisterRunner).mockImplementationOnce(async () => {
        expect(fleet.view(id)).toMatchObject({ processState: "stopped", pid: null });
        await rm(join(dir, ".runner"));
      });
      await fleet.operateRunner(input());
      expect(fleet.snapshot().runnerOperation?.status).toBe("ok");
      expect(fleet.view(id)?.pid).toBeNull();
    } finally { await fleet.stop(id); }
  });

  it("只读诊断模式不会发起注销授权", async () => {
    await fleet.destroy();
    fleet = new Fleet();
    await fleet.boot({ autoStart: false, persist: false });
    await fleet.operateRunner(input());
    expect(authorizeRunners).not.toHaveBeenCalled();
    expect(unregisterRunner).not.toHaveBeenCalled();
    expect(fleet.snapshot().runnerOperation?.message).toContain("只读");
  });

  it("重新注册缺少安装文件时先报错，不浪费一次授权", async () => {
    await fleet.operateRunner(input());
    vi.mocked(authorizeRunners).mockClear();
    await rm(join(dir, "config.sh"));
    await fleet.operateRunner(input("reregister"));
    expect(authorizeRunners).not.toHaveBeenCalled();
    expect(fleet.snapshot().runnerOperation?.message).toContain("安装文件已缺失");
  });
});
