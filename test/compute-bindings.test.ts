import { expect, test } from "bun:test";
import { Option, Record, Schema } from "effect";
import { connectors } from "../dist/convex/installed";

/**
 * The bindings the deploy sends `workflows:bindResources` for this manifest, as jive-abstract-organization resolves them
 * from the connectors src/index.ts installs. It runs in a process of its own, from the package's own source, so its types
 * and Effect aren't this test's.
 */
const ROOT = new URL("..", import.meta.url).pathname;
const SentBindings = Schema.Array(Schema.Record(Schema.String, Schema.String));
const RESOLVE = `
const root = process.env.PACKAGE_ROOT;
const { Effect, Result, Schema } = await import("effect");
const { decodeOrganizationManifest } = await import(root + "/src/deploy/manifest.ts");
const { BoundResource, resolveBindings } = await import(root + "/src/deploy/named-resources.ts");
const manifest = await Effect.runPromise(decodeOrganizationManifest(process.env.MANIFEST));
const resolved = resolveBindings(manifest.jive.organization, JSON.parse(process.env.INSTALLED));
if (Result.isFailure(resolved)) throw new Error(resolved.failure);
console.log(JSON.stringify(resolved.success.map((one) => Schema.encodeSync(BoundResource)(one))));
`;

test("the manifest binds the machines of the four compute checks to the test pool, and nothing else", async () => {
  const run = Bun.spawn(["bun", "-e", RESOLVE], {
    cwd: ROOT,
    env: {
      ...Record.getSomes(Record.map(process.env, Option.fromUndefinedOr)),
      PACKAGE_ROOT: ROOT + "node_modules/jive-abstract-organization",
      MANIFEST: await Bun.file(ROOT + "package.json").text(),
      INSTALLED: JSON.stringify(connectors.map(({ mount, identity }) => ({ mount, system: identity.system }))),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  // Its error output shows only when it fails.
  expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(SentBindings))(stdout.trim())).toEqual(
    ["computeCheck", "computeAlwaysCheck", "computeMountCheck", "computeMirrorCheck"].map((workflow) => ({
      workflow,
      resource: "machines",
      provider: "compute",
      type: "worker",
      connection: "computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3",
      instance: "jive-compute-test",
    })),
  );
});
