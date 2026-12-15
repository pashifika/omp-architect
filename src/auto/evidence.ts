import {
  type AgentRef,
  type AgentSession,
  loadSessionMessagesReadOnly,
  unwrapHashlineHeaderPath,
} from "@oh-my-pi/pi-coding-agent";
import type { AsyncJob } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { agentTranscriptStorage } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createHash } from "node:crypto";
import type { NativeAsyncHost } from "./async.ts";
import {
  nativeResultModel,
  type NativeModelRoute,
  type NativeProducerModel,
  type NativeRecipientProvenance,
} from "./model-route.ts";

/** Sealed skill selection captured when the caller admitted native work. */
export interface NativeActionAdmission {
  actionId: string;
  skillName: string;
  inputFingerprint: string;
  selectionFingerprint: string;
  allowedRoles: string[];
  modelRoute?: NativeModelRoute;
  roleRoutes?: Record<string, NativeModelRoute>;
}

/** Native provenance and raw output only; the selected skill owns its semantics. */
export interface NativeActionReceipt {
  admission: NativeActionAdmission;
  role: string;
  requestId: string;
  producer: {
    agentId: string;
    sessionId?: string;
    receiptId: string;
    artifactSha256: string;
    model?: NativeProducerModel;
  };
  evidence: string;
  settled: true;
  success: true;
}

type Message = AgentSession["messages"][number];
type JobIdentity = Pick<AsyncJob, "id" | "generation">;

type Dispatch = {
  requestId: string;
  admission: NativeActionAdmission;
  at: number;
  message?: string;
  recipients: Set<string>;
  producers: Map<string, AgentRef>;
  results: Map<string, Record<string, unknown>>;
  progress: Map<string, Record<string, unknown>>;
  consumed: Set<string>;
  incoming: Map<string, string>;
  priorOutcomes: ReadonlySet<number>;
  jobGeneration: number;
  asyncJobId?: string;
  taskJobs: Map<string, JobIdentity>;
  taskModels: Map<string, NativeProducerModel>;
  registrationWatches: Map<string, () => void>;
  rejectedTaskIds: Set<string>;
};
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Observe native write's actual target normalization without executing the write. */
export function nativeWriteTarget(input: object): string | undefined {
  if (!("path" in input) || typeof input.path !== "string") return;
  try {
    return InternalUrlRouter.instance().peelWriteSelector(
      unwrapHashlineHeaderPath(input.path),
      "write",
    );
  } catch {
    return;
  }
}

/** Observe the same path forms as native write; never wrap or execute it. */
export function nativeAgentMessagePath(input: Record<string, unknown>): string | undefined {
  const path = nativeWriteTarget(input);
  return path && /^agent:\/\//i.test(path) ? path : undefined;
}

/** Complete, call-specific native yield payload; metadata alone is not evidence. */
function yieldEvidence(values: unknown[]): string | undefined {
  const items = values.map(record);
  const terminal = items.at(-1);
  if (
    !terminal ||
    terminal.status !== "success" ||
    (Array.isArray(terminal.type) && terminal.complete !== true) ||
    items.some((item) => !item || item.status !== "success" || item.data === undefined)
  )
    return;
  if (items.length === 1)
    return typeof terminal.data === "string" ? terminal.data : JSON.stringify(terminal.data);
  return JSON.stringify(items);
}

/** A message-result agent's final report, not narration from a tool-call or interrupted turn. */
function reportText(message: Message | undefined): string | undefined {
  if (message?.role !== "assistant" || message.stopReason !== "stop") return;
  const text: string[] = [];
  for (const part of message.content) {
    if (part.type === "toolCall") return;
    if (part.type === "text" && part.text) text.push(part.text);
  }
  return text.join("\n");
}

function ownTaskRow(details: AsyncJob["latestDetails"], key: "progress" | "results", id: string) {
  const rows = details?.[key];
  if (!Array.isArray(rows)) return;
  for (const item of rows) {
    const row = record(item);
    if (row?.id === id) return row;
  }
}

/** Action-scoped native evidence, never a workflow or cancellation ledger. */
export class NativeActionEvidence {
  private readonly requests = new Map<string, Dispatch>();
  private readonly incomingOwners = new Map<string, string>();
  private readonly acceptedReceipts = new Set<string>();
  private readonly producerRoles = new WeakMap<object, string>();
  private readonly producerSessionFiles = new WeakMap<object, string>();
  private readonly consumedTasks = new WeakSet<object>();
  constructor(readonly host: NativeAsyncHost) {}

  admit(
    callId: string,
    tool: string,
    input: Record<string, unknown>,
    admission: NativeActionAdmission,
  ) {
    if (this.requests.has(callId)) return;
    const message =
      tool === "write" && nativeAgentMessagePath(input) !== undefined
        ? input.content
        : tool === "send" || tool === "irc"
          ? input.message
          : undefined;
    if (tool !== "task" && typeof message !== "string") return;
    const manager = this.host.session.asyncJobManager;
    const ownerId = this.host.session.getAgentId();
    this.requests.set(callId, {
      requestId: crypto.randomUUID(),
      admission: {
        ...admission,
        allowedRoles: [...admission.allowedRoles],
        ...(admission.modelRoute ? { modelRoute: { ...admission.modelRoute } } : {}),
        ...(admission.roleRoutes
          ? {
              roleRoutes: Object.fromEntries(
                Object.entries(admission.roleRoutes).map(([role, route]) => [role, { ...route }]),
              ),
            }
          : {}),
      },
      at: Date.now(),
      ...(typeof message === "string" ? { message } : {}),
      recipients: new Set(),
      producers: new Map(),
      results: new Map(),
      progress: new Map(),
      consumed: new Set(),
      incoming: new Map(),
      taskJobs: new Map(),
      taskModels: new Map(),
      registrationWatches: new Map(),
      rejectedTaskIds: new Set(),
      jobGeneration: manager?.latestGeneration ?? 0,
      // Running work may receive an admitted steer, but a previously settled
      // generation cannot certify it, even when millisecond timestamps collide.
      priorOutcomes: new Set(
        typeof message === "string"
          ? manager
              ?.getAllJobs({ ownerId })
              .filter((job) => job.type === "task" && job.status !== "running")
              .map((job) => job.generation)
          : undefined,
      ),
    });
  }

  receipt(callId: string, details: unknown) {
    const request = this.requests.get(callId);
    const envelope = record(details);
    const data = record(envelope?.message) ?? envelope;
    if (!request || !data) return;
    const ownerId = this.host.session.getAgentId();
    if (request.message !== undefined) {
      if (data.op !== "send" || data.from !== ownerId || !Array.isArray(data.receipts)) return;
      for (const item of data.receipts) {
        const receipt = record(item);
        if (
          typeof receipt?.to !== "string" ||
          (receipt.outcome !== "injected" &&
            receipt.outcome !== "woken" &&
            receipt.outcome !== "revived")
        )
          continue;
        const ref = this.host.registry.get(receipt.to);
        if (!ref || ref.parentId !== ownerId || request.producers.has(ref.id)) continue;
        request.producers.set(ref.id, ref);
        request.recipients.add(ref.id);
      }
      return;
    }
    const manager = this.host.session.asyncJobManager;
    const async = record(data.async);
    if (typeof async?.jobId === "string" && !request.asyncJobId) {
      request.asyncJobId = async.jobId;
      const ids = Array.isArray(async.jobIds) ? async.jobIds : [async.jobId];
      // 19.6.1 lists all native spawn jobs in the initial batch receipt. A
      // pending progress row alone cannot identify its job (e.g. a later wake).
      for (const id of ids) {
        if (typeof id !== "string") continue;
        const job = manager?.getJob(id);
        if (
          !job?.agentId ||
          job.type !== "task" ||
          job.ownerId !== ownerId ||
          job.generation <= request.jobGeneration ||
          !this.matchingBatch(request, job)
        )
          continue;
        const bound = request.taskJobs.get(job.agentId);
        if (bound && bound.generation !== job.generation) {
          request.rejectedTaskIds.add(job.agentId);
          continue;
        }
        request.taskJobs.set(job.agentId, { id: job.id, generation: job.generation });
      }
    }

    // Only blocking children carry a final result on the initial tool
    // receipt. Detached children use the own-row snapshot of their exact job.
    for (const key of ["progress", "results"] as const) {
      const rows = data[key];
      if (!Array.isArray(rows)) continue;
      for (const item of rows) {
        const row = record(item);
        if (typeof row?.id !== "string" || request.rejectedTaskIds.has(row.id)) continue;
        const id = row.id;
        const bound = request.taskJobs.get(id);
        if (!bound && request.asyncJobId && key === "progress") continue;
        if (bound) {
          const job = this.currentTaskJob(bound, id);
          if (!job || !this.matchingBatch(request, job)) continue;
          this.watchTaskRegistration(request, job, row.agent);
        } else if (key === "results") request.results.set(id, row);
        else request.progress.set(id, row);
        request.recipients.add(id);
        const ref = this.host.registry.get(id);
        if (ref) this.bindProducer(request, ref, row.agent);
        if (!bound && (key === "results" || row.status === "completed"))
          this.recordTaskModel(request, id, row);
      }
    }
  }

  private matchingBatch(request: Dispatch, job: AsyncJob): boolean {
    if (!job.agentId || request.rejectedTaskIds.has(job.agentId)) return false;
    const async = job.latestDetails?.async;
    if (async === undefined || record(async)?.jobId === request.asyncJobId) return true;
    request.rejectedTaskIds.add(job.agentId);
    return false;
  }

  private bindProducer(request: Dispatch, ref: AgentRef, role: unknown) {
    if (!request.producers.has(ref.id)) request.producers.set(ref.id, ref);
    if (request.producers.get(ref.id) !== ref || ref.parentId !== this.host.session.getAgentId())
      return;
    if (ref.sessionFile && !this.producerSessionFiles.has(ref))
      this.producerSessionFiles.set(ref, ref.sessionFile);
    if (typeof role === "string") this.producerRoles.set(ref, role);
  }

  private recordTaskModel(request: Dispatch, id: string, row?: Record<string, unknown>) {
    const model = nativeResultModel(row, this.host);
    if (model) request.taskModels.set(id, model);
    else request.taskModels.delete(id);
  }

  private currentTaskJob(expected: JobIdentity, agentId: string): AsyncJob | undefined {
    const job = this.host.session.asyncJobManager?.getJob(expected.id);
    if (
      job?.generation === expected.generation &&
      job.type === "task" &&
      job.agentId === agentId &&
      job.ownerId === this.host.session.getAgentId()
    )
      return job;
  }

  private watchTaskRegistration(request: Dispatch, job: AsyncJob, role: unknown) {
    const id = job.agentId;
    if (
      !id ||
      job.status !== "running" ||
      request.producers.has(id) ||
      request.registrationWatches.has(id) ||
      this.host.registry.get(id) ||
      typeof role !== "string" ||
      !request.admission.allowedRoles.includes(role)
    )
      return;
    const release = () => {
      request.registrationWatches.get(id)?.();
      request.registrationWatches.delete(id);
    };
    const stop = this.host.registry.onChange((event) => {
      if (event.type !== "registered" || event.ref.id !== id) return;
      release();
      const current = this.currentTaskJob(job, id);
      if (
        !current ||
        (current.status !== "running" && current.status !== "completed") ||
        (current.endTime !== undefined && current.endTime < event.ref.createdAt) ||
        !this.matchingBatch(request, current)
      )
        return;
      // Capture the first exact ref. A later same-ID ref must not inherit it.
      this.bindProducer(request, event.ref, role);
    });
    request.registrationWatches.set(id, stop);
    void job.promise.then(release, release);
  }

  recipient(id: string): { role: string; provenance?: NativeRecipientProvenance } | undefined {
    const ref = this.host.registry.get(id);
    if (!ref || ref.parentId !== this.host.session.getAgentId()) return;
    for (const request of this.requests.values()) {
      if (request.message !== undefined) continue;
      if (request.rejectedTaskIds.has(id)) return;
      const bound = request.taskJobs.get(id);
      if (bound) {
        const job = this.currentTaskJob(bound, id);
        if (job && !this.matchingBatch(request, job)) return;
        if (!job && !this.consumedTasks.has(ref)) continue;
        if (job?.status === "completed" && request.producers.get(id) === ref) {
          const row =
            ownTaskRow(job.latestDetails, "results", id) ??
            ownTaskRow(job.latestDetails, "progress", id);
          this.recordTaskModel(request, id, row);
        }
      }
      if (request.producers.get(id) !== ref) continue;
      const role = this.producerRoles.get(ref) ?? ref.history?.agent;
      if (!role || !request.admission.allowedRoles.includes(role)) continue;
      const model = request.taskModels.get(id);
      const sessionFile = this.producerSessionFiles.get(ref);
      return {
        role,
        ...(model && sessionFile
          ? {
              provenance: { ref, sessionFile, model: { ...model } },
            }
          : {}),
      };
    }
    // A native-restored role may support a live route check; it cannot manufacture
    // the exact task attribution required for disk-only parked admission.
    return ref.history?.agent ? { role: ref.history.agent } : undefined;
  }

  async consume(maxBytes: number, signal: AbortSignal): Promise<NativeActionReceipt[]> {
    const receipts: NativeActionReceipt[] = [];
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return receipts;
    for (const [callId, request] of this.requests) {
      if (signal.aborted) return receipts;
      for (const id of request.recipients) {
        if (request.consumed.has(id) || request.rejectedTaskIds.has(id)) continue;
        const ref = this.host.registry.get(id);
        if (
          !ref ||
          request.producers.get(id) !== ref ||
          ref.parentId !== this.host.session.getAgentId()
        )
          continue;
        if (ref.status !== "idle" && ref.status !== "parked") continue;
        const role = ref.history?.agent ?? this.producerRoles.get(ref);
        if (!role || !request.admission.allowedRoles.includes(role)) continue;
        if (request.message === undefined && this.consumedTasks.has(ref)) continue;
        const acceptedAt = ref.lifecycle?.acceptedAt;
        const terminalAt = ref.lifecycle?.terminalAt;
        const producerSession = ref.session;
        const producerFile = ref.sessionFile;
        let settledJob: JobIdentity | undefined;
        let output: string | undefined;
        let producerModel = request.taskModels.get(id);
        let receiptId = `task:${callId}:${id}`;
        if (request.message !== undefined) {
          // A native receipt admits the send; the recipient's native incoming
          // record and a later terminal response prove which request it answered.
          // An echoed request ID in model text is never provenance.
          const messages =
            producerSession?.messages ??
            (producerFile
              ? await loadSessionMessagesReadOnly(producerFile, agentTranscriptStorage(ref))
              : []);
          const bound = request.incoming.get(id);
          const ownerId = this.host.session.getAgentId();
          let incomingId: string | undefined;
          const incoming = messages.findIndex((message) => {
            if (message.timestamp < request.at) return false;
            let input: string;
            if (message.role === "custom" && message.customType === "irc:incoming") {
              const details = record(message.details);
              if (
                typeof details?.id !== "string" ||
                details.from !== ownerId ||
                details.message !== request.message ||
                details.progress === true
              )
                return false;
              input = `irc:${details.id}`;
            } else if (
              message.role === "user" &&
              message.steering === true &&
              message.attribution === "agent" &&
              message.parentIrc &&
              message.parentIrc.from === ownerId &&
              message.parentIrc.body === request.message
            ) {
              // OMP persists an injected parent IRC request as a user-role
              // steer, without the IRC event's ID. Bind its native sender,
              // timestamp, body and ref generation, never its rendered text.
              input = JSON.stringify([id, ref.generation, message.timestamp, message.parentIrc]);
            } else return false;
            if (bound ? input !== bound : this.incomingOwners.has(input)) return false;
            incomingId = input;
            return true;
          });
          if (incoming < 0 || incomingId === undefined) continue;
          const nativeIncoming = messages[incoming];
          request.incoming.set(id, incomingId);
          this.incomingOwners.set(incomingId, callId);
          const tail = messages.slice(incoming + 1);
          // Later native input supersedes the answer boundary. Never attach a
          // later wake result to an older semantic request.
          if (
            tail.some(
              (message) =>
                (message.role === "custom" && message.customType === "irc:incoming") ||
                (message.role === "user" &&
                  (message.parentIrc || message.attribution === "user")) ||
                (message.role === "developer" && message.userInitiated),
            )
          )
            continue;
          const lastAssistant = tail.findLast((message) => message.role === "assistant");
          if (
            !lastAssistant ||
            lastAssistant.role !== "assistant" ||
            lastAssistant.stopReason === "aborted" ||
            lastAssistant.stopReason === "error"
          )
            continue;
          const yielded = tail.findLast(
            (message) => message.role === "toolResult" && message.toolName === "yield",
          );
          const endBoundary = yielded ? Math.max(terminalAt ?? 0, acceptedAt ?? 0) : terminalAt;
          const responseAt = yielded ? acceptedAt : lastAssistant.timestamp;
          if (
            endBoundary === undefined ||
            responseAt === undefined ||
            responseAt < nativeIncoming.timestamp ||
            endBoundary < responseAt
          )
            continue;
          let outcome: AsyncJob | undefined;
          for (const job of this.host.session.asyncJobManager?.getAllJobs({ ownerId }) ?? []) {
            if (
              job.type !== "task" ||
              request.priorOutcomes.has(job.generation) ||
              job.agentId !== id ||
              job.ownerId !== ownerId ||
              job.startTime > endBoundary ||
              (job.endTime === undefined ? job.status !== "running" : job.endTime < responseAt)
            )
              continue;
            if (
              !outcome ||
              job.startTime > outcome.startTime ||
              (job.startTime === outcome.startTime && job.generation > outcome.generation)
            )
              outcome = job;
          }
          if (!outcome || outcome.status !== "completed") continue;
          try {
            await outcome.promise;
          } catch {
            continue;
          }
          if (signal.aborted) return receipts;
          const finalized = this.currentTaskJob(outcome, id);
          if (finalized?.status !== "completed") continue;
          settledJob = finalized;
          if (yielded?.role === "toolResult") {
            if (
              yielded.isError ||
              !lastAssistant.content.some(
                (part) =>
                  part.type === "toolCall" &&
                  part.name === "yield" &&
                  part.id === yielded.toolCallId,
              )
            )
              continue;
            // Preserve original yield bodies; the agent's output artifact can
            // be overwritten by the next wake and cannot prove this request.
            const yields = tail.flatMap((message, index) => {
              if (message.role !== "toolResult" || message.toolName !== "yield") return [];
              if (message.isError) return [undefined];
              const details = record(message.details);
              if (!details || details.data !== undefined || details.useLastTurn !== true)
                return [details];
              const prose = tail
                .slice(0, index)
                .findLast(
                  (entry) =>
                    entry.role === "assistant" &&
                    !entry.content.some((part) => part.type === "toolCall"),
                );
              const text = reportText(prose);
              return [{ ...details, data: text?.trim() ? text : undefined }];
            });
            output = yieldEvidence(yields);
          } else if (finalized.agentOutputPublished === true) {
            // Message-result wakes do not call yield or stamp acceptedAt.
            // The native job explicitly records that this turn published its
            // final report. A closed, textless or merely paused turn cannot.
            output = reportText(lastAssistant);
          }
          const progress = ownTaskRow(finalized.latestDetails, "progress", id);
          const serving = progress ? undefined : producerSession?.servingModel;
          producerModel = nativeResultModel(
            progress ??
              (serving && {
                resolvedModelIdentity: serving.modelIdentity,
                resolvedThinkingLevel: serving.thinkingLevel,
              }),
            this.host,
          );
          if (
            producerModel &&
            (lastAssistant.provider !== producerModel.provider ||
              lastAssistant.model !== producerModel.id)
          )
            producerModel = undefined;
          receiptId = `wake:${id}:${finalized.generation}:${incomingId}`;
        } else {
          const bound = request.taskJobs.get(id);
          let job: AsyncJob | undefined;
          if (bound) {
            const candidate = this.currentTaskJob(bound, id);
            if (candidate?.status !== "completed" || !this.matchingBatch(request, candidate))
              continue;
            try {
              await candidate.promise;
            } catch {
              continue;
            }
            job = this.currentTaskJob(bound, id);
            if (signal.aborted) return receipts;
            if (job?.status !== "completed" || !this.matchingBatch(request, job)) continue;
            settledJob = job;
          }
          const result = job
            ? ownTaskRow(job.latestDetails, "results", id)
            : request.results.get(id);
          const progress = job
            ? ownTaskRow(job.latestDetails, "progress", id)
            : request.progress.get(id);
          if (result && (result.exitCode !== 0 || result.error || result.aborted)) continue;
          const row = result ?? progress;
          if (!row || (!result && progress?.status !== "completed")) continue;
          if (job) {
            this.recordTaskModel(request, id, row);
            producerModel = request.taskModels.get(id);
          }
          if (result && result.truncated !== true && typeof result.output === "string") {
            output = result.output;
          } else {
            const extracted = record(row.extractedToolData);
            if (Array.isArray(extracted?.yield) && extracted.yield.length) {
              output = yieldEvidence(extracted.yield);
            } else if (job?.endTime !== undefined) {
              // Detached plain tasks retain only a summary in the job. Recover
              // the raw report from its first run, never a later wake or the
              // mutable agent output artifact.
              const messages =
                producerSession?.messages ??
                (producerFile
                  ? await loadSessionMessagesReadOnly(producerFile, agentTranscriptStorage(ref))
                  : []);
              let terminal: Message | undefined;
              for (const message of messages) {
                if (message.timestamp < job.startTime) continue;
                if (
                  message.timestamp > job.endTime ||
                  (message.role === "custom" && message.customType === "irc:incoming") ||
                  (message.role === "user" &&
                    (message.parentIrc || (terminal && message.attribution === "user"))) ||
                  (message.role === "developer" && message.userInitiated && terminal)
                )
                  break;
                if (message.role === "assistant") terminal = message;
              }
              output = reportText(terminal);
              if (
                terminal?.role === "assistant" &&
                producerModel &&
                (terminal.provider !== producerModel.provider ||
                  terminal.model !== producerModel.id)
              )
                producerModel = undefined;
            }
          }
        }
        if (!output?.trim() || Buffer.byteLength(output) > maxBytes || signal.aborted) continue;
        if (
          this.host.registry.get(id) !== ref ||
          ref.parentId !== this.host.session.getAgentId() ||
          (ref.history?.agent ?? this.producerRoles.get(ref)) !== role ||
          ref.session !== producerSession ||
          ref.sessionFile !== producerFile ||
          (settledJob && this.currentTaskJob(settledJob, id)?.status !== "completed") ||
          (ref.status !== "idle" && ref.status !== "parked") ||
          ref.lifecycle?.acceptedAt !== acceptedAt ||
          ref.lifecycle?.terminalAt !== terminalAt
        )
          continue;
        // A concurrent collector may have settled this same native receipt
        // while transcript loading or finalization was awaited.
        if (request.consumed.has(id) || this.acceptedReceipts.has(receiptId)) continue;
        receipts.push({
          admission: structuredClone(request.admission),
          role,
          requestId: request.requestId,
          producer: {
            agentId: id,
            sessionId: producerSession?.sessionManager.getSessionId(),
            receiptId,
            artifactSha256: createHash("sha256").update(output).digest("hex"),
            ...(producerModel ? { model: { ...producerModel } } : {}),
          },
          settled: true,
          success: true,
          evidence: output,
        });
        request.consumed.add(id);
        this.acceptedReceipts.add(receiptId);
        // Native task spawns are single-use evidence producers. Subsequent
        // work in the same child needs its own native IRC input/yield boundary.
        if (request.message === undefined) this.consumedTasks.add(ref);
      }
    }
    return receipts;
  }
}
