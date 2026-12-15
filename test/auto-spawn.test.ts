import { expect, test } from "bun:test";
import type { BeforeSubagentSpawnEvent } from "@oh-my-pi/pi-coding-agent";
import { NativeSpawnAdmissions } from "../src/auto/spawn.ts";

function event(call: string, index: number, spawnKey?: string): BeforeSubagentSpawnEvent {
  return {
    type: "before_subagent_spawn",
    agent: "omp-worker",
    invocationKind: "task",
    parentToolCallId: call,
    itemIndex: index,
    spawnKey,
    patterns: ["provider/default"],
  };
}

const first = { agent: "omp-worker", model: "provider/first:high" };
const second = { agent: "omp-worker", model: "provider/second:low" };

test("same-role spawns use their admitted call and item even when dispatched out of order", () => {
  const admissions = new NativeSpawnAdmissions();
  admissions.admit("batch", [first, second]);
  admissions.admit("other", [second]);
  expect(admissions.resolve(event("batch", 1, "b"))).toEqual({ model: second.model });
  expect(admissions.resolve(event("other", 0, "c"))).toEqual({ model: second.model });
  expect(admissions.resolve(event("batch", 0, "a"))).toEqual({ model: first.model });
  expect(admissions.resolve(event("batch", 1, "b"))).toEqual({ model: second.model });
  expect(admissions.resolve(event("batch", 1, "new"))).toBeUndefined();
});

test("rejected batches keep claimed work but cannot donate unused items", () => {
  const admissions = new NativeSpawnAdmissions();
  admissions.admit("call", [first, second]);
  const accepted = event("call", 1, "child");
  expect(admissions.resolve(accepted)).toEqual({ model: second.model });
  admissions.reject("call");
  expect(admissions.resolve(accepted)).toEqual({ model: second.model });
  expect(admissions.resolve(event("call", 0, "other"))).toBeUndefined();
  admissions.clear();
  expect(admissions.resolve(accepted)).toBeUndefined();
});

test("policy cannot be rebound by caller mutation or another admission for the same call", () => {
  const admissions = new NativeSpawnAdmissions();
  const task = { ...first };
  admissions.admit("call", [task]);
  task.model = second.model;
  admissions.admit("call", [second]);
  expect(admissions.resolve(event("call", 0, "child"))).toEqual({ model: first.model });
});

interface InvalidSpawn {
  scenario: string;
  override: Partial<BeforeSubagentSpawnEvent>;
}

const invalidSpawns: InvalidSpawn[] = [
  { scenario: "an Eval spawn", override: { invocationKind: "eval" } },
  { scenario: "a different role", override: { agent: "omp-reviewer" } },
  { scenario: "another parent call", override: { parentToolCallId: "other" } },
  { scenario: "a direct SDK spawn", override: { parentToolCallId: undefined } },
  { scenario: "a missing item number", override: { itemIndex: undefined } },
  { scenario: "an unadmitted item", override: { itemIndex: 1 } },
];

test.each(invalidSpawns)("$scenario cannot borrow a queued task policy", ({ override }) => {
  const admissions = new NativeSpawnAdmissions();
  admissions.admit("call", [first]);
  const authorized = event("call", 0, "child");
  expect(admissions.resolve({ ...authorized, ...override })).toBeUndefined();
  expect(admissions.resolve(authorized)).toEqual({ model: first.model });
});

test("a native task without a spawn key consumes its own permit once", () => {
  const admissions = new NativeSpawnAdmissions();
  admissions.admit("call", [first]);
  const unkeyed = event("call", 0);
  expect(admissions.resolve(unkeyed)).toEqual({ model: first.model });
  expect(admissions.resolve(unkeyed)).toBeUndefined();
});
