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
  SHARED_PIPELINE_WORKFLOW_REF,
  authorizeConnectorIssue,
  connectorEventsHttpPath,
  evaluateWorkflowGrantChecks,
  eventMapperOf,
  organizationAuthz,
  validateOrganizationDefinition,
  type ResourceEventEnvelope,
} from "jive-abstract-organization/app/index.js";
import * as httpModule from "../dist/convex/http";
import { organization, workerModelResources } from "../dist/convex/installed";
import { workflows as installedWorkflows } from "../dist/convex/installedWorkflows";
import schema from "../dist/convex/schema";
import * as workersModule from "../dist/convex/workers";
import * as workflowsModule from "../dist/convex/workflows";
import {
  dependencyUpdatesGrants,
  docsDeployGrants,
  edgeDeployGrants,
  edgeRepo,
  jiveEdgeDeployment,
  organizationDefinition,
  packageIndexRepo,
} from "../src/index";
import { dependencyUpdatesEventMapperConfig } from "../src/workflows";
import { sessionModules } from "./sessions";

const fakeConnectorTables = {
  connections: defineTable({
    organization: v.string(),
    accountId: v.string(),
    accountName: v.string(),
  }).index("by_organization", ["organization"]),
};
const fakeConnectorSchema = defineSchema(fakeConnectorTables);
type FakeConnectorModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof fakeConnectorTables, true>>;
const fakeQuery: QueryBuilder<FakeConnectorModel, "public"> = queryGeneric;
const fakeMutation: MutationBuilder<FakeConnectorModel, "public"> = mutationGeneric;
const encodeNullExpiresAt = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));

interface FakeConnectorComponent {
  readonly connection: {
    readonly seed: FunctionReference<"mutation", "internal", { organization: string; accountId: string; accountName: string }, string>;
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
      seed: fakeMutation({
        args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => await ctx.db.insert("connections", args),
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

describe("dependencyUpdates event mapper and worker access", () => {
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
    await t.mutation(makeFunctionReference<"mutation">("workflows:bindResources"), {
      workflow: "dependencyUpdates",
      bindings: [
        { resource: "repository", connection: `github:${ghConn}`, instance: "jive-sh/organization" },
        { resource: "pullRequests", connection: `github:${ghConn}`, instance: "jive-sh/organization" },
        { resource: "packageRegistry", connection: `packageRegistryNpm:${npmConn}`, instance: "jive-sh-organization" },
        { resource: "machines", connection: `computeDigitalOcean:${doConn}`, instance: "jive-compute-test" },
      ],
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

describe("jive-sh/edge and jive-sh/docs declarative Cloudflare deploy grants", () => {
  test("declares jiveEdgeDeployment, edgeRepo, packageIndexRepo, and repositoryGrants evaluated in organization code", async () => {
    expect(validateOrganizationDefinition(organizationDefinition, Option.some(organization))).toEqual([]);
    expect(jiveEdgeDeployment.provider).toBe("backend-host");
    expect(jiveEdgeDeployment.resourceType).toBe("deployment");
    expect(jiveEdgeDeployment.connector.mount).toBe("cloudflare");
    expect(jiveEdgeDeployment.id).toBe("jive-edge");
    expect(edgeRepo.id).toBe("jive-sh/edge");
    expect(packageIndexRepo.id).toBe("jive-sh/package-index");
    expect(organizationDefinition.workflowGrants).toEqual([dependencyUpdatesGrants]);
    expect(organizationDefinition.repositoryGrants).toEqual([edgeDeployGrants, docsDeployGrants]);
    expect(edgeDeployGrants).toMatchObject({
      repositoryId: "1518534141",
      maybeRepository: Option.some("jive-sh/edge"),
      scope: "deploy",
      maybeEnvironment: Option.none(),
      resourceGrants: [
        {
          kind: "resource",
          provider: "backend-host",
          resourceType: "deployment",
          module: "deployments",
          connectorMount: "cloudflare",
          instance: "jive-edge",
          permissions: ["deploy"],
        },
      ],
    });
    expect(docsDeployGrants).toMatchObject({
      repositoryId: "1444982662",
      maybeRepository: Option.some("jive-sh/docs"),
      scope: "deploy",
      maybeEnvironment: Option.none(),
      resourceGrants: [
        {
          kind: "resource",
          provider: "static-site-host",
          resourceType: "site",
          module: "sites",
          connectorMount: "cloudflare",
          instance: "jive-sh/docs",
          permissions: ["administer", "publish"],
        },
        {
          kind: "resource",
          provider: "domain-host",
          resourceType: "zone",
          module: "zones",
          connectorMount: "cloudflare",
          instance: "jive.sh",
          permissions: ["read"],
        },
        {
          kind: "resource",
          provider: "domain-host",
          resourceType: "record",
          module: "records",
          connectorMount: "cloudflare",
          instance: "*",
          permissions: ["read", "write"],
        },
      ],
    });

    const settings = organizationAuthz(organizationDefinition.authzPolicy);
    const noopQueryCtx = {
      runQuery: () => Promise.reject(new Error("unexpected runQuery for static repository deploy grant")),
    };
    const deployJob = (id: string, name: string) => ({
      kind: "job" as const,
      holder: `repository:${id}`,
      job: {
        repository: { id, owner: "jive-sh", name },
        repositoryOwnerId: "214628231",
        workflowRef: `jive-sh/${name}/.github/workflows/pipeline.yml@refs/heads/main`,
        environment: "Production",
        ref: "refs/heads/main",
        eventName: "push" as const,
        jobWorkflowRef: SHARED_PIPELINE_WORKFLOW_REF,
      },
    });

    const edgeCaller = deployJob("1518534141", "edge");
    const docsCaller = deployJob("1444982662", "docs");
    const otherCaller = deployJob("9999999999", "other");

    expect(
      await authorizeConnectorIssue(noopQueryCtx, {
        organization,
        settings,
        caller: edgeCaller,
        connectorMount: "cloudflare",
        grant: { resourceType: "deployment", instance: "jive-edge", permission: "deploy" },
        maybeEnabledResources: Option.none(),
      }),
    ).toEqual({
      status: "allowed",
      matchedBy: "repository:1518534141",
      resolvedGrant: { resourceType: "deployment", instance: "jive-edge", permission: "deploy" },
    });
    expect(
      await authorizeConnectorIssue(noopQueryCtx, {
        organization,
        settings,
        caller: edgeCaller,
        connectorMount: "cloudflare",
        grant: { resourceType: "site", instance: "jive-sh/docs", permission: "publish" },
        maybeEnabledResources: Option.none(),
      }),
    ).toMatchObject({ status: "refused" });

    for (const grant of [
      { resourceType: "site", instance: "jive-sh/docs", permission: "publish" },
      { resourceType: "site", instance: "jive-sh/docs", permission: "administer" },
      { resourceType: "zone", instance: "jive.sh", permission: "read" },
      { resourceType: "record", instance: "jive.sh/rec-1", permission: "read" },
      { resourceType: "record", instance: "jive.sh/rec-1", permission: "write" },
    ]) {
      expect(
        await authorizeConnectorIssue(noopQueryCtx, {
          organization,
          settings,
          caller: docsCaller,
          connectorMount: "cloudflare",
          grant,
          maybeEnabledResources: Option.none(),
        }),
      ).toEqual({
        status: "allowed",
        matchedBy: "repository:1444982662",
        resolvedGrant: grant,
      });
    }
    expect(
      await authorizeConnectorIssue(noopQueryCtx, {
        organization,
        settings,
        caller: docsCaller,
        connectorMount: "cloudflare",
        grant: { resourceType: "deployment", instance: "jive-edge", permission: "deploy" },
        maybeEnabledResources: Option.none(),
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await authorizeConnectorIssue(noopQueryCtx, {
        organization,
        settings,
        caller: otherCaller,
        connectorMount: "cloudflare",
        grant: { resourceType: "deployment", instance: "jive-edge", permission: "deploy" },
        maybeEnabledResources: Option.none(),
      }),
    ).toMatchObject({ status: "refused" });
  });
});

describe("dependencyUpdates declarative GitHub workflow grants", () => {
  const check = (resourceType: string, permission: string, instance: string) => ({
    provider: "git-host",
    resourceType,
    permission,
    instance,
    maybeParentInstance: Option.none(),
    matchMode: "exact-or-wildcard" as const,
    maybeArgKey: Option.some("id"),
  });
  const decide = (workflow: string, connectorMount: string, checks: ReadonlyArray<ReturnType<typeof check>>) =>
    evaluateWorkflowGrantChecks({
      policy: organizationDefinition.authzPolicy,
      workflow,
      connectorMount,
      checks,
      args: { id: checks[0]?.instance },
      maybeEnabledResources: Option.none(),
    });

  test("keeps main's grants: any repository read and updated, any pull request read, updated, commented on and merged", () => {
    expect(dependencyUpdatesGrants).toMatchObject({
      workflow: "dependencyUpdates",
      resourceGrants: [
        {
          kind: "resource",
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          connectorMount: "github",
          instance: "*",
          permissions: ["read", "write-source"],
        },
        {
          kind: "resource",
          provider: "git-host",
          resourceType: "pullRequest",
          module: "pullRequests",
          connectorMount: "github",
          instance: "*",
          permissions: ["comment", "merge", "read", "write-source"],
        },
      ],
    });
    for (const permission of ["read", "write-source"]) {
      expect(decide("dependencyUpdates", "github", [check("repository", permission, "jive-sh/edge")])).toMatchObject({
        status: "allowed",
        matchedBy: "workflow:dependencyUpdates",
      });
    }
    for (const permission of ["read", "write-source", "comment", "merge"]) {
      expect(decide("dependencyUpdates", "github", [check("pullRequest", permission, "jive-sh/edge/12")])).toMatchObject({
        status: "allowed",
        matchedBy: "workflow:dependencyUpdates",
      });
    }
  });

  test("grants nothing wider: no other permission, no other connector and no other workflow", () => {
    expect(decide("dependencyUpdates", "github", [check("repository", "administer", "jive-sh/edge")])).toMatchObject({ status: "refused" });
    expect(decide("dependencyUpdates", "cloudflare", [check("repository", "read", "jive-sh/edge")])).toMatchObject({ status: "refused" });
    for (const workflow of ["computeCheck", "commentAnswering", "skillRefinement", "commandDocMaintenance", "commandDocMaintenanceHourly"]) {
      expect(decide(workflow, "github", [check("repository", "read", "jive-sh/edge")])).toMatchObject({ status: "refused" });
    }
  });
});
