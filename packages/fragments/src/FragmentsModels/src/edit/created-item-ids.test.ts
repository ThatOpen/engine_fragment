import { describe, expect, test } from "vitest";
import { EditRequest, EditRequestType } from "../../../Utils";
import { solveIds } from "../../../Utils/edit/id-solver";
import { createdItemIdIndices } from "./elements-helper";

// Issue #346: createElements looked each created item up by its position in
// the whole batch, but `edit` returns ids only for the requests that get a new
// one. Queued deletions (which keep their id) shifted every lookup.

const create = (tempId: string): EditRequest =>
  ({
    type: EditRequestType.CREATE_ITEM,
    tempId,
    data: { category: "IFCWALL", data: {} },
  }) as any;

const other = (type: EditRequestType, tempId: string): EditRequest =>
  ({ type, tempId, data: {} }) as any;

const deletion = (localId: number): EditRequest =>
  ({ type: EditRequestType.DELETE_ITEM, localId }) as any;

describe("createdItemIdIndices (issue #346)", () => {
  for (const [name, queued] of [
    ["nothing queued", []],
    ["deletions queued first", [deletion(3), deletion(4)]],
  ] as const) {
    test(`maps each created item to its new id, ${name}`, () => {
      const wallA = create("a");
      const wallB = create("b");
      const requests: EditRequest[] = [
        ...queued.map((request) => ({ ...request })),
        wallA,
        other(EditRequestType.CREATE_GLOBAL_TRANSFORM, "gt-a"),
        wallB,
        other(EditRequestType.CREATE_GLOBAL_TRANSFORM, "gt-b"),
      ];
      const indices = createdItemIdIndices(requests);
      const ids = solveIds(requests, 100);
      expect(indices.map((index) => ids[index])).toEqual([
        wallA.localId,
        wallB.localId,
      ]);
    });
  }
});
