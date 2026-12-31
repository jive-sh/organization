import {
  componentsGeneric,
  internalActionGeneric,
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type FunctionReference,
  type GenericActionCtx,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Array as Arr, Option, Predicate, Record, Schema } from "effect";
import { compute } from "jive-resource-provider-compute";
import { organization } from "./installed";
import type schema from "./schema";

type Model = DataModelFromSchemaDefinition<typeof schema>;
const internalAction: ActionBuilder<Model, "internal"> = internalActionGeneric;

const GITHUB_MOUNT = "github";
const DIGITALOCEAN_MOUNT = "computeDigitalOcean";
const RENOVATE_HOLDER_PREFIX = "system:renovate-sweep";

export const RENOVATE_POOL = "renovate";
export const RENOVATE_IMAGE = "ghcr.io/renovatebot/renovate:45.57.0-full";
/** 45 minutes (< 1-hour GitHub App installation token lifetime) so the droplet self-destructs before the token expires. */
export const RENOVATE_TIMEOUT_SECONDS = 2700;
export const RENOVATE_GIT_AUTHOR = "clanker-jive[bot] <317707563+clanker-jive[bot]@users.noreply.github.com>";
export const DEFAULT_AUTODISCOVER_FILTER = "jive-sh/*";
export const DEFAULT_LOG_LEVEL = "info";
export const WORKER_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export type RenovateWorkerSpec = Infer<typeof compute.resourceTypes.worker.spec>;
type WorkerResource = Infer<typeof compute.resourceTypes.worker.resource>;

export interface RenovateWorkerSpecInput {
  readonly name: string;
  readonly token: string;
  readonly autodiscoverFilter: string;
  readonly logLevel: string;
  readonly dryRun: boolean;
}

const encodeNullableExpiresAt = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));
const encodeNullableJobFields = Schema.encodeSync(
  Schema.Struct({
    environment: Schema.OptionFromNullOr(Schema.String),
    idToken: Schema.OptionFromNullOr(Schema.String),
  }),
);

const sweepArgsValidator = v.object({
  autodiscoverFilter: v.optional(v.string()),
  logLevel: v.optional(v.string()),
  dryRun: v.optional(v.boolean()),
});

const sweepResultValidator = v.union(
  v.object({
    status: v.literal("launched"),
    workerId: v.string(),
    expiresAt: v.union(v.number(), v.null()),
  }),
  v.object({
    status: v.literal("skipped"),
    reason: v.string(),
    workerId: v.optional(v.string()),
  }),
);

export type SweepArgs = Infer<typeof sweepArgsValidator>;
export type SweepResult = Infer<typeof sweepResultValidator>;

type IssueJob = {
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string };
  readonly step: "context" | "build" | "deploy";
} & ReturnType<typeof encodeNullableJobFields>;

type IssueAnswer =
  | ({
      readonly status: "issued";
      readonly variables: Readonly<Record<string, string>>;
    } & ReturnType<typeof encodeNullableExpiresAt>)
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "refused"; readonly reason: string };

type WorkerCreateAnswer =
  | { readonly status: "ready"; readonly resource: WorkerResource }
  | { readonly status: "inProgress"; readonly retryAfterSeconds: number }
  | { readonly status: "personNeeded"; readonly reason: string; readonly url: string }
  | { readonly status: "passkeyApproval"; readonly reason: string; readonly url: string; readonly rpId: string }
  | { readonly status: "refused"; readonly reason: string };

interface ConnectedAccount {
  readonly connection: string;
}

interface ConnectorGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
}

interface ConnectorCaller {
  readonly holder: string;
  readonly organization: string;
}

type WorkerListAnswer =
  { readonly status: "listed"; readonly resources: ReadonlyArray<WorkerResource> } | { readonly status: "refused"; readonly reason: string };

interface AllowComponent {
  readonly connection: {
    readonly allow: FunctionReference<
      "mutation",
      "internal",
      { connection: string; organization: string; holder: string; grants: Array<ConnectorGrant> },
      unknown
    >;
  };
}

interface GitHubComponent extends AllowComponent {
  readonly connection: AllowComponent["connection"] & {
    readonly forOrganization: FunctionReference<"query", "internal", { organization: string }, ReadonlyArray<ConnectedAccount>>;
    readonly issue: FunctionReference<"action", "internal", { connection: string; caller: ConnectorCaller; grant: ConnectorGrant; job: IssueJob }, IssueAnswer>;
  };
}

interface DigitalOceanComponent extends AllowComponent {
  readonly connection: AllowComponent["connection"] & {
    readonly forOrganization: FunctionReference<"query", "internal", { organization: string }, ReadonlyArray<ConnectedAccount>>;
  };
  readonly workers: {
    readonly list: FunctionReference<"action", "internal", { connection: string; caller: ConnectorCaller; parent: { pool: string } }, WorkerListAnswer>;
    readonly create: FunctionReference<"action", "internal", { connection: string; caller: ConnectorCaller; spec: RenovateWorkerSpec }, WorkerCreateAnswer>;
  };
}

const isGitHubComponent = (component: unknown): component is GitHubComponent => Predicate.isNotNullish(component);
const isDigitalOceanComponent = (component: unknown): component is DigitalOceanComponent => Predicate.isNotNullish(component);

const githubComponent = (): Option.Option<GitHubComponent> =>
  Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()[GITHUB_MOUNT]), isGitHubComponent);
const digitalOceanComponent = (): Option.Option<DigitalOceanComponent> =>
  Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()[DIGITALOCEAN_MOUNT]), isDigitalOceanComponent);

const hasForbiddenEnvChar = (value: string): boolean => value.includes("\n") || value.includes("\r") || value.includes("\0");

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const sanitizeReason = (reason: string, secrets: ReadonlyArray<string>): string => {
  let clean = reason;
  for (const secret of secrets) {
    if (secret.length > 0) clean = clean.replaceAll(secret, "[redacted]");
  }
  return clean;
};

/** Deterministic, valid lowercase alphanumeric/hyphen worker name for a Renovate sweep timestamp. */
export const renovateWorkerName = (nowMs: number): string => `sweep-${Math.max(0, Math.floor(nowMs)).toString(36)}`;

/**
 * Pure builder for an ephemeral self-hosted Renovate compute worker spec.
 * Validates worker naming and rejects any newline/CR/NUL in environment values so boot-script env serialization is always safe.
 */
export function buildRenovateWorkerSpec(input: RenovateWorkerSpecInput): RenovateWorkerSpec {
  if (!WORKER_NAME_PATTERN.test(input.name)) {
    throw new Error(`Invalid Renovate worker name "${input.name}": must match ${WORKER_NAME_PATTERN.source}`);
  }
  if (input.token.length === 0) {
    throw new Error("Renovate worker spec requires a non-empty token.");
  }

  const environment: Record<string, string> = {
    RENOVATE_TOKEN: input.token,
    RENOVATE_PLATFORM: "github",
    RENOVATE_AUTODISCOVER: "true",
    RENOVATE_AUTODISCOVER_FILTER: input.autodiscoverFilter,
    RENOVATE_ONBOARDING: "false",
    RENOVATE_REQUIRE_CONFIG: "required",
    RENOVATE_GIT_AUTHOR,
    RENOVATE_BRANCH_CONCURRENT_LIMIT: "10",
    RENOVATE_PR_CONCURRENT_LIMIT: "10",
    RENOVATE_PR_HOURLY_LIMIT: "10",
    RENOVATE_PERSIST_REPO_DATA: "false",
    LOG_LEVEL: input.logLevel,
    ...(input.dryRun ? { RENOVATE_DRY_RUN: "full" } : {}),
  };

  for (const [key, value] of Object.entries(environment)) {
    if (hasForbiddenEnvChar(value)) {
      throw new Error(`Environment variable ${key} contains a newline or NUL character.`);
    }
  }

  return {
    pool: RENOVATE_POOL,
    name: input.name,
    image: RENOVATE_IMAGE,
    command: ["renovate"],
    cpus: 2,
    memoryGib: 4,
    filesystems: [],
    network: { kind: "internet" },
    timeoutSeconds: RENOVATE_TIMEOUT_SECONDS,
    environment,
  };
}

/**
 * Runs one connector call under a fresh single-call ephemeral holder granted only the minimal permission
 * needed for that call, always revoking the grant (`grants: []`) in `finally`.
 */
async function withConnectorGrants<A>(
  ctx: Pick<GenericActionCtx<Model>, "runMutation">,
  input: {
    readonly component: AllowComponent;
    readonly connection: string;
    readonly operation: string;
    readonly grants: ReadonlyArray<ConnectorGrant>;
  },
  run: (caller: ConnectorCaller) => Promise<A>,
): Promise<A> {
  const holder = `${RENOVATE_HOLDER_PREFIX}:${input.operation}:${crypto.randomUUID()}`;
  const allow = (grants: Array<ConnectorGrant>) =>
    ctx.runMutation(input.component.connection.allow, {
      connection: input.connection,
      organization,
      holder,
      grants,
    });
  await allow([...input.grants]);
  try {
    return await run({ holder, organization });
  } finally {
    try {
      await allow([]);
    } catch {
      // The holder embeds a single-use UUID not shared with any other call, so the action outcome stands.
    }
  }
}

/**
 * Scheduled & on-demand self-hosted Renovate sweep:
 * 1. Verifies active GitHub and DigitalOcean connections for the organization.
 * 2. Checks pool `renovate` for any active (`starting` | `running`) sweep worker to prevent overlap.
 * 3. Mints a fresh narrowed 1-hour GitHub App installation token via `github:connection:issue` (never stored on DigitalOcean).
 * 4. Launches an ephemeral 45-minute Renovate worker droplet in pool `renovate` via `computeDigitalOcean:workers:create`.
 *
 * Strictly fail-open: never throws uncaught errors on scheduled cron runs, never exposes `RENOVATE_TOKEN`,
 * and always revokes every ephemeral grant in `finally`.
 */
export const runSweep = internalAction({
  args: sweepArgsValidator.fields,
  returns: sweepResultValidator,
  handler: async (ctx, args) => {
    const maybeGithub = githubComponent();
    const maybeDigitalOcean = digitalOceanComponent();
    if (Option.isNone(maybeGithub) || Option.isNone(maybeDigitalOcean)) {
      return { status: "skipped" as const, reason: "GitHub or DigitalOcean connector component is not mounted." };
    }
    const github = maybeGithub.value;
    const computeDigitalOcean = maybeDigitalOcean.value;
    const secrets: Array<string> = [];

    try {
      // Step 1: Verify active GitHub and DigitalOcean connections.
      const githubAccounts = await ctx.runQuery(github.connection.forOrganization, { organization });
      if (githubAccounts.length === 0) {
        return { status: "skipped" as const, reason: "No active GitHub connection for this organization." };
      }
      const doAccounts = await ctx.runQuery(computeDigitalOcean.connection.forOrganization, { organization });
      const maybeDoConnection = Option.map(Arr.head(doAccounts), ({ connection }) => connection);
      if (Option.isNone(maybeDoConnection)) {
        return { status: "skipped" as const, reason: "No active DigitalOcean connection for this organization." };
      }
      const doConnection = maybeDoConnection.value;

      // Step 2: Check for overlap in pool `renovate`.
      // jive-abstract-connector's `list` handler requires EVERY_INSTANCE ("*") with `administer`;
      // this grant is scoped strictly to the read-only list call and revoked immediately in `finally`.
      const listed = await withConnectorGrants(
        ctx,
        {
          component: computeDigitalOcean,
          connection: doConnection,
          operation: "list",
          grants: [{ resourceType: "worker", instance: "*", permission: "administer" }],
        },
        (caller) =>
          ctx.runAction(computeDigitalOcean.workers.list, {
            connection: doConnection,
            caller,
            parent: { pool: RENOVATE_POOL },
          }),
      );
      if (listed.status === "refused") {
        return { status: "skipped" as const, reason: `DigitalOcean worker list refused: ${listed.reason}` };
      }
      const maybeActive = Arr.findFirst(listed.resources, (worker) => worker.state === "starting" || worker.state === "running");
      if (Option.isSome(maybeActive)) {
        return {
          status: "skipped" as const,
          reason: "A Renovate sweep worker is already active",
          workerId: maybeActive.value.id,
        };
      }

      // Step 3: Mint a fresh narrowed 1-hour GitHub App installation token via `github:connection:issue`.
      // Checks every connected GitHub account so an org migrating from personal OAuth to a GitHub App succeeds seamlessly.
      let maybeMinted = Option.none<{ readonly token: string; readonly maybeExpiresAt: Option.Option<number> }>();
      let lastIssueSkipReason = "No GitHub connection could issue a narrowed installation token.";
      const issueGrant: ConnectorGrant = { resourceType: "organization", instance: organization, permission: "administer" };
      const issueJob: IssueJob = {
        repository: { id: organization, owner: organization, name: "organization" },
        ...encodeNullableJobFields({ environment: Option.none(), idToken: Option.none() }),
        step: "deploy",
      };
      for (const { connection: githubConnection } of githubAccounts) {
        const issued = await withConnectorGrants(
          ctx,
          {
            component: github,
            connection: githubConnection,
            operation: "github-issue",
            grants: [issueGrant],
          },
          (caller) =>
            ctx.runAction(github.connection.issue, {
              connection: githubConnection,
              caller,
              grant: issueGrant,
              job: issueJob,
            }),
        );
        if (issued.status === "issued") {
          const maybeToken = Option.filter(Record.get(issued.variables, "GITHUB_TOKEN"), (value) => value.length > 0);
          if (Option.isSome(maybeToken)) {
            secrets.push(maybeToken.value);
            maybeMinted = Option.some({ token: maybeToken.value, maybeExpiresAt: Option.fromNullOr(issued.expiresAt) });
            break;
          }
          lastIssueSkipReason = "GitHub credential issuance did not return GITHUB_TOKEN.";
          continue;
        }
        lastIssueSkipReason = issued.reason;
      }

      if (Option.isNone(maybeMinted)) {
        return { status: "skipped" as const, reason: sanitizeReason(lastIssueSkipReason, secrets) };
      }

      const { token, maybeExpiresAt } = maybeMinted.value;
      const spec = buildRenovateWorkerSpec({
        name: renovateWorkerName(Date.now()),
        token,
        autodiscoverFilter: Option.getOrElse(Option.fromUndefinedOr(args.autodiscoverFilter), () => DEFAULT_AUTODISCOVER_FILTER),
        logLevel: Option.getOrElse(Option.fromUndefinedOr(args.logLevel), () => DEFAULT_LOG_LEVEL),
        dryRun: Option.contains(Option.fromUndefinedOr(args.dryRun), true),
      });

      // Step 4: Launch the ephemeral Renovate worker scoped strictly to pool `renovate` (`run` permission).
      const created = await withConnectorGrants(
        ctx,
        {
          component: computeDigitalOcean,
          connection: doConnection,
          operation: "create",
          grants: [{ resourceType: "worker", instance: RENOVATE_POOL, permission: "run" }],
        },
        (caller) =>
          ctx.runAction(computeDigitalOcean.workers.create, {
            connection: doConnection,
            caller,
            spec,
          }),
      );

      if (created.status === "ready") {
        return {
          status: "launched" as const,
          workerId: created.resource.id,
          ...encodeNullableExpiresAt({ expiresAt: maybeExpiresAt }),
        };
      }
      if (created.status === "inProgress") {
        return {
          status: "skipped" as const,
          reason: `DigitalOcean worker creation is in progress (retry after ${created.retryAfterSeconds}s).`,
        };
      }
      return {
        status: "skipped" as const,
        reason: sanitizeReason(`DigitalOcean worker creation ${created.status}: ${created.reason}`, secrets),
      };
    } catch (error) {
      return {
        status: "skipped" as const,
        reason: sanitizeReason(`Renovate sweep failed open: ${reasonOf(error)}`, secrets),
      };
    }
  },
});
