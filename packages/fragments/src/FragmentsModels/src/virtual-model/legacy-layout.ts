import { ByteBuffer } from "flatbuffers";
import { Model } from "../../../Schema";

// FILES FROM 3.0 AND 3.1 CANNOT BE READ BY THIS VERSION.
//
// 3.2 removed `alignments` and `geometries` from the middle of the root
// table, so `unique_attributes` and `relation_names` moved two slots down.
// Nothing in a file names its layout, and a 3.0/3.1 file is misread instead
// of failing: its old `geometries` table comes back as relation names. This
// check tells the layouts apart and fails with a message that says what to do.
//
// Slot 13 (vtable offset 30) is `relation_names` today, a vector of strings,
// which every importer and edit since 3.2 writes. In a 3.0/3.1 file it is the
// `geometries` table. A valid vector of strings is never taken for the old
// layout, so current files can not be rejected by this check.

const RELATION_NAMES_VTABLE_OFFSET = 30;

/** Whether the bytes at `pos` are a vector of well-formed strings. */
function isStringVector(bb: ByteBuffer, pos: number) {
  const size = bb.capacity();
  if (pos < 0 || pos + 4 > size) return false;
  const length = bb.readUint32(pos);
  if (pos + 4 + length * 4 > size) return false;
  for (let i = 0; i < length; i++) {
    const at = pos + 4 + i * 4;
    const str = at + bb.readUint32(at);
    if (str + 4 > size) return false;
    const strLength = bb.readUint32(str);
    const end = str + 4 + strLength;
    // Strings carry a 0 terminator after their bytes.
    if (end >= size || bb.readUint8(end) !== 0) return false;
  }
  return true;
}

/** Whether the bytes at `pos` look like a table (an soffset to its vtable). */
function isTable(bb: ByteBuffer, pos: number) {
  const size = bb.capacity();
  if (pos < 0 || pos + 4 > size) return false;
  const vtable = pos - bb.readInt32(pos);
  if (vtable < 0 || vtable + 4 > size) return false;
  const vtableSize = bb.readUint16(vtable);
  const objectSize = bb.readUint16(vtable + 2);
  return vtableSize >= 4 && vtableSize % 2 === 0 && objectSize >= 4;
}

/**
 * Whether a model was written with the 3.0/3.1 layout of the root table.
 */
export function hasPre32Layout(model: Model) {
  const bb = model.bb;
  if (!bb) return false;
  const offset = bb.__offset(model.bb_pos, RELATION_NAMES_VTABLE_OFFSET);
  if (!offset) return false;
  const target = bb.__indirect(model.bb_pos + offset);
  return !isStringVector(bb, target) && isTable(bb, target);
}

/** Thrown when loading a .frag file this version can not read. */
export class OutdatedFragmentsFileError extends Error {
  constructor() {
    super(
      "Fragments: this .frag file was made with an old version of @thatopen/fragments (3.0 or 3.1), and this version can not read it. Please convert the original file (e.g. the IFC) again with this version.",
    );
    this.name = "OutdatedFragmentsFileError";
  }
}

/** Throws {@link OutdatedFragmentsFileError} for a 3.0/3.1 file. */
export function assertReadableLayout(model: Model) {
  if (hasPre32Layout(model)) throw new OutdatedFragmentsFileError();
}
