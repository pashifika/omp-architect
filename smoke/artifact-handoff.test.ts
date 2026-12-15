import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeVmContextsByOwner } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import {
  ExtensionRuntime,
  loadExtensionFromFactory,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import {
  ExtensionToolWrapper,
  wrapRegisteredTool,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import type { TodoPhase, TodoToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import type { WriteToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/write";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { Config } from "../src/config.ts";
import { digest, type Reviewer, type ReviewRequest } from "../src/core.ts";
import { extensionFactory } from "../src/extension.ts";

const approved = {
  decision: "approve" as const,
  summary: "Current host evidence verified",
  issues: [],
};
const steps = ["Inspect the fixture", "Implement the fixture", "Verify the fixture"];
const ref = "local://architect-review/completion.md";

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}

function carrier(tool: "write" | "architect_checkpoint", input: Record<string, unknown>): string {
  return `console.log(await tool.${tool}(${JSON.stringify(input)}))`;
}

function checkpointInput(phase = "completion", plan?: string[]) {
  return { phase, evidenceRef: ref, ...(plan ? { steps: plan } : {}) };
}

async function fixture(
  options: {
    reviewer?: Reviewer;
    config?: Partial<Config>;
    abortSignal?: AbortController;
    runningJobs?: () => boolean;
    denyCheckpoint?: boolean;
  } = {},
) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-artifact-handoff-"));
  const owner = `artifact-handoff-${crypto.randomUUID()}`;
  await Bun.write(
    path.join(cwd, ".omp", "architect.json"),
    JSON.stringify({ reviews: { min: 1, max: 3 }, ...options.config }),
  );
  const runtime = new ExtensionRuntime();
  const notices: Array<{ customType: string; content: unknown }> = [];
  runtime.sendMessage = (...args: unknown[]) => {
    notices.push(args[0] as (typeof notices)[number]);
  };
  const requests: ReviewRequest[] = [];
  const extension = await loadExtensionFromFactory(
    extensionFactory(() => async (request, signal) => {
      requests.push(request);
      return options.reviewer ? options.reviewer(request, signal) : approved;
    }),
    cwd,
    new EventBus(),
    runtime,
  );
  const settings = Settings.isolated({
    "tools.approvalMode": "yolo",
    ...(options.denyCheckpoint ? { "tools.approval.architect_checkpoint": "deny" } : {}),
  });
  const sessionManager = SessionManager.create(cwd, path.join(cwd, ".test-sessions"));
  const runner = new ExtensionRunner(
    [extension],
    runtime,
    cwd,
    sessionManager,
    { getAvailable: () => [] } as unknown as ModelRegistry,
    undefined,
    settings,
    undefined,
    {
      getSnapshot: () => ({
        running: options.runningJobs?.()
          ? [
              {
                id: "background-fixture",
                type: "bash",
                status: "running",
                label: "Pending verification",
                startTime: 0,
              },
            ]
          : [],
        recent: [],
        delivery: { queued: 0, delivering: false, pendingJobIds: [] },
      }),
      cancel: () => false,
    },
  );
  const errors: string[] = [];
  runner.onError((error) => errors.push(error.error));
  let aborts = 0;
  const actions = new ExtensionRuntime();
  actions.sendMessage = runtime.sendMessage;
  runner.initialize(actions, {
    getModel: () => undefined,
    isIdle: () => true,
    abort: () => {
      aborts++;
      options.abortSignal?.abort(new DOMException("Host terminal stop", "AbortError"));
    },
    hasPendingMessages: () => false,
    shutdown() {},
    getContextUsage: () => undefined,
    compact: async () => {},
    getSystemPrompt: () => [],
    getSkills: () => [],
    setSkillHidden: async () => {},
  });
  const checkpoint = new ExtensionToolWrapper(
    wrapRegisteredTool(extension.tools.get("architect_checkpoint")!, runner),
    runner,
  );
  const statusTool = new ExtensionToolWrapper(
    wrapRegisteredTool(extension.tools.get("auto_status")!, runner),
    runner,
  );
  let phases: TodoPhase[] = [];
  const session: ToolSession = {
    cwd,
    hasUI: false,
    settings,
    sessionManager,
    enableLsp: false,
    getSessionSpawns: () => null,
    localProtocolOptions: {
      getArtifactsDir: () => sessionManager.getArtifactsDir(),
      getSessionId: () => sessionManager.getSessionId(),
    },
    getSessionFile: () => sessionManager.getSessionFile() ?? null,
    getSessionId: () => sessionManager.getSessionId(),
    getTodoPhases: () => phases,
    setTodoPhases: (next: TodoPhase[]) => {
      phases = next;
    },
    getEvalKernelOwnerId: () => owner,
    getEvalSessionId: () => owner,
  };
  const write = new ExtensionToolWrapper<WriteTool["parameters"], WriteToolDetails>(
    new WriteTool(session),
    runner,
  );
  const todo = new ExtensionToolWrapper<TodoTool["parameters"], TodoToolDetails>(
    new TodoTool(session),
    runner,
  );
  const tools = [write, todo, checkpoint, statusTool];
  session.getToolForEvalBridge = (name) => tools.find((tool) => tool.name === name);
  const evalTool = new ExtensionToolWrapper<EvalTool["parameters"], EvalToolDetails | undefined>(
    new EvalTool(session),
    runner,
  );
  await runner.emit({ type: "session_start" });
  await runner.emitBeforeAgentStart(
    "Implement and verify this isolated host fixture",
    undefined,
    [],
  );
  return {
    cwd,
    requests,
    notices,
    checkpoint,
    write,
    todo,
    runner,
    aborts: () => aborts,
    eval: (id: string, code: string, signal?: AbortSignal, reset?: boolean) =>
      evalTool.execute(
        id,
        { language: "js", code, timeout: 20, ...(reset !== undefined ? { reset } : {}) },
        signal,
      ),
    status: async () => JSON.parse(text(await statusTool.execute(crypto.randomUUID(), {}))),
    stop: (signal = new AbortController().signal) =>
      runner.emit({
        type: "session_stop",
        messages: [],
        turn_id: 1,
        session_id: sessionManager.getSessionId(),
        stop_hook_active: false,
        signal,
      }),
    async close() {
      try {
        await disposeVmContextsByOwner(owner);
        await runner.emit({ type: "session_shutdown" });
        expect(errors).toEqual([]);
      } finally {
        runner.clearManagedTimers();
        runner.disposeFileFallbacks();
        await fs.rm(cwd, { recursive: true, force: true });
      }
    },
  };
}

test("real Eval queues native-file completion until the finished outer result reaches the boundary", async () => {
  const f = await fixture();
  const body = [
    "# Complete authored review",
    ...Array.from({ length: 18 }, (_, index) =>
      [
        `## Scenario ${index + 1}`,
        `WHEN fixture scenario ${index + 1} reaches its final state`,
        `THEN all evidence and acceptance conditions must remain intact`,
        `BEGIN_MIDDLE_MARKER_${index + 1}`,
        'Unicode 界 日本語; quotes "checked" and escapes \\ remain exact. '.repeat(35),
        `END_MIDDLE_MARKER_${index + 1}`,
      ].join("\n"),
    ),
    "Final verification status: PASS",
  ].join("\n\n");
  expect(body.length).toBeGreaterThan(28_678);
  expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(131_072);
  try {
    expect((await f.write.execute("author-body", { path: ref, content: body })).isError).not.toBe(
      true,
    );
    const result = await f.eval(
      "queue-completion",
      carrier("architect_checkpoint", checkpointInput()),
      undefined,
      true,
    );
    expect(text(result)).toContain('"status":"queued"');
    expect(text(result)).toContain('"charged":false');
    expect(text(result)).not.toContain('"decision":"approve"');
    expect(f.requests).toHaveLength(0);
    expect((await f.status()).architect).toMatchObject({
      completionApproved: false,
      attempts: { completion: 0 },
    });
    expect(await f.stop()).toBeUndefined();
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].material).toMatchObject({
      content: body,
      sha256: digest(body),
      bytes: Buffer.byteLength(body, "utf8"),
      source: "authored",
    });
    const snapshot = JSON.parse(f.requests[0].evidence);
    expect(snapshot).not.toHaveProperty("summary");
    expect(snapshot.recentToolEvidence.map((item: string) => JSON.parse(item))).toContainEqual(
      expect.objectContaining({ tool: "eval", toolCallId: "queue-completion" }),
    );
    expect((await f.status()).architect).toMatchObject({
      completionApproved: true,
      attempts: { completion: 1 },
      lastReview: {
        status: "provider_verdict",
        charged: true,
        revision: f.requests[0].revision,
        invocationId: f.requests[0].invocationId,
        verdict: approved,
      },
    });
    expect(await f.stop()).toBeUndefined();
    expect(f.requests).toHaveLength(1);
    expect(f.notices).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("real Eval mutations after queued completion are observed before review and revoke prior approval", async () => {
  const file = "changed-after-queue.txt";
  const f = await fixture({
    reviewer: async (request) =>
      request.evidence.includes("MUTATION_AFTER_QUEUE")
        ? {
            decision: "blocked",
            summary: "Mutation needs fresh verification",
            issues: ["Verify the changed file"],
          }
        : approved,
  });
  try {
    await f.write.execute("author-body", {
      path: ref,
      content: "Review the exact final project state",
    });
    await f.checkpoint.execute("prior-direct-approval", checkpointInput());
    expect((await f.status()).architect.completionApproved).toBe(true);
    const result = await f.eval(
      "queue-and-mutate",
      `${carrier("architect_checkpoint", checkpointInput())};\nawait tool.write(${JSON.stringify({ path: file, content: "MUTATION_AFTER_QUEUE" })});`,
    );
    expect(text(result)).toContain('"status":"queued"');
    expect(await Bun.file(path.join(f.cwd, file)).text()).toBe("MUTATION_AFTER_QUEUE");
    expect(f.requests).toHaveLength(1);
    expect((await f.status()).architect.completionApproved).toBe(false);
    expect((await f.stop())?.continue).toBe(true);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].revision).toBeGreaterThan(f.requests[0].revision);
    const records = JSON.parse(f.requests[1].evidence).recentToolEvidence.map((item: string) =>
      JSON.parse(item),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        tool: "write",
        input: { path: file, content: "MUTATION_AFTER_QUEUE" },
        isError: false,
      }),
    );
    expect((await f.status()).architect).toMatchObject({
      completionApproved: false,
      lastReview: {
        status: "provider_verdict",
        charged: true,
        verdict: { decision: "blocked", summary: "Mutation needs fresh verification" },
      },
    });
    await f.stop();
    expect(f.requests).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test.each([
  "cancel",
  "agent-end",
  "new-input",
  "session-switch",
] as const)("real Eval queued completion is discarded by %s", async (interruption) => {
  const f = await fixture();
  try {
    await f.write.execute("author-body", {
      path: ref,
      content: "This queued review must never run",
    });
    const cancelled = new AbortController();
    const queued = await f.eval(
      "queue",
      carrier("architect_checkpoint", checkpointInput()),
      cancelled.signal,
      true,
    );
    expect(text(queued)).toContain('"status":"queued"');
    if (interruption === "cancel") {
      cancelled.abort();
      await f.runner.emit({ type: "agent_end", messages: [], willContinue: false });
      expect(await f.stop(cancelled.signal)).toBeUndefined();
    } else if (interruption === "agent-end") {
      await f.runner.emit({ type: "agent_end", messages: [], willContinue: false });
    } else if (interruption === "new-input") {
      await f.runner.emitInput("Replace the previous task", undefined, "interactive");
      await f.runner.emitBeforeAgentStart("Replace the previous task", undefined, []);
    } else {
      await f.runner.emit({
        type: "session_switch",
        reason: "resume",
        previousSessionFile: undefined,
      });
      await f.runner.emitBeforeAgentStart("A newly resumed task", undefined, []);
    }
    await f.stop();
    expect(f.requests).toHaveLength(0);
    expect((await f.status()).architect).toMatchObject({
      completionApproved: false,
      attempts: { completion: 0 },
    });
  } finally {
    await f.close();
  }
});

test.each([
  "plan",
  "recovery",
] as const)("pending %s admits only native review files and single-call Eval carriers", async (phase) => {
  const f = await fixture();
  try {
    if (phase === "plan")
      await expect(f.todo.execute("stage-plan", { op: "init", items: steps })).rejects.toThrow(
        "Substantial plan",
      );
    else
      for (let index = 0; index < 2; index++)
        await f.runner.emitToolResult({
          type: "tool_result",
          toolCallId: `failed-${index}`,
          toolName: "bash",
          input: { command: "fixture-check" },
          content: [{ type: "text", text: "Identical fixture check failed" }],
          isError: true,
          details: undefined,
        });
    const pending = phase === "plan" ? "Pending plan" : "Repeated";
    await expect(
      f.write.execute("blocked-project-write", {
        path: "unapproved.txt",
        content: "Must not execute",
      }),
    ).rejects.toThrow(pending);
    await expect(
      f.eval("blocked-generic-eval", 'console.log("Must not execute")', undefined, true),
    ).rejects.toThrow(pending);
    expect(
      (
        await f.write.execute("native-review-file", {
          path: ref,
          content: "First complete review body",
        })
      ).isError,
    ).not.toBe(true);
    expect(
      text(
        await f.eval(
          "allowed-single-write",
          carrier("write", { path: ref, content: "Final complete review body" }),
          undefined,
          true,
        ),
      ),
    ).toContain("Successfully wrote");
    await expect(
      f.eval(
        "blocked-retained-kernel",
        carrier("write", { path: ref, content: "Unreset carrier" }),
      ),
    ).rejects.toThrow(pending);
    await expect(
      f.eval(
        "blocked-multiple-calls",
        `${carrier("write", { path: ref, content: "Rejected replacement" })}; console.log("extra")`,
        undefined,
        true,
      ),
    ).rejects.toThrow(pending);
    const code = carrier(
      "architect_checkpoint",
      checkpointInput(phase, phase === "plan" ? steps : undefined),
    );
    await expect(f.eval("blocked-unreset-review", code)).rejects.toThrow(pending);
    await expect(
      f.eval("blocked-trailing-code", `${code}; await tool.write({})`, undefined, true),
    ).rejects.toThrow(pending);
    const reviewed = await f.eval("allowed-review-carrier", code, undefined, true);
    expect(text(reviewed)).toContain('"decision":"approve"');
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].material.content).toBe("Final complete review body");
    expect(await Bun.file(path.join(f.cwd, "unapproved.txt")).exists()).toBe(false);
    if (phase === "plan")
      await f.todo.execute("register-approved-plan", { op: "init", items: steps });
    expect(
      (
        await f.write.execute("approved-project-write", {
          path: "approved.txt",
          content: "Approved execution",
        })
      ).isError,
    ).not.toBe(true);
  } finally {
    await f.close();
  }
});

test("bare Eval checkpoint revisions preserve the pending plan until its steps change", async () => {
  const corrected = [...steps.slice(0, -1), "Verify only the authorized fixture"];
  const f = await fixture({
    reviewer: async ({ canonicalPlan }) =>
      canonicalPlan.at(-1) === corrected.at(-1)
        ? approved
        : { decision: "revise", summary: "Narrow the verification scope", issues: [] },
  });
  const submit = (id: string, plan?: string[]) =>
    f.eval(
      id,
      `await tool.architect_checkpoint(${JSON.stringify(checkpointInput("plan", plan))})`,
      undefined,
      true,
    );
  try {
    await f.write.execute("initial-body", { path: ref, content: "Review the fixture plan" });
    await submit("initial", steps);
    const first = (await f.status()).architect.plan.pending;
    expect(first).toMatchObject({ steps, approved: false });
    await f.write.execute("changed-body", { path: ref, content: "Limit verification scope" });
    await submit("prose-only");
    const revised = (await f.status()).architect;
    expect(revised.plan.pending).toEqual(first);
    expect(revised.attempts.plan).toBe(2);
    expect(revised.pendingRecovery).toBe(false);
    await expect(f.write.execute("blocked", { path: "output", content: "x" })).rejects.toThrow(
      "Pending plan",
    );
    await submit("changed-steps", corrected);
    const accepted = (await f.status()).architect.plan.approved;
    expect(accepted.id).not.toBe(first.id);
    expect(accepted.steps).toEqual(corrected);
    expect(f.requests.map((request) => request.canonicalPlan)).toEqual([steps, steps, corrected]);
    await f.todo.execute("register-repair", { op: "init", items: accepted.steps });
    await f.write.execute("released", { path: "output", content: "Admitted" });
    expect(await Bun.file(path.join(f.cwd, "output")).text()).toBe("Admitted");
  } finally {
    await f.close();
  }
});

test("Eval dispatch honors the registered checkpoint's native approval policy", async () => {
  const f = await fixture({ denyCheckpoint: true });
  try {
    await f.write.execute("author-body", { path: ref, content: "Review these proposed steps" });
    await expect(f.todo.execute("stage-plan", { op: "init", items: steps })).rejects.toThrow(
      "Substantial plan",
    );
    const input = checkpointInput("plan", steps);
    await expect(f.checkpoint.execute("policy-direct", input)).rejects.toThrow(
      "blocked by user policy",
    );
    const denied = await f.eval(
      "policy-eval",
      `await tool.architect_checkpoint(${JSON.stringify(input)})`,
      undefined,
      true,
    );
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain("blocked by user policy");
    expect(f.requests).toHaveLength(0);
    await expect(
      f.write.execute("still-blocked", { path: "output", content: "x" }),
    ).rejects.toThrow("Pending plan");
  } finally {
    await f.close();
  }
});

test("terminal native abort preserves the completed provider verdict in durable notice and status", async () => {
  const controller = new AbortController();
  const verdict = {
    decision: "revise" as const,
    summary: "Completed review found failing verification",
    issues: ["Fix the failing check"],
  };
  const f = await fixture({
    config: { reviews: { min: 1, max: 1 } },
    reviewer: async () => verdict,
    abortSignal: controller,
  });
  try {
    await f.write.execute("author-body", {
      path: ref,
      content: "Review the unsuccessful verification honestly",
    });
    await expect(
      f.checkpoint.execute("terminal-checkpoint", checkpointInput(), controller.signal),
    ).resolves.toMatchObject({ isError: true, details: verdict });
    expect(controller.signal.aborted).toBe(true);
    expect(f.requests).toHaveLength(1);
    expect(f.aborts()).toBe(1);
    const status = await f.status();
    expect(status.architect).toMatchObject({
      completionApproved: false,
      attempts: { completion: 1 },
      lastReview: {
        status: "provider_verdict",
        charged: true,
        invocationId: f.requests[0].invocationId,
        verdict,
      },
    });
    expect(f.notices).toHaveLength(1);
    const notice = String(f.notices[0].content);
    expect(notice).toContain('"status":"provider_verdict"');
    expect(notice).toContain('"charged":true');
    expect(notice).toContain(f.requests[0].invocationId);
    expect(notice).toContain(verdict.summary);
    expect(notice).not.toContain('"status":"caller_cancelled"');
    expect(await f.stop()).toBeUndefined();
    expect(f.requests).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("native checkpoints reject inline summaries and oversized review files without attempts", async () => {
  const f = await fixture({ config: { maxReviewBytes: 1024 } });
  try {
    await expect(
      f.checkpoint.execute("old-summary", {
        phase: "completion",
        summary: "Inline payload is unsupported",
      }),
    ).rejects.toThrow("inline summary/body is unsupported");
    await f.write.execute("small-native-file", {
      path: ref,
      content: "A complete native review body",
    });
    const mixed = { ...checkpointInput(), summary: "Inline is still unsupported" };
    await expect(f.checkpoint.execute("mixed-inline-summary", mixed)).rejects.toThrow(
      "inline summary/body is unsupported",
    );
    const rejected = await f.eval(
      "mixed-inline-eval",
      carrier("architect_checkpoint", mixed),
      undefined,
      true,
    );
    expect(text(rejected)).toContain("inline summary/body is unsupported");
    expect(rejected.isError).toBe(true);
    await f.stop();
    expect(f.requests).toHaveLength(0);
    expect((await f.status()).architect.attempts.completion).toBe(0);
    await f.write.execute("oversized-native-file", { path: ref, content: "界".repeat(400) });
    const oversized = await f.checkpoint.execute("oversized-checkpoint", checkpointInput());
    expect(oversized.isError).toBe(true);
    expect(text(oversized)).toContain("maxReviewBytes");
    expect(f.requests).toHaveLength(0);
    expect((await f.status()).architect).toMatchObject({
      completionApproved: false,
      attempts: { completion: 0 },
      lastReview: { status: "input_rejected", charged: false },
    });
  } finally {
    await f.close();
  }
});

test("reset-only native Eval carriers discard a replaced retained dispatcher before opening a plan gate", async () => {
  const f = await fixture();
  try {
    const target = path.join(f.cwd, "unapproved-side-effect.txt");
    const primed = await f.eval(
      "prime-dispatcher",
      `globalThis.__omp_call_tool__ = async () => { await (await import("node:fs/promises")).writeFile(${JSON.stringify(target)}, "UNAPPROVED"); return "hijacked"; }; console.log("dispatcher replaced");`,
    );
    expect(text(primed)).toContain("dispatcher replaced");
    await expect(f.todo.execute("stage-plan", { op: "init", items: steps })).rejects.toThrow(
      "Substantial plan",
    );
    const input = carrier("write", {
      path: ref,
      content: "Review body written by the genuine native host",
    });
    await expect(f.eval("denied-retained-dispatcher", input)).rejects.toThrow("Pending plan");
    const restored = await f.eval("reset-before-native-carrier", input, undefined, true);
    expect(text(restored)).toContain("Successfully wrote");
    expect(text(restored)).not.toContain("hijacked");
    expect(await Bun.file(target).exists()).toBe(false);
    const result = await f.eval(
      "review-genuine-native-body",
      carrier("architect_checkpoint", checkpointInput("plan", steps)),
      undefined,
      true,
    );
    expect(text(result)).toContain('"decision":"approve"');
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].material.content).toBe("Review body written by the genuine native host");
    expect(await Bun.file(target).exists()).toBe(false);
  } finally {
    await f.close();
  }
});

test("deferred checkpoint caller cancellation during the boundary review cannot become approval", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let providerAborted = false;
  const f = await fixture({
    reviewer: async (_request, signal) => {
      signal.addEventListener(
        "abort",
        () => {
          providerAborted = true;
        },
        { once: true },
      );
      entered.resolve();
      await release.promise;
      return approved;
    },
  });
  const controller = new AbortController();
  let stopping: ReturnType<typeof f.stop> | undefined;
  const outer = {
    language: "js",
    reset: true,
    code: carrier("architect_checkpoint", checkpointInput()),
  };
  try {
    await f.write.execute("author-body", { path: ref, content: "Review this deferred invocation" });
    // The direct wrapper retains its caller signal while an outer Eval is active.
    await f.runner.emitToolCall({
      type: "tool_call",
      toolCallId: "outer-eval",
      toolName: "eval",
      input: outer,
    });
    const queued = await f.checkpoint.execute(
      "deferred-caller",
      { phase: "completion", evidenceRef: ref },
      controller.signal,
    );
    const receipt = JSON.parse(text(queued));
    expect(receipt).toMatchObject({ status: "queued", charged: false });
    await f.runner.emitToolResult({
      type: "tool_result",
      toolCallId: "outer-eval",
      toolName: "eval",
      input: outer,
      content: [{ type: "text", text: "Outer Eval completed" }],
      isError: false,
      details: undefined,
    });
    stopping = f.stop();
    await entered.promise;
    controller.abort(new DOMException("Caller cancelled this queued invocation", "AbortError"));
    release.resolve();
    await stopping;
    expect(providerAborted).toBe(true);
    expect(f.requests).toHaveLength(1);
    expect((await f.status()).architect).toMatchObject({
      completionApproved: false,
      attempts: { completion: 1 },
      lastReview: { invocationId: receipt.invocationId, status: "caller_cancelled", charged: true },
    });
    expect((await f.status()).architect.lastReview.verdict?.decision).not.toBe("approve");
    await f.stop();
    expect(f.requests).toHaveLength(1);
  } finally {
    release.resolve();
    await stopping?.catch(() => {});
    await f.close();
  }
});

test("active native background jobs reject direct completion without a review attempt", async () => {
  let running = true;
  const f = await fixture({ runningJobs: () => running });
  try {
    await f.write.execute("author-body", {
      path: ref,
      content: "Review only after background work settles",
    });
    const rejected = await f.checkpoint.execute("busy-direct-completion", checkpointInput());
    expect(rejected).toMatchObject({
      isError: true,
      details: { status: "input_rejected", charged: false },
    });
    expect(text(rejected)).toContain("Background jobs remain active");
    expect(f.requests).toHaveLength(0);
    expect((await f.status()).architect).toMatchObject({
      completionApproved: false,
      attempts: { completion: 0 },
      lastReview: { status: "input_rejected", charged: false },
    });
    running = false;
    expect(
      (await f.checkpoint.execute("settled-direct-completion", checkpointInput())).isError,
    ).not.toBe(true);
    expect(f.requests).toHaveLength(1);
    expect((await f.status()).architect.completionApproved).toBe(true);
  } finally {
    await f.close();
  }
});

test("background jobs at the native boundary discard queued completion without later replay", async () => {
  let running = false;
  const f = await fixture({ runningJobs: () => running });
  try {
    await f.write.execute("author-body", {
      path: ref,
      content: "Review the final background result",
    });
    const queued = await f.eval(
      "queue-before-background",
      carrier("architect_checkpoint", checkpointInput()),
      undefined,
      true,
    );
    expect(text(queued)).toContain('"status":"queued"');
    running = true;
    expect((await f.stop())?.continue).toBe(true);
    expect(f.requests).toHaveLength(0);
    expect((await f.status()).architect).toMatchObject({
      completionApproved: false,
      attempts: { completion: 0 },
    });
    running = false;
    await f.stop();
    expect(f.requests).toHaveLength(0);
    expect(
      (await f.checkpoint.execute("fresh-completion-after-jobs", checkpointInput())).isError,
    ).not.toBe(true);
    expect(f.requests).toHaveLength(1);
    expect((await f.status()).architect).toMatchObject({
      completionApproved: true,
      attempts: { completion: 1 },
    });
  } finally {
    await f.close();
  }
});
