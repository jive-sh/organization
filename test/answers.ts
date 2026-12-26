import { Predicate, Schema } from "effect";

/** Reading what a function answers, where Convex types the answer as anything. */

/** JSON's null, which some answers say. */
export const NOTHING = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))("null");

/** The part of an answer at `path`. Throws when it isn't there. */
export const at = (answer: unknown, ...path: ReadonlyArray<string | number>): unknown =>
  path.reduce<unknown>((part, key) => {
    if (!Predicate.hasProperty(part, key)) throw new Error(`The answer has no ${key} of ${path.join(".")}`);
    return part[key];
  }, answer);

/** An answer that is an object. */
export const recordOf = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
