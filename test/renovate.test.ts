import { beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { actionGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v, type Infer } from "convex/values";
import { Array as Arr, Option, Record, Schema } from "effect";
import { compute } from "jive-resource-provider-compute";
import crons from "../dist/convex/crons";
import { organization } from "../dist/convex/organization";
import * as renovate from "../dist/convex/renovate";
import {
  buildRenovateWorkerSpec,
  DEFAULT_AUTODISCOVER_FILTER,
  DEFAULT_LOG_LEVEL,
  RENOVATE_GIT_AUTHOR,
  RENOVATE_IMAGE,
  RENOVATE_POOL,
  RENOVATE_TIMEOUT_SECONDS,
  renovateWorkerName,
  WORKER_NAME_PATTERN,
  type SweepArgs,
  type SweepResult,
} from "../dist/convex/renovate";
import schema from "../dist/convex/schema";

const callerValidator = v.object({ holder: v.string(), organization: v.string() });
const grantValidator = v.object({
  resourceType: v.string(),
  instance: v.string(),
  permission: v.string(),
  immutableId: v.optional(v.string()),
});
const jobValidator = v.object({
  repository: v.object({ id: v.string(), owner: v.string(), name: v.string() }),
  environment: v.union(v.string(), v.null()),
  step: v.union(v.literal("context"), v.literal("build"), v.literal("deploy")),
  idToken: v.union(v.string(), v.null()),
});

type WorkerSpec = Infer<typeof compute.resourceTypes.worker.spec>;
type WorkerResource = Infer<typeof compute.resourceTypes.worker.resource>;
type IssueJob = Infer<typeof jobValidator>;

const runSweep = makeFunctionReference<"action", SweepArgs, SweepResult>("renovate:runSweep");

const encodeNullableExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));
const encodeWorkerNullable = Schema.encodeSync(
  Schema.Struct({
    exitCode: Schema.OptionFromNullOr(Schema.Number),
    output: Schema.OptionFromNullOr(Schema.String),
    endedAt: Schema.OptionFromNullOr(Schema.Number),
  }),
);
const encodeJobNullable = Schema.encodeSync(
  Schema.Struct({
    environment: Schema.OptionFromNullOr(Schema.String),
    idToken: Schema.OptionFromNullOr(Schema.String),
  }),
);

describe("buildRenovateWorkerSpec & cron wiring (pure unit tests)", () => {
  test("produces a valid compute.worker spec with exact defaults, timeout < 1h, and zero newlines/NULs", () => {
    const name = renovateWorkerName(Date.UTC(2026, 11, 29, 19, 45, 0));
    expect(WORKER_NAME_PATTERN.test(name)).toBe(true);

    const spec = buildRenovateWorkerSpec({
      name,
      token: "ghs_narrowed_token_123",
      autodiscoverFilter: DEFAULT_AUTODISCOVER_FILTER,
      logLevel: DEFAULT_LOG_LEVEL,
      dryRun: false,
    });
    expect(spec).toEqual({
      pool: RENOVATE_POOL,
      name,
      image: RENOVATE_IMAGE,
      command: ["renovate"],
      cpus: 2,
      memoryGib: 4,
      filesystems: [],
      network: { kind: "internet" },
      timeoutSeconds: RENOVATE_TIMEOUT_SECONDS,
      environment: {
        RENOVATE_TOKEN: "ghs_narrowed_token_123",
        RENOVATE_PLATFORM: "github",
        RENOVATE_AUTODISCOVER: "true",
        RENOVATE_AUTODISCOVER_FILTER: DEFAULT_AUTODISCOVER_FILTER,
        RENOVATE_ONBOARDING: "false",
        RENOVATE_REQUIRE_CONFIG: "required",
        RENOVATE_GIT_AUTHOR,
        RENOVATE_BRANCH_CONCURRENT_LIMIT: "10",
        RENOVATE_PR_CONCURRENT_LIMIT: "10",
        RENOVATE_PR_HOURLY_LIMIT: "10",
        RENOVATE_PERSIST_REPO_DATA: "false",
        LOG_LEVEL: DEFAULT_LOG_LEVEL,
      },
    });
    expect(Option.fromUndefinedOr(spec.timeoutSeconds)).toEqual(Option.some(2700));
    expect(Record.get(spec.environment, "RENOVATE_GIT_AUTHOR")).toEqual(
      Option.some("clanker-jive[bot] <317707563+clanker-jive[bot]@users.noreply.github.com>"),
    );
    expect("RENOVATE_DRY_RUN" in spec.environment).toBe(false);
    for (const value of Object.values(spec.environment)) {
      expect(value.includes("\n") || value.includes("\r") || value.includes("\0")).toBe(false);
    }
  });

  test("sets RENOVATE_DRY_RUN=full only when dryRun is true and honors custom filter/logLevel", () => {
    const drySpec = buildRenovateWorkerSpec({
      name: "sweep-dry1",
      token: "ghs_dry_token",
      autodiscoverFilter: "jive-sh/organization",
      logLevel: "debug",
      dryRun: true,
    });
    expect(Record.get(drySpec.environment, "RENOVATE_DRY_RUN")).toEqual(Option.some("full"));
    expect(Record.get(drySpec.environment, "RENOVATE_AUTODISCOVER_FILTER")).toEqual(Option.some("jive-sh/organization"));
    expect(Record.get(drySpec.environment, "LOG_LEVEL")).toEqual(Option.some("debug"));

    const liveSpec = buildRenovateWorkerSpec({
      name: "sweep-live1",
      token: "ghs_live_token",
      autodiscoverFilter: DEFAULT_AUTODISCOVER_FILTER,
      logLevel: DEFAULT_LOG_LEVEL,
      dryRun: false,
    });
    expect("RENOVATE_DRY_RUN" in liveSpec.environment).toBe(false);
  });

  test("rejects invalid worker names, empty tokens, and newlines/NULs without leaking tokens", () => {
    const base = { autodiscoverFilter: DEFAULT_AUTODISCOVER_FILTER, logLevel: DEFAULT_LOG_LEVEL, dryRun: false };
    expect(() => buildRenovateWorkerSpec({ ...base, name: "INVALID_UPPER", token: "ghs_ok" })).toThrow(/Invalid Renovate worker name/);
    expect(() => buildRenovateWorkerSpec({ ...base, name: "-leading-dash", token: "ghs_ok" })).toThrow(/Invalid Renovate worker name/);
    expect(() => buildRenovateWorkerSpec({ ...base, name: "sweep-ok", token: "" })).toThrow(/non-empty token/);
    expect(() => buildRenovateWorkerSpec({ ...base, name: "sweep-ok", token: "ghs_secret\nINJECTED=1" })).toThrow(/RENOVATE_TOKEN/);
    expect(() => buildRenovateWorkerSpec({ ...base, name: "sweep-ok", token: "ghs_secret\0null" })).toThrow(/RENOVATE_TOKEN/);
    expect(() => buildRenovateWorkerSpec({ ...base, name: "sweep-ok", token: "ghs_ok", autodiscoverFilter: "jive-sh/*\r\nBAD=1" })).toThrow(
      /RENOVATE_AUTODISCOVER_FILTER/,
    );
  });

  test("exports runSweep strictly as an internal action and wires a 2-hour cron job", () => {
    expect(renovate.runSweep.isAction).toBe(true);
    expect(renovate.runSweep.isInternal).toBe(true);
    expect("isPublic" in renovate.runSweep).toBe(false);
    expect(Object.keys(crons.crons)).toContain("run self-hosted renovate dependency sweep");
  });
});

interface RecordedGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
}

interface RecordedAllowCall {
  readonly connection: string;
  readonly holder: string;
  readonly grants: ReadonlyArray<RecordedGrant>;
}

interface RecordedIssueCall {
  readonly connection: string;
  readonly caller: { readonly holder: string; readonly organization: string };
  readonly grant: RecordedGrant;
  readonly job: IssueJob;
}

type GitHubIssueOutcome =
  | { readonly status: "issued"; readonly variables: Readonly<Record<string, string>>; readonly maybeExpiresAt: Option.Option<number> }
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "refused"; readonly reason: string };

interface FakeState {
  githubConnections: Array<{ readonly connection: string; readonly issueOutcome: GitHubIssueOutcome }>;
  doConnected: boolean;
  existingWorkers: Array<WorkerResource>;
  doListRefused: Option.Option<string>;
  doCreateRefused: Option.Option<string>;
  doCreateThrows: Option.Option<string>;
  githubAllowCalls: Array<RecordedAllowCall>;
  githubActiveGrants: Map<string, ReadonlyArray<RecordedGrant>>;
  githubIssueCalls: Array<RecordedIssueCall>;
  doAllowCalls: Array<RecordedAllowCall>;
  doActiveGrants: Map<string, ReadonlyArray<RecordedGrant>>;
  doCreatedSpecs: Array<{ readonly holder: string; readonly spec: WorkerSpec }>;
}

const hasExactGrant = (active: Map<string, ReadonlyArray<RecordedGrant>>, holder: string, expected: RecordedGrant): boolean =>
  Option.exists(Option.fromUndefinedOr(active.get(holder)), (grants) =>
    grants.some((grant) => grant.resourceType === expected.resourceType && grant.instance === expected.instance && grant.permission === expected.permission),
  );

const assertNoStandingGrants = (state: FakeState) => {
  for (const [, grants] of state.githubActiveGrants) {
    expect(grants).toEqual([]);
  }
  for (const [, grants] of state.doActiveGrants) {
    expect(grants).toEqual([]);
  }
};

const makeWorkerResource = (name: string, workerState: WorkerResource["state"]): WorkerResource => ({
  id: `${RENOVATE_POOL}/${name}`,
  pool: RENOVATE_POOL,
  name,
  image: RENOVATE_IMAGE,
  state: workerState,
  machines: workerState === "starting" || workerState === "running" ? 1 : 0,
  createdAt: Date.UTC(2026, 11, 29, 18, 0, 0),
  ...encodeWorkerNullable({ exitCode: Option.none(), output: Option.none(), endedAt: Option.none() }),
});

function buildFixture(state: FakeState) {
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/renovate.ts": async () => renovate,
  });

  t.registerComponent("github", defineSchema({}), {
    "./github/_generated/api.ts": async () => ({}),
    "./github/connection.ts": async () => ({
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: () => state.githubConnections.map(({ connection }) => ({ connection })),
      }),
      allow: mutationGeneric({
        args: {
          connection: v.string(),
          organization: v.string(),
          holder: v.string(),
          grants: v.array(grantValidator),
        },
        handler: async (_ctx, args) => {
          state.githubAllowCalls.push({ connection: args.connection, holder: args.holder, grants: args.grants });
          state.githubActiveGrants.set(args.holder, args.grants);
        },
      }),
      issue: actionGeneric({
        args: {
          connection: v.string(),
          caller: callerValidator,
          grant: grantValidator,
          job: jobValidator,
        },
        handler: async (_ctx, args) => {
          if (!hasExactGrant(state.githubActiveGrants, args.caller.holder, args.grant)) {
            return { status: "refused" as const, reason: `missing grant for ${args.grant.resourceType}:${args.grant.permission}` };
          }
          state.githubIssueCalls.push({
            connection: args.connection,
            caller: args.caller,
            grant: { resourceType: args.grant.resourceType, instance: args.grant.instance, permission: args.grant.permission },
            job: args.job,
          });
          const maybeConn = Arr.findFirst(state.githubConnections, (entry) => entry.connection === args.connection);
          if (Option.isNone(maybeConn)) return { status: "refused" as const, reason: "the connection doesn't exist" };
          const outcome = maybeConn.value.issueOutcome;
          if (outcome.status === "issued") {
            return {
              status: "issued" as const,
              variables: { ...outcome.variables },
              ...encodeNullableExpiry({ expiresAt: outcome.maybeExpiresAt }),
            };
          }
          return outcome;
        },
      }),
    }),
  });

  t.registerComponent("computeDigitalOcean", defineSchema({}), {
    "./do/_generated/api.ts": async () => ({}),
    "./do/connection.ts": async () => ({
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: () => (state.doConnected ? [{ connection: "conn-do-1" }] : []),
      }),
      allow: mutationGeneric({
        args: {
          connection: v.string(),
          organization: v.string(),
          holder: v.string(),
          grants: v.array(grantValidator),
        },
        handler: async (_ctx, args) => {
          state.doAllowCalls.push({ connection: args.connection, holder: args.holder, grants: args.grants });
          state.doActiveGrants.set(args.holder, args.grants);
        },
      }),
    }),
    "./do/workers.ts": async () => ({
      list: actionGeneric({
        args: {
          connection: v.string(),
          caller: callerValidator,
          parent: compute.resourceTypes.worker.parent,
        },
        handler: async (_ctx, args) => {
          // Matches jive-abstract-connector's exact list gate: EVERY_INSTANCE ("*") with `administer`.
          if (!hasExactGrant(state.doActiveGrants, args.caller.holder, { resourceType: "worker", instance: "*", permission: "administer" })) {
            return { status: "refused" as const, reason: 'missing worker "*" administer grant' };
          }
          if (Option.isSome(state.doListRefused)) {
            return { status: "refused" as const, reason: state.doListRefused.value };
          }
          return {
            status: "listed" as const,
            resources: state.existingWorkers.filter((worker) => worker.pool === args.parent.pool),
          };
        },
      }),
      create: actionGeneric({
        args: {
          connection: v.string(),
          caller: callerValidator,
          spec: compute.resourceTypes.worker.spec,
        },
        handler: async (_ctx, args) => {
          // Matches jive-abstract-connector's exact create gate: pool instance with `run` (never requires "*").
          if (!hasExactGrant(state.doActiveGrants, args.caller.holder, { resourceType: "worker", instance: args.spec.pool, permission: "run" })) {
            return { status: "refused" as const, reason: `missing worker "${args.spec.pool}" run grant` };
          }
          if (Option.isSome(state.doCreateThrows)) {
            throw new Error(state.doCreateThrows.value);
          }
          if (Option.isSome(state.doCreateRefused)) {
            return { status: "refused" as const, reason: state.doCreateRefused.value };
          }
          state.doCreatedSpecs.push({ holder: args.caller.holder, spec: args.spec });
          return {
            status: "ready" as const,
            resource: makeWorkerResource(args.spec.name, "starting"),
          };
        },
      }),
    }),
  });

  return t;
}

describe("renovate:runSweep integration tests", () => {
  let state: FakeState;
  const expiresAt = Date.UTC(2026, 11, 29, 21, 0, 0);
  const narrowedToken = "ghs_narrowed_installation_token_secret_abc123";

  beforeEach(() => {
    state = {
      githubConnections: [
        {
          connection: "conn-github-app-1",
          issueOutcome: {
            status: "issued",
            variables: { GITHUB_TOKEN: narrowedToken },
            maybeExpiresAt: Option.some(expiresAt),
          },
        },
      ],
      doConnected: true,
      existingWorkers: [],
      doListRefused: Option.none(),
      doCreateRefused: Option.none(),
      doCreateThrows: Option.none(),
      githubAllowCalls: [],
      githubActiveGrants: new Map(),
      githubIssueCalls: [],
      doAllowCalls: [],
      doActiveGrants: new Map(),
      doCreatedSpecs: [],
    };
  });

  test("fails open and skips cleanly when GitHub or DigitalOcean is not connected", async () => {
    const t = buildFixture(state);

    state.githubConnections = [];
    expect(await t.action(runSweep, {})).toEqual({
      status: "skipped",
      reason: "No active GitHub connection for this organization.",
    });
    expect(state.doAllowCalls).toEqual([]);
    expect(state.githubAllowCalls).toEqual([]);

    state.githubConnections = [
      {
        connection: "conn-github-app-1",
        issueOutcome: { status: "issued", variables: { GITHUB_TOKEN: narrowedToken }, maybeExpiresAt: Option.some(expiresAt) },
      },
    ];
    state.doConnected = false;
    expect(await t.action(runSweep, {})).toEqual({
      status: "skipped",
      reason: "No active DigitalOcean connection for this organization.",
    });
    expect(state.doAllowCalls).toEqual([]);
    expect(state.githubAllowCalls).toEqual([]);
    assertNoStandingGrants(state);
  });

  test("fails open and revokes ephemeral grants when GitHub is personal-account OAuth (refused) or app key missing (unavailable)", async () => {
    const t = buildFixture(state);

    state.githubConnections = [
      {
        connection: "conn-github-oauth",
        issueOutcome: {
          status: "refused",
          reason: "GitHub makes no narrower credential from this sign-in",
        },
      },
    ];
    expect(await t.action(runSweep, {})).toEqual({
      status: "skipped",
      reason: "GitHub makes no narrower credential from this sign-in",
    });
    expect(state.doCreatedSpecs).toEqual([]);
    expect(state.githubAllowCalls.map(({ grants }) => grants)).toEqual([
      [{ resourceType: "organization", instance: organization, permission: "administer" }],
      [],
    ]);
    expect(state.doAllowCalls.map(({ grants }) => grants)).toEqual([[{ resourceType: "worker", instance: "*", permission: "administer" }], []]);
    assertNoStandingGrants(state);

    state.githubAllowCalls.length = 0;
    state.doAllowCalls.length = 0;
    state.githubConnections = [
      {
        connection: "conn-github-app-unconfigured",
        issueOutcome: {
          status: "unavailable",
          reason: "GITHUB_APP_PRIVATE_KEY is not configured for this GitHub connector.",
        },
      },
    ];
    expect(await t.action(runSweep, {})).toEqual({
      status: "skipped",
      reason: "GITHUB_APP_PRIVATE_KEY is not configured for this GitHub connector.",
    });
    expect(state.doCreatedSpecs).toEqual([]);
    assertNoStandingGrants(state);
  });

  test("overlap guard skips launch when a renovate worker is starting or running, and allows launch after prior workers ended", async () => {
    const t = buildFixture(state);

    state.existingWorkers = [makeWorkerResource("sweep-active1", "running")];
    expect(await t.action(runSweep, {})).toEqual({
      status: "skipped",
      reason: "A Renovate sweep worker is already active",
      workerId: "renovate/sweep-active1",
    });
    expect(state.githubIssueCalls).toEqual([]);
    expect(state.doCreatedSpecs).toEqual([]);
    assertNoStandingGrants(state);

    state.existingWorkers = [makeWorkerResource("sweep-booting2", "starting")];
    expect(await t.action(runSweep, {})).toEqual({
      status: "skipped",
      reason: "A Renovate sweep worker is already active",
      workerId: "renovate/sweep-booting2",
    });
    expect(state.githubIssueCalls).toEqual([]);
    expect(state.doCreatedSpecs).toEqual([]);
    assertNoStandingGrants(state);

    // Completed/failed/timedOut workers must not block a fresh sweep.
    state.existingWorkers = [
      makeWorkerResource("sweep-done1", "succeeded"),
      makeWorkerResource("sweep-fail2", "failed"),
      makeWorkerResource("sweep-to3", "timedOut"),
    ];
    const launched = await t.action(runSweep, {});
    expect(launched.status).toBe("launched");
    expect(state.doCreatedSpecs).toHaveLength(1);
    assertNoStandingGrants(state);
  });

  test("happy path mints narrowed organization:administer token, passes it to workers.create, never returns the token, and revokes all ephemeral grants", async () => {
    const t = buildFixture(state);
    // Also verifies multi-connection migration: personal-account OAuth first (refused), then jive-app (issued).
    state.githubConnections = [
      {
        connection: "conn-github-oauth",
        issueOutcome: { status: "refused", reason: "GitHub makes no narrower credential from this sign-in" },
      },
      {
        connection: "conn-github-app-1",
        issueOutcome: {
          status: "issued",
          variables: { GITHUB_TOKEN: narrowedToken },
          maybeExpiresAt: Option.some(expiresAt),
        },
      },
    ];

    const result = await t.action(runSweep, {
      autodiscoverFilter: "jive-sh/organization",
      logLevel: "debug",
      dryRun: true,
    });

    expect(result).toMatchObject({
      status: "launched",
      workerId: expect.stringMatching(/^renovate\/sweep-[a-z0-9]+$/),
      expiresAt,
    });
    // Token MUST NEVER appear anywhere in the returned result.
    expect(JSON.stringify(result)).not.toContain(narrowedToken);
    expect(JSON.stringify(result)).not.toContain("RENOVATE_TOKEN");

    // Verify GitHub issue call requested exact organization:administer grant with valid deploy job payload.
    expect(state.githubIssueCalls).toHaveLength(2);
    const appIssueCall = Option.getOrThrow(Arr.last(state.githubIssueCalls));
    expect(appIssueCall.connection).toBe("conn-github-app-1");
    expect(appIssueCall.grant).toEqual({
      resourceType: "organization",
      instance: organization,
      permission: "administer",
    });
    expect(appIssueCall.job).toEqual({
      repository: { id: organization, owner: organization, name: "organization" },
      step: "deploy",
      ...encodeJobNullable({ environment: Option.none(), idToken: Option.none() }),
    });

    // Verify DigitalOcean worker spec carries the narrowed token and expected Renovate settings.
    expect(state.doCreatedSpecs).toHaveLength(1);
    const created = Option.getOrThrow(Arr.head(state.doCreatedSpecs));
    expect(created.spec.pool).toBe(RENOVATE_POOL);
    expect(created.spec.image).toBe(RENOVATE_IMAGE);
    expect(Option.fromUndefinedOr(created.spec.timeoutSeconds)).toEqual(Option.some(RENOVATE_TIMEOUT_SECONDS));
    expect(Record.get(created.spec.environment, "RENOVATE_TOKEN")).toEqual(Option.some(narrowedToken));
    expect(Record.get(created.spec.environment, "RENOVATE_AUTODISCOVER_FILTER")).toEqual(Option.some("jive-sh/organization"));
    expect(Record.get(created.spec.environment, "LOG_LEVEL")).toEqual(Option.some("debug"));
    expect(Record.get(created.spec.environment, "RENOVATE_DRY_RUN")).toEqual(Option.some("full"));
    expect(Record.get(created.spec.environment, "RENOVATE_GIT_AUTHOR")).toEqual(Option.some(RENOVATE_GIT_AUTHOR));

    // Verify strict least-privilege grant sequence and complete revocation on both connectors.
    expect(state.githubAllowCalls.map(({ grants }) => grants)).toEqual([
      [{ resourceType: "organization", instance: organization, permission: "administer" }],
      [],
      [{ resourceType: "organization", instance: organization, permission: "administer" }],
      [],
    ]);
    expect(state.doAllowCalls.map(({ grants }) => grants)).toEqual([
      [{ resourceType: "worker", instance: "*", permission: "administer" }],
      [],
      [{ resourceType: "worker", instance: RENOVATE_POOL, permission: "run" }],
      [],
    ]);
    assertNoStandingGrants(state);
  });

  test("fails open on unexpected throw, redacts any leaked token in error text, and still revokes ephemeral grants", async () => {
    const t = buildFixture(state);
    state.doCreateThrows = Option.some(`unexpected droplet error mentioning ${narrowedToken}`);

    const result = await t.action(runSweep, {});
    expect(result.status).toBe("skipped");
    expect(JSON.stringify(result)).not.toContain(narrowedToken);
    expect(result.status === "skipped" ? result.reason : "").toContain("[redacted]");
    assertNoStandingGrants(state);
  });
});
