import { componentsGeneric } from "convex/server";
import { computeFunctions, teamAuth } from "jive-abstract-organization/app/index.js";
import { connectors, organization } from "./installed";
import { organizationDefinition } from "./organizationDefinition";

/**
 * Running DigitalOcean workers and filesystems through the organization's DigitalOcean connection, for a job the CI gate
 * lets in or a person Jive signed a token for, each as its own holder: `allow` (an owner's grants), `run`, `get`,
 * `remove`, `createFilesystem` and `removeFilesystem`. Existing callers can keep the volume aliases.
 * The worker report route is in `http.ts`.
 */
export const { allow, run, get, remove, createFilesystem, removeFilesystem, createVolume, removeVolume } = computeFunctions(
  {
    organization,
    installed: connectors,
    mount: "computeDigitalOcean",
    system: "digitalocean",
    components: componentsGeneric(),
  },
  teamAuth(organizationDefinition.policy),
);
