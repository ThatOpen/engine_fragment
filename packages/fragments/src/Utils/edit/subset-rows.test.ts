import { readFileSync } from "node:fs";
import path from "node:path";
import pako from "pako";
import * as flatbuffers from "flatbuffers";
import { describe, expect, test } from "vitest";
import { Model } from "../../Schema";
import { edit } from "./edit-function";
import { EditRequest, EditRequestType } from "./edit-types";
import { getItems } from "./fetch-functions";

/**
 * Issue #367: a delta edit (what getSubsetBuffer runs) trimmed the local id
 * table to the kept items but wrote the category, attribute and GUID rows of
 * every source item. Those rows are read by item index, so the subset's items
 * got other items' data and the subset leaked the GUIDs of the items left out.
 */

const fixture = path.resolve(
  import.meta.dirname,
  "../../../../..",
  "resources/frags/small_test.frag",
);

const load = (bytes: Uint8Array) =>
  Model.getRootAsModel(new flatbuffers.ByteBuffer(bytes));

describe("EditUtils.edit delta (subset) rows", () => {
  const source = load(pako.inflate(new Uint8Array(readFileSync(fixture))));
  const sourceItems = getItems(source);

  // Every third item, so kept items are not a prefix of the source table.
  const keptIndices = new Set<number>();
  for (let i = 1; i < source.localIdsLength(); i += 3) keptIndices.add(i);
  const kept = getItems(source, keptIndices);

  const requests: EditRequest[] = [];
  for (const [localId, data] of kept) {
    requests.push({ type: EditRequestType.UPDATE_ITEM, localId, data });
  }
  const { model: bytes } = edit(source, requests, { raw: true, delta: true });
  const subset = load(bytes);

  test("holds one category and attribute row per kept item", () => {
    expect(subset.localIdsLength()).toBeLessThan(source.localIdsLength());
    expect(subset.categoriesLength()).toBe(subset.localIdsLength());
    expect(subset.attributesLength()).toBe(subset.localIdsLength());
  });

  test("gives each kept item its own category, attributes and guid", () => {
    const subsetItems = getItems(subset);
    for (const localId of kept.keys()) expect(subsetItems.has(localId)).toBe(true);
    for (const [localId, item] of subsetItems) {
      expect(item).toEqual(sourceItems.get(localId));
    }
  });

  test("carries no guid of an item it left out", () => {
    const keptIds = new Set<number>();
    for (let i = 0; i < subset.localIdsLength(); i++) keptIds.add(subset.localIds(i)!);
    for (let j = 0; j < subset.guidsItemsLength(); j++) {
      expect(keptIds.has(subset.guidsItems(j)!)).toBe(true);
    }
  });
});
