/* eslint-disable max-classes-per-file */
/* eslint-disable no-use-before-define */
/* eslint-disable no-cond-assign */

import { Event } from "../event";
// Only modules without a web-ifc import: importing the splitter must not
// bundle web-ifc (#378).
import {
  extractArgsString,
  extractLineMeta,
  extractRefs,
  parseHashRef,
  splitIfcArgs,
} from "../ifc-line-utils";
import { streamAsyncIterator } from "../ifc-decoder-stream";

// So `@thatopen/fragments/ifc-splitter` alone is enough to read a file.
export { IfcDecoderStream } from "../ifc-decoder-stream";

// ---------------------------------------------------------------------------
// Exported interfaces
// ---------------------------------------------------------------------------

/**
 * Options of an {@link IfcSplitter}. Every field is optional and falls back to
 * the exported default, so a config only needs what it changes.
 */
export interface IfcSplitterConfig {
  /**
   * Upper-case IFC types treated as splittable building elements. Only these
   * are distributed across groups by `split` and accepted by `extract`.
   * @default {@link ELEMENT_TYPES}
   */
  elementTypes?: string[];
  /**
   * Upper-case IFC types of the spatial structure, written to every output
   * file.
   * @default {@link SPATIAL_TYPES}
   */
  spatialTypes?: string[];
  /**
   * Given an upper-case IFC relationship type, the index of the argument that
   * holds its list of related objects. Return `undefined` for types without
   * one.
   * @see {@link listIdxByType}
   * @returns the index of the argument to parse as a ref list
   */
  listArgIndex?: (ifcType: string) => number | undefined;
  /**
   * How `split` balances its parts. `"elements"` (the default) gives every
   * part about the same number of elements. `"size"` weighs each group of
   * coupled elements by the number of lines it needs (its geometry and other
   * dependencies, not counting the shared ones), so parts come out closer in
   * file size when elements are very unequal. `"size"` walks the dependencies
   * of every element once more, so it takes a bit longer.
   * @default "elements"
   */
  balanceBy?: "elements" | "size";
}

interface IfcSplitterResolvedConfig {
  /**
   * @see {@link IfcSplitterConfig.elementTypes}
   */
  elementTypes: Set<string>;
  /**
   * @see {@link IfcSplitterConfig.spatialTypes}
   */
  spatialTypes: Set<string>;
  /**
   * @see {@link IfcSplitterConfig.listArgIndex}
   */
  listArgIndex: (ifcType: string) => number | undefined;
  /**
   * @see {@link IfcSplitterConfig.balanceBy}
   */
  balanceBy: "elements" | "size";
}

/**
 * The file access an {@link IfcSplitter} reads its input and writes its output
 * through. It replaces the Node.js `fs` and `path` dependencies of earlier
 * versions, so the splitter runs in any environment that can provide these
 * two streams for a path.
 */
export interface IfcSplitterIO {
  /**
   * Opens an IFC file for reading.
   * @param path
   * @throws if {@link path} doesn't exist
   * @returns a {@link ReadableStream} streaming ifc lines
   */
  readableStream(path: string): Promise<ReadableStream<string>>;

  /**
   * Opens an output file for writing. The splitter writes each output path
   * once, so implementations should create the file or replace it.
   * @param path
   * @returns a {@link WritableStream} able to write ifc lines
   */
  writableStream(path: string): Promise<WritableStream<string>>;
}

/** A stage of `split` or `extract`, reported through {@link IfcSplitter.onProgress}. */
export type IfcSplitterStage =
  | "parse"
  | "spatial"
  | "void-fill"
  | "style-maps"
  | "classify"
  | "aggregate"
  | "cluster"
  | "distribute"
  | "relations"
  | "resolve"
  | "build-index"
  | "write";

/** Payload of {@link IfcSplitter.onProgress}, fired when a stage finishes. */
export interface IfcSplitterProgressEvent {
  /** The stage that just finished. */
  stage: IfcSplitterStage;
  /** How long the stage took, in milliseconds. */
  timeElapsed: number;
}

/** Payload of {@link IfcSplitter.onExtractWarning}, fired for each skipped id. */
export interface IfcSplitterWarningEvent {
  /** Human readable reason the id was skipped. */
  message: string;
  /** The skipped id and, if it exists in the file, its IFC type. */
  context: { id: number; type?: string };
}

/** Mapping of void/fill relationships between walls, openings, and fillers (doors/windows). */
export interface VoidFillMap {
  wallToOpenings: Map<number, Set<number>>;
  openingToWall: Map<number, number>;
  openingToFillers: Map<number, Set<number>>;
  fillerToOpening: Map<number, number>;
  relLineIds: Map<number, Set<number>>;
}

/** Parent-child aggregation relationships between building elements (e.g. roof to slabs). */
export interface AggregateMap {
  parentToChildren: Map<number, Set<number>>;
  childToParent: Map<number, number>;
  aggregateRelIds: Map<number, Set<number>>;
}

/** Reverse indices for IFCSTYLEDITEM and IFCMATERIALDEFINITIONREPRESENTATION backward pointers. */
export interface StyleMaps {
  geomToStyledItems: Map<number, number[]>;
  materialToDefReps: Map<number, number[]>;
}

/** Per-group output data: the set of IFC entity IDs to include and any rewritten relationship lines. */
export interface GroupData {
  /**
   * The `groupId` this data was resolved for — the value passed to `split`'s
   * `outputPath` callback. Carried explicitly rather than implied by position,
   * because groups that end up with no elements produce no entry at all.
   */
  groupId: number;
  fileIds: Set<number>;
  rewrittenLines: Map<number, string>;
  elementCount: number;
  totalIds: number;
  filePath: string;
}

/**
 * Payload of {@link IfcSplitter.onSplitsResolved}, fired once `split` knows
 * what goes into each output file and before any file is written.
 */
export interface IfcSplitterGroupsEvent {
  /**
   * One entry per **non-empty** group, ascending by {@link GroupData.groupId}.
   * A `split` into more groups than there are element clusters simply yields
   * fewer entries than `numGroups` — use `groupId` to correlate, not the index.
   */
  data: GroupData[];
}

// ---------------------------------------------------------------------------
// Internal interfaces
// ---------------------------------------------------------------------------

interface ParseResult {
  header: string[];
  footer: string[];
  index: LineIndex;
}

interface RelEntry {
  id: number;
  type: string;
  args: string[];
  listIdx: number;
  /** Refs of the list argument, or empty when that argument is a single ref. */
  listRefs: number[];
  idPrefix: string;
  /** Whether the argument at `listIdx` is a list (and not a single ref). */
  isList: boolean;
  /** The elements of the list argument. */
  elementListRefs: number[];
  /**
   * Elements referenced outside the list argument (or by a single ref at
   * `listIdx`). A group gets the relationship only if it holds all of them,
   * so no part points at an element of another part (#374).
   */
  requiredRefs: number[];
  /** Non-element refs of what is written, followed for dependencies. */
  depRefs: number[];
  /**
   * Indices of arguments that are a single ref to another relationship (e.g.
   * a space boundary's CorrespondingBoundary). Those lines are not copied as
   * dependencies; the ref is written as `$` in a part that lacks its target.
   */
  relRefArgs: { index: number; ref: number }[];
}

// ---------------------------------------------------------------------------
// IFC element categories we consider "splittable building elements"
// ---------------------------------------------------------------------------

/**
 * The default {@link IfcSplitterConfig.elementTypes}.
 * Exported so it can be extended rather than replaced.
 */
export const ELEMENT_TYPES = Object.freeze([
  "IFCWALL",
  "IFCWALLSTANDARDCASE",
  "IFCWALLELEMENTEDCASE",
  "IFCSLAB",
  "IFCSLABSTANDARDCASE",
  "IFCSLABELEMENTEDCASE",
  "IFCBEAM",
  "IFCBEAMSTANDARDCASE",
  "IFCCOLUMN",
  "IFCCOLUMNSTANDARDCASE",
  "IFCDOOR",
  "IFCDOORSTANDARDCASE",
  "IFCWINDOW",
  "IFCWINDOWSTANDARDCASE",
  "IFCROOF",
  "IFCSTAIR",
  "IFCSTAIRFLIGHT",
  "IFCRAMP",
  "IFCRAMPFLIGHT",
  "IFCCURTAINWALL",
  "IFCCOVERING",
  "IFCRAILING",
  "IFCPLATE",
  "IFCPLATESTANDARDCASE",
  "IFCMEMBER",
  "IFCMEMBERSTANDARDCASE",
  "IFCFOOTING",
  "IFCPILE",
  "IFCFURNISHINGELEMENT",
  "IFCSANITARYTERMINAL",
  "IFCFLOWSEGMENT",
  "IFCFLOWTERMINAL",
  "IFCFLOWCONTROLLER",
  "IFCFLOWFITTING",
  "IFCFLOWMOVINGDEVICE",
  "IFCFLOWSTORAGEDEVICE",
  "IFCFLOWTREATMENTDEVICE",
  "IFCENERGYCONVERSIONDEVICE",
  "IFCDISTRIBUTIONFLOWELEMENT",
  "IFCDISTRIBUTIONCONTROLELEMENT",
  "IFCDISTRIBUTIONELEMENT",
  "IFCDISTRIBUTIONPORT",
  "IFCBUILDINGELEMENTPROXY",
  "IFCBUILDINGELEMENTPART",
  "IFCOPENINGELEMENT",
  "IFCSPACE",
  "IFCTRANSPORTELEMENT",
  "IFCVIRTUALELEMENT",
  "IFCSHADINGDEVICE",
  "IFCCHIMNEY",
  "IFCGEOGRAPHICELEMENT",
  "IFCPROXY",
  "IFCMECHANICALFASTENER",
  // Every other element class the IfcImporter converts (#372). Missing ones
  // ended up in no part, e.g. IfcReinforcingBar and the IFC4 MEP classes.
  "IFCBEARING",
  "IFCCONTROLLER",
  "IFCBOILER",
  "IFCLAMP",
  "IFCPUMP",
  "IFCAIRTERMINALBOX",
  "IFCFLOWINSTRUMENT",
  "IFCELECTRICGENERATOR",
  "IFCAUDIOVISUALAPPLIANCE",
  "IFCPIPEFITTING",
  "IFCDUCTFITTING",
  "IFCELECTRICMOTOR",
  "IFCSYSTEMFURNITUREELEMENT",
  "IFCEVAPORATOR",
  "IFCLIGHTFIXTURE",
  "IFCUNITARYCONTROLELEMENT",
  "IFCCABLECARRIERFITTING",
  "IFCCOIL",
  "IFCFASTENER",
  "IFCPROTECTIVEDEVICE",
  "IFCTANK",
  "IFCFILTER",
  "IFCELECTRICDISTRIBUTIONBOARD",
  "IFCELECTRICDISTRIBUTIONPOINT",
  "IFCELECTRICALELEMENT",
  "IFCEQUIPMENTELEMENT",
  "IFCREINFORCINGBAR",
  "IFCELECTRICTIMECONTROL",
  "IFCCABLEFITTING",
  "IFCDISTRIBUTIONCHAMBERELEMENT",
  "IFCSWITCHINGDEVICE",
  "IFCDISCRETEACCESSORY",
  "IFCDUCTSILENCER",
  "IFCSTACKTERMINAL",
  "IFCFIRESUPPRESSIONTERMINAL",
  "IFCMEDICALDEVICE",
  "IFCFURNITURE",
  "IFCAIRTERMINAL",
  "IFCCIVILELEMENT",
  "IFCELECTRICAPPLIANCE",
  "IFCSPACEHEATER",
  "IFCAIRTOAIRHEATRECOVERY",
  "IFCHUMIDIFIER",
  "IFCJUNCTIONBOX",
  "IFCFLOWMETER",
  "IFCCONDENSER",
  "IFCPROTECTIVEDEVICETRIPPINGUNIT",
  "IFCREINFORCINGMESH",
  "IFCTENDONANCHOR",
  "IFCVIBRATIONISOLATOR",
  "IFCMOTORCONNECTION",
  "IFCENGINE",
  "IFCBURNER",
  "IFCTUBEBUNDLE",
  "IFCOPENINGSTANDARDCASE",
  "IFCALARM",
  "IFCCOMMUNICATIONSAPPLIANCE",
  "IFCELECTRICFLOWSTORAGEDEVICE",
  "IFCHEATEXCHANGER",
  "IFCFAN",
  "IFCSOLARDEVICE",
  "IFCDUCTSEGMENT",
  "IFCCOMPRESSOR",
  "IFCPIPESEGMENT",
  "IFCCOOLINGTOWER",
  "IFCOUTLET",
  "IFCEVAPORATIVECOOLER",
  "IFCCABLECARRIERSEGMENT",
  "IFCTENDON",
  "IFCTRANSFORMER",
  "IFCCHILLER",
  "IFCDAMPER",
  "IFCSENSOR",
  "IFCELEMENTASSEMBLY",
  "IFCCOOLEDBEAM",
  "IFCINTERCEPTOR",
  "IFCVALVE",
  "IFCCABLESEGMENT",
  "IFCWASTETERMINAL",
  "IFCACTUATOR",
  "IFCUNITARYEQUIPMENT",
  "IFCBUILTELEMENT",
  "IFCCOURSE",
  "IFCEARTHWORKSCUT",
  "IFCEARTHWORKSFILL",
  "IFCTRACKELEMENT",
  "IFCRAIL",
  "IFCSIGN",
  "IFCPAVEMENT",
] as const);

/**
 * The default {@link IfcSplitterConfig.spatialTypes}.
 * Exported so it can be extended rather than replaced.
 */
export const SPATIAL_TYPES = Object.freeze([
  "IFCPROJECT",
  "IFCSITE",
  "IFCBUILDING",
  "IFCBUILDINGSTOREY",
] as const);

/**
 * Returns the argument index at which a given IFC type stores its list of
 * "related objects". Getting this wrong causes the rewriter to read the wrong
 * field, end up with an empty list, and skip the line entirely — dropping all
 * its transitive dependencies (property sets, materials, styles, etc.) from
 * the split output.
 *
 * The default {@link IfcSplitterConfig.listArgIndex}. Exported so an override
 * can delegate to it for the types it doesn't care about.
 */
export const listIdxByType = (type: string): number => {
  switch (type) {
    case "IFCRELAGGREGATES":
    // Argument 4 of these is a single ref, the list is at 5 (#374, #375).
    case "IFCRELNESTS":
    case "IFCRELCOVERSBLDGELEMENTS":
    case "IFCRELCOVERSSPACES":
    case "IFCRELDECLARES":
    case "IFCRELSERVICESBUILDINGS":
    case "IFCRELPOSITIONS":
    case "IFCRELADHERESTOELEMENT":
      return 5;
    case "IFCRELCONNECTSWITHREALIZINGELEMENTS":
      return 7;
    case "IFCPRESENTATIONLAYERASSIGNMENT":
    case "IFCPRESENTATIONLAYERWITHSTYLE":
      return 2;
    default:
      return 4;
  }
};

/**
 * Whether the splitter should rewrite a line of this type per-group. Covers
 * all IFCREL* types (except void/fill, which are handled separately) plus a
 * few non-REL types that still reference lists of elements.
 */
const shouldRewriteType = (type: string): boolean => {
  if (type === "IFCRELVOIDSELEMENT") return false;
  if (type === "IFCRELFILLSELEMENT") return false;
  if (type.startsWith("IFCREL")) return true;
  if (type === "IFCPRESENTATIONLAYERASSIGNMENT") return true;
  if (type === "IFCPRESENTATIONLAYERWITHSTYLE") return true;
  return false;
};

// ---------------------------------------------------------------------------
// Compact line storage: one dense slot per line, in parse order
// ---------------------------------------------------------------------------

/**
 * Maps an IFC id to a dense slot (0, 1, 2... in insertion order).
 *
 * Everything the splitter keeps per line hangs off the slot, so its cost
 * follows the number of lines in the file and never the size of their ids: a
 * file is free to number its three entities #1, #2 and #1000000000000.
 *
 * Ids in the range a well-formed file uses (not far past the number of lines)
 * resolve through a flat table, which is as fast as indexing by id. Ids beyond
 * that range go to a map, so an outlier costs one entry instead of a table
 * that reaches up to it.
 */
class IdSlots {
  /** Smallest size of the flat table, in ids. */
  private static readonly MIN_DIRECT = 1 << 16;
  /** How many ids per stored line the flat table may span. */
  private static readonly DIRECT_IDS_PER_LINE = 4;

  /** Slot + 1 for each id below `direct.length`. 0 means no slot. */
  private direct = new Uint32Array(IdSlots.MIN_DIRECT);
  /** Slot of each id the flat table does not reach. */
  private readonly sparse = new Map<number, number>();
  private count = 0;

  get size(): number {
    return this.count;
  }

  /** The slot of `id`, or -1 if it has none. */
  get(id: number): number {
    if (id < this.direct.length) {
      // Negative and fractional ids read `undefined` here.
      return (this.direct[id] ?? 0) - 1;
    }
    return this.sparse.get(id) ?? -1;
  }

  /** The slot of `id`, assigning the next free one if it has none. */
  add(id: number): number {
    const existing = this.get(id);
    if (existing >= 0) return existing;
    const slot = this.count++;
    if (id >= this.direct.length && id < this.directLimit()) this.grow(id);
    if (id < this.direct.length) this.direct[id] = slot + 1;
    else this.sparse.set(id, slot);
    return slot;
  }

  private directLimit(): number {
    return Math.max(
      IdSlots.MIN_DIRECT,
      this.count * IdSlots.DIRECT_IDS_PER_LINE,
    );
  }

  private grow(id: number): void {
    // Doubling keeps the copies amortized. `id` is below the limit, so the
    // table stays under twice the limit.
    const direct = new Uint32Array(Math.max(id + 1, this.direct.length * 2));
    direct.set(this.direct);
    for (const [sparseId, slot] of this.sparse) {
      if (sparseId >= direct.length) continue;
      direct[sparseId] = slot + 1;
      this.sparse.delete(sparseId);
    }
    this.direct = direct;
  }
}

/** A `Uint32Array` that grows as values are written past its end. */
class GrowableUint32 {
  private buf = new Uint32Array(1 << 16);

  get(i: number): number {
    return this.buf[i];
  }

  set(i: number, value: number): void {
    if (i >= this.buf.length) {
      const buf = new Uint32Array(Math.max(this.buf.length * 2, i + 1));
      buf.set(this.buf);
      this.buf = buf;
    }
    this.buf[i] = value;
  }
}

type RefBuffer = Uint32Array | Float64Array;

class LineIndex {
  /**
   * The id -> slot table. It outlives {@link free}: the write pass still needs
   * it to find the groups of each line.
   */
  readonly slots = new IdSlots();
  /** Every id that has a line, ascending. Available after {@link finalize}. */
  ids: ArrayLike<number> & Iterable<number> = [];
  private _typeIntern: Map<string, string> = new Map();
  specialRaws: Map<number, string> = new Map();

  // Per-slot storage
  private _ids: number[] = [];
  private _types: string[] = [];
  private _refStart = new GrowableUint32();
  private _refLen = new GrowableUint32();

  // Ids fit 32 bits in practice, so that is how references are stored until a
  // file proves otherwise; see `widenRefBuf`.
  private _refBuf: RefBuffer = new Uint32Array(4 * 1024 * 1024);
  private _refBufUsed: number = 0;

  set(id: number, type: string, refs: number[], raw: string): void {
    if (!Number.isSafeInteger(id)) {
      // Past 2^53 - 1 the digits no longer round-trip through a number, so two
      // different entities could end up sharing one id.
      throw new RangeError(
        `IFC id in "${raw.slice(0, 40)}" exceeds the largest id the splitter can represent (${Number.MAX_SAFE_INTEGER})`,
      );
    }

    let t = this._typeIntern.get(type);
    if (!t) {
      t = type;
      this._typeIntern.set(type, t);
    }
    // A repeated id reuses its slot, so the last line wins.
    const slot = this.slots.add(id);
    this._ids[slot] = id;
    this._types[slot] = t;

    const start = this._refBufUsed;
    const needed = start + refs.length;
    if (needed > this._refBuf.length) {
      const newSize = Math.max(this._refBuf.length * 2, needed);
      const newBuf =
        this._refBuf instanceof Uint32Array
          ? new Uint32Array(newSize)
          : new Float64Array(newSize);
      newBuf.set(this._refBuf);
      this._refBuf = newBuf;
    }
    for (let i = 0; i < refs.length; i++) {
      if (refs[i] > 0xffffffff) this.widenRefBuf();
      this._refBuf[start + i] = refs[i];
    }
    this._refBufUsed = start + refs.length;
    this._refStart.set(slot, start);
    this._refLen.set(slot, refs.length);

    if (
      t.startsWith("IFCREL") ||
      t === "IFCSTYLEDITEM" ||
      t === "IFCMATERIALDEFINITIONREPRESENTATION" ||
      // Rewritten per part like the relationships, so their text is kept
      // too. Without it they were never written (#375).
      t === "IFCPRESENTATIONLAYERASSIGNMENT" ||
      t === "IFCPRESENTATIONLAYERWITHSTYLE"
    ) {
      this.specialRaws.set(id, raw);
    }
  }

  /**
   * Switches reference storage to doubles the first time a reference does not
   * fit 32 bits, instead of letting it wrap. Files that never do it keep
   * paying four bytes per reference.
   */
  private widenRefBuf(): void {
    if (this._refBuf instanceof Float64Array) return;
    const wide = new Float64Array(this._refBuf.length);
    wide.set(this._refBuf);
    this._refBuf = wide;
  }

  finalize(): void {
    this._refBuf = this._refBuf.slice(0, this._refBufUsed);

    // The passes over the whole file walk the ids in ascending order, whatever
    // order the file lists them in. Most files are already sorted.
    const ids = this._ids;
    let sorted = true;
    for (let i = 1; i < ids.length && sorted; i++) {
      sorted = ids[i - 1] < ids[i];
    }
    this.ids = sorted ? ids : Float64Array.from(ids).sort();
  }

  has(id: number): boolean {
    return this.slots.get(id) >= 0;
  }

  getType(id: number): string | undefined {
    const slot = this.slots.get(id);
    return slot < 0 ? undefined : this._types[slot];
  }

  getRefs(id: number): RefBuffer | null {
    const slot = this.slots.get(id);
    if (slot < 0) return null;
    const start = this._refStart.get(slot);
    return this._refBuf.subarray(start, start + this._refLen.get(slot));
  }

  getRaw(id: number): string | undefined {
    return this.specialRaws.get(id);
  }

  getAll(types: Set<string>) {
    const allElementIds = new Set<number>();
    for (const id of this.ids) {
      const type = this.getType(id);
      if (type && types.has(type)) allElementIds.add(id);
    }
    return allElementIds;
  }

  free(): void {
    // Deliberately null-out fields to reclaim memory before the write pass
    /* eslint-disable @typescript-eslint/no-explicit-any */
    (this as any).ids = null;
    (this as any)._ids = null;
    (this as any)._types = null;
    (this as any)._refBuf = null;
    (this as any)._refStart = null;
    (this as any)._refLen = null;
    (this as any).specialRaws = null;
  }
}

// ---------------------------------------------------------------------------
// Collect all ids referenced by a given id, recursively.
// Stops at element boundaries to avoid pulling in other groups' elements.
// ---------------------------------------------------------------------------
function collectDeps(
  startId: number,
  index: LineIndex,
  visited: Set<number>,
  allElementIds: Set<number>,
): void {
  const stack = [startId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    const refs = index.getRefs(id);
    // No refs entry means no line defines this id: it was only ever REFERENCED,
    // by a dangling `#N` or by a `#` inside a quoted string. Nothing is written
    // for it, so it must not enter `visited` — that set is the group's id list,
    // reported to the caller and used to size id-indexed maps.
    if (!refs) continue;
    visited.add(id);
    for (let i = 0; i < refs.length; i++) {
      const refId = refs[i];
      if (visited.has(refId)) continue;
      if (allElementIds.has(refId)) continue;
      stack.push(refId);
    }
  }
}

function collectDepsAll(
  startId: number,
  index: LineIndex,
  visited: Set<number>,
): void {
  const stack = [startId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    const refs = index.getRefs(id);
    // Undefined id — see collectDeps.
    if (!refs) continue;
    visited.add(id);
    for (let i = 0; i < refs.length; i++) {
      if (!visited.has(refs[i])) stack.push(refs[i]);
    }
  }
}

// ---------------------------------------------------------------------------
// Build void/fill coupling map
// ---------------------------------------------------------------------------
function buildVoidFillMap(index: LineIndex): VoidFillMap {
  const wallToOpenings = new Map<number, Set<number>>();
  const openingToWall = new Map<number, number>();
  const openingToFillers = new Map<number, Set<number>>();
  const fillerToOpening = new Map<number, number>();
  const relLineIds = new Map<number, Set<number>>();

  for (const id of index.ids) {
    const type = index.getType(id);
    if (!type) continue;

    if (type === "IFCRELVOIDSELEMENT") {
      const raw = index.getRaw(id);
      const argsStr = extractArgsString(raw);
      if (argsStr) {
        const args = splitIfcArgs(argsStr);
        if (args.length >= 6) {
          const wallId = parseHashRef(args[4]);
          const openingId = parseHashRef(args[5]);
          if (wallId && openingId) {
            if (!wallToOpenings.has(wallId))
              wallToOpenings.set(wallId, new Set());
            wallToOpenings.get(wallId)!.add(openingId);
            openingToWall.set(openingId, wallId);
            addToSetMap(relLineIds, wallId, id);
            addToSetMap(relLineIds, openingId, id);
          }
        }
      }
    } else if (type === "IFCRELFILLSELEMENT") {
      const raw = index.getRaw(id);
      const argsStr = extractArgsString(raw);
      if (argsStr) {
        const args = splitIfcArgs(argsStr);
        if (args.length >= 6) {
          const openingId = parseHashRef(args[4]);
          const fillerId = parseHashRef(args[5]);
          if (openingId && fillerId) {
            if (!openingToFillers.has(openingId))
              openingToFillers.set(openingId, new Set());
            openingToFillers.get(openingId)!.add(fillerId);
            fillerToOpening.set(fillerId, openingId);
            addToSetMap(relLineIds, openingId, id);
            addToSetMap(relLineIds, fillerId, id);
          }
        }
      }
    }
  }

  return {
    wallToOpenings,
    openingToWall,
    openingToFillers,
    fillerToOpening,
    relLineIds,
  };
}

function buildAggregateMap(
  index: LineIndex,
  allElementIds: Set<number>,
): AggregateMap {
  const parentToChildren = new Map<number, Set<number>>();
  const childToParent = new Map<number, number>();
  const aggregateRelIds = new Map<number, Set<number>>();

  for (const id of index.ids) {
    const type = index.getType(id);
    // A nested element (e.g. a port of a flow segment, or an IFC2X3 port
    // connected to its element) stays with its host like an aggregated one
    // (#374).
    const portToElement = type === "IFCRELCONNECTSPORTTOELEMENT";
    if (type !== "IFCRELAGGREGATES" && type !== "IFCRELNESTS" && !portToElement) {
      continue;
    }

    const raw = index.getRaw(id);
    const argsStr = extractArgsString(raw);
    if (!argsStr) continue;
    const args = splitIfcArgs(argsStr);
    if (args.length < 6) continue;

    const parentId = parseHashRef(args[portToElement ? 5 : 4]);
    if (!parentId || !allElementIds.has(parentId)) continue;

    const childRefs = extractRefs(args[portToElement ? 4 : 5]);
    const elementChildren = childRefs.filter((r) => allElementIds.has(r));
    if (elementChildren.length === 0) continue;

    if (!parentToChildren.has(parentId))
      parentToChildren.set(parentId, new Set());
    for (const cid of elementChildren) {
      parentToChildren.get(parentId)!.add(cid);
      childToParent.set(cid, parentId);
      addToSetMap(aggregateRelIds, parentId, id);
      addToSetMap(aggregateRelIds, cid, id);
    }
  }

  return { parentToChildren, childToParent, aggregateRelIds };
}

function traverseSpatialStructure(index: LineIndex, spatialTypes: Set<string>) {
  const spatialIds = new Set<number>();
  for (const id of index.ids) {
    const type = index.getType(id);
    if (type && spatialTypes.has(type)) spatialIds.add(id);
  }
  const sharedIds = new Set<number>();
  for (const sid of spatialIds) {
    collectDepsAll(sid, index, sharedIds);
  }
  for (const id of index.ids) {
    const type = index.getType(id);
    if (type === "IFCRELAGGREGATES") {
      const raw = index.getRaw(id);
      const argsStr = extractArgsString(raw);
      if (argsStr) {
        const args = splitIfcArgs(argsStr);
        if (args.length >= 6) {
          const relatingId = parseHashRef(args[4]);
          if (relatingId && spatialIds.has(relatingId)) {
            const listRefs = extractRefs(args[5]);
            if (listRefs.every((r) => spatialIds.has(r))) {
              collectDepsAll(id, index, sharedIds);
            }
          }
        }
      }
    }
  }
  return sharedIds;
}

function addToSetMap(
  map: Map<number, Set<number>>,
  key: number,
  value: number,
): void {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key)!.add(value);
}

// ---------------------------------------------------------------------------
// Cluster elements that must stay together (void/fill + aggregation)
// ---------------------------------------------------------------------------
function getCluster(
  elementId: number,
  vfMap: VoidFillMap,
  aggMap: AggregateMap,
): Set<number> {
  const cluster = new Set([elementId]);
  const queue = [elementId];

  while (queue.length > 0) {
    const eid = queue.shift()!;
    expandVoidFill(eid, vfMap, cluster, queue);
    expandAggregate(eid, aggMap, cluster, queue);
  }

  return cluster;
}

function expandVoidFill(
  eid: number,
  vfMap: VoidFillMap,
  cluster: Set<number>,
  queue: number[],
): void {
  function addIfNew(id: number): void {
    if (!cluster.has(id)) {
      cluster.add(id);
      queue.push(id);
    }
  }

  const openings = vfMap.wallToOpenings.get(eid);
  if (openings) {
    for (const oid of openings) {
      addIfNew(oid);
      const fillers = vfMap.openingToFillers.get(oid);
      if (fillers) for (const fid of fillers) addIfNew(fid);
    }
  }

  const oid2 = vfMap.fillerToOpening.get(eid);
  if (oid2) {
    addIfNew(oid2);
    const wallId = vfMap.openingToWall.get(oid2);
    if (wallId) addIfNew(wallId);
  }

  const wallId2 = vfMap.openingToWall.get(eid);
  if (wallId2) addIfNew(wallId2);
}

function expandAggregate(
  eid: number,
  aggMap: AggregateMap,
  cluster: Set<number>,
  queue: number[],
): void {
  function addIfNew(id: number): void {
    if (!cluster.has(id)) {
      cluster.add(id);
      queue.push(id);
    }
  }

  const children = aggMap.parentToChildren.get(eid);
  if (children) {
    for (const cid of children) addIfNew(cid);
  }

  const parentId = aggMap.childToParent.get(eid);
  if (parentId) {
    addIfNew(parentId);
    const siblings = aggMap.parentToChildren.get(parentId);
    if (siblings) {
      for (const sid of siblings) addIfNew(sid);
    }
  }
}

// ---------------------------------------------------------------------------
// Build reverse style maps
// ---------------------------------------------------------------------------
function buildStyleMaps(index: LineIndex): StyleMaps {
  const geomToStyledItems = new Map<number, number[]>();
  const materialToDefReps = new Map<number, number[]>();

  for (const id of index.ids) {
    const type = index.getType(id);
    if (!type) continue;

    if (type === "IFCSTYLEDITEM") {
      const raw = index.getRaw(id);
      const argsStr = extractArgsString(raw);
      if (!argsStr) continue;
      const args = splitIfcArgs(argsStr);
      if (args.length >= 1) {
        const geomRef = parseHashRef(args[0]);
        if (geomRef) {
          if (!geomToStyledItems.has(geomRef))
            geomToStyledItems.set(geomRef, []);
          geomToStyledItems.get(geomRef)!.push(id);
        }
      }
    } else if (type === "IFCMATERIALDEFINITIONREPRESENTATION") {
      const raw = index.getRaw(id);
      const argsStr = extractArgsString(raw);
      if (!argsStr) continue;
      const args = splitIfcArgs(argsStr);
      if (args.length >= 4) {
        const matRef = parseHashRef(args[3]);
        if (matRef) {
          if (!materialToDefReps.has(matRef)) materialToDefReps.set(matRef, []);
          materialToDefReps.get(matRef)!.push(id);
        }
      }
    }
  }

  return { geomToStyledItems, materialToDefReps };
}

function resolveStyles(
  fileIds: Set<number>,
  index: LineIndex,
  styleMaps: StyleMaps,
  allElementIds: Set<number>,
): void {
  for (const [geomId, styledItemIds] of styleMaps.geomToStyledItems) {
    if (fileIds.has(geomId)) {
      for (const sid of styledItemIds) {
        collectDeps(sid, index, fileIds, allElementIds);
      }
    }
  }
  for (const [matId, defRepIds] of styleMaps.materialToDefReps) {
    if (fileIds.has(matId)) {
      for (const mid of defRepIds) {
        collectDeps(mid, index, fileIds, allElementIds);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Relationship rewriting per group
// ---------------------------------------------------------------------------

/**
 * Parses a relationship (or layer assignment) line for per-group rewriting.
 * Returns null when the line cannot be rewritten or references no element:
 * those are placed by {@link includeUnassigned} instead.
 */
function parseRelEntry(
  id: number,
  type: string,
  raw: string | undefined,
  listIdx: number,
  index: LineIndex,
  allElementIds: Set<number>,
): RelEntry | null {
  const argsStr = extractArgsString(raw);
  if (!argsStr) return null;
  const args = splitIfcArgs(argsStr);
  if (listIdx < 0 || args.length <= listIdx) return null;
  const idMatch = raw!.match(/^(#\d+\s*=\s*)/);
  if (!idMatch) return null;

  const isList = args[listIdx].trim().startsWith("(");
  const listRefs = isList ? extractRefs(args[listIdx]) : [];
  const elementListRefs = listRefs.filter((r) => allElementIds.has(r));
  const requiredRefs: number[] = [];
  const depRefs: number[] = [];
  const relRefArgs: { index: number; ref: number }[] = [];

  for (let i = 0; i < args.length; i++) {
    // A list with elements is written with the group's elements only, so
    // its other members are not dependencies. A list without elements is
    // written as it is, so its members are.
    if (i === listIdx && isList && elementListRefs.length > 0) continue;
    const single = parseHashRef(args[i]);
    for (const r of extractRefs(args[i], id)) {
      if (allElementIds.has(r)) {
        requiredRefs.push(r);
      } else if (single === r && index.getType(r)?.startsWith("IFCREL")) {
        relRefArgs.push({ index: i, ref: r });
      } else {
        depRefs.push(r);
      }
    }
  }

  if (elementListRefs.length === 0 && requiredRefs.length === 0) return null;

  return {
    id,
    type,
    args,
    listIdx,
    listRefs,
    idPrefix: idMatch[1],
    isList,
    elementListRefs,
    requiredRefs,
    depRefs,
    relRefArgs,
  };
}

/**
 * The arguments of `rel` as written into a group with these elements, or null
 * if the group must not get it: it lacks one of the elements the relationship
 * needs, or none of the list's elements is in it.
 */
function relArgsForGroup(
  rel: RelEntry,
  groupElementIds: Set<number>,
): string[] | null {
  for (const r of rel.requiredRefs) {
    if (!groupElementIds.has(r)) return null;
  }
  if (rel.elementListRefs.length === 0) return rel.args;
  const filtered = rel.elementListRefs.filter((r) => groupElementIds.has(r));
  if (filtered.length === 0) return null;
  const newArgs = [...rel.args];
  newArgs[rel.listIdx] = `(${filtered.map((r) => `#${r}`).join(",")})`;
  return newArgs;
}

const relLine = (rel: RelEntry, args: string[]) =>
  `${rel.idPrefix}${rel.type}(${args.join(",")});`;

// ---------------------------------------------------------------------------
// STEP comments
// ---------------------------------------------------------------------------

/**
 * Removes `/* ... *\/` comments from the physical lines of a DATA section,
 * keeping track of comments that span lines. Text inside string literals is
 * left alone. Lines without a comment are returned as they are (#376).
 */
class StepCommentStripper {
  private inComment = false;

  strip(line: string): string {
    if (!this.inComment && line.indexOf("/*") === -1) return line;
    let out = "";
    let inString = false;
    let i = 0;
    while (i < line.length) {
      if (this.inComment) {
        const end = line.indexOf("*/", i);
        if (end === -1) return out;
        this.inComment = false;
        i = end + 2;
        continue;
      }
      const c = line.charCodeAt(i);
      if (c === 39) {
        // A quote. A doubled quote inside a string toggles twice.
        inString = !inString;
      } else if (!inString && c === 47 && line.charCodeAt(i + 1) === 42) {
        // The start of a comment.
        this.inComment = true;
        i += 2;
        continue;
      }
      out += line[i];
      i++;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Size of a cluster (opt-in balanceBy: "size")
// ---------------------------------------------------------------------------

/**
 * Number of lines a cluster needs: its elements and everything they reference,
 * stopping at other elements and leaving out the shared lines (#379).
 */
function clusterWeight(
  cluster: Set<number>,
  index: LineIndex,
  sharedIds: Set<number>,
  allElementIds: Set<number>,
): number {
  const visited = new Set<number>();
  const stack = [...cluster];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (visited.has(id) || sharedIds.has(id)) continue;
    const refs = index.getRefs(id);
    if (!refs) continue;
    visited.add(id);
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i];
      if (visited.has(r)) continue;
      if (allElementIds.has(r) && !cluster.has(r)) continue;
      stack.push(r);
    }
  }
  return visited.size;
}

// ---------------------------------------------------------------------------
// Lines that no part received (#375)
// ---------------------------------------------------------------------------

/**
 * Writes every line that no group received into the groups it fits, with its
 * dependencies: project level data (georeferencing, declarations, property
 * sets of spatial elements, groups of groups, currency relationships...) goes
 * to every group, like the spatial structure. A line that points at lines of
 * some groups only (e.g. material properties, or a layer assignment of
 * representations) goes to the groups that hold them, with its list filtered
 * to what each group holds. Relationships between elements of different
 * groups cannot be written anywhere without a dangling reference; they are
 * reported through `warn`.
 */
function includeUnassigned(
  index: LineIndex,
  groupsData: GroupData[],
  allElementIds: Set<number>,
  crossGroupRelIds: Set<number>,
  listArgIndex: (ifcType: string) => number | undefined,
  warn: (message: string, id: number, type?: string) => void,
): void {
  if (groupsData.length === 0) return;

  const covered = new Uint8Array(index.slots.size);
  for (const groupData of groupsData) {
    for (const id of groupData.fileIds) {
      const slot = index.slots.get(id);
      if (slot >= 0) covered[slot] = 1;
    }
  }

  const groupCount = (id: number) => {
    let count = 0;
    for (const groupData of groupsData) {
      if (groupData.fileIds.has(id)) count++;
    }
    return count;
  };

  for (const id of index.ids) {
    if (covered[index.slots.get(id)]) continue;
    // Pulled in as a dependency of an earlier unassigned line.
    if (groupCount(id) > 0) continue;
    if (allElementIds.has(id)) continue;
    const type = index.getType(id);

    if (crossGroupRelIds.has(id)) {
      warn(
        `#${id} (${type}) relates elements that are in different parts, so it is in none of them`,
        id,
        type,
      );
      continue;
    }

    // A config that returns no list index for a relationship type drops it.
    const rewritable = type !== undefined && shouldRewriteType(type);
    const listIdx = rewritable ? (listArgIndex(type!) ?? -1) : -1;
    if (rewritable && listIdx < 0) continue;

    const refs = Array.from(index.getRefs(id) ?? []);
    // A ref is local when only some groups hold it.
    const local = refs.map((r) => {
      const count = groupCount(r);
      return count > 0 && count < groupsData.length;
    });

    let args: string[] | null = null;
    let listRefs = new Set<number>();
    let idPrefix = "";
    if (rewritable) {
      const raw = index.getRaw(id);
      const argsStr = extractArgsString(raw);
      const prefix = raw?.match(/^(#\d+\s*=\s*)/);
      if (argsStr && prefix) {
        const parsed = splitIfcArgs(argsStr);
        if (parsed.length > listIdx && parsed[listIdx].trim().startsWith("(")) {
          args = parsed;
          listRefs = new Set(extractRefs(parsed[listIdx]));
          idPrefix = prefix[1];
        }
      }
    }
    const localRefs = new Set(refs.filter((_, i) => local[i]));
    const hasLocalListMembers = refs.some((r, i) => local[i] && listRefs.has(r));

    let placed = false;
    for (const groupData of groupsData) {
      let fits = true;
      for (let i = 0; i < refs.length && fits; i++) {
        if (!local[i] || groupData.fileIds.has(refs[i])) continue;
        // A list member of another group is left out of this group's copy.
        if (!(hasLocalListMembers && listRefs.has(refs[i]))) fits = false;
      }
      if (!fits) continue;

      if (args && hasLocalListMembers) {
        const kept = extractRefs(args[listIdx]).filter(
          (r) => !localRefs.has(r) || groupData.fileIds.has(r),
        );
        if (!kept.some((r) => localRefs.has(r))) continue;
        const newArgs = [...args];
        newArgs[listIdx] = `(${kept.map((r) => `#${r}`).join(",")})`;
        groupData.rewrittenLines.set(
          id,
          `${idPrefix}${type}(${newArgs.join(",")});`,
        );
        groupData.fileIds.add(id);
        for (let i = 0; i < newArgs.length; i++) {
          if (i === listIdx) continue;
          for (const r of extractRefs(newArgs[i], id)) {
            collectDeps(r, index, groupData.fileIds, allElementIds);
          }
        }
      } else {
        collectDeps(id, index, groupData.fileIds, allElementIds);
      }
      placed = true;
    }

    if (!placed) {
      warn(
        `#${id} (${type}) references lines that are in different parts, so it is in none of them`,
        id,
        type,
      );
    }
  }

  for (const groupData of groupsData) groupData.totalIds = groupData.fileIds.size;
}

/**
 * Writes `$` for a ref to another relationship that a group does not hold
 * (e.g. the CorrespondingBoundary of a space boundary whose partner went to
 * another part), so no part points at a missing line (#374).
 */
function dropMissingRelRefs(
  rels: RelEntry[],
  fileIds: Set<number>,
  groupElementIds: Set<number>,
  rewrittenLines: Map<number, string>,
): void {
  for (const rel of rels) {
    if (rel.relRefArgs.length === 0 || !fileIds.has(rel.id)) continue;
    const missing = rel.relRefArgs.filter(({ ref }) => !fileIds.has(ref));
    if (missing.length === 0) continue;
    const args = relArgsForGroup(rel, groupElementIds);
    if (!args) continue;
    const newArgs = [...args];
    for (const { index } of missing) newArgs[index] = "$";
    rewrittenLines.set(rel.id, relLine(rel, newArgs));
  }
}

// ---------------------------------------------------------------------------
// Main split logic
// ---------------------------------------------------------------------------

/**
 * Maps every parsed IFC id to the groups whose output file must contain it.
 *
 * Laid out CSR-style — `starts` slices into a flat `members` array — rather
 * than as one bit per group in a `Uint32Array`, so the number of groups is not
 * capped at 32. Lookup is a `subarray` view: O(1) and allocation-free, which
 * matters because the write pass calls it once per data line.
 *
 * `starts` has one entry per parsed line (its slot), not one per possible id,
 * so it is sized by the file and not by the highest id in it.
 */
class IdGroupIndex {
  private readonly starts: Uint32Array;
  private readonly members: Uint32Array;
  private readonly slots: IdSlots;

  constructor(groupsData: GroupData[], slots: IdSlots) {
    // Pass 1 — count each id's memberships into starts[slot + 1], so the
    // prefix sum below leaves starts[slot] holding the id's own start offset.
    const starts = new Uint32Array(slots.size + 1);
    let total = 0;
    for (const groupData of groupsData) {
      for (const id of groupData.fileIds) {
        const slot = slots.get(id);
        if (slot < 0) continue; // dangling ref, no line to emit
        starts[slot + 1] += 1;
        total += 1;
      }
    }
    for (let i = 1; i < starts.length; i++) starts[i] += starts[i - 1];

    // Pass 2 — place positions. `members` holds indices into `groupsData`, not
    // `GroupData.groupId`, so it stays aligned with the writers array, which is
    // built from `groupsData` the same way.
    const members = new Uint32Array(total);
    const cursor = starts.slice();
    for (let g = 0; g < groupsData.length; g++) {
      for (const id of groupsData[g].fileIds) {
        const slot = slots.get(id);
        if (slot < 0) continue;
        members[cursor[slot]] = g;
        cursor[slot] += 1;
      }
    }

    this.starts = starts;
    this.members = members;
    this.slots = slots;
  }

  /**
   * Positions in `groupsData` of the groups that include `id`, ascending.
   * Empty if none.
   */
  groupsOf(id: number): Uint32Array {
    const slot = this.slots.get(id);
    if (slot < 0) return new Uint32Array(0);
    return this.members.subarray(this.starts[slot], this.starts[slot + 1]);
  }
}

async function emitSplitLine(
  writers: WritableStreamDefaultWriter[],
  raw: string,
  groupsData: GroupData[],
  idGroups: IdGroupIndex,
): Promise<void> {
  if (raw.charCodeAt(0) !== 35) return; // '#'
  let id = 0;
  for (let i = 1; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      id = id * 10 + (c - 48);
    } else {
      break;
    }
  }
  if (id === 0) return;

  const groups = idGroups.groupsOf(id);
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const line = groupsData[g].rewrittenLines.get(id) ?? raw;
    await writers[g].write(`${line}\n`);
  }
}

async function emitExtractLine(
  writer: WritableStreamDefaultWriter,
  raw: string,
  includeSet: Set<number>,
  rewrittenLines: Map<number, string>,
): Promise<void> {
  if (raw.charCodeAt(0) !== 35) return; // '#'
  let id = 0;
  for (let i = 1; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      id = id * 10 + (c - 48);
    } else {
      break;
    }
  }
  if (id === 0 || !includeSet.has(id)) return;
  const line = rewrittenLines.get(id) ?? raw;
  await writer.write(`${line}\n`);
}

/**
 * Abort every writer, swallowing secondary failures so the original error is
 * the one that propagates. Aborting an already closed writer rejects — that is
 * expected and ignored.
 */
async function abortWriters(
  writers: WritableStreamDefaultWriter[],
  reason?: unknown,
): Promise<void> {
  await Promise.allSettled(writers.map(async (writer) => writer.abort(reason)));
}

/**
 * Splits large IFC files into smaller valid IFC files, or extracts a set of
 * building elements into a new one, streaming the input so the whole file
 * never has to be held as text in memory.
 *
 * Each output file is a valid IFC containing its share of elements plus all
 * shared infrastructure (spatial structure, geometry, materials, properties).
 * Coupled elements (wall + opening + door, roof + slabs) are kept together.
 *
 * File access goes through an {@link IfcSplitterIO}, so the same class works in
 * Node.js, in the browser or against any other storage.
 */
export class IfcSplitter {
  protected readonly io: IfcSplitterIO;
  protected readonly config: IfcSplitterResolvedConfig;
  protected readonly eventTarget: EventTarget;

  /**
   * @param ifcSplitterIO - How to read the input file and write the output
   * files.
   * @param config - Which IFC types to treat as elements and spatial structure,
   * and how to read relationship lists. Defaults apply to anything left out.
   */
  constructor(ifcSplitterIO: IfcSplitterIO, config: IfcSplitterConfig = {}) {
    this.io = ifcSplitterIO;
    this.config = {
      elementTypes: new Set(config.elementTypes ?? ELEMENT_TYPES),
      spatialTypes: new Set(config.spatialTypes ?? SPATIAL_TYPES),
      listArgIndex: config.listArgIndex ?? listIdxByType,
      balanceBy: config.balanceBy ?? "elements",
    };
    this.eventTarget = new EventTarget();
  }

  /**
   * Fires from `split` and `extract` each time a stage finishes, with the time
   * it took.
   */
  readonly onProgress = new Event<IfcSplitterProgressEvent>();

  /**
   * Fires from `split` once the content of every output file is resolved, just
   * before the files are written.
   */
  readonly onSplitsResolved = new Event<IfcSplitterGroupsEvent>();

  /**
   * Fires from `extract` when an id is missing or has a wrong type
   */
  readonly onExtractWarning = new Event<IfcSplitterWarningEvent>();

  /**
   * Fires from `split` for each line that could not be written into any part
   * without pointing at a line of another part, e.g. a relationship between
   * two elements that ended up in different parts.
   */
  readonly onSplitWarning = new Event<IfcSplitterWarningEvent>();

  /**
   * Split an IFC file into N roughly equal groups of building elements.
   *
   * Each output file is a valid IFC containing its share of elements plus all
   * shared infrastructure (spatial structure, geometry, materials, properties).
   * Coupled elements (wall + opening + door, roof + slabs) are kept together.
   *
   * @param inputPath - Absolute or relative path to the source IFC file.
   * @param numGroups - Number of output files to produce. Not capped by the
   * splitter, but note that the write pass holds one open writer per non-empty
   * group, so the practical ceiling is the process' file descriptor limit.
   * @param outputPath - Given `groupId` returns output file path.
   * @returns a map keyed by {@link GroupData.groupId} with the path of each
   * written file and the IFC ids it contains. Empty groups have no entry.
   * @throws {RangeError} if `numGroups` is not a positive integer.
   */
  async split(
    inputPath: string,
    numGroups: number,
    outputPath: (groupId: number) => string,
  ): Promise<Map<number, { path: string; ids: Set<number> }>> {
    if (!Number.isInteger(numGroups) || numGroups < 1) {
      throw new RangeError(
        `numGroups must be a positive integer, received ${numGroups}`,
      );
    }

    // 1. Parse
    const parseStart = performance.now();
    const { header, footer, index } = await this.parseIfc(inputPath);
    this.emitProgressEvent("parse", parseStart);

    // 2. Identify spatial structure (shared in all files)
    const spatialStart = performance.now();
    const sharedIds = traverseSpatialStructure(index, this.config.spatialTypes);
    this.emitProgressEvent("spatial", spatialStart);

    // 3. Build void/fill coupling map
    const voidFillStart = performance.now();
    const vfMap = buildVoidFillMap(index);
    this.emitProgressEvent("void-fill", voidFillStart);

    // 3b. Build reverse style maps
    const styleMapsStart = performance.now();
    const styleMaps = buildStyleMaps(index);
    this.emitProgressEvent("style-maps", styleMapsStart);

    // 4. Identify all building elements
    const classifyStart = performance.now();
    const allElementIds = index.getAll(this.config.elementTypes);
    this.emitProgressEvent("classify", classifyStart);

    // 4b. Build aggregation map
    const aggregateStart = performance.now();
    const aggMap = buildAggregateMap(index, allElementIds);
    this.emitProgressEvent("aggregate", aggregateStart);

    // 5. Build clusters
    const clusterStart = performance.now();
    const clusters: Set<number>[] = [];
    const assigned = new Set<number>();
    for (const eid of allElementIds) {
      if (assigned.has(eid)) continue;
      const cluster = getCluster(eid, vfMap, aggMap);
      const elementCluster = new Set<number>();
      for (const cid of cluster) {
        if (allElementIds.has(cid)) {
          elementCluster.add(cid);
          assigned.add(cid);
        }
      }
      clusters.push(elementCluster);
    }
    assigned.clear();
    this.emitProgressEvent("cluster", clusterStart);

    // 6. Distribute clusters into N groups (greedy bin packing)
    const distributeStart = performance.now();
    const groups: Set<number>[] = Array.from(
      { length: numGroups },
      () => new Set(),
    );
    // Opt-in (#379): weigh clusters by the lines they need instead of by
    // their number of elements.
    const weights =
      this.config.balanceBy === "size"
        ? clusters.map((cluster) =>
            clusterWeight(cluster, index, sharedIds, allElementIds),
          )
        : clusters.map((cluster) => cluster.size);
    const clusterOrder = clusters
      .map((_, i) => i)
      .sort((a, b) => weights[b] - weights[a]);
    const groupSizes = new Array<number>(numGroups).fill(0);

    for (const ci of clusterOrder) {
      let minIdx = 0;
      for (let g = 1; g < numGroups; g++) {
        if (groupSizes[g] < groupSizes[minIdx]) minIdx = g;
      }
      for (const id of clusters[ci]) groups[minIdx].add(id);
      groupSizes[minIdx] += weights[ci];
    }
    this.emitProgressEvent("distribute", distributeStart);

    // 7. Pre-parse all relationship lines that need per-group rewriting.
    const relationsStart = performance.now();
    const relEntries = this.parseRelEntries(index, allElementIds);
    this.emitProgressEvent("relations", relationsStart);

    // 8. Resolve deps for all groups
    const resolveStart = performance.now();
    const groupsData: GroupData[] = [];

    for (let g = 0; g < numGroups; g++) {
      const groupElementIds = groups[g];
      // A group gets nothing when there are fewer clusters than `numGroups`.
      // Such a group produces no entry and no output file, so `groupsData` is
      // dense and every consumer correlates via `groupId` rather than position.
      if (groupElementIds.size === 0) continue;

      const fileIds = new Set<number>(sharedIds);

      for (const eid of groupElementIds) {
        collectDeps(eid, index, fileIds, allElementIds);
      }

      for (const eid of groupElementIds) {
        const rels = vfMap.relLineIds.get(eid);
        if (rels) {
          for (const rid of rels) {
            collectDeps(rid, index, fileIds, allElementIds);
          }
        }
        const aggRels = aggMap.aggregateRelIds.get(eid);
        if (aggRels) {
          for (const rid of aggRels) {
            collectDeps(rid, index, fileIds, allElementIds);
          }
        }
      }

      resolveStyles(fileIds, index, styleMaps, allElementIds);

      const rewrittenLines = new Map<number, string>();
      for (const rel of relEntries) {
        const args = relArgsForGroup(rel, groupElementIds);
        if (!args) continue;
        if (args !== rel.args) rewrittenLines.set(rel.id, relLine(rel, args));
        fileIds.add(rel.id);
        // Only what this group's copy references: list members of other
        // groups are not pulled in (#372, #374).
        for (const rid of rel.depRefs) {
          collectDeps(rid, index, fileIds, allElementIds);
        }
      }

      const totalIds = fileIds.size;
      groupsData.push({
        groupId: g,
        fileIds,
        rewrittenLines,
        elementCount: groupElementIds.size,
        totalIds,
        filePath: outputPath(g),
      });
    }

    // Lines no group received (#375), and refs to relationships a group
    // lacks (#374).
    const crossGroupRelIds = new Set<number>();
    for (const rel of relEntries) {
      if (!groupsData.some(({ fileIds }) => fileIds.has(rel.id))) {
        crossGroupRelIds.add(rel.id);
      }
    }
    includeUnassigned(
      index,
      groupsData,
      allElementIds,
      crossGroupRelIds,
      this.config.listArgIndex,
      (message, id, type) =>
        this.onSplitWarning.trigger({ message, context: { id, type } }),
    );
    for (const groupData of groupsData) {
      dropMissingRelRefs(
        relEntries,
        groupData.fileIds,
        groups[groupData.groupId],
        groupData.rewrittenLines,
      );
    }

    this.emitProgressEvent("resolve", resolveStart);
    this.onSplitsResolved.trigger({ data: groupsData });

    // Free the index to reclaim memory before the output pass. Its id -> slot
    // table survives: the id -> groups index below is laid out by slot.
    index.free();

    // 9. Invert fileIds into an id -> groups index for O(1) write-phase lookups
    const buildIndexStart = performance.now();
    const idGroups = new IdGroupIndex(groupsData, index.slots);
    this.emitProgressEvent("build-index", buildIndexStart);

    // 10. Second pass: write output files
    const writeStart = performance.now();
    await this.writeSplitOutput(
      inputPath,
      header,
      footer,
      groupsData,
      idGroups,
    );
    this.emitProgressEvent("write", writeStart);

    return new Map(
      groupsData.map(({ groupId, filePath, fileIds }) => [
        groupId,
        { path: filePath, ids: fileIds },
      ]),
    );
  }

  /**
   * Extract specific building elements from an IFC file into a new IFC file.
   *
   * Produces a single valid IFC containing only the requested elements and all
   * of their dependencies (geometry, materials, styles, property sets).
   * Void/fill coupling (wall + opening + door/window) and aggregation
   * (roof + slabs, stair + flights) are automatically expanded so the output
   * stays structurally consistent.
   *
   * @param inputPath  - Absolute or relative path to the source IFC file.
   * @param elementIds - Array of IFC entity IDs (`#id`) for the building elements to extract. Non-element or missing IDs are skipped, each reported through {@link onExtractWarning}.
   * @param outputPath - Path for the output IFC file.
   * @returns the IFC ids written to the output file.
   * @throws {Error} if none of `elementIds` resolves to a building element. No
   * output file is produced in that case.
   */
  async extract(
    inputPath: string,
    elementIds: number[],
    outputPath: string,
  ): Promise<Set<number>> {
    // 1. Parse
    const parseStart = performance.now();
    const { header, footer, index } = await this.parseIfc(inputPath);
    this.emitProgressEvent("parse", parseStart);

    // 2. Identify spatial structure (shared)
    const spatialStart = performance.now();
    const sharedIds = traverseSpatialStructure(index, this.config.spatialTypes);
    this.emitProgressEvent("spatial", spatialStart);

    // 3. Build maps
    const voidFillStart = performance.now();
    const vfMap = buildVoidFillMap(index);
    this.emitProgressEvent("void-fill", voidFillStart);

    const styleMapsStart = performance.now();
    const styleMaps = buildStyleMaps(index);
    this.emitProgressEvent("style-maps", styleMapsStart);

    const classifyStart = performance.now();
    const allElementIds = index.getAll(this.config.elementTypes);
    this.emitProgressEvent("classify", classifyStart);

    // 4. Cluster: expand void/fill + aggregation for requested elements
    const aggregateStart = performance.now();
    const aggMap = buildAggregateMap(index, allElementIds);
    this.emitProgressEvent("aggregate", aggregateStart);

    const clusterStart = performance.now();

    // Validate requested IDs
    const requestedIds = new Set<number>();
    for (const eid of elementIds) {
      if (allElementIds.has(eid)) {
        requestedIds.add(eid);
      } else if (index.has(eid)) {
        const type = index.getType(eid);
        this.onExtractWarning.trigger({
          message: `Skipping #${eid}: type '${type}' is not a building element`,
          context: { id: eid, type },
        });
      } else {
        this.onExtractWarning.trigger({
          message: `Skipping #${eid}: not found`,
          context: { id: eid },
        });
      }
    }
    if (requestedIds.size === 0) {
      throw new Error("No valid element IDs found.");
    }

    const groupElementIds = new Set<number>(requestedIds);
    for (const eid of requestedIds) {
      const cluster = getCluster(eid, vfMap, aggMap);
      for (const cid of cluster) {
        if (allElementIds.has(cid)) groupElementIds.add(cid);
      }
    }
    this.emitProgressEvent("cluster", clusterStart);

    // 5. Rewrite relationship lines
    const relationsStart = performance.now();
    const fileIds = new Set<number>(sharedIds);
    const rewrittenLines = new Map<number, string>();
    const relEntries = this.parseRelEntries(index, allElementIds);
    for (const rel of relEntries) {
      const args = relArgsForGroup(rel, groupElementIds);
      if (!args) continue;
      if (args !== rel.args) rewrittenLines.set(rel.id, relLine(rel, args));
      fileIds.add(rel.id);
      for (const rid of rel.depRefs) {
        collectDeps(rid, index, fileIds, allElementIds);
      }
    }
    this.emitProgressEvent("relations", relationsStart);

    // 6. Collect all dependencies
    const resolveStart = performance.now();
    for (const eid of groupElementIds) {
      collectDeps(eid, index, fileIds, allElementIds);
    }
    for (const eid of groupElementIds) {
      const rels = vfMap.relLineIds.get(eid);
      if (rels) {
        for (const rid of rels) collectDeps(rid, index, fileIds, allElementIds);
      }
      const aggRels = aggMap.aggregateRelIds.get(eid);
      if (aggRels) {
        for (const rid of aggRels)
          collectDeps(rid, index, fileIds, allElementIds);
      }
    }
    resolveStyles(fileIds, index, styleMaps, allElementIds);
    dropMissingRelRefs(relEntries, fileIds, groupElementIds, rewrittenLines);

    this.emitProgressEvent("resolve", resolveStart);

    // 7. Free index, write output
    index.free();

    const writeStart = performance.now();
    const writer = (await this.io.writableStream(outputPath)).getWriter();
    let closed = false;
    try {
      await writer.write(`${header.join("\n")}\n`);

      let section: "header" | "data" | "footer" = "header";
      let accumulator = "";
      const comments = new StepCommentStripper();

      await this.forEachLine(inputPath, async (line: string) => {
        if (section === "header") {
          if (line.trim() === "DATA;") section = "data";
          return;
        }
        if (section === "data") {
          const trimmed = comments.strip(line).trim();
          if (!trimmed) return;
          if (trimmed === "ENDSEC;") {
            if (accumulator) {
              await emitExtractLine(
                writer,
                accumulator,
                fileIds,
                rewrittenLines,
              );
              accumulator = "";
            }
            section = "footer";
            return;
          }

          if (!accumulator && trimmed.charCodeAt(trimmed.length - 1) === 59) {
            await emitExtractLine(writer, trimmed, fileIds, rewrittenLines);
            return;
          }

          accumulator += (accumulator ? " " : "") + trimmed;
          if (accumulator.charCodeAt(accumulator.length - 1) === 59) {
            await emitExtractLine(writer, accumulator, fileIds, rewrittenLines);
            accumulator = "";
          }
        }
      });

      await writer.write(`${footer.join("\n")}\n`);
      await writer.close();
      closed = true;
    } finally {
      // Reading or writing may reject mid-stream; release the sink either way.
      if (!closed) await abortWriters([writer]);
    }
    this.emitProgressEvent("write", writeStart);

    return fileIds;
  }

  /**
   * Pre-parses every relationship line that references elements, for
   * per-group rewriting.
   */
  private parseRelEntries(
    index: LineIndex,
    allElementIds: Set<number>,
  ): RelEntry[] {
    const relEntries: RelEntry[] = [];
    for (const id of index.ids) {
      const type = index.getType(id);
      if (!type || !shouldRewriteType(type)) continue;
      const listIdx = this.config.listArgIndex(type) ?? -1;
      const rel = parseRelEntry(
        id,
        type,
        index.getRaw(id),
        listIdx,
        index,
        allElementIds,
      );
      if (rel) relEntries.push(rel);
    }
    return relEntries;
  }

  /**
   * Reads an IFC file into its header lines, footer lines and an index of
   * every data line by id. This is the first stage of `split` and `extract`.
   * @param filePath - Path of the IFC file, read through the
   * {@link IfcSplitterIO}.
   */
  async parseIfc(filePath: string): Promise<ParseResult> {
    const header: string[] = [];
    const footer: string[] = [];
    const index = new LineIndex();

    let section: "header" | "data" | "footer" = "header";
    let accumulator = "";
    let lineCount = 0;
    // STEP comments are dropped before statements are joined (#376).
    const comments = new StepCommentStripper();

    await this.forEachLine(filePath, (line: string) => {
      if (section === "header") {
        header.push(line);
        if (line.trim() === "DATA;") section = "data";
        return;
      }
      if (section === "data") {
        const trimmed = comments.strip(line).trim();
        if (!trimmed) return;
        if (trimmed === "ENDSEC;") {
          if (accumulator) {
            const info = extractLineMeta(accumulator);
            if (info) {
              const refs = extractRefs(accumulator, info.id);
              index.set(info.id, info.type, refs, accumulator);
              lineCount++;
            }
            accumulator = "";
          }
          section = "footer";
          footer.push(line);
          return;
        }
        accumulator += (accumulator ? " " : "") + trimmed;
        if (accumulator.charCodeAt(accumulator.length - 1) === 59) {
          // ';'
          const info = extractLineMeta(accumulator);
          if (info) {
            const refs = extractRefs(accumulator, info.id);
            index.set(info.id, info.type, refs, accumulator);
            lineCount++;
          }
          accumulator = "";
        }
        return;
      }
      footer.push(line);
    });

    index.finalize();

    return { header, footer, index };
  }

  /**
   * Chunked file reader — replaces readline (3-5x faster)
   * @param filePath - Path of the file, read through the {@link IfcSplitterIO}.
   * @param callback - Called with each line, awaited before the next one.
   */
  async forEachLine(
    filePath: string,
    callback: (line: string) => void | Promise<void>,
  ): Promise<void> {
    const readableStream = await this.io.readableStream(filePath);

    for await (const line of streamAsyncIterator(readableStream)) {
      await callback(line);
    }
  }

  protected async writeSplitOutput(
    inputPath: string,
    header: string[],
    footer: string[],
    groupsData: GroupData[],
    idGroups: IdGroupIndex,
  ): Promise<void> {
    const headerStr = `${header.join("\n")}\n`;
    const writers = await this.openGroupWriters(groupsData, headerStr);

    let section: "header" | "data" | "footer" = "header";
    let accumulator = "";
    let closed = false;
    const comments = new StepCommentStripper();

    try {
      await this.forEachLine(inputPath, async (line: string) => {
        if (section === "header") {
          if (line.trim() === "DATA;") section = "data";
          return;
        }
        if (section === "data") {
          const trimmed = comments.strip(line).trim();
          if (!trimmed) return;
          if (trimmed === "ENDSEC;") {
            if (accumulator) {
              await emitSplitLine(writers, accumulator, groupsData, idGroups);
              accumulator = "";
            }
            section = "footer";
            return;
          }

          if (!accumulator && trimmed.charCodeAt(trimmed.length - 1) === 59) {
            await emitSplitLine(writers, trimmed, groupsData, idGroups);
            return;
          }

          accumulator += (accumulator ? " " : "") + trimmed;
          if (accumulator.charCodeAt(accumulator.length - 1) === 59) {
            await emitSplitLine(writers, accumulator, groupsData, idGroups);
            accumulator = "";
          }
        }
      });

      const footerStr = `${footer.join("\n")}\n`;
      await Promise.all(
        writers.map(async (writer) => {
          await writer.write(footerStr);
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

  /**
   * Open one writer per non-empty group and prime it with the header. If any
   * writer fails to open, the ones already opened are aborted before rethrowing.
   */
  private async openGroupWriters(
    groupsData: GroupData[],
    headerStr: string,
  ): Promise<WritableStreamDefaultWriter[]> {
    const settled = await Promise.allSettled(
      groupsData.map(async (groupData) => {
        const writer = (
          await this.io.writableStream(groupData.filePath)
        ).getWriter();
        await writer.write(headerStr);
        return writer;
      }),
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

  protected emitProgressEvent(stage: IfcSplitterStage, start: number) {
    this.onProgress.trigger({
      stage,
      timeElapsed: performance.now() - start,
    });
  }
}
