import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  formatValidationSummary,
  runValidationGate,
} from "../../src/orchestration/validation-gate.js";

function controlledChild() {
  const child = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  return { child: Object.assign(child, { stdout, stderr }), stdout, stderr };
}

describe("validation gate result and guard gaps", () => {
  it("reports an empty configuration as unverified without spawning", async () => {
    const spawnImpl = vi.fn();
    const result = await runValidationGate({
      config: { commands: [] },
      spawnImpl: spawnImpl as unknown as typeof spawn,
    });

    expect(result).toEqual({
      ran: false,
      passed: true,
      results: [],
      reason: "no validation commands configured",
    });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("rejects empty argv and still evaluates the next configured command", async () => {
    const { child } = controlledChild();
    const spawnImpl = vi.fn(() => {
      queueMicrotask(() => child.emit("close", 0));
      return child as unknown as ChildProcess;
    });
    const result = await runValidationGate({
      config: {
        commands: [
          { name: "invalid", argv: [] },
          { name: "next", argv: ["mock-only", "literal argument"] },
        ],
      },
      spawnImpl: spawnImpl as unknown as typeof spawn,
    });

    expect(result.ran).toBe(true);
    expect(result.passed).toBe(false);
    expect(result.results[0]).toEqual({
      name: "invalid",
      argv: [],
      exitCode: 1,
      timedOut: false,
      durationMs: 0,
      output: "invalid command spec: empty argv",
      passed: false,
    });
    expect(result.results[1]?.passed).toBe(true);
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(spawnImpl).toHaveBeenCalledWith("mock-only", ["literal argument"], {
      shell: false,
      cwd: undefined,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
  });

  it("preserves captured output on spawn error and ignores later terminal events", async () => {
    const { child, stdout, stderr } = controlledChild();
    const spawnImpl = vi.fn(() => {
      queueMicrotask(() => {
        stdout.emit("data", Buffer.from("before"));
        stderr.emit("data", Buffer.from(" failure"));
        child.emit("error", new Error("mock spawn denied"));
        child.emit("error", new Error("late error"));
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    });
    const result = await runValidationGate({
      config: { commands: [{ name: "error", argv: ["mock-only"] }] },
      spawnImpl: spawnImpl as unknown as typeof spawn,
    });

    expect(result.passed).toBe(false);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      exitCode: 1,
      timedOut: false,
      output: "before failure\nmock spawn denied",
      passed: false,
    });
  });

  it("bounds combined output and keeps a null close code failed after late events", async () => {
    const { child, stdout, stderr } = controlledChild();
    const spawnImpl = vi.fn(() => {
      queueMicrotask(() => {
        stdout.emit("data", Buffer.from("abc"));
        stderr.emit("data", Buffer.from("def"));
        stdout.emit("data", Buffer.from("discarded"));
        child.emit("close", null);
        child.emit("close", 0);
        child.emit("error", new Error("late error"));
      });
      return child as unknown as ChildProcess;
    });
    const result = await runValidationGate({
      config: {
        commands: [{ name: "bounded", argv: ["mock-only"] }],
        maxOutputBytesPerCommand: 5,
      },
      spawnImpl: spawnImpl as unknown as typeof spawn,
    });

    expect(result.passed).toBe(false);
    expect(result.results[0]).toMatchObject({
      exitCode: null,
      timedOut: false,
      output: "abcde\n...[output truncated]",
      passed: false,
    });
    expect(formatValidationSummary(result)).toContain("bounded: FAIL (exit=null,");
  });

  it("formats missing skip reasons and bounds timed-out diagnostic output", () => {
    expect(formatValidationSummary({ ran: false, passed: true, results: [] })).toBe(
      "Deterministic validation gate skipped (unknown reason).",
    );
    const summary = formatValidationSummary({
      ran: true,
      passed: false,
      results: [
        {
          name: "timeout",
          argv: ["mock-only", "argument"],
          exitCode: null,
          timedOut: true,
          durationMs: 12,
          output: `${"x".repeat(4000)}omitted`,
          passed: false,
        },
      ],
    });

    expect(summary).toBe(
      `Deterministic validation gate FAILED:\n- timeout: FAIL (exit=null, 12ms) [TIMED OUT]\n  argv: mock-only argument\n  output: ${"x".repeat(4000)}`,
    );
  });
});
