import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Option } from "effect";
import { workflows } from "../dist/convex/installedWorkflows";
import recorded from "./installed-workflows.json";

/** A value's JSON with every object's keys sorted, so a graph's fingerprint doesn't depend on the order its keys were written in. */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => left.localeCompare(right)))
      : inner,
  );

// A changed graph re-registers a live workflow with tasks in progress, and a changed package changes what the organization
// records it was installed from: both are recorded here from what the organization registered before its list moved.
test("installs the nine workflows with the graphs and packages recorded", () => {
  expect(
    workflows.map((workflow) => ({
      name: workflow.name,
      graphSha256: createHash("sha256").update(canonicalJson(workflow.graph)).digest("hex"),
      package: Option.getOrNull(workflow.package),
    })),
  ).toEqual(recorded);
});
