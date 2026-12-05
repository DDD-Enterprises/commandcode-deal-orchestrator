import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyHash, sha256Text } from "../../src/install/hash.js";
import {
  installLifecycle,
  repairLifecycle,
  statusLifecycle,
  updateLifecycle,
} from "../../src/install/lifecycle.js";
import { readManifest, writeManifestAtomic } from "../../src/install/manifest.js";
import { modAdd, modUpdate, requireModManager } from "../../src/install/mod-manager.js";
import { resolveInstallPaths } from "../../src/install/paths.js";
import {
  hookIdentity,
  listManagedHookIdentities,
  mergeHooks,
  unmergeHooks,
} from "../../src/install/settings-custody.js";
import {
  buildHookSpecs,
  installHooksSurface,
  installSkillSurface,
  removeHooksSurface,
} from "../../src/install/surfaces.js";
import {
  HOOK_OWNERSHIP_MARKER,
  INSTALL_OWNERSHIP_MARKER,
  type InstallManifest,
} from "../../src/install/types.js";

vi.mock("../../src/install/mod-manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/install/mod-manager.js")>();
  return {
    ...actual,
    requireModManager: vi.fn(),
    probeModManager: vi.fn(),
    modAdd: vi.fn(),
    modUpdate: vi.fn(),
    modRemove: vi.fn(),
    modList: vi.fn(),
  };
});

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ccroute-custody-gaps-"));
  roots.push(root);
  const opts = {
    project: true,
    projectRoot: join(root, "project"),
    homeDir: join(root, "home"),
    packageRoot: join(root, "package"),
    modSource: join(root, "mod"),
    agents: false,
    env: { HOME: join(root, "home"), PATH: "" },
  };
  const paths = resolveInstallPaths(opts);
  mkdirSync(paths.commandcodeDir, { recursive: true });
  writeFileSync(paths.settingsPath, JSON.stringify({ mods: { sources: [paths.modSource] } }));
  const manifest: InstallManifest = {
    schemaVersion: 1,
    scope: "project",
    packageVersion: "test",
    commandCodeVersion: "recorded",
    modApiVersion: "test-api",
    installedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    modSource: paths.modSource,
    managedFiles: [],
    managedSettingsEntries: [],
    settingsBeforeHash: emptyHash(),
    settingsAfterHash: emptyHash(),
    backupPath: "",
    installationStatus: "complete",
    options: { agents: false },
  };
  return { opts, paths, manifest };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(requireModManager).mockReturnValue({
    available: true,
    cmdPath: "/synthetic/cmd",
    version: null,
    hasModsCommand: true,
  });
  vi.mocked(modAdd).mockReturnValue({ ok: true, status: 0, stdout: "", stderr: "" });
  vi.mocked(modUpdate).mockReturnValue({ ok: true, status: 0, stdout: "", stderr: "" });
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("settings custody guard outcomes", () => {
  it("ignores malformed hook containers and recognizes legacy ownership without a command", () => {
    const data = {
      hooks: {
        Invalid: "keep",
        SessionStart: [
          null,
          { hooks: false },
          { matcher: 7, hooks: [false, { ccroute: HOOK_OWNERSHIP_MARKER }] },
        ],
      },
    };
    expect(listManagedHookIdentities(data)).toEqual([
      hookIdentity({ event: "SessionStart", command: "" }),
    ]);
    expect(listManagedHookIdentities({ hooks: [] })).toEqual([]);
    expect(data.hooks.SessionStart[2]).toEqual({
      matcher: 7,
      hooks: [false, { ccroute: HOOK_OWNERSHIP_MARKER }],
    });
  });

  it("replaces owned duplicates while retaining group metadata and unowned command entries", () => {
    const command = "node synthetic-hook";
    const base = {
      hooks: {
        SessionStart: [
          { label: "retain", hooks: [{ command, ccroute: HOOK_OWNERSHIP_MARKER }] },
          { matcher: "other", hooks: [{ ownershipMarker: HOOK_OWNERSHIP_MARKER }] },
        ],
      },
    };
    const merged = mergeHooks(base, [
      { event: "SessionStart", command, type: "custom", timeout: 9 },
    ]);
    expect(merged.data.hooks).toEqual({
      SessionStart: [
        {
          label: "retain",
          hooks: [
            {
              type: "custom",
              command,
              timeout: 9,
              ownershipMarker: HOOK_OWNERSHIP_MARKER,
              ccroute: HOOK_OWNERSHIP_MARKER,
            },
          ],
        },
        { matcher: "other", hooks: [{ ownershipMarker: HOOK_OWNERSHIP_MARKER }] },
      ],
    });
    expect(base.hooks.SessionStart[0]?.hooks).toEqual([
      { command, ccroute: HOOK_OWNERSHIP_MARKER },
    ]);
  });

  it("does not adopt or duplicate an unowned normalized command", () => {
    const base = {
      hooks: { SessionStart: [{ hooks: [{ command: " node  synthetic-hook " }, 4] }] },
    };
    const merged = mergeHooks(base, [{ event: "SessionStart", command: "node synthetic-hook" }]);
    expect(merged.data).toEqual(base);
    expect(listManagedHookIdentities(merged.data)).toEqual([]);
    expect(unmergeHooks(merged.data, merged.identities)).toEqual(base);
  });

  it("unmerges legacy ownership while preserving malformed groups and unrelated owned entries", () => {
    const base = {
      hooks: {
        Invalid: "untouched",
        SessionStart: [
          false,
          { hooks: "invalid", label: "keep" },
          {
            hooks: [
              { ccroute: HOOK_OWNERSHIP_MARKER },
              { command: "different", ccroute: HOOK_OWNERSHIP_MARKER },
              null,
            ],
          },
        ],
      },
    };
    const cleaned = unmergeHooks(base, [hookIdentity({ event: "SessionStart", command: "" })]);
    expect(cleaned.hooks).toEqual({
      Invalid: "untouched",
      SessionStart: [
        false,
        { hooks: [], label: "keep" },
        { hooks: [{ command: "different", ccroute: HOOK_OWNERSHIP_MARKER }, null] },
      ],
    });
    expect(unmergeHooks({ hooks: null, custom: 1 }, [])).toEqual({ hooks: null, custom: 1 });
  });
});

describe("install surface custody boundaries", () => {
  it("skips absent package surfaces and reconstructs hook identities for owned cleanup", () => {
    const { paths } = fixture();
    expect(installSkillSurface(paths)).toEqual([]);
    const installed = installHooksSurface(paths);
    expect(installed.files).toEqual([]);
    expect(installed.settingsEntries).toHaveLength(2);
    const custom = JSON.parse(readFileSync(paths.settingsPath, "utf8"));
    custom.future = { retained: true };
    writeFileSync(paths.settingsPath, JSON.stringify(custom));

    const removed = removeHooksSurface(paths, [], []);

    expect(removed.skipped).toBeUndefined();
    expect(JSON.parse(readFileSync(paths.settingsPath, "utf8"))).toEqual({
      mods: { sources: [paths.modSource] },
      hooks: {},
      future: { retained: true },
    });
    expect(existsSync(paths.hooksDestDir)).toBe(false);
    expect(buildHookSpecs(paths.hooksDestDir)).toHaveLength(2);
  });

  it("leaves malformed settings bytes intact during hook cleanup", () => {
    const { paths } = fixture();
    writeFileSync(paths.settingsPath, "null");
    const removed = removeHooksSurface(paths, [], []);
    expect(removed.skipped).toBe(
      "malformed settings, not restoring: settings root must be a JSON object",
    );
    expect(removed.settingsAfterHash).toBe(sha256Text("null"));
    expect(readFileSync(paths.settingsPath, "utf8")).toBe("null");
  });
});

describe("forced lifecycle custody boundaries", () => {
  it("records a forced install but skips hook merging over malformed settings", () => {
    const { opts, paths } = fixture();
    writeFileSync(paths.settingsPath, "null");
    const result = installLifecycle({ ...opts, force: true, hooks: true });
    expect(result.ok, result.error).toBe(true);
    expect(result.messages).toContain(
      "Hooks skipped: malformed settings (settings root must be a JSON object)",
    );
    expect(result.manifest?.managedSettingsEntries).toEqual([]);
    expect(readFileSync(paths.settingsPath, "utf8")).toBe("null");
    expect(readManifest(paths.manifestPath)?.installationStatus).toBe("complete");
    expect(modAdd).toHaveBeenCalledTimes(1);
  });

  it("keeps existing hook custody when a forced update cannot parse settings", () => {
    const { opts, paths, manifest } = fixture();
    manifest.options = { agents: false, hooks: true };
    manifest.backupPath = join(paths.backupDir, "original.json");
    manifest.settingsBeforeHash = sha256Text("before");
    writeManifestAtomic(paths.manifestPath, manifest);
    writeFileSync(paths.settingsPath, "null");
    const result = updateLifecycle({ ...opts, force: true });
    expect(result.ok, result.error).toBe(true);
    expect(result.manifest?.backupPath).toBe(manifest.backupPath);
    expect(result.manifest?.settingsBeforeHash).toBe(manifest.settingsBeforeHash);
    expect(result.manifest?.managedSettingsEntries).toEqual([]);
    expect(readFileSync(paths.settingsPath, "utf8")).toBe("null");
    expect(modUpdate).toHaveBeenCalledTimes(1);
    expect(modAdd).toHaveBeenCalledTimes(1);
  });

  it("preserves malformed settings and reports the skipped forced hook repair", () => {
    const { opts, paths, manifest } = fixture();
    manifest.options = { agents: false, hooks: true };
    writeManifestAtomic(paths.manifestPath, manifest);
    writeFileSync(paths.settingsPath, "null");
    const result = repairLifecycle({ ...opts, force: true });
    expect(result.ok, result.error).toBe(true);
    expect(result.messages).toContain(
      "Settings still malformed: settings root must be a JSON object",
    );
    expect(result.messages).not.toContain("Repaired hook surface");
    expect(readFileSync(paths.settingsPath, "utf8")).toBe("null");
    expect(result.manifest?.managedFiles).toEqual([]);
    expect(modAdd).not.toHaveBeenCalled();
  });

  it("restores a forced skill drift from the synthetic package and refreshes its custody hash", () => {
    const { opts, paths, manifest } = fixture();
    mkdirSync(paths.skillSourceDir, { recursive: true });
    mkdirSync(paths.skillDestDir, { recursive: true });
    writeFileSync(join(paths.skillSourceDir, "SKILL.md"), "canonical synthetic skill\n");
    const dest = join(paths.skillDestDir, "SKILL.md");
    writeFileSync(dest, "changed synthetic skill\n");
    manifest.options = { agents: false, skill: true };
    manifest.managedFiles = [
      {
        path: dest,
        sha256: sha256Text("old"),
        method: "copy",
        sourceArtifact: "skill:SKILL.md",
        ownershipMarker: INSTALL_OWNERSHIP_MARKER,
      },
    ];
    writeManifestAtomic(paths.manifestPath, manifest);
    const result = repairLifecycle({ ...opts, force: true });
    expect(result.ok, result.error).toBe(true);
    expect(result.messages).toContain("Repaired skill surface");
    expect(readFileSync(dest, "utf8")).toBe("canonical synthetic skill\n");
    expect(result.manifest?.managedFiles.find((f) => f.path === dest)?.sha256).toBe(
      sha256Text("canonical synthetic skill\n"),
    );
    expect(result.actions).toContainEqual(
      expect.objectContaining({
        target: dest,
        destructive: true,
        detail: "force restore user-modified managed file",
      }),
    );
  });

  it("returns a configuration failure when status encounters a malformed manifest", () => {
    const { opts, paths } = fixture();
    writeFileSync(paths.manifestPath, "null");
    const result = statusLifecycle(opts);
    expect(result.ok).toBe(false);
    expect(result.exitHint).toBe("config");
    expect(result.error).toMatch(/manifest/i);
    expect(readFileSync(paths.manifestPath, "utf8")).toBe("null");
    expect(requireModManager).not.toHaveBeenCalled();
  });
});
