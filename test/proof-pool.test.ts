import { expect, test } from "bun:test";
import { Option } from "effect";
import manifest from "../package.json";
import { maybePoolConnectionOf } from "../dist/convex/proofPool";

/** Which connection the compute proof may use: the manifest's one worker pool for it, or none. */

const wanted = { workflow: "computeMountCheck", pool: "jive-compute-test" };
const machines = { workflow: wanted.workflow, resource: "machines", provider: "compute", type: "worker", name: "test-pool" };
const pool = { name: "test-pool", provider: "compute", type: "worker", instance: wanted.pool, connection: "computeDigitalOcean:account" };

test("is the connection of the pool that the manifest gives the proof's machines", () => {
  expect(maybePoolConnectionOf({ resources: [machines], namedResources: [pool] }, wanted)).toEqual(Option.some(pool.connection));
  const others = { resources: [{ ...machines, workflow: "computeCheck" }, machines], namedResources: [{ ...pool, name: "other", connection: "other" }, pool] };
  expect(maybePoolConnectionOf(others, wanted)).toEqual(Option.some(pool.connection));
});

test("is set in this organization's manifest", () => {
  expect(maybePoolConnectionOf(manifest.jive.organization, wanted)).toEqual(Option.some(expect.stringMatching(/^computeDigitalOcean:./)));
});

test.each([
  ["declares no machines for it", [], [pool]],
  ["declares two", [machines, machines], [pool]],
  ["declares another workflow's", [{ ...machines, workflow: "computeCheck" }], [pool]],
  ["declares another resource", [{ ...machines, resource: "inputs" }], [pool]],
  ["declares another provider's", [{ ...machines, provider: "other" }], [pool]],
  ["declares a filesystem", [{ ...machines, type: "filesystem" }], [pool]],
  ["names no such pool", [machines], []],
  ["names two", [machines], [pool, { ...pool, connection: "computeDigitalOcean:other" }]],
  ["names another one", [machines], [{ ...pool, name: "other" }]],
  ["names one of another provider", [machines], [{ ...pool, provider: "other" }]],
  ["names a filesystem", [machines], [{ ...pool, type: "filesystem" }]],
  ["names one outside the proof's scope", [machines], [{ ...pool, instance: "other" }]],
])("is none when the manifest %s", (_name, resources, namedResources) => {
  expect(maybePoolConnectionOf({ resources, namedResources }, wanted)).toEqual(Option.none());
});
