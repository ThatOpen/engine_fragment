import { readFileSync } from "node:fs";
import path from "node:path";
import pako from "pako";
import { Builder, ByteBuffer } from "flatbuffers";
import { describe, expect, test } from "vitest";
import { Model } from "../../../Schema";
import {
  assertReadableLayout,
  hasPre32Layout,
  OutdatedFragmentsFileError,
} from "./legacy-layout";

// #338 was declined; instead, a 3.0/3.1 file (which this version misreads)
// fails with a message that says to convert it again.

const RELATION_NAMES_SLOT = 13;

const modelOf = (bytes: Uint8Array) => Model.getRootAsModel(new ByteBuffer(bytes));

/** A root table with only slot 13 (and optionally slot 15) set. */
function rootWith(setSlot13: (builder: Builder) => number, oldTail = false) {
  const builder = new Builder(256);
  const slot13 = setSlot13(builder);
  let slot15 = 0;
  if (oldTail) {
    const names = [builder.createString("IsDefinedBy")];
    builder.startVector(4, names.length, 4);
    for (let i = names.length - 1; i >= 0; i--) builder.addOffset(names[i]);
    slot15 = builder.endVector();
  }
  builder.startObject(16);
  builder.addFieldOffset(RELATION_NAMES_SLOT, slot13, 0);
  if (slot15) builder.addFieldOffset(15, slot15, 0);
  const root = builder.endObject();
  builder.finish(root);
  return builder.asUint8Array();
}

const stringVector = (values: string[]) => (builder: Builder) => {
  const offsets = values.map((value) => builder.createString(value));
  builder.startVector(4, offsets.length, 4);
  for (let i = offsets.length - 1; i >= 0; i--) builder.addOffset(offsets[i]);
  return builder.endVector();
};

/** A small table, like the `geometries` table of a 3.0/3.1 file. */
const table = (builder: Builder) => {
  const ids = builder.createString("not a relation name");
  builder.startObject(6);
  builder.addFieldOffset(1, ids, 0);
  builder.addFieldInt32(2, 7, 0);
  return builder.endObject();
};

describe("loading 3.0/3.1 .frag files", () => {
  test("a current file is readable", () => {
    const fixture = path.resolve(
      import.meta.dirname,
      "../../../../../..",
      "resources/frags/small_test.frag",
    );
    const model = modelOf(pako.inflate(new Uint8Array(readFileSync(fixture))));
    expect(hasPre32Layout(model)).toBe(false);
    expect(() => assertReadableLayout(model)).not.toThrow();
  });

  test("relation names, empty or not, are the current layout", () => {
    for (const names of [[], ["IsDefinedBy", "ContainedInStructure"]]) {
      expect(hasPre32Layout(modelOf(rootWith(stringVector(names))))).toBe(false);
    }
  });

  test("a table where the relation names go is the 3.0/3.1 layout", () => {
    const model = modelOf(rootWith(table, true));
    expect(hasPre32Layout(model)).toBe(true);
    expect(() => assertReadableLayout(model)).toThrow(OutdatedFragmentsFileError);
    expect(() => assertReadableLayout(model)).toThrow(/convert the original file/);
  });
});
