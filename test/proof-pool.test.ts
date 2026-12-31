import { expect, test } from "bun:test";
import { Option } from "effect";
import manifest from "../package.json";
import { maybePoolConnectionOf } from "../dist/convex/proofPool";

/** Which connection the compute proof may use: the manifest's one worker pool for it, or none. */

const wanted = { workflow: "computeMountCheck", pool: "jive-compute-test" };
const machines = { workflow: wanted.workflow, resource: "machines", name: "test-pool" };
const pool = { name: "test-pool", provider: "compute", resourceType: "worker", id: wanted.pool, connector: "digitalocean.account" };
const installed = [
  { mount: "gitHostGithub", identity: { system: "github" } },
  { mount: "computeDigitalOcean", identity: { system: "digitalocean" } },
];

test("is the connection of the pool that the manifest gives the proof's machines, on the installed connector of its system", () => {
  expect(maybePoolConnectionOf({ resources: [machines], namedResources: [pool] }, wanted, installed)).toEqual(Option.some("computeDigitalOcean:account"));
  const others = {
    resources: [{ ...machines, workflow: "computeCheck" }, machines],
    namedResources: [{ ...pool, name: "other", connector: "digitalocean.other" }, pool],
  };
  expect(maybePoolConnectionOf(others, wanted, installed)).toEqual(Option.some("computeDigitalOcean:account"));
});

test("is set in this organization's manifest", () => {
  expect(maybePoolConnectionOf(manifest.jive.organization, wanted, installed)).toEqual(Option.some("computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3"));
});

test.each([
  ["declares no machines for it", [], [pool], installed],
  ["declares two", [machines, machines], [pool], installed],
  ["declares another workflow's", [{ ...machines, workflow: "computeCheck" }], [pool], installed],
  ["declares another resource", [{ ...machines, resource: "inputs" }], [pool], installed],
  ["names no such pool", [machines], [], installed],
  ["names two", [machines], [pool, { ...pool, connector: "digitalocean.other" }], installed],
  ["names another one", [machines], [{ ...pool, name: "other" }], installed],
  ["names one of another provider", [machines], [{ ...pool, provider: "other" }], installed],
  ["names a filesystem", [machines], [{ ...pool, resourceType: "filesystem" }], installed],
  ["names one outside the proof's scope", [machines], [{ ...pool, id: "other" }], installed],
  ["names a system no installed connector connects to", [machines], [{ ...pool, connector: "aws.account" }], installed],
  ["names a system two installed connectors connect to", [machines], [pool], [...installed, { mount: "computeOther", identity: { system: "digitalocean" } }]],
])("is none when the manifest %s", (_name, resources, namedResources, connectors) => {
  expect(maybePoolConnectionOf({ resources, namedResources }, wanted, connectors)).toEqual(Option.none());
});
