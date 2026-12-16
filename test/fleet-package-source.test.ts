import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadPackage, packagesDir } from "../src/packages.ts";
import { Fleet } from "../src/fleet.ts";
import type { ToolConfig } from "../src/types.ts";

const isolated = vi.hoisted(() => ({ root: "", config: null as ToolConfig | null }));
vi.mock("../src/config.ts", async (original) => ({
  ...await original<typeof import("../src/config.ts")>(),
  configDir: () => isolated.root,
  loadConfig: async () => isolated.config!,
  saveConfig: vi.fn(),
}));

let root: string;
let importedPath: string;
let fleet: Fleet;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "runner-package-source-"));
  isolated.root = root;
  importedPath = join(root, "imported", "actions-runner-osx-arm64-2.337.0.tar.gz");
  await mkdir(join(root, "imported"), { recursive: true });
  await writeFile(importedPath, "local package");
  isolated.config = { searchDirs: [], instances: [], importedPackages: [importedPath] };
  await downloadPackage({
    tag: "v2.338.0", version: "2.338.0", assetName: "actions-runner-osx-arm64-2.338.0.tar.gz",
    url: "https://download.example/official", sizeBytes: 8, sourceKey: "official", sourceLabel: "GitHub 官方",
  }, () => {}, undefined, undefined, async () => new Response("official"));
  await downloadPackage({
    tag: "v2.339.0", version: "2.339.0", assetName: "actions-runner-osx-arm64-2.339.0.tar.gz",
    url: "https://download.example/canonical", sizeBytes: 10, sourceKey: "github-release-canonical-1234567890", sourceLabel: "GitHub Release · canonical/github-actions-runner",
  }, () => {}, undefined, undefined, async () => new Response("thirdparty"));
  fleet = new Fleet();
  await fleet.boot({ autoStart: false, persist: false });
});

afterEach(async () => {
  await fleet.destroy();
  await rm(root, { recursive: true, force: true });
});

describe("删除 Runner 包来源", () => {
  it("删除一个下载来源的所有缓存版本，不影响其他来源", async () => {
    const packages = fleet.snapshot().packages;
    const thirdParty = packages.filter((pkg) => pkg.sourceId === "github-release-canonical-1234567890");
    const official = packages.filter((pkg) => pkg.sourceId === "official");
    expect(thirdParty).toHaveLength(1);
    expect(official).toHaveLength(1);

    const result = await fleet.deletePackageSource("github-release-canonical-1234567890");
    expect(result).toEqual({ packages: 1, imports: 0 });
    expect(existsSync(thirdParty[0]!.path)).toBe(false);
    expect(existsSync(official[0]!.path)).toBe(true);
    expect(fleet.snapshot().packages.map((pkg) => pkg.sourceId)).toEqual(expect.arrayContaining(["official", "local-import"]));
  });

  it("移除本地导入的来源记录时保留原文件", async () => {
    const result = await fleet.deletePackageSource("local-import");
    expect(result).toEqual({ packages: 0, imports: 1 });
    expect(existsSync(importedPath)).toBe(true);
    expect(fleet.snapshot().packages.some((pkg) => pkg.sourceId === "local-import")).toBe(false);
    expect(isolated.config?.importedPackages).toEqual([]);
  });
});
