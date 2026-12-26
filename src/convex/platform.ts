import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { componentsGeneric } from "convex/server";
import { Option, Predicate } from "effect";

// Convex types a component's functions only in the generated API. One that isn't there fails when it is called.
const isPlatformComponent = (component: unknown): component is ComponentApi => Predicate.isNotNullish(component);

/** The workflow platform's component that `convex.config.ts` installs for `workflow`, under its name. */
export const platformOf = (workflow: string): ComponentApi =>
  Option.getOrThrow(Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()[workflow]), isPlatformComponent));
