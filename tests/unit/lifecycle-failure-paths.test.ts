import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyHash, sha256Text } from "../../src/install/hash.js";
import {
  installLifecycle,
  repairLifecycle,
  statusLifecycle,
  uninstallLifecycle,
  updateLifecycle,
} from "../../src/install/lifecycle.js";
import { readManifest, writeManifestAtomic } from "../../src/install/manifest.js";
import {
  modAdd,
  modRemove,
  modUpdate,
  probeModManager,
  requireModManager,
} from "../../src/install/mod-manager.js";
import { resolveInstallPaths } from "../../src/install/paths.js";
import {
  INSTALL_OWNERSHIP_MARKER,
  type InstallManifest,
  type ManagedFileEntry,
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
  const root = mkdtempSync(join(tmpdir(), "ccroute-lifecycle-gaps-"));
  roots.push(root);
  const opts = {
    project: true,
    projectRoot: join(root, "project"),
    homeDir: join(root, "home"),
    packageRoot: join(root, "package"),
    modSource: join(root, "mod"),
    agents: false,
    env: { PATH: "", HOME: join(root, "home") },
  };
  const paths = resolveInstallPaths(opts);
  mkdirSync(paths.commandcodeDir, { recursive: true });
  mkdirSync(paths.packageRoot, { recursive: true });
  writeFileSync(paths.settingsPath, JSON.stringify({ mods: { sources: [paths.modSource] } }));
  const manifest: InstallManifest = {
    schemaVersion: 1,
    scope: "project",
    packageVersion: "test",
    commandCodeVersion: "recorded-version",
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

function managedFile(path: string, sourceArtifact: string): ManagedFileEntry {
  return {
    path,
    sourceArtifact,
    method: "copy",
    sha256: sha256Text("original"),
    ownershipMarker: INSTALL_OWNERSHIP_MARKER,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(requireModManager).mockReturnValue({
    available: true,
    cmdPath: "/synthetic/cmd",
    version: null,
    hasModsCommand: true,
  });
  vi.mocked(probeModManager).mockReturnValue({
    available: false,
    cmdPath: null,
    version: null,
    hasModsCommand: false,
  });
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("lifecycle recovery and failure boundaries", () => {
  it("previews a partial install with a scope conflict and a missing managed file", () => {
    const { opts, paths, manifest } = fixture();
    manifest.scope = "user";
    manifest.installationStatus = "partial";
    manifest.managedFiles = [managedFile(join(paths.skillDestDir, "missing.md"), "skill:x")];
    writeManifestAtomic(paths.manifestPath, manifest);
    const before = readFileSync(paths.manifestPath, "utf8");

    const result = installLifecycle({ ...opts, dryRun: true });

    expect(result.ok).toBe(true);
    expect(result.conflicts).toEqual([
      expect.objectContaining({ reason: "scope-conflict", path: paths.manifestPath }),
    ]);
    expect(result.manifest?.installationStatus).toBe("dry-run");
    expect(readFileSync(paths.manifestPath, "utf8")).toBe(before);
    expect(requireModManager).not.toHaveBeenCalled();
  });

  it("refuses reinstall when a partial manifest has malformed settings lineage", () => {
    const { opts, paths, manifest } = fixture();
    manifest.installationStatus = "partial";
    manifest.settingsAfterHash = sha256Text("previous settings");
    writeManifestAtomic(paths.manifestPath, manifest);
    writeFileSync(paths.settingsPath, "{broken");

    const result = installLifecycle(opts);

    expect(result.ok).toBe(false);
    expect(result.exitHint).toBe("conflict");
    expect(result.conflicts).toEqual([
      expect.objectContaining({ reason: "malformed-settings", path: paths.settingsPath }),
    ]);
    expect(readFileSync(paths.settingsPath, "utf8")).toBe("{broken");
    expect(requireModManager).not.toHaveBeenCalled();
  });

  it("reports update failure and refuses a failed repin without rewriting the manifest", () => {
    const { opts, paths, manifest } = fixture();
    writeManifestAtomic(paths.manifestPath, manifest);
    const before = readFileSync(paths.manifestPath, "utf8");
    vi.mocked(modUpdate).mockReturnValue({ ok: false, status: 7, stderr: "", stdout: "offline" });
    vi.mocked(modAdd).mockReturnValue({ ok: false, status: 8, stderr: "", stdout: "pin denied" });

    const result = updateLifecycle(opts);

    expect(result.ok).toBe(false);
    expect(result.exitHint).toBe("subprocess");
    expect(result.messages).toContain("cmd mods update exited 7: offline");
    expect(result.error).toBe("Failed to re-pin mod source: pin denied");
    expect(modAdd).toHaveBeenCalledWith(
      "/synthetic/cmd",
      paths.modSource,
      "project",
      opts.env,
      paths.projectRoot,
    );
    expect(readFileSync(paths.manifestPath, "utf8")).toBe(before);
  });

  it("stops repair after registration restoration fails and preserves its original manifest", () => {
    const { opts, paths, manifest } = fixture();
    writeManifestAtomic(paths.manifestPath, manifest);
    writeFileSync(paths.settingsPath, "{}");
    vi.mocked(modAdd).mockReturnValue({
      ok: false,
      status: 9,
      stderr: "",
      stdout: "restore denied",
    });

    const result = repairLifecycle(opts);

    expect(result.ok).toBe(false);
    expect(result.exitHint).toBe("subprocess");
    expect(result.error).toBe("Failed to restore mod: restore denied");
    expect(result.actions[0]).toMatchObject({ kind: "mod-add", target: paths.modSource });
    expect(readManifest(paths.manifestPath)).toEqual(manifest);
  });

  it("repairs missing hooks from synthetic package files and preserves unrelated settings", () => {
    const { opts, paths, manifest } = fixture();
    mkdirSync(paths.hooksSourceDir, { recursive: true });
    writeFileSync(join(paths.hooksSourceDir, "child-recursion-guard.mjs"), "// synthetic guard\n");
    writeFileSync(
      join(paths.hooksSourceDir, "child-session-context.mjs"),
      "// synthetic session\n",
    );
    writeFileSync(
      paths.settingsPath,
      JSON.stringify({ mods: { sources: [paths.modSource] }, custom: { keep: true } }),
    );
    manifest.options = { agents: false, hooks: true };
    manifest.managedFiles = [
      managedFile(join(paths.hooksDestDir, "child-recursion-guard.mjs"), "hook:guard"),
    ];
    writeManifestAtomic(paths.manifestPath, manifest);

    const result = repairLifecycle(opts);

    expect(result.ok, result.error).toBe(true);
    expect(result.messages).toContain("Repaired hook surface");
    expect(readFileSync(join(paths.hooksDestDir, "child-recursion-guard.mjs"), "utf8")).toBe(
      "// synthetic guard\n",
    );
    expect(result.manifest?.managedFiles).toHaveLength(2);
    expect(result.manifest?.managedSettingsEntries).toHaveLength(2);
    expect(result.manifest?.commandCodeVersion).toBe("recorded-version");
    expect(JSON.parse(readFileSync(paths.settingsPath, "utf8")).custom).toEqual({ keep: true });
    expect(modAdd).not.toHaveBeenCalled();
  });

  it("reports a missing managed artifact even when the manager is unavailable", () => {
    const { opts, paths, manifest } = fixture();
    const missing = join(paths.skillDestDir, "missing.md");
    manifest.managedFiles = [managedFile(missing, "skill:missing")];
    writeManifestAtomic(paths.manifestPath, manifest);

    const result = statusLifecycle(opts);

    expect(result.ok).toBe(true);
    expect(result.messages).toContain("modManager=unavailable");
    expect(result.conflicts).toEqual([
      { path: missing, reason: "hash-mismatch", message: "Managed file missing" },
    ]);
    expect(requireModManager).not.toHaveBeenCalled();
  });

  it("retains a cleanup report and source warning when manager removal fails", () => {
    const { opts, paths, manifest } = fixture();
    writeManifestAtomic(paths.manifestPath, manifest);
    vi.mocked(modRemove).mockReturnValue({ ok: false, status: 10, stderr: "", stdout: "busy" });

    const result = uninstallLifecycle(opts);

    expect(result.ok, result.error).toBe(true);
    expect(result.messages).toContain("cmd mods remove exited 10: busy (continuing owned cleanup)");
    expect(result.messages).toContain(
      "Warning: mod source still present in settings after remove — inspect manually",
    );
    expect(existsSync(paths.manifestPath)).toBe(false);
    expect(result.manifest?.installationStatus).toBe("uninstalled");
    const reports = readdirSync(paths.backupDir);
    expect(reports).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(paths.backupDir, reports[0]!), "utf8"))).toMatchObject({
      preservedSettings: true,
      fullBackupRestored: false,
      modSource: paths.modSource,
    });
  });
});
