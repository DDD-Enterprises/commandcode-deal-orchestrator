import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadDefaultRoutingConfig } from "../../src/config/defaults.js";
import type { RouteDecision } from "../../src/domain/route.js";
import type { ClassifiedTask } from "../../src/domain/task.js";
import { type OrchestrateOptions, orchestrate } from "../../src/orchestration/orchestrator.js";
import type { RoleName } from "../../src/orchestration/roles.js";
import { runValidationGate } from "../../src/orchestration/validation-gate.js";
import {
  type SpawnCmdOptions,
  type SpawnCmdResult,
  spawnCommandCode,
} from "../../src/subprocess/commandcode.js";

// No real worker, validation process, git process, or private-home snapshot read is
// permitted in these lifecycle unit tests. Keep artifact serialization real.
vi.mock("../../src/subprocess/commandcode.js", () => ({ spawnCommandCode: vi.fn() }));
vi.mock("../../src/orchestration/diff.js", () => ({
  computeBoundedGitDiff: vi.fn(() => ({
    diffSummary: "fixture diff",
    fileBoundaries: ["fixture.ts"],
    truncated: false,
    available: true,
  })),
}));
vi.mock("../../src/orchestration/validation-gate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/orchestration/validation-gate.js")>()),
  runValidationGate: vi.fn(),
}));
vi.mock("../../src/orchestration/artifacts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/orchestration/artifacts.js")>()),
  copyPricingSnapshotBestEffort: vi.fn(),
}));

function envelope(role: RoleName, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    role,
    status: "success",
    summary: `${role} fixture summary`,
    artifacts: [],
    findings: [],
    ...fields,
  });
}

function reply(role: RoleName, fields: Partial<SpawnCmdResult> = {}): SpawnCmdResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: envelope(role),
    stderr: "",
    timedOut: false,
    argv: [],
    durationMs: 1,
    ...fields,
  };
}

let root: string;
let opts: OrchestrateOptions;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(runValidationGate).mockResolvedValue({ ran: false, passed: true, results: [] });
  root = mkdtempSync(join(tmpdir(), "ccroute-orchestrator-gaps-"));
  const task: ClassifiedTask = {
    originalText: "fixture task",
    cleanedText: "fixture task",
    taskClass: "complex_build",
    riskLevel: "low",
    signals: [],
    overrides: {},
    requiredCapabilities: [],
  };
  const decision: RouteDecision = {
    schemaVersion: 1,
    taskClass: "complex_build",
    profile: "balanced",
    selectedModelId: "fixture-model",
    qualityFloor: "capable",
    candidates: [],
    rejected: [],
    tieBreakRule: "fixture",
    dealAffectedSelection: false,
    pricingSnapshotAgeMs: 0,
    pricingSnapshotRetrievedAt: "2026-01-01T00:00:00Z",
    overridesApplied: [],
    explanation: "fixture",
  };
  opts = {
    cmdPath: "/never-invoked",
    config: loadDefaultRoutingConfig(),
    task,
    decision,
    apply: false,
    cwd: root,
    runDir: join(root, "run"),
    models: { advisor: "fixture-advisor" },
    flags: { noPlanner: true, noReviewer: true, skipValidation: true },
  };
  opts.config.orchestration.maxFormatRepairs = 1;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fakeWorker(fn: (call: SpawnCmdOptions, index: number) => SpawnCmdResult) {
  let index = 0;
  return vi.fn(async (call: SpawnCmdOptions) => fn(call, index++));
}

function manifest() {
  return JSON.parse(readFileSync(join(opts.runDir, "manifest.json"), "utf8")) as {
    status: string;
    roles: string[];
    blockedReason: string | null;
  };
}

describe("orchestrator remaining failure and lifecycle guards", () => {
  it.each([
    ["planner", "PLANNER_FAILED", 0, 2],
    ["advisor", "ADVISOR_FAILED", null, 1],
    ["executor", "EXECUTOR_FAILED", 0, 2],
    ["reviewer", "REVIEWER_FAILED", null, 1],
  ] as const)(
    "finalizes %s timeout without running later roles",
    async (role, status, code, exit) => {
      opts.flags = { noPlanner: false, noReviewer: false, skipValidation: true };
      const worker = fakeWorker((call) =>
        call.role === role
          ? reply(role, { timedOut: true, exitCode: code })
          : reply(call.role as RoleName),
      );
      opts.spawnImpl = worker;
      const result = await orchestrate(opts);
      expect(result.exitCode).toBe(exit);
      expect(result.blockedReason).toBe("timeout");
      expect(manifest().status).toBe(status);
      expect(worker.mock.calls.at(-1)?.[0].role).toBe(role);
      expect(manifest().roles).not.toContain(role);
      expect(readFileSync(join(opts.runDir, `${role}-raw-0.txt`), "utf8")).toBe(envelope(role));
    },
  );

  it("records planner revision timeout after advisor feedback", async () => {
    opts.flags.noPlanner = false;
    const worker = fakeWorker((call, index) => {
      const role = call.role as RoleName;
      if (role === "advisor") {
        return reply(role, { stdout: envelope(role, { decision: "PLAN_REQUIRES_REVISION" }) });
      }
      return reply(role, index === 2 ? { timedOut: true, exitCode: 0 } : {});
    });
    opts.spawnImpl = worker;
    const result = await orchestrate(opts);
    expect(result.exitCode).toBe(2);
    expect(manifest().status).toBe("PLANNER_REVISION_FAILED");
    expect(worker.mock.calls.map(([call]) => call.role)).toEqual(["planner", "advisor", "planner"]);
    expect(worker.mock.calls[1]?.[0].stdinText).toContain("planner fixture summary");
    expect(worker.mock.calls[2]?.[0].stdinText).toContain("PLAN_REQUIRES_REVISION");
  });

  it("repairs semantic role mismatch and records ordered telemetry and null exit fallback", async () => {
    opts.telemetryEnabled = true;
    opts.telemetryPath = join(root, "events.jsonl");
    opts.flags.maxTurns = 3;
    const worker = fakeWorker((_call, index) =>
      reply("executor", {
        stdout: index === 0 ? envelope("planner") : envelope("executor", { status: "failure" }),
        exitCode: null,
      }),
    );
    opts.spawnImpl = worker;
    const result = await orchestrate(opts);
    expect(result.roles.executor?.status).toBe("failure");
    expect(worker).toHaveBeenCalledTimes(2);
    expect(worker.mock.calls[1]?.[0].stdinText).toContain("role mismatch");
    expect(worker.mock.calls[1]?.[0].maxTurns).toBe(3);
    const events = readFileSync(opts.telemetryPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.map((event) => event.event)).toEqual(["role_start", "repair", "role_end"]);
    expect(events[2].success).toBe(false);
    expect(manifest().status).toBe("OK");
  });

  it("honors the default worker seam without calling an actual subprocess", async () => {
    vi.mocked(spawnCommandCode).mockResolvedValue(reply("executor"));
    opts.telemetryEnabled = true;
    // Enabled telemetry without a path must not write an implicit global log.
    const result = await orchestrate(opts);
    expect(result.exitCode).toBe(0);
    expect(spawnCommandCode).toHaveBeenCalledOnce();
    expect(manifest().roles).toEqual(["executor"]);
  });

  it("fails repair without rerunning validation or reviewing stale results", async () => {
    opts.flags.noReviewer = false;
    opts.apply = true;
    opts.unsafeYolo = true;
    const worker = fakeWorker((call) => {
      const role = call.role as RoleName;
      if (role === "reviewer") {
        return reply(role, { stdout: envelope(role, { decision: "REPAIR_REQUIRED" }) });
      }
      return reply(role, role === "repair" ? { timedOut: true } : {});
    });
    opts.spawnImpl = worker;
    const result = await orchestrate(opts);
    expect(result.exitCode).toBe(4);
    expect(manifest().status).toBe("REPAIR_FAILED");
    expect(result.blockedReason).toBe("timeout");
    expect(runValidationGate).toHaveBeenCalledOnce();
    expect(worker.mock.calls.map(([call]) => call.role)).toEqual([
      "executor",
      "reviewer",
      "repair",
    ]);
    expect(worker.mock.calls[2]?.[0]).toMatchObject({ autoAccept: true, unsafeYolo: true });
    expect(worker.mock.calls[1]?.[0].autoAccept).toBe(false);
  });

  it("persists reviewer BLOCKED reason and never starts repair", async () => {
    opts.flags.noReviewer = false;
    opts.spawnImpl = fakeWorker((call) => {
      const role = call.role as RoleName;
      return reply(role, {
        stdout: envelope(
          role,
          role === "reviewer" ? { decision: "BLOCKED", summary: "unsafe plan" } : {},
        ),
      });
    });
    const result = await orchestrate(opts);
    expect(result.exitCode).toBe(5);
    expect(result.blockedReason).toBe("unsafe plan");
    expect(manifest()).toMatchObject({ status: "BLOCKED", roles: ["executor", "reviewer"] });
  });

  it("finalizes a packet budget violation before any worker or validation call", async () => {
    opts.config.security.maxPromptBytes = 1;
    const worker = fakeWorker((call) => reply(call.role as RoleName));
    opts.spawnImpl = worker;
    const result = await orchestrate(opts);
    expect(result.exitCode).toBe(8);
    expect(result.blockedReason).toContain("maxPromptBytes=1");
    expect(manifest()).toMatchObject({ status: "ROLE_PACKET_TOO_LARGE", roles: [] });
    expect(worker).not.toHaveBeenCalled();
    expect(runValidationGate).not.toHaveBeenCalled();
  });

  it("propagates unexpected worker rejection instead of reporting orchestration success", async () => {
    const failure = new Error("injected worker failure");
    opts.spawnImpl = vi.fn(async () => {
      throw failure;
    });
    await expect(orchestrate(opts)).rejects.toBe(failure);
    expect(runValidationGate).not.toHaveBeenCalled();
  });
});
