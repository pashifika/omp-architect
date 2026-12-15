import type { AgentSession, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AgentRef, AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";

export interface NativeAsyncHost {
  session: AgentSession;
  registry: AgentRegistryApi;
}

/** Resolve the native owning session, never the process-global job manager. */
export function nativeAsyncHost(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): NativeAsyncHost | undefined {
  const registry = pi.pi.AgentRegistry.global();
  const session = registry.get(ctx.agent.id)?.session;
  if (
    !session ||
    !isLocalAgentSession(session) ||
    session.sessionId !== ctx.sessionManager.getSessionId() ||
    session.getAgentId() !== ctx.agent.id ||
    !session.asyncJobManager
  )
    return;
  return { session, registry };
}

/**
 * Observe native settlement without taking ownership of execution or delivery.
 * Shared-owner work may delay Auto; it is never cancelled or appropriated.
 */
export class NativeQuiescence {
  private calls = new Map<string, string>();
  private interrupted = new Set<string>();
  readonly owner: string;
  readonly sessionId: string;

  constructor(readonly host: NativeAsyncHost) {
    this.owner = host.session.getAgentId()!;
    this.sessionId = host.session.sessionId;
  }

  get uncertainty(): readonly string[] {
    return [...this.interrupted];
  }

  callStarted(id: string, tool: string): void {
    this.calls.set(id, tool);
  }

  callEnded(id: string, interrupted = false): void {
    const tool = this.calls.get(id);
    this.calls.delete(id);
    // An interrupted dispatch can outlive its caller (notably parked IRC
    // revival). Existing SDK queries cannot prove that hidden dispatch ended.
    // tool_result can add interruption metadata after tool_execution_end has
    // already removed the active call. Missing metadata cannot prove safety.
    if (interrupted && (!tool || ["task", "bash", "eval", "write", "send", "irc"].includes(tool)))
      this.interrupted.add(id);
  }

  private current(): boolean {
    return (
      this.host.registry.get(this.owner)?.session === this.host.session &&
      this.host.session.sessionId === this.sessionId
    );
  }

  private descendants(): AgentRef[] {
    const refs = this.host.registry.list();
    const ids = new Set([this.owner]);
    const result: AgentRef[] = [];
    for (;;) {
      const next = refs.filter(
        (ref) => ref.kind === "sub" && !ids.has(ref.id) && ref.parentId && ids.has(ref.parentId),
      );
      if (!next.length) return result;
      for (const ref of next) {
        ids.add(ref.id);
        result.push(ref);
      }
    }
  }

  /**
   * Safe in Main tool/event callbacks. False is NOT a completion certificate:
   * Main's active prompt and hidden foreground jobs require the detached drain.
   */
  pending(exceptCalls: ReadonlySet<string> = new Set()): boolean {
    if (!this.current() || this.interrupted.size) return true;
    for (const id of this.calls.keys()) if (!exceptCalls.has(id)) return true;
    const main = this.host.session;
    // Main's current turn is not pending work. A wake queued behind it is.
    if (main.wakeSources || main.ircWakesPending) return true;
    const manager = main.asyncJobManager!;
    const owners = new Set([this.owner]);
    for (const { id, status, session } of this.descendants()) {
      if (
        status === "running" ||
        session?.isStreaming ||
        session?.hasPendingWake ||
        session?.ircWakesPending ||
        (session && isLocalAgentSession(session) && session.hasAdmittedSubmission)
      )
        return true;
      owners.add(id);
    }
    if (manager.getRunningJobs().some((job) => job.ownerId && owners.has(job.ownerId))) return true;
    for (const ownerId of owners) if (manager.hasPendingDeliveries({ ownerId })) return true;
    return false;
  }

  /**
   * ONLY invoke detached after the awaited Main tool/event callback returns.
   * Native idle/submission waits otherwise wait on their own caller. Abort only
   * stops this observation; it never aborts a session, job, or pending delivery.
   */
  async waitForDrain(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || !this.current() || this.interrupted.size) return false;
    // A mirrored worker can stay busy across many scans. Do not retain every
    // finished race on a single unresolved cancellation promise.
    const wait = async <T>(value: Promise<T>) => {
      const cancellation = Promise.withResolvers<never>();
      const abort = () => cancellation.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      try {
        return await Promise.race([cancellation.promise, value]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    };
    try {
      for (;;) {
        if (!this.current() || this.interrupted.size || signal.aborted) return false;
        const refs = this.descendants();
        const sessions = [this.host.session, ...refs.flatMap((ref) => ref.session ?? [])];
        const local = sessions.filter(isLocalAgentSession);
        const owners = [this.owner, ...refs.map((ref) => ref.id)];
        const manager = this.host.session.asyncJobManager!;
        const jobsSettled = async () => {
          const settled = await wait(Promise.all(owners.map((id) => manager.waitForOwnerJobs(id))));
          return settled.every(Boolean);
        };

        // Admission and IRC relay obligations can precede a visible job row.
        // Worker handles expose the relay fence and mirrored wake/run state,
        // not the local submission queue or idle waits.
        await wait(Promise.all(local.map((session) => session.waitForAdmittedSubmissions())));
        await wait(Promise.all(sessions.map((session) => session.waitForIrcReplies())));
        // Include suppressed and foreground bodies. Cancelled status is not
        // proof of exit, and a settled body may still owe a delivery.
        if (!(await jobsSettled())) return false;
        const delivered = await wait(
          Promise.all(owners.map((ownerId) => manager.drainDeliveries({ filter: { ownerId } }))),
        );
        if (!delivered.every(Boolean)) return false;
        // Run end includes idle and spans pauses; wake-turn observers can
        // finish later. Their follow-ups can start another hidden body.
        await wait(Promise.all(local.map((session) => session.waitForRunEnd())));
        await wait(Promise.all(local.map((session) => session.waitForTurnObservations())));
        if (!(await jobsSettled())) return false;
        if (signal.aborted || !this.current() || this.interrupted.size) return false;
        const next = this.descendants();
        const changed =
          next.length !== refs.length ||
          next.some(
            (ref, index) => ref !== refs[index] || (ref.session && !sessions.includes(ref.session)),
          );
        if (
          !changed &&
          !this.pending() &&
          !this.host.session.hasAdmittedSubmission &&
          !this.host.session.isRunActive &&
          !this.host.session.isStreaming
        )
          return true;
        // Native follow-ups may admit more work; re-read instead of treating
        // one generation's idle as terminal. Yield also avoids stale-ref spins.
        await wait(Bun.sleep(20));
      }
    } catch {
      return false;
    }
  }
}
