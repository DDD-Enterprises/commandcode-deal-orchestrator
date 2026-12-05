import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT } from "../../src/cli/exit-codes.js";
import type { LifecycleResult } from "../../src/install/types.js";

vi.mock("../../src/install/index.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/install/index.js")>();
  return {
    ...original,
    installLifecycle: vi.fn(),
    statusLifecycle: vi.fn(),
    updateLifecycle: vi.fn(),
    repairLifecycle: vi.fn(),
    uninstallLifecycle: vi.fn(),
  };
});

function interceptExit() {
  // Only the first exit can be reached by the real process.
  return vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
}

function lifecycleResult(overrides: Partial<LifecycleResult> = {}): LifecycleResult {
  return {
    ok: true,
    operation: "install",
    scope: "project",
    dryRun: true,
    actions: [],
    conflicts: [],
    manifest: null,
    messages: [],
    exitHint: "ok",
    ...overrides,
  };
}

describe("managed lifecycle CLI contracts", () => {
  beforeEach(() => {
    // Commander retains option values on its program object.
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects conflicting install scopes before invoking the installer", async () => {
    const { runCli } = await import("../../src/cli.js");
    const { installLifecycle } = await import("../../src/install/index.js");
    const exit = interceptExit();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runCli(["node", "ccroute", "install", "--project", "--user", "--dry-run"]);

    expect(installLifecycle).not.toHaveBeenCalled();
    expect(exit).toHaveBeenNthCalledWith(1, EXIT.INVALID_CLI_USAGE);
  });

  it.each([
    ["usage", EXIT.INVALID_CLI_USAGE],
    ["config", EXIT.CONFIG_INVALID],
    ["conflict", EXIT.REPOSITORY_SAFETY_VIOLATION],
    ["subprocess", EXIT.SUBPROCESS_FAILURE],
    [undefined, EXIT.INTERNAL_INVARIANT_FAILURE],
  ] as const)("reports a %s install failure with its assigned exit code", async (hint, code) => {
    const { runCli } = await import("../../src/cli.js");
    const { installLifecycle } = await import("../../src/install/index.js");
    const exit = interceptExit();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.mocked(installLifecycle).mockReturnValue(
      lifecycleResult({ ok: false, exitHint: hint, error: "fixture install failure" }),
    );

    await runCli(["node", "ccroute", "install", "--dry-run", "--json"]);

    expect(installLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ project: true, dryRun: true }),
    );
    const output = log.mock.calls[0]?.[0];
    expect(JSON.parse(String(output))).toMatchObject({
      ok: false,
      error: "fixture install failure",
    });
    expect(exit).toHaveBeenNthCalledWith(1, code);
  });

  it.each([
    ["status", "statusLifecycle"],
    ["update", "updateLifecycle"],
    ["repair", "repairLifecycle"],
  ] as const)("routes install %s to the project-scope handler by default", async (mode, key) => {
    const { runCli } = await import("../../src/cli.js");
    const handlers = await import("../../src/install/index.js");
    const handler = vi.mocked(handlers[key]);
    const exit = interceptExit();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    handler.mockReturnValue(lifecycleResult({ operation: mode, scope: "user" }));

    await runCli(["node", "ccroute", "install", mode]);

    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ user: false, project: true }));
    expect(exit).toHaveBeenNthCalledWith(1, EXIT.SUCCESS);
  });
});
