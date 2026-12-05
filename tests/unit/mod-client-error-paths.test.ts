import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCcrouteMod } from "../../src/integrations/commandcode-mod/index.js";
import {
  decideRoute,
  resolveCcrouteInvocation,
} from "../../src/integrations/commandcode-mod/router-client.js";
import type {
  ModApi,
  ModHooks,
  RouteClientResult,
} from "../../src/integrations/commandcode-mod/types.js";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  exists: vi.fn(),
  plan: vi.fn(),
  status: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  existsSync: mocks.exists,
}));
vi.mock("../../src/refresh/session-start.js", () => ({
  planSessionStartRefresh: mocks.plan,
  oneLineRefreshStatus: mocks.status,
  spawnNonblockingRefresh: mocks.refresh,
}));

function childProcess() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
    unref: vi.fn(),
  });
  mocks.spawn.mockReturnValue(child);
  return child;
}

function host(
  decide = vi.fn<() => Promise<RouteClientResult>>().mockResolvedValue({
    ok: false,
    latencyMs: 0,
    cause: "unknown",
    errorMessage: "offline failure",
  }),
  env: NodeJS.ProcessEnv = {},
) {
  let hooks: ModHooks = {};
  const api: ModApi = {
    name: "test",
    cwd: "/offline",
    hooks: (value) => {
      hooks = value;
      return { dispose() {} };
    },
    addCommand: vi.fn(() => ({ dispose() {} })),
    on: vi.fn(() => ({ dispose() {} })),
    setModel: vi.fn(),
    setEffort: vi.fn(),
    ui: { notify: vi.fn() },
  };
  createCcrouteMod({ commandCodeVersion: "1.4.1", telemetryEnabled: false, decide, env })(api);
  return { api, hooks, decide };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.exists.mockReturnValue(false);
  mocks.plan.mockReturnValue({ shouldAttempt: false });
  mocks.status.mockReturnValue("ccroute refresh: no successful run yet");
});
afterEach(() => {
  vi.useRealTimers();
});

describe("offline router client guard coverage", () => {
  it("uses PATH fallback when neither package CLI exists and ignores blank overrides", () => {
    expect(resolveCcrouteInvocation({ CCROUTE_BIN: "  " })).toEqual({
      command: "ccroute",
      prefixArgs: [],
    });
    expect(mocks.exists).toHaveBeenCalledTimes(2);
  });

  it("bounds the timeout to one millisecond and ignores late close/error events", async () => {
    vi.useFakeTimers();
    const child = childProcess();
    const pending = decideRoute({
      taskText: "offline",
      timeoutMs: 0,
      ccrouteCommand: { command: "mock-only" },
    });
    await vi.advanceTimersByTimeAsync(1);
    child.emit("close", 0);
    child.emit("error", new Error("late spawn failure"));
    expect(await pending).toMatchObject({
      ok: false,
      cause: "timeout",
      errorMessage: "ccroute decide exceeded 1ms",
    });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("preserves the first spawn failure and captured stderr despite a later exit", async () => {
    const child = childProcess();
    const pending = decideRoute({ taskText: "offline", ccrouteCommand: { command: "mock-only" } });
    child.stderr.emit("data", Buffer.from("diagnostic"));
    child.emit("error", new Error("unavailable"));
    child.emit("close", 2);
    expect(await pending).toMatchObject({
      ok: false,
      cause: "spawn",
      raw: "diagnostic",
      errorMessage: "unavailable",
    });
  });

  it("maps nonzero output messages deterministically and falls back to the exit code", async () => {
    for (const [stdout, stderr, code, cause, message] of [
      ["", "timed out", 2, "timeout", "timed out"],
      ["no_eligible route", "", 2, "no_eligible_route", "no_eligible route"],
      ["", "spawn not found", 2, "spawn", "spawn not found"],
      ["", "", null, "unknown", "exit null"],
      ["inventory", "override unavailable", 2, "unavailable_override", "override unavailable"],
    ] as const) {
      const child = childProcess();
      const pending = decideRoute({
        taskText: "offline",
        ccrouteCommand: { command: "mock-only" },
      });
      child.stdout.emit("data", stdout);
      child.stderr.emit("data", stderr);
      child.emit("close", code);
      expect(await pending).toMatchObject({
        ok: false,
        cause,
        errorMessage: message,
        raw: stdout || stderr,
      });
    }
  });

  it("rejects null, schema-invalid, and non-JSON successful subprocess output", async () => {
    for (const output of [
      "null",
      '{"decision":{"schemaVersion":1,"selectedModelId":""}}',
      "not JSON",
    ]) {
      const child = childProcess();
      const pending = decideRoute({
        taskText: "offline",
        ccrouteCommand: { command: "mock-only" },
      });
      child.stdout.emit("data", output);
      child.emit("close", 0);
      expect(await pending).toMatchObject({ ok: false, cause: "malformed_json", raw: output });
    }
  });

  it("accepts chunked output and passes explicit options as arguments without a shell", async () => {
    const child = childProcess();
    const env = { OFFLINE_TEST: "1" };
    const pending = decideRoute({
      taskText: "literal ; text",
      profile: "balanced",
      model: "fixture/model",
      env,
      ccrouteCommand: { command: "mock-only", prefixArgs: ["fixture.js"] },
    });
    child.stdout.emit("data", Buffer.from('{"decision":{"schemaVersion":1,'));
    child.stdout.emit("data", '"selectedModelId":"fixture/model"},"task":null}');
    child.emit("close", 0);
    expect(await pending).toMatchObject({ ok: true, modelId: "fixture/model", task: null });
    expect(mocks.spawn).toHaveBeenCalledWith(
      "mock-only",
      [
        "fixture.js",
        "decide",
        "--json",
        "--profile",
        "balanced",
        "--model",
        "fixture/model",
        "literal ; text",
      ],
      { shell: false, env, stdio: ["ignore", "pipe", "pipe"] },
    );
  });
});

describe("offline Mod adapter guard coverage", () => {
  it("does not start refresh when the planner declines", async () => {
    const { hooks } = host();
    await hooks.onSessionStart?.({ source: "test" });
    expect(mocks.plan).toHaveBeenCalledWith({ routingEnabled: true });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("routes a refresh through the configured binary and surfaces the last error", async () => {
    mocks.plan.mockReturnValue({ shouldAttempt: true });
    mocks.status.mockReturnValue("ccroute refresh last error: offline fixture");
    const env = { CCROUTE_BIN: "/mock-only/ccroute" };
    const { hooks, api } = host(undefined, env);
    await hooks.onSessionStart?.({ source: "test" });
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith({
      ccroutePath: "/mock-only/ccroute",
      env,
    });
    expect(api.ui.notify).toHaveBeenCalledWith(
      "ccroute refresh last error: offline fixture",
      "warning",
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("keeps the session usable when refresh planning or status fails", async () => {
    const { hooks } = host();
    mocks.plan.mockImplementationOnce(() => {
      throw new Error("offline planner failure");
    });
    expect(() => hooks.onSessionStart?.({ source: "test" })).not.toThrow();
    mocks.status.mockImplementationOnce(() => {
      throw new Error("offline status failure");
    });
    expect(() => hooks.onSessionStart?.({ source: "test" })).not.toThrow();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("strips opt-out markers without deciding and accepts missing tool input defensively", async () => {
    const { hooks, decide, api } = host();
    expect(await hooks.transformInput?.({ text: "!route-off preserve task" })).toEqual({
      action: "transform",
      text: "preserve task",
    });
    expect(
      await hooks.beforeToolCall?.({
        toolName: "read_file",
        input: undefined as unknown as Record<string, unknown>,
      }),
    ).toBeUndefined();
    expect(decide).not.toHaveBeenCalled();
    expect(api.setModel).not.toHaveBeenCalled();
  });

  it("handles failed explicit model selection without forwarding the task", async () => {
    const { hooks, api } = host();
    const result = await hooks.transformInput?.({ text: "!model=fixture/model do task" });
    expect(result).toMatchObject({
      action: "handled",
      message: expect.stringContaining("offline failure"),
    });
    expect(api.setModel).not.toHaveBeenCalled();
  });

  it("applies returned effort and tolerates a headless warning UI", async () => {
    const decide = vi
      .fn<() => Promise<RouteClientResult>>()
      .mockResolvedValueOnce({ ok: true, modelId: "fixture/model", effort: "low", latencyMs: 1 })
      .mockResolvedValueOnce({
        ok: false,
        latencyMs: 0,
        cause: "timeout",
        errorMessage: "offline",
      });
    const { hooks, api } = host(decide);
    expect(await hooks.transformInput?.({ text: "task" })).toEqual({ action: "continue" });
    expect(api.setEffort).toHaveBeenCalledExactlyOnceWith("low");
    vi.mocked(api.ui.notify).mockImplementation(() => {
      throw new Error("headless");
    });
    expect(await hooks.transformInput?.({ text: "!cheap task" })).toEqual({
      action: "transform",
      text: "task",
    });
    expect(api.setModel).toHaveBeenCalledTimes(1);
  });
});
