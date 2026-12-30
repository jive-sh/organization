import { describe, expect, test } from "bun:test";
import { lineIdOf } from "@jive-sh/workflow-platform";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import { Record } from "effect";
import { canReadPending, compatibleInput } from "../dist/convex/skillRefinementUpgrade";

/** Which queued work of Skill refinement 0.8.0 or 0.9.1/0.9.2 the 0.11.0 worker may take over. Every condition by itself: one that is missed hands a worker work it can't read. */

const NAME = "jive-agentic-workflow-skill-refinement";
const REPOSITORY = `https://github.com/jive-sh/${NAME}`;

describe("the registered version", () => {
  const source = { name: NAME, repository: REPOSITORY, version: "0.8.0" };
  const target = { ...source, version: "0.11.0" };
  const registered = { version: "eb7880a6", package: source };

  test("may have waiting work when it is the published 0.8.0 or 0.9.1/0.9.2 graph and becomes 0.11.0", () => {
    expect(canReadPending(registered, target)).toBe(true);
    expect(canReadPending({ version: "6a966b81", package: { ...source, version: "0.9.1" } }, target)).toBe(true);
    expect(canReadPending({ version: "6a966b81", package: { ...source, version: "0.9.2" } }, target)).toBe(true);
  });

  test.each([
    { name: "no package", current: { version: registered.version } },
    { name: "another package", current: { ...registered, package: { ...source, name: "other" } } },
    { name: "another repository", current: { ...registered, package: { ...source, repository: `${REPOSITORY}-fork` } } },
    { name: "another version", current: { ...registered, package: { ...source, version: "0.7.0" } } },
    { name: "another graph", current: { ...registered, version: "00000000" } },
  ])("may not with $name", ({ current }) => {
    expect(canReadPending(current, target)).toBe(false);
  });

  test.each([
    { name: "another package", changed: { name: "other" } },
    { name: "another repository", changed: { repository: `${REPOSITORY}-fork` } },
    { name: "another version", changed: { version: "0.9.1" } },
  ])("may not become $name", ({ changed }) => {
    expect(canReadPending(registered, { ...target, ...changed })).toBe(false);
  });
});

const sha = "a".repeat(64);
const EARLY = {
  item: "item-1",
  machine: "machine",
  inputs: sha,
  progressSha: sha,
  round: 1,
  classified: { skill: "fixture", section: "test", sectionConfidence: 1, kind: "correction", kindConfidence: 1, jevModel: "jev-latest" },
};
const draft = { skill: "fixture", file: "draft.json", sha, draftedOn: sha, candidates: [{ summary: "example", applies: true, why: "" }] };
const DRAFTED = { ...EARLY, draft };
const CHOSEN = { ...DRAFTED, chosenCases: ["case"] };
const line = (step: string, endState: string, next: string) => lineIdOf({ from: { step, endState }, to: { step: next } });
const files = (...names: ReadonlyArray<string>) => names.map((name) => ({ name, ref: `ref-${name}` }));

/** One valid queue entry of each route, and what it holds by then. */
const ROUTES = {
  classified: { line: line("classify", "classified", "draft"), fields: EARLY, files: files("item.md", "progress.json") },
  drafted: { line: line("draft", "drafted", "choose"), fields: DRAFTED, files: files("item.md", "progress.json", "draft.json") },
  draftAgain: { line: line("draft", "draftAgain", "draft"), fields: DRAFTED, files: files("item.md", "progress.json", "draft.json") },
  chosen: { line: line("choose", "chosen", "retire"), fields: CHOSEN, files: files("item.md", "progress.json", "draft.json") },
  retired: { line: line("retire", "retired", "ab"), fields: CHOSEN, files: files("item.md", "progress.json", "draft.json") },
  written: { line: line("ab", "written", "judge"), fields: CHOSEN, files: files("item.md", "progress.json", "draft.json", "replies.json") },
};
interface Entry {
  readonly line: string;
  readonly startedBy: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly files: ReadonlyArray<{ readonly name: string; readonly ref: string }>;
}
const reads = ({ line, startedBy, fields, files }: Entry, graph = skillRefinement.graph) =>
  compatibleInput({ line, startedBy, fields: { ...fields }, files: [...files], enteredAt: 1, task: "task" }, graph);
const entryOf = (route: keyof typeof ROUTES): Entry => ({ startedBy: "task", ...ROUTES[route] });

describe("a queue entry", () => {
  test.each(Record.keys(ROUTES))("after %s is taken over, from a task and from a request", (route) => {
    expect(reads(entryOf(route))).toBe(true);
    expect(reads({ ...entryOf(route), startedBy: "request" })).toBe(true);
    expect(reads({ ...entryOf(route), startedBy: "timer" })).toBe(false);
  });

  test("on any other line, or one the new graph doesn't have, is not", () => {
    const entry = entryOf("written");
    for (const other of [line("judge", "winner", "install"), line("classify", "failed", "draft"), "event.task>step.calibrate"])
      expect(reads({ ...entry, line: other })).toBe(false);
    const without = { ...skillRefinement.graph, lines: skillRefinement.graph.lines.filter(({ id }) => id !== entry.line) };
    expect(reads(entry, without)).toBe(false);
    const renamed = { ...skillRefinement.graph, lines: skillRefinement.graph.lines.map((one) => (one.id === entry.line ? { ...one, id: "other" } : one)) };
    expect(reads(entry, renamed)).toBe(false);
    for (const from of [{ event: "task" as const }, { step: "retire", endState: "written" }, { step: "ab", endState: "failed" }]) {
      expect(reads(entry, { ...without, lines: [...without.lines, { id: entry.line, from, to: { step: "judge" } }] })).toBe(false);
    }
    for (const to of [{ end: "noWinner" }, { step: "install" }]) {
      expect(reads(entry, { ...without, lines: [...without.lines, { id: entry.line, from: { step: "ab", endState: "written" }, to }] })).toBe(false);
    }
  });

  const without =
    (name: string) =>
    (entry: Entry): Entry => ({ ...entry, fields: Record.remove(entry.fields, name) });
  const having =
    (fields: Readonly<Record<string, unknown>>) =>
    (entry: Entry): Entry => ({ ...entry, fields: { ...entry.fields, ...fields } });
  const lacking =
    (name: string) =>
    (entry: Entry): Entry => ({ ...entry, files: entry.files.filter((file) => file.name !== name) });
  const EVERYWHERE = [
    ["without its item", without("item")],
    ["with an empty item", having({ item: "" })],
    ["without its machine", without("machine")],
    ["with an empty machine", having({ machine: "" })],
    ["without its inputs", without("inputs")],
    ["without its classification", without("classified")],
    ["in its second round", having({ round: 2 })],
    ["without its progress", without("progressSha")],
    ["with a progress that is no hash", having({ progressSha: "a".repeat(63) })],
    ["with a ranking", having({ ranked: { file: "judged.json", sha, winner: 1, why: "verified" } })],
    ["that was installed", having({ installed: { skill: "s", rule: "r", wordsBefore: 1, wordsAfter: 1, files: [], rebased: false, syncListLine: "" } })],
    ["with a field nobody knows", having({ unknown: 1 })],
    ["with a field of another type", having({ item: 1 })],
    ["without item.md", lacking("item.md")],
    ["without progress.json", lacking("progress.json")],
    ["with a file twice", (entry: Entry) => ({ ...entry, files: [...entry.files, ...files("item.md")] })],
    ["with a file that has no reference", (entry: Entry) => ({ ...entry, files: [...entry.files, { name: "more.json", ref: "" }] })],
    ["with earlier tries and not their file", having({ earlierTries: true })],
  ] as const;
  test.each(EVERYWHERE)("%s is not taken over, wherever it waits", (_name, change) => {
    for (const route of Record.keys(ROUTES)) expect(reads(change(entryOf(route))), route).toBe(false);
  });

  test("with earlier tries and their file is", () => {
    for (const route of Record.keys(ROUTES)) {
      const entry = having({ earlierTries: true })(entryOf(route));
      expect(reads({ ...entry, files: [...entry.files, ...files("earlier-tries.md")] })).toBe(true);
    }
  });

  test("that waits for its draft has neither a draft nor chosen cases", () => {
    expect(reads(having({ draft })(entryOf("classified")))).toBe(false);
    expect(reads(having({ chosenCases: ["case"] })(entryOf("classified")))).toBe(false);
  });

  test.each(["drafted", "draftAgain", "chosen", "retired", "written"] as const)("after %s has its draft: the field, its hash and its file", (route) => {
    const entry = entryOf(route);
    expect(reads(without("draft")(entry))).toBe(false);
    expect(reads(having({ draft: { ...draft, file: "other.json" } })(entry))).toBe(false);
    expect(reads(having({ draft: { ...draft, sha: "x" } })(entry))).toBe(false);
    expect(reads(lacking("draft.json")(entry))).toBe(false);
  });

  test("has its chosen cases once they are chosen, and not before", () => {
    for (const route of ["drafted", "draftAgain"] as const) expect(reads(having({ chosenCases: ["case"] })(entryOf(route)))).toBe(false);
    for (const route of ["chosen", "retired", "written"] as const) expect(reads(without("chosenCases")(entryOf(route)))).toBe(false);
  });

  test("that waits for the judge has its replies", () => {
    expect(reads(lacking("replies.json")(entryOf("written")))).toBe(false);
  });
});
