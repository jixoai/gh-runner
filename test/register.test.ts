/*
 * 注册流水线 E2E：伪造一个最小 runner 分发包（tar.gz），走完整
 * 选包 → 解包 → 去隔离 → 注册（记录参数）→ 校验 .runner 流水线。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, chmod, readFile, readdir, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerRunner, type ProgressSink } from "../src/register.ts";
import { assetNameFor, packageCompatible } from "../src/platform.ts";

const exec = promisify(execFile);

let work: string;
let pkgPath: string;
let targetDir: string;

const lines: string[] = [];
const onProgress: ProgressSink = (l) => lines.push(l);

beforeEach(async () => {
  lines.length = 0;
  work = await mkdtemp(join(tmpdir(), "rf-reg-pkg-"));
  // 伪造包内容：actions-runner/{bin/run.sh, config.sh}；config.sh 把参数写进文件并生成 .runner
  const staging = join(work, "staging", "actions-runner");
  await mkdir(join(staging, "bin"), { recursive: true });
  await writeFile(
    join(staging, "bin", "run.sh"),
    "#!/bin/bash\nwhile true; do sleep 1; done\n",
  );
  await chmod(join(staging, "bin", "run.sh"), 0o755);
  await writeFile(
    join(staging, "config.sh"),
    [
      "#!/bin/bash",
      'args_file="$(pwd)/config-args.txt"',
      'echo "$@" > "$args_file"',
      'printf "%s" "$ACTIONS_RUNNER_INPUT_TOKEN" > registration-token.txt',
      'echo "token=$ACTIONS_RUNNER_INPUT_TOKEN"',
      'cat > "$(pwd)/.runner" <<EOF',
      '{"agentId": 777, "agentName": "pkg-ext-77", "gitHubUrl": "https://github.com/jixoai", "workFolder": "/tmp/pkg-work"}',
      "EOF",
    ].join("\n"),
  );
  await chmod(join(staging, "config.sh"), 0o755);
  pkgPath = join(work, assetNameFor("2.338.1"));
  // 官方包形态：内容在归档根部（无顶层目录）
  await exec("tar", ["-czf", pkgPath, "-C", staging, "."]);
  targetDir = join(work, "instance");
  await mkdir(targetDir, { recursive: true });
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true }).catch(() => {});
});

describe("registerRunner 流水线", () => {
  it("拒绝跨平台包，不创建实例文件也不启动注册", async () => {
    const other = ["actions-runner-win-arm64-2.338.2.zip", "actions-runner-osx-arm64-2.338.2.tar.gz"].find((name) => !packageCompatible(name))!;
    const foreign = join(work, other);
    await writeFile(foreign, "foreign package");
    const result = await registerRunner({ dir: targetDir, name: "test", token: "SECRET", labels: "", orgUrl: "https://github.com/acme", workFolder: "/tmp/work", packagePath: foreign }, [], onProgress);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("不兼容当前系统") });
    expect(await readdir(targetDir)).toEqual([]);
    expect(lines.join("\n")).not.toContain("SECRET");
  });
  it("选定包 → 解包 → 注册 → .runner 就位", async () => {
    const result = await registerRunner(
      {
        dir: targetDir,
        name: "pkg-ext-77",
        token: "TESTTOKEN123",
        labels: "self-hosted,macOS,ARM64",
        orgUrl: "https://github.com/jixoai",
        workFolder: join(work, "pkg-work"),
        packagePath: pkgPath,
      },
      [],
      onProgress,
    );
    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();

    const entries = await readdir(targetDir);
    expect(entries).toContain("bin");
    expect(entries).toContain("config.sh");
    expect(entries).toContain(".runner");

    const meta = JSON.parse(await readFile(join(targetDir, ".runner"), "utf8"));
    expect(meta.agentName).toBe("pkg-ext-77");

    const args = (await readFile(join(targetDir, "config-args.txt"), "utf8")).split(/\s+/);
    expect(args).not.toContain("--token");
    expect(args).not.toContain("TESTTOKEN123");
    expect(await readFile(join(targetDir, "registration-token.txt"), "utf8")).toBe("TESTTOKEN123");
    expect(lines.join("\n")).not.toContain("TESTTOKEN123");
    expect(lines.join("\n")).toContain("[已隐藏]");
    expect(args).toContain("--work");
    expect(args).toContain(join(work, "pkg-work"));
    expect(args).not.toContain("--runnergroup");

    expect(lines.some((l) => l.includes("✔ 注册成功"))).toBe(true);
  }, 30_000);

  const registration = () => ({
    dir: join(work, "new", "instance"), workFolder: join(work, "new", "work"),
    name: "new", token: "TESTTOKEN", labels: "", packagePath: pkgPath, orgUrl: "https://github.com/acme",
  });

  async function configure(script: string) {
    const staging = join(work, "staging", "actions-runner");
    await writeFile(join(staging, "config.sh"), `#!/bin/bash\n${script}\n`);
    await exec("tar", ["-czf", pkgPath, "-C", staging, "."]);
  }

  it("仅提供手动 Token 而没有目标时，不使用预设组织或创建目录", async () => {
    const result = await registerRunner({ ...registration(), orgUrl: "" }, [], onProgress);
    expect(result.error).toContain("组织或仓库地址");
    expect(await readdir(work)).not.toContain("new");
  });

  it("组织分组按单个参数传入，仓库级注册拒绝分组", async () => {
    const req = { ...registration(), runnerGroup: "  Build Team  " };
    await configure(`printf '%s\\n' "$@" > args\necho '{"agentId":42,"agentName":"new"}' > .runner`);
    const bad = await registerRunner({ ...req, orgUrl: `${req.orgUrl}/repo` }, [], onProgress);
    expect(bad.error).toContain("组织级");
    expect((await registerRunner(req, [], onProgress)).ok).toBe(true);
    expect(await readFile(join(req.dir, "args"), "utf8")).toContain("--runnergroup\nBuild Team\n");
  });

  it.each(["exit 1", "exit 0", "echo '{' > .runner", "echo '{}' > .runner"])("注册未完成时清理本次安装、工作目录和空父目录：%s", async (script) => {
    const req = registration();
    await configure(`touch .credentials\nwhile [[ $# -gt 0 ]]; do if [[ $1 == --work ]]; then touch "$2/temp"; fi; shift; done\n${script}`);
    const result = await registerRunner(req, [], onProgress);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("已清理") });
    expect(await readdir(work)).not.toContain("new");
    expect(await readdir(work)).toContain(assetNameFor("2.338.1"));
  });

  it("解包失败也能在原目录重试", async () => {
    await writeFile(pkgPath, "corrupt");
    expect((await registerRunner(registration(), [], onProgress)).ok).toBe(false);
    expect(await readdir(work)).not.toContain("new");
    await configure(`echo '{"agentId":42,"agentName":"new"}' > .runner`);
    expect((await registerRunner(registration(), [], onProgress)).ok).toBe(true);
  });

  it("目录被替换时保留新目录并同时报告注册和清理失败", async () => {
    const req = registration();
    await configure('mv "$PWD" "$PWD-old"\nmkdir "$PWD"\necho keep > "$PWD/user-file"\nexit 7');
    const result = await registerRunner(req, [], onProgress);
    expect(result.error).toContain("退出码 7");
    expect(result.error).toContain("目录已被替换");
    expect(await readFile(join(req.dir, "user-file"), "utf8")).toBe("keep\n");
    expect(await readdir(join(work, "new"))).not.toContain("work");
  });

  it("保留原空目录、.DS_Store 和已有 Work 文件", async () => {
    const req = { ...registration(), dir: targetDir };
    await mkdir(req.workFolder, { recursive: true });
    await writeFile(join(req.workFolder, "user-file"), "keep");
    await writeFile(join(targetDir, ".DS_Store"), "metadata");
    await configure("exit 1");
    expect((await registerRunner(req, [], onProgress)).ok).toBe(false);
    expect(await readdir(targetDir)).toEqual([".DS_Store"]);
    expect(await readFile(join(req.workFolder, "user-file"), "utf8")).toBe("keep");
  });

  it("重新注册失败不会清理原安装和工作目录", async () => {
    const req = { ...registration(), dir: targetDir, reusePackage: true };
    await writeFile(join(req.dir, "config.sh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await mkdir(req.workFolder, { recursive: true });
    await writeFile(join(req.workFolder, "keep"), "keep");
    expect((await registerRunner(req, [], onProgress)).ok).toBe(false);
    expect(await readdir(req.dir)).toContain("config.sh");
    expect(await readdir(req.workFolder)).toEqual(["keep"]);
  });

  it("全新注册时不接入或清理授权期间出现的实例", async () => {
    const meta = JSON.stringify({ agentId: 100, agentName: "other" });
    await writeFile(join(targetDir, ".runner"), meta);
    const result = await registerRunner({ ...registration(), dir: targetDir, requireNew: true }, [], onProgress);
    expect(result.error).toContain("其他进程注册");
    expect(await readFile(join(targetDir, ".runner"), "utf8")).toBe(meta);
  });

  it("非空目录直接拒绝", async () => {
    await writeFile(join(targetDir, "some-file"), "x");
    const result = await registerRunner(
      {
        dir: targetDir, name: "x", token: "t", labels: "", orgUrl: "",
        workFolder: "/tmp/w", packagePath: pkgPath,
      },
      [],
      onProgress,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("目录非空");
  });

  it("缺少 Token 直接拒绝", async () => {
    const result = await registerRunner(
      {
        dir: targetDir, name: "x", token: " ", labels: "", orgUrl: "",
        workFolder: "/tmp/w", packagePath: pkgPath,
      },
      [],
      onProgress,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Token");
  });
});

describe("registerRunner：attach 已有实例（Windows 数据丢失恢复路径）", () => {
  it("目录已含 .runner → 直接接入，不解包不重注册", async () => {
    const attachDir = join(work, "existing");
    await mkdir(attachDir, { recursive: true });
    await writeFile(
      join(attachDir, ".runner"),
      JSON.stringify({ agentId: 555, agentName: "attach-55", workFolder: "C:\\gh-runner-work-55" }),
    );
    await writeFile(join(attachDir, "some-other-file"), "x");
    const lines: string[] = [];
    const result = await registerRunner(
      {
        dir: attachDir, name: "ignored", token: "ignored", labels: "", orgUrl: "",
        workFolder: "", packagePath: null,
      },
      [],
      (l) => lines.push(l),
    );
    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(lines.some((l) => l.includes("接入成功"))).toBe(true);
    expect(lines.some((l) => l.includes("work 目录已恢复"))).toBe(true);
    // 未被解包污染
    const { readdir: ls } = await import("node:fs/promises");
    expect((await ls(attachDir)).some((e) => e === "bin")).toBe(false);
  });

  it("目录非空但无 .runner → 明确报错", async () => {
    const dirty = join(work, "dirty");
    await mkdir(dirty, { recursive: true });
    await writeFile(join(dirty, "junk.txt"), "x");
    const result = await registerRunner(
      {
        dir: dirty, name: "x", token: "t", labels: "", orgUrl: "",
        workFolder: "/tmp/w", packagePath: null,
      },
      [],
      () => {},
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("无法安全解包");
  });
});
