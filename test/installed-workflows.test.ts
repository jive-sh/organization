import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Option, Predicate } from "effect";
import { workflows } from "../dist/convex/installedWorkflows";
import recorded from "./installed-workflows.json";

/** Sorts each object's keys, so a graph's fingerprint doesn't depend on the order its keys were written in. */
const withSortedKeys = (_key: string, inner: unknown): unknown => {
  if (!Predicate.isObject(inner)) return inner;
  return Object.fromEntries(Object.entries(inner).sort(([left], [right]) => left.localeCompare(right)));
};

// A changed graph re-registers a live workflow with tasks in progress, and a changed package changes what the organization
// records it was installed from: both are recorded here from what the organization registered before its list moved.
test("installs the nine workflows with the graphs and packages recorded", () => {
  const installed = workflows.map((workflow) => ({
    name: workflow.name,
    graphSha256: createHash("sha256").update(JSON.stringify(workflow.graph, withSortedKeys)).digest("hex"),
    package: Option.match(workflow.package, { onNone: () => "none", onSome: (installedFrom) => ({ ...installedFrom }) }),
  }));
  expect(installed).toEqual(recorded);
});
