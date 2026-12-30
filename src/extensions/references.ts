import { makeFunctionReference, type DefaultFunctionArgs, type FunctionReference, type FunctionType } from "convex/server";
import { Predicate } from "effect";

type InternalReference<Type extends FunctionType> = FunctionReference<Type, "internal", DefaultFunctionArgs, unknown>;

// Convex's own type says "public" of every reference made from a name; only the module that exports the function decides that.
const isInternalReference = <Type extends FunctionType>(reference: unknown): reference is InternalReference<Type> => Predicate.isNotNullish(reference);

/** An internal function of this app by its module and name, as `internal` of the generated API would give it. What it takes and answers is that function's word. */
export const internalReference = <Type extends FunctionType>(name: `${string}:${string}`): InternalReference<Type> => {
  const reference: unknown = makeFunctionReference<Type>(name);
  if (!isInternalReference<Type>(reference)) throw new Error(`Convex made no reference to ${name}`);
  return reference;
};
