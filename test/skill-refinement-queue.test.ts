import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { lineIdOf } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array, Effect, Option, Record as Records, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { managedWorkerServices, managedWorkerTurn } from "jive-agentic-workflow-skill-refinement";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import * as computeProof from "../src/convex/computeProof";
import http from "../src/convex/http";
import { organization } from "../src/convex/organization";
import schema from "../src/convex/schema";
import { isKnownKind, leavesKnownKinds } from "../src/convex/skillRefinementUpgrade";
import * as workers from "../src/convex/workers";
import * as installation from "../src/convex/workflows";
import { skillRefinement as v08 } from "../.files/legacy/v08/generated/workflows";
import { at, recordOf } from "./answers";
import { issuer, withWorkerSigning } from "./compute-fixture";
import { offers, platformModules } from "./refinement-platform";
import recording from "./skill-refinement-0.9.1.json";

/**
 * The six kinds of waiting task the live queue held beyond a first round's straight way when 0.11.0 took over from 0.9.1.
 * skill-refinement-0.9.1.json is what the real 0.9.1 worker stored of each, on an invented item: the task's fields and files,
 * the synced skills at that moment, the drafts its writer was still to give, and how 0.9.1 itself finished it.
 */
const Kind = Schema.Struct({
  step: Schema.String,
  endState: Schema.String,
  next: Schema.String,
  fields: Schema.Record(Schema.String, Schema.Unknown),
  files: Schema.Record(Schema.String, Schema.String),
  skills: Schema.Record(Schema.String, Schema.String),
  drafts: Schema.Array(Schema.String),
  finished: Schema.Struct({ steps: Schema.Array(Schema.String), draft: Schema.String, ranked: Schema.String, rule: Schema.String }),
});
type Kind = typeof Kind.Type;
const KINDS = Object.entries(Schema.decodeUnknownSync(Schema.Record(Schema.String, Kind))(recording)).map(([name, kind]) => ({ name, kind }));
const kindNamed = (wanted: string) => Option.getOrThrow(Array.findFirst(KINDS, ({ name }) => name === wanted)).kind;

const workflow = skillRefinement.name;
const source = Option.getOrThrow(skillRefinement.package);
/** 0.9.1's graph is this version's without the end an item is retracted to. */
const graphOf091 = { ...skillRefinement.graph, endStates: skillRefinement.graph.endStates.filter((end) => end !== "retracted") };
const hooks = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" };
const lineOf = ({ step, endState, next }: Pick<Kind, "step" | "endState" | "next">) => lineIdOf({ from: { step, endState }, to: { step: next } });
const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
withWorkerSigning();
beforeEach(() => {
  setSystemTime();
});

const REGISTERED = { graph: graphOf091, package: { ...source, version: "0.9.1" } };
/** The organization with an earlier version registered and paused, and these tasks waiting. */
async function organizationWith(
  waiting: ReadonlyArray<{ readonly kind: Kind; readonly fields: Kind["fields"]; readonly files: Kind["files"] }>,
  registered = REGISTERED,
) {
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/computeProof.ts": async () => computeProof,
    "./app/http.ts": async () => ({ default: http }),
    "./app/workers.ts": async () => workers,
    "./app/workflows.ts": async () => installation,
  });
  const component = t.registerComponent<ComponentApi>(workflow, platformSchema, platformModules);
  await t.mutation(component.workflows.register, { ...registered, hooks });
  await t.mutation(component.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } });
  await t.mutation(component.workflows.setPaused, { workflow, paused: true });
  const owner = await t.query(component.tasks.migrationOwner, { workflow });
  const tasks = Array.empty<string>();
  for (const [index, { kind, fields, files }] of waiting.entries()) {
    const named = await t.run((ctx) =>
      Promise.all(Object.entries(files).map(async ([name, text]) => ({ name, ref: await ctx.storage.store(new Blob([text])) }))),
    );
    const task = { workflow, owner, sourceId: String(index), startedBy: "task", enteredAt: index + 1, notes: [] };
    const made = await t.mutation(component.tasks.importTask, { ...task, at: { line: lineOf(kind) }, fields: { ...fields }, files: named });
    // The organization's own record of each file, which 0.9.1's worker left as it stored it, says whose task it is.
    await t.run((ctx) =>
      Promise.all(named.map((file) => ctx.db.insert("workerFiles", { ...file, size: 1, workflow, task: made, device: "earlier-machine", writtenAt: 0 }))),
    );
    tasks.push(made);
  }
  const worker = {
    issuer,
    subject: "owner",
    organization,
    purpose: "work",
    workerKind: "managed",
    device: "laptop",
    deviceName: "laptop",
    workflows: [workflow],
  };
  return {
    tasks,
    device: t.withIdentity(worker),
    change: () => t.mutation(makeFunctionReference<"mutation", { workflow: string; hooks: typeof hooks }>("workflows:registerOne"), { workflow, hooks }),
    read: (task: string): Promise<unknown> => t.query(component.tasks.get, { task }),
    registered: async () => Option.getOrThrow(Option.fromNullOr(await t.query(component.workflows.get, { workflow }))),
  };
}
type Organization = Awaited<ReturnType<typeof organizationWith>>;
const asRecorded = (kind: Kind) => ({ kind, fields: kind.fields, files: kind.files });

const HashOrNull = Schema.OptionFromNullOr(Schema.String);
const Update = Schema.fromJsonString(Schema.Struct({ path: Schema.String, content: HashOrNull }));
const encodePage = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ cursor: Schema.Number, files: Schema.Array(Schema.Struct({ path: Schema.String, hash: HashOrNull })) })),
);
const bodyOf = (init: RequestInit) => Option.getOrThrow(Option.fromNullishOr(init.body));
/** The skill service in memory, holding the synced skills as they were when the task was left waiting. */
function skillServiceOf(skills: Kind["skills"]) {
  const rows = Object.entries(skills).map(([path, text]) => ({ path, maybeText: Option.some(text) }));
  const now = () => new Map(rows.map(({ path, maybeText }) => [path, maybeText]));
  const names = () => [...new Set([...now()].flatMap(([path, maybeText]) => (Option.isSome(maybeText) ? Option.toArray(Array.head(path.split("/"))) : [])))];
  const answers = async (path: string, init: RequestInit): Promise<Response> => {
    const url = new URL(path, "https://skills.test");
    const isWrite = Option.contains(Option.fromUndefinedOr(init.method), "PUT");
    if (url.pathname === "/files" && isWrite) {
      const { path: file, content } = Schema.decodeUnknownSync(Update)(bodyOf(init));
      rows.push({ path: file, maybeText: Option.map(content, (encoded) => Buffer.from(encoded, "base64").toString()) });
      return Response.json({ ok: true });
    }
    if (url.pathname === "/files") {
      const since = Number(Option.getOrElse(Option.fromNullOr(url.searchParams.get("since")), () => "0"));
      return new Response(
        encodePage({ cursor: rows.length, files: rows.slice(since).map((row) => ({ path: row.path, hash: Option.map(row.maybeText, sha) })) }),
      );
    }
    if (url.pathname === "/skills")
      return Response.json({ skills: names().map((name) => ({ name, files: 1, editedAt: Date.now() + 1, editedBy: "testbox" })) });
    const maybeText = Array.findFirst(rows, (row) => Option.exists(row.maybeText, (text) => url.pathname === `/content/${sha(text)}`));
    return Option.match(
      Option.flatMap(maybeText, (row) => row.maybeText),
      { onNone: () => new Response("not found", { status: 404 }), onSome: (text) => new Response(text) },
    );
  };
  return { answers, names };
}

const FAILS_WHEN_YES = [
  "needs_history",
  "undefined_labels",
  "misleading_ambiguity",
  "too_long",
  "follow_up_needed",
  "adds_unasked",
  "keeps_what_he_rejected",
  "unstated_guess",
];
const PASSES_WHEN_YES = ["meaning_match", "answer_first", "does_what_he_wanted"];
const SECTION = "agentic-collaboration § 2. Replies";
const Asked = Schema.fromJsonString(Schema.Struct({ state: Schema.Unknown, questions: Schema.Record(Schema.String, Schema.Struct({ type: Schema.String })) }));
/** The classifier as 0.9.1's recording had it: it places every item in one section, and passes a reply that says GOOD. */
const classify = (body: string) => {
  const { state, questions } = Schema.decodeUnknownSync(Asked)(body);
  const isGood = JSON.stringify(state).includes("GOOD");
  const choices = new Map([
    [
      "section",
      { type: "choice", choice: SECTION, confidence: 0.9, probabilities: { [SECTION]: 0.9, "agentic-collaboration § 1. Feedback › Changing skills": 0.1 } },
    ],
    ["skill", { type: "choice", choice: "agentic-collaboration", confidence: 0.9, probabilities: { "agentic-collaboration": 0.9 } }],
    ["kind", { type: "choice", choice: "repeat", confidence: 0.8, probabilities: {} }],
  ]);
  const probabilityOf = (key: string) => {
    if (key === "contradicts") return 0.1;
    if (PASSES_WHEN_YES.includes(key)) return isGood ? 0.9 : 0.02;
    return FAILS_WHEN_YES.includes(key) && isGood ? 0.1 : 0.9;
  };
  const answers = Records.map(questions, (_, key) =>
    Option.getOrElse(Option.fromUndefinedOr(choices.get(key)), () => ({ type: "noul", noul: probabilityOf(key) })),
  );
  return Response.json({ model: "jev-1.14.0", answers, usage: { input_tokens: 100, output_tokens: 0 } });
};

const Call = Schema.fromJsonString(Schema.Struct({ path: Schema.String, args: Schema.Tuple([Schema.Unknown]) }));
/** The real worker of this version, on a machine whose writer, classifier and skill service are in memory. */
function workerFor({ device }: Organization, kind: Kind) {
  const service = skillServiceOf(kind.skills);
  const drafts = [...kind.drafts];
  const cache = new Map<string, string>();
  const write = ({ system, prompt }: { readonly system: string; readonly prompt: string }) => {
    if (prompt.includes('Return only JSON: {"candidates"')) return Option.getOrThrow(Option.fromUndefinedOr(drafts.shift()));
    if (!prompt.startsWith("Grade what an agent decided")) return system.includes("BETTER-RULE") ? "GOOD reply first" : "bad: a tool call first";
    const isGood = prompt.includes("GOOD");
    return JSON.stringify({ does_what_he_wanted: isGood, adds_unasked: false, keeps_what_he_rejected: !isGood, unstated_guess: false, why: "fake" });
  };
  const run = async (url: string, init: RequestInit): Promise<unknown> => {
    const { path, args } = Schema.decodeUnknownSync(Call)(bodyOf(init));
    const given = { ...recordOf(args[0]) };
    if (url.endsWith("/query")) return device.query(makeFunctionReference<"query", Record<string, unknown>, unknown>(path), given);
    return device.mutation(makeFunctionReference<"mutation", Record<string, unknown>, unknown>(path), given);
  };
  const deployment = Object.assign(
    (url: string | URL | Request, init: RequestInit = {}) =>
      run(String(url), init).then(
        (value) => Response.json({ status: "success", value }),
        (error: unknown) => Response.json({ status: "error", errorMessage: String(error) }),
      ),
    { preconnect: fetch.preconnect },
  );
  const Stored = Schema.Struct({ name: Schema.String, ref: Schema.String });
  /** One run's files, through the organization's own routes. */
  const filesOf = (run: string) => {
    const ask = async (query: Record<string, string>, init: RequestInit) => {
      const response = await device.fetch(`/worker/files?${new URLSearchParams({ run, ...query })}`, init);
      if (!response.ok) throw new Error(`/worker/files: ${response.status}`);
      return response;
    };
    return {
      read: async ({ ref }: { readonly ref: string }) => new Uint8Array(await (await ask({ ref }, {})).arrayBuffer()),
      write: async ({ name, bytes }: { readonly name: string; readonly bytes: Uint8Array }) => {
        const response = await ask({ name }, { method: "POST", body: new TextDecoder().decode(bytes) });
        return Schema.decodeUnknownSync(Stored)(await response.json());
      },
    };
  };
  let files = filesOf("none taken yet");
  const services = managedWorkerServices({
    machine: {
      cache: {
        *read(key) {
          return yield* Effect.succeed(Option.fromUndefinedOr(cache.get(key)));
        },
        *write({ key, text }) {
          yield* Effect.sync(() => cache.set(key, text));
        },
      },
      writerModel: "claude-opus-5-5",
      name: "testbox",
      now: () => Date.now() / 1000,
      baselines: {
        replies: [
          { case: "case-02", pass: false },
          { case: "good-01", pass: true },
        ],
        actions: [
          { case: "case-01", pass: false },
          { case: "case-07", pass: false },
        ],
      },
    },
    skillSync: service.answers,
    jev: { maybeConnector: Option.some("Fixture jev"), apiKey: () => "fixture", model: "jev-latest" },
    writer: {
      maybeSelection: Option.none(),
      selectionFor: ({ model }) =>
        Option.some({
          run: (use) =>
            use({
              tool: "fixture",
              provider: "claude",
              model,
              *write(call) {
                const spend = { model, inputTokens: 3, cacheReadTokens: 10, cacheWriteTokens: 0, outputTokens: 5, costUsd: 0.01 };
                return { text: yield* Effect.sync(() => write(call)), spend, maybeUsage: Option.none() };
              },
            }),
        }),
      runsOn: "claude-opus-5-5",
      write: () => Promise.reject(new Error("every call names its model")),
    },
    writeTranscript: ({ name, bytes }) => files.write({ name, bytes }),
  });
  const classifier = Object.assign((_: string | URL | Request, init: RequestInit = {}) => new Response(bodyOf(init)).text().then(classify), {
    preconnect: fetch.preconnect,
  });
  const turn = () =>
    Effect.runPromise(
      managedWorkerTurn({
        deployment: new URL("https://fixture.convex.cloud"),
        worker: "laptop",
        token: async () => "fixture",
        *modelOffers() {
          return yield* Effect.succeed(
            offers.map(({ model, resource, connector, available, windows }) => ({ model, resource, connector, available, windows })),
          );
        },
        filesForRun: (run) => {
          files = filesOf(run);
          return files;
        },
        request: deployment,
      }).pipe(Effect.provide(services), Effect.provideService(FetchHttpClient.Fetch, classifier)),
    );
  /** Works until there is nothing to take, and says each step's end. */
  const finish = async () => {
    const ends = Array.empty<string>();
    for (;;) {
      const { maybeStep } = await turn();
      if (Option.isNone(maybeStep)) return ends;
      const { step, end } = maybeStep.value;
      if (end._tag !== "Completed") throw new Error(`${step}: ${JSON.stringify(end)}`);
      ends.push(`${step}.${end.endState}`);
    }
  };
  return { finish };
}

test("0.9.1 is what is registered here, by its graph's own version", async () => {
  const { registered } = await organizationWith([]);
  expect(await registered()).toMatchObject({ version: "6a966b81", package: { version: "0.9.1" } });
});

test.each(KINDS)(
  "$name: it goes over as it is, and this version's worker finishes it as 0.9.1 did",
  async ({ kind }) => {
    const one = await organizationWith([asRecorded(kind)]);
    const task = Option.getOrThrow(Array.head(one.tasks));
    const before = await one.read(task);
    await one.change();
    expect(await one.registered()).toMatchObject({ package: { version: source.version } });
    expect(await one.read(task)).toEqual(before);
    const { steps, draft, ranked, rule } = kind.finished;
    expect(await workerFor(one, kind).finish()).toEqual([...steps]);
    const after = await one.read(task);
    expect(at(after, "endedAs")).toBe(rule === "" ? "noWinner" : "installed");
    expect(at(after, "fields", "draft", "sha")).toBe(draft);
    expect(at(after, "fields", "ranked", "sha")).toBe(ranked);
    if (rule !== "") expect(at(after, "fields", "installed", "rule")).toBe(rule);
  },
  60_000,
);

type Entry = Parameters<typeof isKnownKind>[0];
const rowOf = (kind: Kind): Entry => ({
  line: lineOf(kind),
  task: "task",
  startedBy: "task",
  enteredAt: 1,
  fields: { ...kind.fields },
  files: Object.keys(kind.files).map((name) => ({ name, ref: `ref-${name}` })),
});
const isRead = (row: Entry, graph = skillRefinement.graph) => isKnownKind(row, graph);

describe.each(KINDS)("$name", ({ kind }) => {
  const row = rowOf(kind);
  const fieldsWith = (changed: object) => ({ ...row, fields: { ...kind.fields, ...changed } });
  const nothing = Option.getOrThrow(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))("null"));
  const isSet = (name: string) => Option.isSome(Option.fromNullishOr(kind.fields[name]));

  test("is read, from feedback and from a request, and never from a timer", () => {
    expect(isRead(row)).toBe(true);
    expect(isRead({ ...row, startedBy: "request" })).toBe(true);
    expect(isRead({ ...row, startedBy: "timer.5.minute" })).toBe(false);
  });

  test("is refused without any file the steps to come read, with one twice, and with one that has no reference", () => {
    const wasJudged = isSet("ranked");
    const round = kind.fields["round"] === 2 ? ["draft-2.json", ...(kind.step === "ab" ? ["replies-2.json"] : [])] : [];
    const first = kind.step === "calibrate" ? [] : ["draft.json", ...(wasJudged ? ["replies.json", "judged.json"] : [])];
    for (const name of ["item.md", "progress.json", ...first, ...round]) {
      expect(isRead({ ...row, files: row.files.filter((file) => file.name !== name) }), name).toBe(false);
      expect(isRead({ ...row, files: row.files.map((file) => (file.name === name ? { ...file, ref: "" } : file)) }), name).toBe(false);
    }
    expect(isRead({ ...row, files: [...row.files, { name: "item.md", ref: "again" }] })).toBe(false);
  });

  test("is refused with a field missing that it has, or one set that it hasn't", () => {
    const { draft, ranked, classified } = kindNamed("the second round's replies are written").fields;
    const others = { draft, ranked, classified, chosenCases: ["case"] };
    for (const [name, value] of Object.entries(others)) {
      // After A/B a second round is read with a ranking and without: its first round was judged, or its first draft didn't apply.
      if (name === "ranked" && kind.step === "ab" && isSet(name)) continue;
      expect(isRead(fieldsWith({ [name]: isSet(name) ? nothing : value })), name).toBe(false);
    }
    for (const name of ["inputs", "progressSha", "item", "machine"]) expect(isRead({ ...row, fields: Records.remove(kind.fields, name) }), name).toBe(false);
    const installed = { skill: "s", rule: "r", wordsBefore: 1, wordsAfter: 1, files: [], rebased: false, syncListLine: "" };
    for (const changed of [
      { installed },
      { progressSha: "x" },
      { inputs: "" },
      { item: "" },
      { machine: "" },
      { unknown: 1 },
      { round: 3 },
      { round: kind.fields["round"] === 1 ? 2 : 1 },
    ])
      expect(isRead(fieldsWith(changed)), JSON.stringify(changed)).toBe(false);
  });

  test("is refused with another draft or ranking than its own", () => {
    if (isSet("draft")) {
      const draft = recordOf(kind.fields["draft"]);
      for (const changed of [{ file: "draft-3.json" }, { file: kind.fields["round"] === 1 ? "draft-2.json" : "draft.json" }, { sha: "x" }]) {
        expect(isRead(fieldsWith({ draft: { ...draft, ...changed } })), JSON.stringify(changed)).toBe(false);
      }
    }
    if (isSet("ranked")) {
      const ranked = recordOf(kind.fields["ranked"]);
      for (const changed of [{ winner: 1 }, { file: "judged-2.json" }, { sha: "x" }]) {
        expect(isRead(fieldsWith({ ranked: { ...ranked, ...changed } })), JSON.stringify(changed)).toBe(false);
      }
    }
  });

  test("carries its earlier tries' file when it has any", () => {
    const tried = fieldsWith({ earlierTries: true });
    expect(isRead(tried)).toBe(false);
    expect(isRead({ ...tried, files: [...row.files, { name: "earlier-tries.md", ref: "tries" }] })).toBe(true);
  });

  test("is refused on every other line, and where this version's graph lacks its own", () => {
    // The kinds of a second round that was judged hold the same up to A/B, each on a line of its own.
    const shared = KINDS.filter((other) => kind.fields["round"] === 2 && isSet("ranked") && other.kind.fields["round"] === 2).map((other) =>
      lineOf(other.kind),
    );
    for (const { id } of skillRefinement.graph.lines) {
      if (id === row.line || shared.includes(id)) continue;
      expect(isRead({ ...row, line: id }), id).toBe(false);
    }
    expect(isRead(row, { ...skillRefinement.graph, lines: skillRefinement.graph.lines.filter(({ id }) => id !== row.line) })).toBe(false);
  });
});

test("the kinds nobody tried are refused, though 0.9.1 could leave them", () => {
  const written = kindNamed("the second round's replies are written");
  const unjudged = kindNamed("the same after a first draft that didn't apply");
  for (const [kind, step, endState, next] of [
    [written, "draft", "drafted", "choose"],
    [unjudged, "draft", "drafted", "choose"],
    [written, "choose", "chosen", "retire"],
    [unjudged, "choose", "chosen", "retire"],
    [unjudged, "retire", "retired", "ab"],
    [written, "judge", "winner", "install"],
  ] as const)
    expect(isRead({ ...rowOf(kind), line: lineOf({ step, endState, next }) }), `${step}.${endState}`).toBe(false);
});

test("only 0.9.1 and 0.9.2 leave these kinds", () => {
  for (const version of ["0.9.1", "0.9.2"]) expect(leavesKnownKinds({ package: { ...source, version } })).toBe(true);
  for (const version of ["0.8.0", "0.9.0", "0.10.0", "0.11.0"]) expect(leavesKnownKinds({ package: { ...source, version } })).toBe(false);
  expect(leavesKnownKinds({ package: { ...source, version: "0.9.1", name: "other" } })).toBe(false);
  expect(leavesKnownKinds({ package: { ...source, version: "0.9.1", repository: "https://github.com/other/other" } })).toBe(false);
  expect(leavesKnownKinds({})).toBe(false);
});

test("one waiting task with a piece missing holds the whole change, and every task stays as it was", async () => {
  const last = kindNamed("the second round's replies are written");
  const broken = { kind: last, fields: last.fields, files: Records.remove(last.files, "replies-2.json") };
  const all = await organizationWith([...KINDS.map(({ kind }) => asRecorded(kind)), broken]);
  const before = await Promise.all(all.tasks.map(all.read));
  await expect(all.change()).rejects.toThrow("SkillRefinementInProgress");
  expect(await all.registered()).toMatchObject({ package: { version: "0.9.1" } });
  expect(await Promise.all(all.tasks.map(all.read))).toEqual(before);
});

test("0.8.0's tasks of these kinds hold the change: nobody tried what it stored of them", async () => {
  for (const { name, kind } of KINDS) {
    const one = await organizationWith([asRecorded(kind)], {
      graph: { ...v08.graph, endStates: [...v08.graph.endStates] },
      package: { ...source, version: "0.8.0" },
    });
    expect(await one.registered(), name).toMatchObject({ version: "eb7880a6" });
    await expect(one.change(), name).rejects.toThrow("SkillRefinementInProgress");
  }
});

test("a queue as large and as mixed as the live one goes over whole", async () => {
  const live = [
    { name: "the judge is calibrated", tasks: 1 },
    { name: "the first round had no winner", tasks: 21 },
    { name: "the second draft changes no other section", tasks: 9 },
    { name: "the second draft's cases are checked", tasks: 10 },
    { name: "the second round's replies are written", tasks: 2 },
    { name: "the same after a first draft that didn't apply", tasks: 4 },
  ];
  const all = await organizationWith(live.flatMap(({ name, tasks }) => Array.replicate(asRecorded(kindNamed(name)), tasks)));
  const before = await Promise.all(all.tasks.map(all.read));
  await all.change();
  expect(await all.registered()).toMatchObject({ package: { version: source.version } });
  expect(await Promise.all(all.tasks.map(all.read))).toEqual(before);
}, 60_000);
