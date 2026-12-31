/* eslint-disable no-use-before-define */

import type { LineEdit, LineResolver } from "web-ifc";
import type { GroupData, IfcSplitterIO } from "./index";

/** `type` of a reference in the arguments of a line */
const REF = 5;
/** Bytes of lines that are read and written together. A longer line is read on its own. */
const PIECE_SIZE = 1024 * 1024;
const NEW_LINE = 10;

type Writer = WritableStreamDefaultWriter<Uint8Array>;

/**
 * Which files each line of the index goes to, in the order of its ids: 0 for
 * none, the position of the group + 1 if there is only one, or `MANY`. Takes
 * one byte per line for up to 253 groups.
 */
type Parts = Uint8Array | Uint16Array | Uint32Array;

const manyOf = (parts: Parts) => 2 ** (8 * parts.BYTES_PER_ELEMENT) - 1;

export function indexParts(lines: LineResolver, groups: GroupData[]): Parts {
  const ids = lines.index.getAllLines();
  const create = (): Parts => {
    if (groups.length < 0xff - 1) return new Uint8Array(ids.length);
    if (groups.length < 0xffff - 1) return new Uint16Array(ids.length);
    return new Uint32Array(ids.length);
  };
  const parts = create();
  const many = manyOf(parts);
  groups.forEach(({ fileIds }, g) => {
    // Both are ascending.
    let slot = 0;
    for (const id of fileIds) {
      while (ids[slot] !== id) slot++;
      parts[slot] = parts[slot] === 0 ? g + 1 : many;
    }
  });
  return parts;
}

/**
 * Writes the file of each group, reading the source once from start to end.
 * Lines are copied byte by byte, apart from the references that change.
 */
export async function writeParts(
  io: IfcSplitterIO,
  lines: LineResolver,
  groups: GroupData[],
  parts: Parts,
) {
  const text = new TextEncoder();
  const writers = await openWriters(io, groups);
  let closed = false;
  try {
    const { header } = lines.index;
    for (const chunk of [
      text.encode("ISO-10303-21;\nHEADER;\n"),
      header,
      text.encode("\nENDSEC;\nDATA;\n"),
    ]) {
      await Promise.all(writers.map((writer) => writer.write(chunk)));
    }
    for (const ids of piecesOf(lines, parts)) {
      await writePiece(lines, groups, writers, ids);
    }
    const footer = text.encode("ENDSEC;\nEND-ISO-10303-21;\n");
    await Promise.all(
      writers.map(async (writer) => {
        await writer.write(footer);
        await writer.close();
      }),
    );
    closed = true;
  } finally {
    // Any read/write rejection leaves every sink open — abort them all rather
    // than leaking one file handle per group.
    if (!closed) await abortWriters(writers);
  }
}

/** The lines that go to a file, in the order of the source */
function* piecesOf(lines: LineResolver, parts: Parts) {
  const ids = lines.index.getAllLines();
  const many = manyOf(parts);
  let piece: Line[] = [];
  let size = 0;
  let slot = -1;
  for (const id of lines.index.getLineIDsInFileOrder()) {
    // Most files list their ids in ascending order.
    slot = ids[slot + 1] === id ? slot + 1 : findSlot(ids, id);
    const part = parts[slot];
    if (part === 0) continue;
    const { length } = lines.index.getLineRange(id)!;
    if (piece.length > 0 && size + length > PIECE_SIZE) {
      yield piece;
      piece = [];
      size = 0;
    }
    piece.push({ id, length, group: part === many ? -1 : part - 1 });
    size += length;
  }
  if (piece.length > 0) yield piece;
}

interface Line {
  id: number;
  /** In bytes */
  length: number;
  /** Position of the only group it goes to, or -1 if there are several */
  group: number;
}

async function writePiece(
  lines: LineResolver,
  groups: GroupData[],
  writers: Writer[],
  piece: Line[],
) {
  // What goes to each file: a line of the piece as it is, or an edited one.
  const copies = groups.map(() => [] as { start: number; length: number }[]);
  const edits: LineEdit[] = [];
  const editOf = new Map<object, number>();
  const add = (g: number, id: number, start: number, length: number) => {
    const copy = { start, length };
    copies[g].push(copy);
    const changes = groups[g].rewrittenLines.get(id);
    if (!changes) return;
    editOf.set(copy, edits.length);
    edits.push({
      expressID: id,
      arguments: changes.map(({ position, references }) => ({
        position,
        value: references && references.map((value) => ({ type: REF, value })),
      })),
    });
  };
  let start = 0;
  for (const { id, length, group } of piece) {
    for (let g = 0; g < groups.length; g++) {
      const isIn = group >= 0 ? group === g : groups[g].fileIds.has(id);
      if (isIn) add(g, id, start, length);
    }
    start += length;
  }

  const source = await lines.index.readLines(piece.map(({ id }) => id));
  const edited = await lines.editLines(edits);
  await Promise.all(
    copies.map(async (copies, g) => {
      const chunks = copies.map((copy) => {
        const edit = editOf.get(copy);
        if (edit !== undefined) return edited[edit];
        return source.subarray(copy.start, copy.start + copy.length);
      });
      const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength + 1, 0);
      if (size === 0) return;
      const bytes = new Uint8Array(size);
      let position = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, position);
        position += chunk.byteLength;
        bytes[position++] = NEW_LINE;
      }
      await writers[g].write(bytes);
    }),
  );
}

/** Position of an id in ascending ones. It has to be there. */
function findSlot(ids: Uint32Array, id: number): number {
  let low = 0;
  let high = ids.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ids[middle] < id) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Abort every writer, swallowing secondary failures so the original error is
 * the one that propagates. Aborting an already closed writer rejects — that is
 * expected and ignored.
 */
async function abortWriters(writers: Writer[], reason?: unknown) {
  await Promise.allSettled(writers.map(async (writer) => writer.abort(reason)));
}

/**
 * Open one writer per group. If any fails to open, the ones already opened are
 * aborted before rethrowing.
 */
async function openWriters(
  io: IfcSplitterIO,
  groups: GroupData[],
): Promise<Writer[]> {
  const settled = await Promise.allSettled(
    groups.map(async ({ filePath }) =>
      (await io.writableStream(filePath)).getWriter(),
    ),
  );
  const opened = settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  const failure = settled.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failure) {
    await abortWriters(opened, failure.reason);
    throw failure.reason;
  }
  return opened;
}
