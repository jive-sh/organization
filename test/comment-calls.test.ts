import { describe, expect, test } from "bun:test";
import * as workers from "../dist/convex/workers";
import * as workflowComments from "../dist/convex/workflowComments";

/**
 * `comments: true` has jive-abstract-organization generate the comment calls. The Jive app calls `workflowComments:list`,
 * `add`, `react` and `edit`, and the runs of commentAnswering call `workers:commentGet` and the rest, by these names.
 */
describe("the comment calls", () => {
  test("a member lists, adds, reacts to and edits comments through workflowComments", () => {
    expect(Object.keys(workflowComments).sort()).toEqual(["add", "edit", "list", "react"]);
  });

  test("an answering run reads, reacts to, replies to and edits comments through workers", () => {
    expect(Object.keys(workers)).toEqual(expect.arrayContaining(["commentGet", "commentReact", "commentReply", "commentEdit"]));
  });
});
