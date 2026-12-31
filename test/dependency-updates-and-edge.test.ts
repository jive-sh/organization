import { describe, expect, test } from "bun:test";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import * as platformEvents from "@jive-sh/workflow-platform/component/events.ts";
import * as platformSteps from "@jive-sh/workflow-platform/component/steps.ts";
import * as platformTasks from "@jive-sh/workflow-platform/component/tasks.ts";
import * as platformWorker from "@jive-sh/workflow-platform/component/worker.ts";
import * as platformWorkflows from "@jive-sh/workflow-platform/component/workflows.ts";
import { convexTest } from "convex-test";
import {
  actionGeneric,
  componentsGeneric,
  defineSchema,
  defineTable,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type FunctionReference,
  type MutationBuilder,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";
import { Array as Arr, Option, Predicate, Record, Schema } from "effect";
import {
  connectorEventsHttpPath,
  eventMapperOf,
  validateOrganizationDefinition,
  workflowHolder,
  type ResourceEventEnvelope,
} from "jive-abstract-organization/app/index.js";
import * as httpModule from "../dist/convex/http";
import { organization, workerModelResources } from "../dist/convex/installed";
import { dependencyUpdatesEventMapperConfig, workflows as installedWorkflows } from "../dist/convex/installedWorkflows";
import { buildRenovateWorkerSpec, DEFAULT_AUTODISCOVER_FILTER, DEFAULT_LOG_LEVEL, RENOVATE_GIT_AUTHOR } from "../dist/convex/renovate";
import schema from "../dist/convex/schema";
import * as teamsModule from "../dist/convex/teams";
import * as workersModule from "../dist/convex/workers";
import * as workflowsModule from "../dist/convex/workflows";
import { edgeRepo, jiveEdgeDeployment, organizationDefinition, packageIndexRepo, repositoryDeployGrants, workflowResourceGrants } from "../src/index";
import { sessionModules } from "./sessions";

const fakeConnectorTables = {
  connections: defineTable({
    organization: v.string(),
    accountId: v.string(),
    accountName: v.string(),
  }).index("by_organization", ["organization"]),
  grants: defineTable({
    connection: v.string(),
    organization: v.string(),
    holder: v.string(),
    resourceType: v.string(),
    instance: v.string(),
    permission: v.string(),
    immutableId: v.optional(v.string()),
  }).index("by_connection_holder", ["connection", "holder"]),
};
const fakeConnectorSchema = defineSchema(fakeConnectorTables);
type FakeConnectorModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof fakeConnectorTables, true>>;
const fakeQuery: QueryBuilder<FakeConnectorModel, "public"> = queryGeneric;
const fakeMutation: MutationBuilder<FakeConnectorModel, "public"> = mutationGeneric;
const encodeNullExpiresAt = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));

interface FakeConnectorComponent {
  readonly connection: {
    readonly seed: FunctionReference<"mutation", "internal", { organization: string; accountId: string; accountName: string }, string>;
    readonly readGrants: FunctionReference<
      "query",
      "internal",
      { connection: string; holder: string },
      ReadonlyArray<{ readonly resourceType: string; readonly instance: string; readonly permission: string }>
    >;
  };
}
const isFakeConnectorComponent = (component: unknown): component is FakeConnectorComponent => Predicate.isNotNullish(component);
const componentOf = (mount: string): FakeConnectorComponent =>
  Option.getOrThrow(Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()[mount]), isFakeConnectorComponent));

const decodeResourceEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      provider: Schema.String,
      resourceType: Schema.String,
      instance: Schema.String,
      eventType: Schema.String,
      eventId: Schema.String,
      occurredAt: Schema.Number,
      payload: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);

function makeFakeConnectorModules(input: {
  readonly types: ReadonlyArray<{ readonly provider: string; readonly type: string; readonly permissions: ReadonlyArray<string> }>;
  readonly maybeReceive: Option.Option<(args: { readonly organization: string; readonly headers: Record<string, string>; readonly body: string }) => unknown>;
}) {
  const base: Record<string, () => Promise<Record<string, unknown>>> = {
    "./component/_generated/api.ts": async () => ({}),
    "./component/schema.ts": async () => ({ default: fakeConnectorSchema }),
    "./component/connection.ts": async () => ({
      types: fakeQuery({ args: {}, handler: async () => input.types.map((entry) => ({ ...entry, permissions: [...entry.permissions] })) }),
      forOrganization: fakeQuery({
        args: { organization: v.string() },
        handler: async (ctx, { organization: org }) => {
          const rows = await ctx.db
            .query("connections")
            .withIndex("by_organization", (q) => q.eq("organization", org))
            .take(256);
          return rows.map((row) => ({
            connection: row._id,
            account: { id: row.accountId, name: row.accountName },
            ...encodeNullExpiresAt({ expiresAt: Option.none() }),
            resources: input.types.map(({ provider, type }) => ({ provider, resourceType: type })),
          }));
        },
      }),
      allow: fakeMutation({
        args: {
          connection: v.string(),
          organization: v.string(),
          holder: v.string(),
          grants: v.array(
            v.object({
              resourceType: v.string(),
              instance: v.string(),
              permission: v.string(),
              immutableId: v.optional(v.string()),
            }),
          ),
        },
        handler: async (ctx, args) => {
          const existing = await ctx.db
            .query("grants")
            .withIndex("by_connection_holder", (q) => q.eq("connection", args.connection).eq("holder", args.holder))
            .take(256);
          for (const row of existing) await ctx.db.delete(row._id);
          for (const grant of args.grants) {
            await ctx.db.insert("grants", {
              connection: args.connection,
              organization: args.organization,
              holder: args.holder,
              resourceType: grant.resourceType,
              instance: grant.instance,
              permission: grant.permission,
              ...Record.getSomes({ immutableId: Option.fromUndefinedOr(grant.immutableId) }),
            });
          }
        },
      }),
      seed: fakeMutation({
        args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => await ctx.db.insert("connections", args),
      }),
      readGrants: fakeQuery({
        args: { connection: v.string(), holder: v.string() },
        handler: async (ctx, args) =>
          (
            await ctx.db
              .query("grants")
              .withIndex("by_connection_holder", (q) => q.eq("connection", args.connection).eq("holder", args.holder))
              .take(256)
          ).map(({ resourceType, instance, permission }) => ({ resourceType, instance, permission })),
      }),
    }),
  };
  if (Option.isSome(input.maybeReceive)) {
    const receiveFn = input.maybeReceive.value;
    base["./component/events.ts"] = async () => ({
      receive: actionGeneric({
        args: {
          organization: v.string(),
          headers: v.record(v.string(), v.string()),
          body: v.string(),
          connectionId: v.optional(v.string()),
          secret: v.optional(v.string()),
        },
        handler: async (_ctx, args) => receiveFn(args),
      }),
    });
  }
  return base;
}

const makePullRequestEvent = (overrides: { readonly author: string; readonly eventId: string; readonly prNumber: number }): ResourceEventEnvelope => ({
  provider: "git-host",
  resourceType: "repository",
  instance: "jive-sh/organization",
  eventType: "pull_request.opened",
  eventId: overrides.eventId,
  occurredAt: Date.UTC(2026, 11, 30, 22, 0, 0),
  payload: {
    repository: "jive-sh/organization",
    prNumber: overrides.prNumber,
    title: "chore(deps): update dependency effect to 4.2.0",
    author: overrides.author,
    baseBranch: "main",
    headBranch: "renovate/effect-4.x",
    headSha: "1111111111111111111111111111111111111111",
    url: "https://github.com/jive-sh/organization/pull/42",
    labels: ["dependencies"],
    draft: false,
  },
});

describe("dependencyUpdates event mapper, worker access, and Renovate author", () => {
  test("wraps dependencyUpdates with org policy trusting clanker-jive[bot], renovate[bot], and renovate", () => {
    const workflow = Option.getOrThrow(Arr.findFirst(installedWorkflows, (one) => one.name === "dependencyUpdates"));
    const mapper = Option.getOrThrow(eventMapperOf(workflow, "task"));

    expect(dependencyUpdatesEventMapperConfig.policy.allowedPrAuthors).toEqual(["clanker-jive[bot]", "renovate[bot]", "renovate"]);

    const clankerMapped = Option.getOrThrow(mapper(makePullRequestEvent({ author: "clanker-jive[bot]", eventId: "evt-clanker", prNumber: 42 })));
    expect(clankerMapped).toMatchObject({
      repository: "jive-sh/organization",
      pullRequestNumber: 42,
      dependencyName: "effect",
      toVersion: "4.2.0",
      prAuthor: "clanker-jive[bot]",
      policy: { allowedPrAuthors: ["clanker-jive[bot]", "renovate[bot]", "renovate"] },
    });

    const renovateMapped = Option.getOrThrow(mapper(makePullRequestEvent({ author: "renovate[bot]", eventId: "evt-renovate", prNumber: 42 })));
    expect(renovateMapped).toMatchObject({ prAuthor: "renovate[bot]" });

    const maybeUntrustedMapped = mapper(makePullRequestEvent({ author: "untrusted-user", eventId: "evt-untrusted", prNumber: 42 }));
    expect(Option.isNone(maybeUntrustedMapped)).toBe(true);
  });

  test("registers dependencyUpdates in workers maybeWorkerWorkflows and workerModelResources", () => {
    const workerWorkflows = Option.getOrThrow(workersModule.access.maybeWorkerWorkflows);
    expect(workerWorkflows.work).toContain("dependencyUpdates");
    expect(Record.get(workerModelResources, "dependencyUpdates")).toEqual(Option.some(["migrator1", "migrator2"]));
    expect(workflowsModule.deliverResourceEvent.isMutation).toBe(true);
    expect(workflowsModule.deliverResourceEvent.isInternal).toBe(true);
    expect("isPublic" in workflowsModule.deliverResourceEvent).toBe(false);
  });

  test("sets RENOVATE_GIT_AUTHOR to clanker-jive[bot]", () => {
    expect(RENOVATE_GIT_AUTHOR).toBe("clanker-jive[bot] <317707563+clanker-jive[bot]@users.noreply.github.com>");
    const spec = buildRenovateWorkerSpec({
      name: "sweep-clanker1",
      token: "ghs_test_token",
      autodiscoverFilter: DEFAULT_AUTODISCOVER_FILTER,
      logLevel: DEFAULT_LOG_LEVEL,
      dryRun: false,
    });
    expect(Record.get(spec.environment, "RENOVATE_GIT_AUTHOR")).toEqual(
      Option.some("clanker-jive[bot] <317707563+clanker-jive[bot]@users.noreply.github.com>"),
    );
  });
});

describe("POST /connectors/github/webhook ingress & workflows:deliverResourceEvent", () => {
  test("routes signed GitHub webhook events through deliverResourceEvent into dependencyUpdates with deduplication", async () => {
    const receivedPayloads: Array<ResourceEventEnvelope> = [];
    const t = convexTest(schema, {
      ...sessionModules,
      "./app/_generated/api.ts": async () => ({}),
      "./app/http.ts": async () => httpModule,
      "./app/workflows.ts": async () => workflowsModule,
      "./app/workers.ts": async () => workersModule,
    });
    t.registerComponent("dependencyUpdates", platformSchema, {
      "./platform/_generated/api.ts": async () => ({}),
      "./platform/workflows.ts": async () => platformWorkflows,
      "./platform/tasks.ts": async () => platformTasks,
      "./platform/steps.ts": async () => platformSteps,
      "./platform/worker.ts": async () => platformWorker,
      "./platform/events.ts": async () => platformEvents,
    });
    t.registerComponent(
      "github",
      fakeConnectorSchema,
      makeFakeConnectorModules({
        types: [
          { provider: "git-host", type: "repository", permissions: ["read", "provision", "administer", "write-source"] },
          { provider: "git-host", type: "pullRequest", permissions: ["read", "write-source", "comment", "merge"] },
        ],
        maybeReceive: Option.some(({ headers, body }) => {
          if (!Option.contains(Option.fromUndefinedOr(headers["x-hub-signature-256"]), "sha256=valid")) {
            return { status: "refused", reason: "Invalid signature" };
          }
          const parsed: ResourceEventEnvelope = decodeResourceEvent(body);
          receivedPayloads.push(parsed);
          return { status: "received", events: [parsed] };
        }),
      }),
    );
    t.registerComponent(
      "packageRegistryNpm",
      fakeConnectorSchema,
      makeFakeConnectorModules({
        types: [{ provider: "package-registry", type: "package", permissions: ["publish"] }],
        maybeReceive: Option.none(),
      }),
    );
    t.registerComponent(
      "computeDigitalOcean",
      fakeConnectorSchema,
      makeFakeConnectorModules({
        types: [{ provider: "compute", type: "worker", permissions: ["run", "administer"] }],
        maybeReceive: Option.none(),
      }),
    );

    const ghConn = await t.mutation(componentOf("github").connection.seed, {
      organization,
      accountId: "gh-app-4617825",
      accountName: "clanker-jive",
    });
    const npmConn = await t.mutation(componentOf("packageRegistryNpm").connection.seed, {
      organization,
      accountId: "npm-jive-sh",
      accountName: "jive-sh",
    });
    const doConn = await t.mutation(componentOf("computeDigitalOcean").connection.seed, {
      organization,
      accountId: "do-jive-sh",
      accountName: "jive-sh",
    });

    await t.run(async (ctx) => {
      await ctx.db.insert("computePreparation", {
        organization,
        mount: "computeDigitalOcean",
        active: true,
        workerScopedPool: "jive-compute-test",
      });
    });

    await t.mutation(makeFunctionReference<"mutation">("workflows:registerOne"), {
      workflow: "dependencyUpdates",
      hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" },
    });
    const bindResource = makeFunctionReference<"mutation">("workflows:bindResource");
    await t.mutation(bindResource, {
      workflow: "dependencyUpdates",
      resource: "repository",
      connection: `github:${ghConn}`,
      instance: "jive-sh/organization",
    });
    await t.mutation(bindResource, {
      workflow: "dependencyUpdates",
      resource: "pullRequests",
      connection: `github:${ghConn}`,
      instance: "jive-sh/organization",
    });
    await t.mutation(bindResource, {
      workflow: "dependencyUpdates",
      resource: "packageRegistry",
      connection: `packageRegistryNpm:${npmConn}`,
      instance: "jive-sh-organization",
    });
    await t.mutation(bindResource, {
      workflow: "dependencyUpdates",
      resource: "machines",
      connection: `computeDigitalOcean:${doConn}`,
      instance: "jive-compute-test",
    });

    const webhookPath = connectorEventsHttpPath("github");
    expect(webhookPath).toBe("/connectors/github/webhook");

    // Unauthorized signature -> HTTP 401 refused.
    const unauthorized = await t.fetch(webhookPath, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=bad" },
      body: JSON.stringify(makePullRequestEvent({ author: "clanker-jive[bot]", eventId: "delivery-bad", prNumber: 42 })),
    });
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({ status: "refused", reason: "Webhook delivery refused." });

    // Valid clanker-jive[bot] PR -> creates a dependencyUpdates task.
    const clankerEvent = makePullRequestEvent({ author: "clanker-jive[bot]", eventId: "delivery-1", prNumber: 42 });
    const first = await t.fetch(webhookPath, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=valid" },
      body: JSON.stringify(clankerEvent),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: "received", delivered: 1, duplicates: 0, ignored: 0, refused: 0 });

    // Duplicate delivery -> deduplicated without creating a second task.
    const duplicate = await t.fetch(webhookPath, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=valid" },
      body: JSON.stringify(clankerEvent),
    });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ status: "received", delivered: 0, duplicates: 1, ignored: 0, refused: 0 });

    // Valid renovate[bot] PR -> creates a second task.
    const renovateEvent = makePullRequestEvent({ author: "renovate[bot]", eventId: "delivery-2", prNumber: 43 });
    const second = await t.fetch(webhookPath, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=valid" },
      body: JSON.stringify(renovateEvent),
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ status: "received", delivered: 1, duplicates: 0, ignored: 0, refused: 0 });

    // Untrusted PR author -> ignored cleanly by org policy.
    const untrustedEvent = makePullRequestEvent({ author: "someone-else", eventId: "delivery-3", prNumber: 44 });
    const ignored = await t.fetch(webhookPath, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=valid" },
      body: JSON.stringify(untrustedEvent),
    });
    expect(ignored.status).toBe(200);
    expect(await ignored.json()).toEqual({ status: "received", delivered: 0, duplicates: 0, ignored: 1, refused: 0 });
    expect(receivedPayloads).toHaveLength(4);
  });
});

describe("jive-sh/edge and jive-sh/docs Cloudflare deploy grants and dependencyUpdates git-host grants", () => {
  test("declares jiveEdgeDeployment, edgeRepo, packageIndexRepo and syncs edge, docs & dependencyUpdates grants", async () => {
    expect(validateOrganizationDefinition(organizationDefinition, Option.some(organization))).toEqual([]);
    expect(jiveEdgeDeployment.provider).toBe("backend-host");
    expect(jiveEdgeDeployment.resourceType).toBe("deployment");
    expect(jiveEdgeDeployment.connector.mount).toBe("cloudflare");
    expect(jiveEdgeDeployment.id).toBe("jive-edge");
    expect(edgeRepo.id).toBe("jive-sh/edge");
    expect(packageIndexRepo.id).toBe("jive-sh/package-index");
    expect(repositoryDeployGrants).toContainEqual({
      repository: "jive-sh/edge",
      repositoryId: "1518534141",
      mount: "cloudflare",
      grants: [{ resourceType: "deployment", instance: "jive-edge", permission: "deploy" }],
    });
    expect(repositoryDeployGrants).toContainEqual({
      repository: "jive-sh/docs",
      repositoryId: "1444982662",
      mount: "cloudflare",
      grants: [
        { resourceType: "site", instance: "jive-sh/docs", permission: "publish" },
        { resourceType: "site", instance: "jive-sh/docs", permission: "administer" },
        { resourceType: "zone", instance: "jive.sh", permission: "read" },
        { resourceType: "record", instance: "*", permission: "read" },
        { resourceType: "record", instance: "*", permission: "write" },
      ],
    });
    expect(workflowResourceGrants).toContainEqual({
      workflow: "dependencyUpdates",
      mount: "github",
      grants: [
        { resourceType: "repository", instance: "*", permission: "read" },
        { resourceType: "repository", instance: "*", permission: "write-source" },
        { resourceType: "pullRequest", instance: "*", permission: "read" },
        { resourceType: "pullRequest", instance: "*", permission: "write-source" },
        { resourceType: "pullRequest", instance: "*", permission: "comment" },
        { resourceType: "pullRequest", instance: "*", permission: "merge" },
      ],
    });

    const t = convexTest(schema, {
      ...sessionModules,
      "./app/_generated/api.ts": async () => ({}),
      "./app/teams.ts": async () => teamsModule,
    });
    t.registerComponent(
      "cloudflare",
      fakeConnectorSchema,
      makeFakeConnectorModules({
        types: [
          { provider: "backend-host", type: "deployment", permissions: ["deploy", "administer"] },
          { provider: "static-site-host", type: "site", permissions: ["preview", "publish", "administer"] },
          { provider: "domain-host", type: "zone", permissions: ["read", "write"] },
          { provider: "domain-host", type: "record", permissions: ["read", "write"] },
        ],
        maybeReceive: Option.none(),
      }),
    );
    t.registerComponent(
      "github",
      fakeConnectorSchema,
      makeFakeConnectorModules({
        types: [
          { provider: "git-host", type: "repository", permissions: ["read", "provision", "administer", "write-source"] },
          { provider: "git-host", type: "pullRequest", permissions: ["read", "write-source", "comment", "merge"] },
        ],
        maybeReceive: Option.none(),
      }),
    );
    for (const mount of ["packageRegistryNpm", "backendHostConvex", "taskBoardJira", "computeDigitalOcean", "maple"]) {
      t.registerComponent(mount, fakeConnectorSchema, makeFakeConnectorModules({ types: [], maybeReceive: Option.none() }));
    }

    const cfConn = await t.mutation(componentOf("cloudflare").connection.seed, {
      organization,
      accountId: "cf-jive-sh",
      accountName: "Jive",
    });
    const ghConn = await t.mutation(componentOf("github").connection.seed, {
      organization,
      accountId: "gh-jive-sh",
      accountName: "jive-sh",
    });

    const syncResourceGrantsRef = makeFunctionReference<
      "action",
      Record<string, never>,
      {
        readonly synced: ReadonlyArray<{ readonly team: string; readonly mount: string; readonly connection: string; readonly grants: number }>;
        readonly skipped: ReadonlyArray<string>;
        readonly repositoryGrants: ReadonlyArray<{ readonly holder: string; readonly mount: string; readonly connection: string; readonly grants: number }>;
        readonly workflowGrants: ReadonlyArray<{ readonly holder: string; readonly mount: string; readonly connection: string; readonly grants: number }>;
      }
    >("teams:syncResourceGrants");
    const syncResult = await t.action(syncResourceGrantsRef, {});
    expect(syncResult.repositoryGrants).toEqual([
      { holder: "repository:1518534141", mount: "cloudflare", connection: cfConn, grants: 1 },
      { holder: "repository:1444982662", mount: "cloudflare", connection: cfConn, grants: 5 },
    ]);
    expect(syncResult.workflowGrants).toEqual([{ holder: workflowHolder("dependencyUpdates"), mount: "github", connection: ghConn, grants: 6 }]);

    const edgeGrants = await t.query(componentOf("cloudflare").connection.readGrants, {
      connection: cfConn,
      holder: "repository:1518534141",
    });
    expect(edgeGrants).toEqual([{ resourceType: "deployment", instance: "jive-edge", permission: "deploy" }]);

    const docsGrants = await t.query(componentOf("cloudflare").connection.readGrants, {
      connection: cfConn,
      holder: "repository:1444982662",
    });
    expect(docsGrants).toEqual([
      { resourceType: "site", instance: "jive-sh/docs", permission: "publish" },
      { resourceType: "site", instance: "jive-sh/docs", permission: "administer" },
      { resourceType: "zone", instance: "jive.sh", permission: "read" },
      { resourceType: "record", instance: "*", permission: "read" },
      { resourceType: "record", instance: "*", permission: "write" },
    ]);

    const workflowGrants = await t.query(componentOf("github").connection.readGrants, {
      connection: ghConn,
      holder: workflowHolder("dependencyUpdates"),
    });
    expect(workflowGrants).toEqual([
      { resourceType: "repository", instance: "*", permission: "read" },
      { resourceType: "repository", instance: "*", permission: "write-source" },
      { resourceType: "pullRequest", instance: "*", permission: "read" },
      { resourceType: "pullRequest", instance: "*", permission: "write-source" },
      { resourceType: "pullRequest", instance: "*", permission: "comment" },
      { resourceType: "pullRequest", instance: "*", permission: "merge" },
    ]);
  });
});
