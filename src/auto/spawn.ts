import type { BeforeSubagentSpawnEvent } from "@oh-my-pi/pi-coding-agent";

interface Permit {
  readonly agent: string;
  readonly model?: string;
  /** A keyed spawn may repeat its lookup. A keyless spawn consumes the permit once. */
  claimed?: string | null;
}

/** A stopped Auto run still owns the policy for each already admitted native task. */
export class NativeSpawnAdmissions {
  private readonly calls = new Map<string, (Permit | undefined)[]>();

  admit(callId: string, tasks: ReadonlyArray<{ agent: string; model?: string }>) {
    if (!this.calls.has(callId))
      this.calls.set(
        callId,
        tasks.map(({ agent, model }) => ({ agent, model })),
      );
  }

  reject(callId: string) {
    const tasks = this.calls.get(callId);
    if (!tasks) return;
    for (const [index, permit] of tasks.entries()) {
      if (permit?.claimed === undefined) tasks[index] = undefined;
    }
  }

  clear() {
    this.calls.clear();
  }

  resolve(event: BeforeSubagentSpawnEvent): { model?: string } | undefined {
    const { parentToolCallId, itemIndex, spawnKey } = event;
    if (
      event.invocationKind !== "task" ||
      parentToolCallId === undefined ||
      itemIndex === undefined
    )
      return;
    const permit = this.calls.get(parentToolCallId)?.[itemIndex];
    if (!permit || permit.agent !== event.agent) return;
    if (permit.claimed !== undefined && permit.claimed !== spawnKey) return;
    permit.claimed = spawnKey ?? null;
    return { model: permit.model };
  }
}
