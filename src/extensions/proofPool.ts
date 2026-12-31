import { Array, Option } from "effect";

/** What the manifest says of the resources installed for workflows, and of the ones that have a name. */
interface InstalledResources {
  readonly resources: ReadonlyArray<{
    readonly workflow: string;
    readonly resource: string;
    readonly name: string;
  }>;
  readonly namedResources: ReadonlyArray<{
    readonly name: string;
    readonly provider: string;
    readonly resourceType: string;
    readonly id: string;
    readonly connector: string;
  }>;
}

/** A connector the organization installs: where it is mounted, and the system it connects to. */
interface InstalledConnector {
  readonly mount: string;
  readonly identity: { readonly system: string };
}

const maybeOnly = <One>(all: ReadonlyArray<One>) => Option.filter(Array.head(all), () => all.length === 1);

/**
 * The connection of the one worker pool that the manifest declares as `workflow`'s machines, as the deploy binds it: its
 * named resource's `<system>.<connection id>` on the one installed connector of that system. None when it declares none,
 * several, or another pool, or no single installed connector connects to that system.
 */
export const maybePoolConnectionOf = (
  { resources, namedResources }: InstalledResources,
  { workflow, pool }: { readonly workflow: string; readonly pool: string },
  installed: ReadonlyArray<InstalledConnector>,
) => {
  const maybeMachines = maybeOnly(resources.filter((entry) => entry.workflow === workflow && entry.resource === "machines"));
  const maybeNamed = Option.flatMap(maybeMachines, ({ name }) =>
    maybeOnly(namedResources.filter((entry) => entry.name === name && entry.provider === "compute" && entry.resourceType === "worker" && entry.id === pool)),
  );
  return Option.flatMap(maybeNamed, ({ connector }) => {
    const separator = connector.indexOf(".");
    const system = connector.slice(0, separator);
    return Option.map(maybeOnly(installed.filter(({ identity }) => identity.system === system)), ({ mount }) => `${mount}:${connector.slice(separator + 1)}`);
  });
};
