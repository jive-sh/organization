import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { convexTest } from "convex-test";
import {
  componentsGeneric,
  defineSchema,
  defineTable,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type FunctionReference,
  type GenericSchema,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";
import { Array, Option, Predicate, Schema } from "effect";
import { WORKER_ISSUER } from "jive-abstract-organization/app/index.js";
import { npmIdentity } from "jive-connector-npm";
import * as connectors from "../src/convex/connectors";
import * as keys from "../src/convex/keys";
import * as npmTrust from "../src/convex/npmTrust";
import { organization } from "../src/convex/organization";
import schema from "../src/convex/schema";
import * as teams from "../src/convex/teams";
import { at, NOTHING, recordOf } from "./answers";

const makeConnectionKey = (version = 1): string => `${version}:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;

const fromBase64 = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

const verifyP256Signature = async (publicKeySpki: string, data: ArrayBuffer, signature: ArrayBuffer): Promise<boolean> => {
  const key = await crypto.subtle.importKey("spki", fromBase64(publicKeySpki), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, data);
};

const npmComponentSchema = defineSchema({
  connections: defineTable({
    organization: v.string(),
    accountId: v.string(),
    accountName: v.string(),
  }).index("by_organization", ["organization"]),
});
const npmQuery: QueryBuilder<DataModelFromSchemaDefinition<typeof npmComponentSchema>, "public"> = queryGeneric;
const componentTarget = v.record(v.string(), v.any());
type AnySchema = SchemaDefinition<GenericSchema, boolean>;
const isSchema = (value: unknown): value is AnySchema => Predicate.hasProperty(value, "tables");

/** The functions of the npm component these tests call: its own connect, and the seed of the one below. */
interface NpmComponent {
  connection: {
    connect: FunctionReference<"action", "internal", Record<string, unknown>, { readonly connection: string }>;
    seed: FunctionReference<"mutation", "internal", { organization: string; accountId: string; accountName: string }, string>;
  };
}
const isNpmComponent = (component: unknown): component is NpmComponent => Predicate.isNotNullish(component);
const npmComponent = Option.getOrThrow(Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()["packageRegistryNpm"]), isNpmComponent));

function emptyConnectorModules() {
  return {
    "./component/_generated/api.ts": async () => ({}),
    "./component/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: async () => [] }),
      offers: queryGeneric({ args: {}, handler: async () => [] }),
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: async () => [] }),
    }),
  };
}

function npmComponentModules() {
  return {
    "./component/_generated/api.ts": async () => ({}),
    "./component/schema.ts": async () => ({ default: npmComponentSchema }),
    "./component/connection.ts": async () => ({
      types: queryGeneric({
        args: {},
        handler: async () => [{ provider: "package-registry", type: "package", permissions: ["publish"] }],
      }),
      offers: queryGeneric({ args: {}, handler: async () => [] }),
      forOrganization: npmQuery({
        args: { organization: v.string() },
        handler: async (ctx, { organization: org }) => {
          const rows = await ctx.db
            .query("connections")
            .withIndex("by_organization", (q) => q.eq("organization", org))
            .collect();
          return rows.map((row) => ({
            connection: row._id,
            account: { id: row.accountId, name: row.accountName },
            expiresAt: NOTHING,
          }));
        },
      }),
      seed: mutationGeneric({
        args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => await ctx.db.insert("connections", args),
      }),
    }),
    "./component/trustData.ts": async () => ({
      targets: queryGeneric({
        args: { organization: v.string(), connection: v.string(), targets: v.array(componentTarget) },
        handler: async (_ctx, { targets }) => targets.slice(0, 1).map((target) => ({ ...target, verified: true })),
      }),
      ensureAuditedGrants: mutationGeneric({
        args: { organization: v.string(), connection: v.string(), targets: v.any() },
        handler: async () => 0,
      }),
    }),
  };
}

/** jive-connector-npm's own component, as its package ships it. */
async function realNpmComponent() {
  const folder = resolve(dirname(Bun.resolveSync("jive-connector-npm/convex.config.js", import.meta.dir)));
  const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".js"));
  const schema = at(await import(resolve(folder, "schema.js")), "default");
  if (!isSchema(schema)) throw new Error("jive-connector-npm ships no schema");
  return {
    schema,
    modules: Object.fromEntries(files.map((name) => [`./component/${name}`, (): Promise<unknown> => import(resolve(folder, name))])),
  };
}

function makeFixture(
  npm: { readonly schema: AnySchema; readonly modules: Record<string, () => Promise<unknown>> } = {
    schema: npmComponentSchema,
    modules: npmComponentModules(),
  },
) {
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/keys.ts": async () => keys,
    "./app/connectors.ts": async () => connectors,
    "./app/npmTrust.ts": async () => npmTrust,
    "./app/teams.ts": async () => teams,
  });
  t.registerComponent("packageRegistryNpm", npm.schema, npm.modules);
  for (const mount of ["github", "backendHostConvex", "taskBoardJira", "cloudflare", "computeDigitalOcean", "maple"]) {
    t.registerComponent(mount, defineSchema({}), emptyConnectorModules());
  }
  return t;
}

/**
 * npm, as this process serves it: a package the account may write to, whose trusted publishers wait behind npm's
 * security-key page. The page accepts only a signature by the key registered on the account, as WebAuthn checks one.
 */
const NPM_SITE = npmIdentity.passkeySites[0];
const Passkey = Schema.Struct({ credentialId: Schema.String, publicKeySpki: Schema.String });
const npm = { maybeRegistered: Option.none<typeof Passkey.Type>(), approved: false, writes: Array.empty<string>() };
let npmServer: ReturnType<typeof Bun.serve>;
const fromUrl = (value: string) => new Uint8Array(Buffer.from(value, "base64url"));
const sha256 = async (bytes: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
/** ECDSA's DER signature as WebCrypto takes it: r and s, 32 bytes each. */
const rawSignature = (der: Uint8Array) => {
  const integerAt = (offset: number) => {
    const next = offset + 2 + new DataView(der.buffer, der.byteOffset).getUint8(offset + 1);
    return { bytes: der.slice(offset + 2, next), next };
  };
  const r = integerAt(2);
  const s = integerAt(r.next);
  const padded = (bytes: Uint8Array) => {
    const out = new Uint8Array(32);
    const trimmed = bytes.slice(Math.max(0, bytes.length - 32));
    out.set(trimmed, 32 - trimmed.length);
    return out;
  };
  return new Uint8Array([...padded(r.bytes), ...padded(s.bytes)]);
};
const Login = Schema.Struct({
  webAuthnAssertion: Schema.Struct({
    id: Schema.String,
    response: Schema.Struct({ authenticatorData: Schema.String, clientDataJSON: Schema.String, signature: Schema.String }),
  }),
});
const accepts = async (assertion: (typeof Login.Type)["webAuthnAssertion"]) => {
  const maybeKey = Option.filter(npm.maybeRegistered, ({ credentialId }) => credentialId === assertion.id);
  if (Option.isNone(maybeKey)) return false;
  const authenticatorData = fromUrl(assertion.response.authenticatorData);
  const site = await sha256(new TextEncoder().encode(NPM_SITE));
  if (!Buffer.from(authenticatorData.slice(0, site.length)).equals(site)) return false;
  return await verifyP256Signature(
    maybeKey.value.publicKeySpki,
    new Uint8Array([...authenticatorData, ...(await sha256(fromUrl(assertion.response.clientDataJSON)))]).buffer,
    rawSignature(fromUrl(assertion.response.signature)).buffer,
  );
};
const originalFetch = globalThis.fetch;
/** Routes `https://www.npmjs.com` requests to the loopback npm fixture while `run` executes. */
const withNpmSite = async <A>(targetOrigin: string, run: () => Promise<A>): Promise<A> => {
  globalThis.fetch = Object.assign(
    async (...[input, ...init]: Parameters<typeof fetch>) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin === `https://${NPM_SITE}`) {
        const target = new URL(`${url.pathname}${url.search}`, targetOrigin);
        return await originalFetch(input instanceof Request ? new Request(target, input) : target, ...init);
      }
      return await originalFetch(input, ...init);
    },
    { preconnect: originalFetch.preconnect },
  );
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
};
beforeAll(() => {
  npmServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname, origin } = new URL(request.url);
      if (request.method !== "GET") npm.writes.push(`${request.method} ${pathname}`);
      if (pathname === "/-/whoami") return Response.json({ username: "jive-bot" });
      if (pathname === "/-/user/jive-bot/package") return Response.json({ "@jive-sh/jive": "write" });
      if (pathname === "/-/package/@jive-sh%2fjive/trust")
        return Response.json({ authUrl: `https://${NPM_SITE}/auth/cli/1`, doneUrl: `${origin}/-/v1/done?authId=1` }, { status: 401 });
      if (pathname === "/auth/cli/1") {
        const allowCredentials = Option.toArray(npm.maybeRegistered).map(({ credentialId }) => ({ type: "public-key", id: credentialId }));
        return new Response(
          `<script>window.__context__ = ${JSON.stringify({
            headerName: "x-spiferack",
            hash: "manifest",
            context: {
              publicKeyCredentialRequestOptions: { challenge: Buffer.alloc(16, 5).toString("base64url"), rpId: NPM_SITE, allowCredentials },
              csrftoken: "csrf",
              action: "/login/security-key/1",
              isNewPublishAuthEscalation: true,
            },
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (pathname === "/login/security-key/1") {
        npm.approved = await accepts(Schema.decodeUnknownSync(Login)(await request.json()).webAuthnAssertion);
        return npm.approved ? Response.json({ ok: true }) : new Response("", { status: 401 });
      }
      if (pathname === "/-/v1/done") return npm.approved ? Response.json({ token: "one-time-result" }) : new Response("", { status: 202 });
      return new Response("", { status: 404 });
    },
  });
});
afterAll(() => npmServer.stop(true));

const maybeOriginalConnectionKey = Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
beforeEach(() => {
  process.env["CONNECTION_KEY"] = makeConnectionKey();
});
afterEach(() => {
  if (Option.isSome(maybeOriginalConnectionKey)) process.env["CONNECTION_KEY"] = maybeOriginalConnectionKey.value;
  else delete process.env["CONNECTION_KEY"];
});

const Groups = Schema.Struct({
  categories: Schema.Array(
    Schema.Struct({
      connectors: Schema.Array(Schema.Struct({ mount: Schema.String, connections: Schema.Array(Schema.Unknown) })),
    }),
  ),
});

test("an owner completes npm's setup step once npm accepts the organization's passkey, through npm's own connector", async () => {
  process.env["NPM_REGISTRY_URL"] = npmServer.url.origin;
  try {
    const t = makeFixture(await realNpmComponent());
    const owner = t.withIdentity({ issuer: WORKER_ISSUER, subject: "owner-1", organization, role: "owner" });
    const member = t.withIdentity({ issuer: WORKER_ISSUER, subject: "member-1", organization, role: "member" });
    await owner.mutation(makeFunctionReference<"mutation">("teams:setMemberTeams"), { account: "member-1", teams: ["engineering"] });
    const account = async () => {
      const { categories } = Schema.decodeUnknownSync(Groups)(await member.query(makeFunctionReference<"query">("connectors:groups"), {}));
      const { connections } = Option.getOrThrow(
        Array.findFirst(
          categories.flatMap(({ connectors }) => connectors),
          ({ mount }) => mount === "packageRegistryNpm",
        ),
      );
      return Option.getOrThrow(Array.head(connections));
    };

    const firstInit = recordOf(await t.action(makeFunctionReference<"action">("keys:initialize"), {}));
    expect(firstInit["created"]).toEqual({ passkeyKey: true, sshKey: true });
    expect(await t.action(makeFunctionReference<"action">("keys:initialize"), {})).toEqual({ ...firstInit, created: { passkeyKey: false, sshKey: false } });
    expect(await t.action(makeFunctionReference<"action">("connectors:configurePasskeySigners"), {})).toEqual({
      configured: ["packageRegistryNpm"],
      skipped: [],
    });

    const connected = await t.action(npmComponent.connection.connect, {
      organization,
      reach: ["*"],
      requested: [{ provider: "package-registry", resourceType: "package" }],
      // The text jive-connector-npm 0.4.0 stored, which this deployment holds.
      blob: JSON.stringify({ token: "npm-session-token", endable: false, sessionExpiresAt: Date.now() + 3_600_000 }),
    });
    const connectionId = `packageRegistryNpm:${connected.connection}`;
    const complete = (person: typeof owner) =>
      withNpmSite(npmServer.url.origin, () =>
        person.action(makeFunctionReference<"action">("connectors:completeSetupStep"), { connectionId, step: "passkey" }),
      );
    const incomplete = { _tag: "SetupIncomplete", missing: ["passkey"] };
    const listed = await account();
    expect(listed).toMatchObject({
      connectionId,
      accountName: "jive-bot",
      status: incomplete,
      setup: [{ step: "passkey", rpId: NPM_SITE, url: "https://www.npmjs.com/settings/jive-bot/tfa", signerConfigured: true }],
      passkeySetup: { rpId: NPM_SITE, signerConfigured: true, verified: false, verifiedAt: NOTHING },
    });
    expect(await complete(owner)).toEqual({ status: "refused", reason: `This organization has no passkey for ${NPM_SITE} yet.` });

    const passkey: unknown = await owner.action(makeFunctionReference<"action">("keys:createPasskey"), { rpId: NPM_SITE });
    // The person said so, but npm doesn't know the key: nothing is completed.
    expect(await complete(owner)).toMatchObject({ status: "refused" });
    expect(at(await account(), "status")).toEqual(incomplete);

    npm.maybeRegistered = Option.some(Schema.decodeUnknownSync(Passkey)(passkey));
    expect(await complete(member)).toMatchObject({ status: "refused" });
    expect(at(await account(), "status")).toEqual(incomplete);
    expect(await complete(owner)).toEqual({ status: "completed" });
    const done = await account();
    expect(at(done, "status")).toEqual({ _tag: "Connected" });
    expect(at(done, "passkeySetup")).toMatchObject({ verified: true, verifiedAt: at(done, "setup", 0, "completedAt") });
    // The only thing sent to npm that isn't a read is its own page's form.
    expect(new Set(npm.writes)).toEqual(new Set(["POST /login/security-key/1"]));
    expect(JSON.stringify([listed, done])).not.toContain("npm-session-token");
  } finally {
    delete process.env["NPM_REGISTRY_URL"];
  }
});

test("npmTrust exposes only read-only status and deploy grant sync, with manual approval-session polling retired", async () => {
  expect(Object.keys(npmTrust).sort()).toEqual(["eligible", "list", "syncApprovedGrants"]);

  const t = makeFixture();
  const owner = t.withIdentity({ issuer: WORKER_ISSUER, subject: "owner-1", organization, role: "owner" });
  const member = t.withIdentity({ issuer: WORKER_ISSUER, subject: "member-1", organization, role: "member" });
  const npmId = await t.mutation(npmComponent.connection.seed, {
    organization,
    accountId: "npm-acct-1",
    accountName: "jive-bot",
  });

  expect(await t.query(makeFunctionReference<"query">("npmTrust:list"), {})).toEqual({});
  expect(await member.query(makeFunctionReference<"query">("npmTrust:list"), {})).toEqual({});
  const listed = recordOf(await owner.query(makeFunctionReference<"query">("npmTrust:list"), {}));
  expect(Object.keys(listed)).toEqual([`packageRegistryNpm:${npmId}`]);
  expect(at(listed, `packageRegistryNpm:${npmId}`)).toEqual([
    {
      packageName: "@jive-sh/jive",
      repository: "jive-sh/jive",
      workflowFile: "pipeline.yml",
      environment: "latest",
      verified: true,
    },
  ]);
});
