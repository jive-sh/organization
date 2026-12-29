import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { lineIdOf } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import { convexTest } from "convex-test";
import { actionGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { Array, Effect, Option, Record as Records, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { managedWorkerServices, managedWorkerTurn } from "jive-agentic-workflow-skill-refinement";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import { metricBatchItem, type MetricBatchItem } from "jive-resource-provider-observability";
import * as computeProof from "../src/convex/computeProof";
import * as connectors from "../src/convex/connectors";
import http from "../src/convex/http";
import { organization, workflowNames } from "../src/convex/installed";
import schema from "../src/convex/schema";
import * as workers from "../src/convex/workers";
import * as installation from "../src/convex/workflows";
import { at, recordOf } from "./answers";
import { issuer, withWorkerSigning } from "./compute-fixture";
import { offers, platformModules } from "./refinement-platform";
import recording from "./skill-refinement-0.9.1.json";

/**
 * End-to-end verification of migrating `skillRefinement@0.11.0` from 5.6.2 (3 hooks only, no `emitStepTelemetry`)
 * to 5.8.0's real `workflows:emitStepTelemetry` hook wired through `src/convex/workflows.ts` and
 * `workflows:register`:
 * - Runs all six kinds of waiting tasks from `skill-refinement-0.9.1.json` to completion once with Maple
 *   accepting telemetry batches and once with Maple refusing/throwing.
 * - Verifies `take`, `complete`, `fail` (normal and outside), `resume` (`requeueTask`), and `withdraw`
 *   (`/worker/feedback/retract`) all succeed and flush the real scheduled `workflows:emitStepTelemetry` action
 *   with ephemeral single-call grants always revoked in `finally`.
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

const workflow = skillRefinement.name;
const source = Option.getOrThrow(skillRefinement.package);
/** The 3 hooks written by workflow-platform 5.6.2 (before 5.8.0 added `emitStepTelemetry`). */
const LEGACY_562_HOOKS = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" };
const lineOf = ({ step, endState, next }: Pick<Kind, "step" | "endState" | "next">) => lineIdOf({ from: { step, endState }, to: { step: next } });
const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

withWorkerSigning();
beforeEach(() => {
  setSystemTime();
});
afterEach(() => {
  setSystemTime();
});

type MapleMode = "accept" | "fail";

interface RecordedGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
}

interface TelemetryFixture {
  readonly t: ReturnType<typeof convexTest>;
  readonly component: ComponentApi;
  readonly tasks: ReadonlyArray<string>;
  readonly device: ReturnType<ReturnType<typeof convexTest>["withIdentity"]>;
  readonly intake: ReturnType<ReturnType<typeof convexTest>["withIdentity"]>;
  readonly ingested: Array<{ readonly id: string; readonly metrics: ReadonlyArray<MetricBatchItem> }>;
  readonly attempts: { count: number };
  readonly activeGrants: Map<string, ReadonlyArray<RecordedGrant>>;
  readonly registerWithRealHooks: () => Promise<void>;
  readonly flushTelemetry: () => Promise<void>;
  readonly read: (task: string) => Promise<unknown>;
  readonly registered: () => Promise<{ readonly version: string; readonly package: { readonly version: string } }>;
}

/**
 * Organization seeded with 5.6.2's 3-hook registration of `skillRefinement@0.11.0`, waiting rows for `waiting`,
 * all 6 workflow components, and all 7 connector components (with Maple in either `accept` or `fail` mode).
 */
async function organizationFrom562(
  waiting: ReadonlyArray<{ readonly kind: Kind; readonly fields: Kind["fields"]; readonly files: Kind["files"] }>,
  mapleMode: MapleMode,
): Promise<TelemetryFixture> {
  const ingested: Array<{ readonly id: string; readonly metrics: ReadonlyArray<MetricBatchItem> }> = [];
  const activeGrants = new Map<string, ReadonlyArray<RecordedGrant>>();
  const attempts = { count: 0 };

  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/computeProof.ts": async () => computeProof,
    "./app/connectors.ts": async () => connectors,
    "./app/http.ts": async () => ({ default: http }),
    "./app/workers.ts": async () => workers,
    "./app/workflows.ts": async () => installation,
  });

  const registeredComponents = new Map<string, ComponentApi>();
  for (const name of workflowNames) {
    registeredComponents.set(name, t.registerComponent<ComponentApi>(name, platformSchema, platformModules));
  }
  const component = Option.getOrThrow(Option.fromUndefinedOr(registeredComponents.get(workflow)));

  const emptyConnector = {
    "./component/_generated/api.ts": async () => ({}),
    "./component/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: async () => [] }),
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: async () => [] }),
    }),
  };
  for (const mount of ["github", "packageRegistryNpm", "backendHostConvex", "taskBoardJira", "cloudflare", "computeDigitalOcean"]) {
    t.registerComponent(mount, defineSchema({}), emptyConnector);
  }

  t.registerComponent("maple", defineSchema({}), {
    "./maple/_generated/api.ts": async () => ({}),
    "./maple/connection.ts": async () => ({
      types: queryGeneric({
        args: {},
        handler: async () => [{ provider: "observability", type: "metric", permissions: ["ingest", "read"] }],
      }),
      schema: queryGeneric({
        args: {},
        handler: async () => [
          {
            provider: "observability",
            resourceTypes: [
              {
                name: "metric",
                module: "metrics",
                operations: [{ name: "ingestBatch", requires: "ingest" }],
              },
            ],
          },
        ],
      }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: async () => [{ connection: "conn-maple-1" }],
      }),
      allow: mutationGeneric({
        args: {
          connection: v.string(),
          organization: v.string(),
          holder: v.string(),
          grants: v.array(v.object({ resourceType: v.string(), instance: v.string(), permission: v.string() })),
        },
        handler: async (_ctx, args) => {
          activeGrants.set(args.holder, args.grants);
          return { status: "allowed" };
        },
      }),
    }),
    "./maple/metrics.ts": async () => ({
      ingestBatch: actionGeneric({
        args: {
          connection: v.string(),
          caller: v.object({ holder: v.string(), organization: v.string() }),
          id: v.string(),
          metrics: v.array(metricBatchItem),
        },
        handler: async (_ctx, args) => {
          attempts.count += 1;
          const granted = Option.exists(Option.fromUndefinedOr(activeGrants.get(args.caller.holder)), (grants) =>
            grants.some((grant) => grant.resourceType === "metric" && grant.instance === args.id && grant.permission === "ingest"),
          );
          if (!granted) return { status: "refused", reason: "missing metric ingest grant" };
          if (mapleMode === "fail") {
            if (attempts.count % 2 === 1) return { status: "refused", reason: "Maple answered HTTP 503" };
            throw new Error("Maple network timeout");
          }
          ingested.push({ id: args.id, metrics: args.metrics });
          const count = args.metrics.reduce((sum, item) => sum + item.samples.length, 0);
          return { status: "accepted", count };
        },
      }),
    }),
  });

  // Seed 5.6.2 state: `skillRefinement@0.11.0` registered with only the 3 pre-5.8.0 hooks (no `emitStepTelemetry`).
  await t.mutation(component.workflows.register, {
    graph: skillRefinement.graph,
    package: source,
    review: { step: "judge", revision: "draftAgain", approval: "winner", rejection: "noWinner", failure: "failed" },
    hooks: LEGACY_562_HOOKS,
  });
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
    await t.run((ctx) =>
      Promise.all(named.map((file) => ctx.db.insert("workerFiles", { ...file, size: 1, workflow, task: made, device: "earlier-machine", writtenAt: 0 }))),
    );
    tasks.push(made);
  }
  await t.mutation(component.workflows.setPaused, { workflow, paused: false });

  const baseIdentity = {
    issuer,
    subject: "owner",
    organization,
    workerKind: "managed",
    device: "laptop",
    deviceName: "laptop",
    workflows: [workflow],
  };

  return {
    t,
    component,
    tasks,
    device: t.withIdentity({ ...baseIdentity, purpose: "work" }),
    intake: t.withIdentity({ ...baseIdentity, purpose: "intake" }),
    ingested,
    attempts,
    activeGrants,
    registerWithRealHooks: async () => {
      // Runs the real deploy registration action (`workflows:register`), which builds real function handles
      // including `workflows:emitStepTelemetry` and updates all 6 workflows via `workflows:registerOne`.
      await t.action(makeFunctionReference<"action">("workflows:register"), {});
    },
    flushTelemetry: async () => {
      // Allow 0ms scheduler timers from `ctx.scheduler.runAfter(0, ...)` to fire before awaiting in-progress actions.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await t.finishInProgressScheduledFunctions();
    },
    read: (task: string): Promise<unknown> => t.query(component.tasks.get, { task }),
    registered: async () => {
      const current = Option.getOrThrow(Option.fromNullOr(await t.query(component.workflows.get, { workflow })));
      return { version: current.version, package: Option.getOrThrow(Option.fromUndefinedOr(current.package)) };
    },
  };
}

const HashOrNull = Schema.OptionFromNullOr(Schema.String);
const Update = Schema.fromJsonString(Schema.Struct({ path: Schema.String, content: HashOrNull }));
const encodePage = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ cursor: Schema.Number, files: Schema.Array(Schema.Struct({ path: Schema.String, hash: HashOrNull })) })),
);
const bodyOf = (init: RequestInit) => Option.getOrThrow(Option.fromNullishOr(init.body));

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

function workerFor(fixture: TelemetryFixture, kind: Kind) {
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
    if (url.endsWith("/query")) return fixture.device.query(makeFunctionReference<"query", Record<string, unknown>, unknown>(path), given);
    return fixture.device.mutation(makeFunctionReference<"mutation", Record<string, unknown>, unknown>(path), given);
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
  const filesOf = (runId: string) => {
    const ask = async (query: Record<string, string>, init: RequestInit) => {
      const response = await fixture.device.fetch(`/worker/files?${new URLSearchParams({ run: runId, ...query })}`, init);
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
        filesForRun: (runId) => {
          files = filesOf(runId);
          return files;
        },
        request: deployment,
      }).pipe(Effect.provide(services), Effect.provideService(FetchHttpClient.Fetch, classifier)),
    );
  const finish = async () => {
    const ends = Array.empty<string>();
    for (;;) {
      const { maybeStep } = await turn();
      await fixture.flushTelemetry();
      if (Option.isNone(maybeStep)) return ends;
      const { step, end } = maybeStep.value;
      if (end._tag !== "Completed") throw new Error(`${step}: ${JSON.stringify(end)}`);
      ends.push(`${step}.${end.endState}`);
    }
  };
  return { finish };
}

const assertAllGrantsRevoked = (activeGrants: ReadonlyMap<string, ReadonlyArray<RecordedGrant>>) => {
  for (const [, grants] of activeGrants) {
    expect(grants).toEqual([]);
  }
};

describe.each<MapleMode>(["accept", "fail"])("5.6.2 → 5.8.0 real emitStepTelemetry hook migration (Maple %s)", (mapleMode) => {
  test.each(KINDS)(
    "$name: upgrading 3 old hooks via workflows:register runs all steps to completion cleanly",
    async ({ kind }) => {
      const fixture = await organizationFrom562([{ kind, fields: kind.fields, files: kind.files }], mapleMode);
      const task = Option.getOrThrow(Array.head(fixture.tasks));
      const before = await fixture.read(task);
      const beforeReg = await fixture.registered();
      expect(beforeReg).toMatchObject({ version: "2adeebad", package: { version: source.version } });

      // Upgrade from 5.6.2's 3 hooks to 5.8.0's real hooks (including `workflows:emitStepTelemetry`).
      await fixture.registerWithRealHooks();
      expect(await fixture.registered()).toEqual(beforeReg);
      expect(await fixture.read(task)).toEqual(before);

      const { steps, draft, ranked, rule } = kind.finished;
      expect(await workerFor(fixture, kind).finish()).toEqual([...steps]);

      const after = await fixture.read(task);
      expect(at(after, "endedAs")).toBe(rule === "" ? "noWinner" : "installed");
      expect(at(after, "fields", "draft", "sha")).toBe(draft);
      expect(at(after, "fields", "ranked", "sha")).toBe(ranked);
      if (rule !== "") expect(at(after, "fields", "installed", "rule")).toBe(rule);

      expect(fixture.attempts.count).toBeGreaterThanOrEqual(steps.length * 2);
      if (mapleMode === "accept") {
        const names = fixture.ingested.flatMap(({ metrics }) => metrics.map(({ name }) => name));
        expect(fixture.ingested.every(({ id }) => id === "workflows")).toBe(true);
        expect(names).toContain("workflow.step.wait_duration");
        expect(names).toContain("workflow.step.waits");
        expect(names).toContain("workflow.step.duration");
        expect(names).toContain("workflow.step.runs");
      } else {
        expect(fixture.ingested).toEqual([]);
      }
      assertAllGrantsRevoked(fixture.activeGrants);
    },
    60_000,
  );

  test("take, fail (normal & outside), complete, resume (requeueTask), and withdrawal succeed cleanly with the real hook", async () => {
    const fixture = await organizationFrom562([], mapleMode);
    await fixture.registerWithRealHooks();

    const ofWorkers = (name: "take" | "complete" | "fail") => makeFunctionReference<"mutation", Record<string, unknown>>(`workers:${name}`);
    const takeCalibrate = async () =>
      Option.fromNullOr<unknown>(
        await fixture.device.mutation(ofWorkers("take"), {
          worker: "laptop",
          steps: [{ workflow, step: "calibrate" }],
          leaseMs: 60_000,
          packageVersions: { [workflow]: source.version },
          modelGroups: true,
          modelOffers: offers,
        }),
      );

    // 1. Add feedback item -> take -> normal fail -> retry -> outside fail -> retry -> complete (notUsable -> parked).
    const addResp = await fixture.intake.fetch("/worker/feedback", {
      method: "POST",
      body: JSON.stringify({ item: "2026-12-28T18-00-00-telemetry-item", text: "feedback to exercise lifecycle" }),
    });
    expect(addResp.status).toBe(200);
    const task1 = String(at(await addResp.json(), "task"));

    const taken1 = Option.getOrThrow(await takeCalibrate());
    expect(at(taken1, "task", "id")).toBe(task1);
    await fixture.flushTelemetry();

    await fixture.device.mutation(ofWorkers("fail"), {
      workflow,
      run: String(at(taken1, "run")),
      error: "transient writer error",
    });
    await fixture.flushTelemetry();

    // Advance past retry delay and re-take.
    setSystemTime(Date.now() + 600_000);
    const taken2 = Option.getOrThrow(await takeCalibrate());
    expect(at(taken2, "task", "id")).toBe(task1);
    await fixture.flushTelemetry();

    await fixture.device.mutation(ofWorkers("fail"), {
      workflow,
      run: String(at(taken2, "run")),
      error: "outside service rate limited",
      outside: { service: "claude", reason: "rate limited", retryAt: Date.now() + 1_000 },
    });
    await fixture.flushTelemetry();

    setSystemTime(Date.now() + 600_000);
    const taken3 = Option.getOrThrow(await takeCalibrate());
    expect(at(taken3, "task", "id")).toBe(task1);
    await fixture.device.mutation(ofWorkers("complete"), {
      workflow,
      run: String(at(taken3, "run")),
      endState: "notUsable",
    });
    await fixture.flushTelemetry();
    expect(at(await fixture.read(task1), "endedAs")).toBe("judgeNotCalibrated");

    // 2. Resume parked task via workflows:requeueTask -> take -> complete again.
    await fixture.t.mutation(makeFunctionReference<"mutation", Record<string, unknown>>("workflows:requeueTask"), {
      workflow,
      task: task1,
      event: "request",
      note: "resumed after calibration recovered",
    });
    await fixture.flushTelemetry();

    const resumedTake = Option.getOrThrow(await takeCalibrate());
    expect(at(resumedTake, "task", "id")).toBe(task1);
    await fixture.device.mutation(ofWorkers("complete"), {
      workflow,
      run: String(at(resumedTake, "run")),
      endState: "notUsable",
    });
    await fixture.flushTelemetry();
    expect(at(await fixture.read(task1), "endedAs")).toBe("judgeNotCalibrated");

    // 3. Add a second item and withdraw it via POST /worker/feedback/retract (which calls workers:withdrawTask).
    const addResp2 = await fixture.intake.fetch("/worker/feedback", {
      method: "POST",
      body: JSON.stringify({ item: "2026-12-28T18-01-00-retract-item", text: "feedback to withdraw" }),
    });
    expect(addResp2.status).toBe(200);
    const task2 = String(at(await addResp2.json(), "task"));

    const retractResp = await fixture.intake.fetch("/worker/feedback/retract", {
      method: "POST",
      body: JSON.stringify({ item: "2026-12-28T18-01-00-retract-item" }),
    });
    expect(retractResp.status).toBe(200);
    expect(await retractResp.json()).toMatchObject({ outcome: "retracted", task: task2 });
    await fixture.flushTelemetry();
    expect(at(await fixture.read(task2), "endedAs")).toBe("retracted");

    expect(fixture.attempts.count).toBe(9);
    if (mapleMode === "accept") {
      const attributeOf = (sample: MetricBatchItem["samples"][number], key: string): string =>
        Option.getOrElse(
          Option.flatMap(Option.fromUndefinedOr(sample.attributes), (attributes) => Option.fromUndefinedOr(attributes[key])),
          () => "",
        );
      const outcomes = fixture.ingested.flatMap(({ metrics }) =>
        metrics
          .filter(({ name }) => name === "workflow.step.waits" || name === "workflow.step.runs")
          .flatMap(({ samples }) => samples.map((sample) => attributeOf(sample, "outcome"))),
      );
      const waitKinds = fixture.ingested.flatMap(({ metrics }) =>
        metrics.filter(({ name }) => name === "workflow.step.waits").flatMap(({ samples }) => samples.map((sample) => attributeOf(sample, "wait_kind"))),
      );
      expect(outcomes).toEqual(["started", "failed", "started", "outside_failed", "started", "completed", "started", "completed", "withdrawn"]);
      expect(waitKinds).toContain("queue");
      expect(waitKinds).toContain("retry");
    } else {
      expect(fixture.ingested).toEqual([]);
    }
    assertAllGrantsRevoked(fixture.activeGrants);
  }, 30_000);
});
