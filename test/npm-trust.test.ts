import { beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { Array, Option } from "effect";
import { deriveOrgSessionToken } from "jive-abstract-organization/app/index.js";
import { adminSession, session, sessionModules, syncEvent } from "./sessions";
import * as npmTrust from "../dist/convex/npmTrust";
import audited from "../dist/convex/npmTrustTargets.json";
import { organization } from "../dist/convex/organization";
import { npmTrustTarget } from "../dist/convex/npmTrustSchema";
import schema from "../dist/convex/schema";

/** Which packages npm may trust this organization's pipelines for: who sees them, and what a repository's own binding takes away. */

const MOUNT = "packageRegistryNpm";
interface Listed {
  readonly packageName: string;
  readonly repository: string;
  readonly workflowFile: string;
  readonly environment: string;
  readonly verified: boolean;
}
const list = makeFunctionReference<"query", { sessionToken: string }, Readonly<Record<string, ReadonlyArray<Listed>>>>("npmTrust:list");

const eligible = makeFunctionReference<"query", { connection: string }, ReadonlyArray<Target & { readonly verified: boolean }>>("npmTrust:eligible");

interface Target {
  readonly packageName: string;
  readonly repositoryId: string;
  readonly repository: { readonly owner: string; readonly name: string };
  readonly environment: string;
}
const sync = makeFunctionReference<"mutation", { privateTargets: ReadonlyArray<Target> }, { packages: number; added: number }>("npmTrust:syncApprovedGrants");
const asked = Array.empty<{ readonly connection: string; readonly targets: ReadonlyArray<Target> }>();
const granted = Array.empty<{ readonly connection: string; readonly targets: ReadonlyArray<Target> }>();
beforeEach(() => {
  asked.length = 0;
  granted.length = 0;
});

const targetOf = (name: string): Target => ({
  packageName: `@jive-sh/${name}`,
  repositoryId: `9${name.length}`,
  repository: { owner: "jive-sh", name },
  environment: "latest",
});
const auditedNamed = (name: string): Target => Option.getOrThrow(Array.findFirst(audited, ({ packageName }) => packageName === name));
const first = auditedNamed("@jive-sh/jive");
const second = auditedNamed("@jive-sh/server-client");

function fixture(connections: ReadonlyArray<string> = ["one"]) {
  const t = convexTest(schema, {
    ...sessionModules,
    "./app/_generated/api.ts": async () => ({}),
    "./app/npmTrust.ts": async () => npmTrust,
  });
  t.registerComponent(MOUNT, defineSchema({}), {
    "./npm/_generated/api.ts": async () => ({}),
    "./npm/connection.ts": async () => ({
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_, args) => (args.organization === organization ? connections.map((connection) => ({ connection })) : []),
      }),
    }),
    "./npm/trustData.ts": async () => ({
      targets: queryGeneric({
        args: { organization: v.literal(organization), connection: v.string(), targets: v.array(npmTrustTarget) },
        handler: (_, { connection, targets }) => {
          asked.push({ connection, targets });
          return targets.map((target) => ({ ...target, verified: target.packageName === first.packageName }));
        },
      }),
      ensureAuditedGrants: mutationGeneric({
        args: { organization: v.literal(organization), connection: v.string(), targets: v.array(npmTrustTarget) },
        handler: (_, { connection, targets }) => {
          granted.push({ connection, targets });
          return targets.length;
        },
      }),
    }),
  });
  /** The repository as the pipelines and owners left it: its name now, and the npm account it uses. */
  const observe = (repository: { readonly id: string; readonly name: string }, ...connection: ReadonlyArray<string>) =>
    t.run(async (ctx) => {
      await ctx.db.insert("automationRepositories", repository);
      for (const one of connection) await ctx.db.insert("repositoryConnectorAccounts", { mount: MOUNT, repositoryId: repository.id, connection: one });
    });
  const names = async (connection: string): Promise<ReadonlyArray<string>> => (await t.query(eligible, { connection })).map(({ packageName }) => packageName);
  return { t, observe, names };
}
const nameOf = ({ repository }: Target) => `${repository.owner}/${repository.name}`;
const ALL = audited.map(({ packageName }) => packageName);
const without = (...left: ReadonlyArray<Target>) => ALL.filter((name) => !left.some(({ packageName }) => packageName === name));

describe("the packages", () => {
  test("are listed for an owner by name, each account's own, and for nobody else", async () => {
    const { t } = fixture(["one"]);
    const owner = await adminSession(t, { account: "account-1" });
    const listed = await t.query(list, owner);
    expect(Object.keys(listed)).toEqual([`${MOUNT}:one`]);
    const rows = Object.values(listed).flat();
    expect(rows.map(({ packageName }) => packageName)).toEqual([...ALL].sort((a, b) => a.localeCompare(b)));
    expect(rows.filter(({ verified }) => verified)).toEqual([
      {
        packageName: first.packageName,
        repository: nameOf(first),
        workflowFile: "pipeline.yml",
        environment: first.environment,
        verified: true,
      },
    ]);
    const member = await session(t, { account: "member" });
    const otherOrg = {
      sessionToken: await deriveOrgSessionToken("account-1", "acme"),
    };
    for (const anyone of [member, otherOrg, { sessionToken: "jive_org_unknown" }]) expect(await t.query(list, anyone)).toEqual({});
    await syncEvent(t, {
      kind: "revokeAccount",
      accountId: "account-1",
      revokedAt: Date.now(),
    });
    expect(await t.query(list, owner)).toEqual({});

    await expect(t.query(makeFunctionReference<"query">("npmTrust:list"), {})).rejects.toThrow(/sessionToken/);
  });

  test("can be trusted for a connection of the organization only", async () => {
    const { names } = fixture(["one"]);
    expect(await names("one")).toEqual(ALL);
    asked.length = 0;
    expect(await names("two")).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("go to the account their repository uses, and to the only account while it uses none", async () => {
    const one = fixture(["one"]);
    await one.observe({ id: first.repositoryId, name: nameOf(first).toUpperCase() });
    await one.observe({ id: second.repositoryId, name: nameOf(second) }, "one");
    expect(await one.names("one")).toEqual(ALL);

    const two = fixture(["one", "two"]);
    await two.observe({ id: first.repositoryId, name: nameOf(first) }, "two");
    await two.observe({ id: second.repositoryId, name: nameOf(second) });
    expect(await two.names("one")).toEqual([]);
    expect(await two.names("two")).toEqual([
      ...new Set(audited.filter(({ repositoryId }) => repositoryId === first.repositoryId).map(({ packageName }) => packageName)),
    ]);
  });

  test("of a repository that was renamed, or uses another account, are left out", async () => {
    const of = (target: Target) => audited.filter(({ repositoryId }) => repositoryId === target.repositoryId);
    const { observe, names } = fixture(["one"]);
    await observe({ id: first.repositoryId, name: "jive-sh/renamed" }, "one");
    await observe({ id: second.repositoryId, name: nameOf(second) }, "gone");
    expect(await names("one")).toEqual(without(...of(first), ...of(second)));
  });
});

describe("a deploy's enrolment", () => {
  const hidden = { ...targetOf("private-one"), repositoryId: "777" };

  test("grants the audited packages and the private ones it names, and keeps those once", async () => {
    const { t, names } = fixture();
    const all = [...audited, hidden];
    expect(await t.mutation(sync, { privateTargets: [hidden] })).toEqual({ packages: all.length, added: all.length });
    expect(granted).toEqual([{ connection: "one", targets: all }]);
    await t.mutation(sync, { privateTargets: [hidden] });
    expect(await t.run((ctx) => ctx.db.query("npmTrustPrivateTargets").withIndex("by_creation_time").take(256))).toMatchObject([hidden]);
    expect(await names("one")).toEqual([...ALL, hidden.packageName]);
  });

  test.each([
    { name: "another owner's", privateTargets: [{ ...targetOf("x"), repository: { owner: "acme", name: "x" } }] },
    { name: "another environment's", privateTargets: [{ ...targetOf("x"), environment: "next" }] },
    { name: "more than fifty", privateTargets: Array.makeBy(51, (index) => targetOf(`x${index}`)) },
  ])("refuses $name private packages", async ({ privateTargets }) => {
    const { t } = fixture();
    await expect(t.mutation(sync, { privateTargets })).rejects.toThrow("outside the migration");
    expect(granted).toEqual([]);
  });

  test.each([{ connections: Array.empty<string>() }, { connections: ["one", "two"] }])("needs exactly one account ($connections)", async ({ connections }) => {
    const { t } = fixture(connections);
    await expect(t.mutation(sync, { privateTargets: [] })).rejects.toThrow("one connected npm account");
    expect(granted).toEqual([]);
  });

  test.each([
    { name: "was renamed", repository: "jive-sh/renamed", connection: "one" },
    { name: "uses another account", repository: nameOf(first), connection: "gone" },
  ])("refuses a repository that $name", async ({ repository, connection }) => {
    const { t, observe } = fixture();
    await observe({ id: first.repositoryId, name: repository }, connection);
    await expect(t.mutation(sync, { privateTargets: [] })).rejects.toThrow("binding changed");
    expect(granted).toEqual([]);
  });

  test("grants a repository that uses this account, or none yet", async () => {
    const { t, observe } = fixture();
    await observe({ id: first.repositoryId, name: nameOf(first) }, "one");
    await observe({ id: second.repositoryId, name: nameOf(second).toUpperCase() });
    expect(await t.mutation(sync, { privateTargets: [] })).toMatchObject({ packages: audited.length });
  });

  test.each([
    { name: "id", changed: { ...hidden, repositoryId: "778" } },
    { name: "repository", changed: { ...hidden, repository: { ...hidden.repository, name: "other" } } },
  ])("refuses a private package whose $name changed since", async ({ changed }) => {
    const { t } = fixture();
    await t.mutation(sync, { privateTargets: [hidden] });
    await expect(t.mutation(sync, { privateTargets: [changed] })).rejects.toThrow("private npm trust target's binding changed");
    expect(await t.run((ctx) => ctx.db.query("npmTrustPrivateTargets").withIndex("by_creation_time").take(256))).toMatchObject([hidden]);
  });
});
