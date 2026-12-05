import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RefreshRunResult, emptyRefreshState } from "../../src/refresh/types.js";

vi.mock("../../src/refresh/index.js", () => ({
  bootstrapBoth: vi.fn(),
  bootstrapDealSnapshot: vi.fn(),
  bootstrapPricingSnapshot: vi.fn(),
  getRefreshStatus: vi.fn(),
  installLaunchd: vi.fn(),
  resolveCcrouteAbsolute: vi.fn(),
  runCoordinatedRefresh: vi.fn(),
  statusLaunchd: vi.fn(),
  uninstallLaunchd: vi.fn(),
}));

function interceptOutput() {
  return {
    exit: vi.spyOn(process, "exit").mockImplementation(() => undefined as never),
    stdout: vi.spyOn(console, "log").mockImplementation(() => undefined),
    stderr: vi.spyOn(console, "error").mockImplementation(() => undefined),
  };
}

function refreshResult(overrides: Partial<RefreshRunResult> = {}): RefreshRunResult {
  return {
    ok: true,
    skipped: false,
    mode: "network",
    leaseAcquired: true,
    networkAttempted: true,
    preservedPrior: false,
    state: emptyRefreshState(),
    ...overrides,
  };
}

const launchd = {
  ok: true,
  action: "status",
  plistPath: "/synthetic/ccroute.plist",
  label: "fixture.ccroute.refresh",
  messages: ["synthetic launchd response"],
};

describe("refresh CLI contracts with external boundaries mocked", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prints active backoff and stale lease information in human-readable status", async () => {
    const { runCli } = await import("../../src/cli.js");
    const { getRefreshStatus, statusLaunchd } = await import("../../src/refresh/index.js");
    const { stdout } = interceptOutput();
    const nextEligibleAt = "2026-01-01T03:00:00Z";
    vi.mocked(getRefreshStatus).mockReturnValue({
      state: {
        ...emptyRefreshState(),
        lastSuccessAt: "2026-01-01T01:00:00Z",
        lastError: "fixture fetch error",
        failureCount: 2,
        activeLease: {
          ownerPid: 7,
          ownerInstance: "fixture-writer",
          acquiredAt: "2026-01-01T01:00:00Z",
          expiresAt: "2026-01-01T01:05:00Z",
        },
      },
      backoff: { active: true, nextEligibleAt, remainingMs: 9000 },
      leaseStale: true,
    });
    vi.mocked(statusLaunchd).mockReturnValue({ ...launchd, installed: true, loaded: false });

    await runCli(["node", "ccroute", "refresh", "status"]);

    expect(stdout).toHaveBeenCalledWith("lastError=fixture fetch error");
    expect(stdout).toHaveBeenCalledWith(`backoff=until ${nextEligibleAt}`);
    expect(stdout).toHaveBeenCalledWith("lease=fixture-writer stale=true");
    expect(stdout).toHaveBeenCalledWith(
      "launchd: installed=true loaded=false (fixture.ccroute.refresh)",
    );
  });

  it.each([
    [["--session-start", "--scheduled"], "session-start", "Skipped: fixture lease busy", true],
    [["--scheduled"], "scheduled", "Refresh run complete", false],
    [[], "network", "Refresh run complete", false],
  ] as const)(
    "maps refresh flags %j to mode %s and prints its result",
    async (flags, mode, output, skipped) => {
      const { runCli } = await import("../../src/cli.js");
      const { runCoordinatedRefresh } = await import("../../src/refresh/index.js");
      const { exit, stdout } = interceptOutput();
      vi.mocked(runCoordinatedRefresh).mockResolvedValue(
        refreshResult({ mode, skipped, reason: skipped ? "fixture lease busy" : undefined }),
      );

      await runCli(["node", "ccroute", "refresh", "run", ...flags]);

      expect(runCoordinatedRefresh).toHaveBeenCalledWith(expect.objectContaining({ mode }));
      expect(stdout).toHaveBeenCalledWith(output);
      expect(exit).toHaveBeenNthCalledWith(1, 0);
    },
  );

  it.each([
    ["refresh", "run", "Refresh run complete"],
    ["deals", "refresh", "Deals+pricing refresh complete (atomic snapshots)."],
  ] as const)(
    "uses the refresh result to choose the %s %s exit code",
    async (group, command, success) => {
      const { runCli } = await import("../../src/cli.js");
      const { runCoordinatedRefresh } = await import("../../src/refresh/index.js");
      const { exit, stderr, stdout } = interceptOutput();
      vi.mocked(runCoordinatedRefresh).mockResolvedValue(
        refreshResult({
          ok: false,
          reason: "fixture failed without error details",
          preservedPrior: true,
        }),
      );

      await runCli(["node", "ccroute", group, command]);

      expect(stderr).toHaveBeenCalledWith("fixture failed without error details");
      expect(stdout).not.toHaveBeenCalledWith(success);
      expect(exit).toHaveBeenNthCalledWith(1, 1);
    },
  );

  it("reports a successful scheduled refresh as JSON with an explicit mode", async () => {
    const { runCli } = await import("../../src/cli.js");
    const { runCoordinatedRefresh } = await import("../../src/refresh/index.js");
    const { exit, stdout } = interceptOutput();
    const result = refreshResult({ mode: "scheduled" });
    vi.mocked(runCoordinatedRefresh).mockResolvedValue(result);

    await runCli(["node", "ccroute", "refresh", "run", "--scheduled", "--json"]);

    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual(result);
    expect(exit).toHaveBeenNthCalledWith(1, 0);
  });

  it("preserves the previous snapshot report when a coordinated deals refresh is skipped", async () => {
    const { runCli } = await import("../../src/cli.js");
    const { runCoordinatedRefresh } = await import("../../src/refresh/index.js");
    const { exit, stdout } = interceptOutput();
    vi.mocked(runCoordinatedRefresh).mockResolvedValue(
      refreshResult({ skipped: true, reason: "fixture backoff", preservedPrior: true }),
    );

    await runCli(["node", "ccroute", "deals", "refresh"]);

    expect(stdout).toHaveBeenCalledWith("Skipped: fixture backoff");
    expect(exit).toHaveBeenNthCalledWith(1, 0);
  });

  it("reports install errors and passes the requested schedule only to the mocked installer", async () => {
    const { runCli } = await import("../../src/cli.js");
    const { bootstrapBoth, installLaunchd, resolveCcrouteAbsolute } = await import(
      "../../src/refresh/index.js"
    );
    const { exit, stderr } = interceptOutput();
    vi.mocked(resolveCcrouteAbsolute).mockReturnValue("/synthetic/ccroute");
    vi.mocked(installLaunchd).mockReturnValue({
      ...launchd,
      ok: false,
      error: "fixture launchd failure",
    });

    await runCli(["node", "ccroute", "refresh", "install", "--hour", "7", "--minute", "15"]);

    expect(bootstrapBoth).toHaveBeenCalledOnce();
    expect(installLaunchd).toHaveBeenCalledWith({
      ccroutePath: "/synthetic/ccroute",
      hour: 7,
      minute: 15,
    });
    expect(stderr).toHaveBeenCalledWith("fixture launchd failure");
    expect(exit).toHaveBeenNthCalledWith(1, 1);
  });

  it("serializes a failed uninstall without claiming removal", async () => {
    const { runCli } = await import("../../src/cli.js");
    const { uninstallLaunchd } = await import("../../src/refresh/index.js");
    const { exit, stdout } = interceptOutput();
    const result = { ...launchd, ok: false, action: "uninstall", error: "fixture removal failed" };
    vi.mocked(uninstallLaunchd).mockReturnValue(result);

    await runCli(["node", "ccroute", "refresh", "uninstall", "--json"]);

    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual(result);
    expect(exit).toHaveBeenNthCalledWith(1, 1);
  });

  it("keeps seed bootstrap output distinct from fresh pricing", async () => {
    const { runCli } = await import("../../src/cli.js");
    const { bootstrapPricingSnapshot } = await import("../../src/refresh/index.js");
    const { exit, stdout } = interceptOutput();
    vi.mocked(bootstrapPricingSnapshot).mockReturnValue({
      ok: false,
      wrote: false,
      reason: "fixture seed unavailable",
      claimsFreshness: false,
      isSeed: true,
    });

    await runCli(["node", "ccroute", "models", "bootstrap"]);

    expect(stdout).toHaveBeenCalledWith("claimsFreshness=false wrote=false retrievedAt=n/a");
    expect(exit).toHaveBeenNthCalledWith(1, 1);
  });
});
