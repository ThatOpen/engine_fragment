/* eslint-disable no-use-before-define */

import type { LineResolver, LineSet } from "web-ifc";
import { Event } from "../event";
// Only types from web-ifc, here and in the modules below: importing the
// splitter must not bundle web-ifc (#378).
import {
  buildClusters,
  clusterWeights,
  couplingRelations,
  type Elements,
} from "./clusters";
import {
  addAll,
  collectDependencies,
  dropMissingRelations,
  includeUnassigned,
  placeRelations,
  readRelations,
  type ReferenceChange,
  type RelationType,
  resolveStyles,
  warmUpStyles,
} from "./groups";
import { sharedLines } from "./lines";
import { indexParts, writeParts } from "./write";

export type { ReferenceChange } from "./groups";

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
 * Where an {@link IfcSplitter} writes its output, so that it runs in any
 * environment that can provide a stream for a path. The input is a
 * `LineResolver` of web-ifc, which reads a `Blob`, a `File` or a callback.
 */
export interface IfcSplitterIO {
  /**
   * Opens an output file for writing. The splitter writes each output path
   * once, so implementations should create the file or replace it.
   * @param path
   * @returns a {@link WritableStream} of the bytes of the file. Lines keep the
   * encoding of the input.
   */
  writableStream(path: string): Promise<WritableStream<Uint8Array>>;
}

/** A stage of `split` or `extract`, reported through {@link IfcSplitter.onProgress}. */
export type IfcSplitterStage =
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

/** Per-group output data: the lines to include and the references that change in them. */
export interface GroupData {
  /**
   * The `groupId` this data was resolved for — the value passed to `split`'s
   * `outputPath` callback. Carried explicitly rather than implied by position,
   * because groups that end up with no elements produce no entry at all.
   */
  groupId: number;
  /** The IFC ids of the file: `has`, `size`, and iteration in ascending order. */
  fileIds: LineSet;
  /**
   * Lines that are not the same as in the input, e.g. a relationship that only
   * keeps the elements of this group. All others are copied as they are.
   */
  rewrittenLines: Map<number, ReferenceChange[]>;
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
// Main split logic
// ---------------------------------------------------------------------------

/**
 * Splits large IFC files into smaller valid IFC files, or extracts a set of
 * building elements into a new one, without ever holding the file in memory.
 *
 * Each output file is a valid IFC containing its share of elements plus all
 * shared infrastructure (spatial structure, geometry, materials, properties).
 * Coupled elements (wall + opening + door, roof + slabs) are kept together.
 *
 * The input is a `LineResolver` of web-ifc. It needs an index with references,
 * and can be used for any number of calls, so the file is only indexed once.
 * It must not change in the meantime.
 *
 * @example
 * ```ts
 * const api = new IfcAPI();
 * await api.Init();
 * // a File or Blob; in Node, await fs.openAsBlob(path)
 * const index = await api.CreateLineIndex(file, { references: true });
 * const lines = api.CreateLineResolver(index);
 *
 * const splitter = new IfcSplitter(output);
 * await splitter.split(lines, 4, (groupId) => `part-${groupId}.ifc`);
 * await splitter.extract(lines, [42], "wall.ifc");
 * ```
 */
export class IfcSplitter {
  protected readonly io: IfcSplitterIO;
  protected readonly config: IfcSplitterResolvedConfig;

  /**
   * @param ifcSplitterIO - How to write the output files.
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
   * @param lines - The source file, see {@link IfcSplitter}.
   * @param numGroups - Number of output files to produce. Not capped by the
   * splitter, but note that the write pass holds one open writer per non-empty
   * group, so the practical ceiling is the process' file descriptor limit.
   * @param outputPath - Given `groupId` returns output file path.
   * @returns a map keyed by {@link GroupData.groupId} with the path of each
   * written file and the IFC ids it contains. Empty groups have no entry.
   * @throws {RangeError} if `numGroups` is not a positive integer.
   * @throws {Error} if the index of `lines` has no references.
   */
  async split(
    lines: LineResolver,
    numGroups: number,
    outputPath: (groupId: number) => string,
  ): Promise<Map<number, { path: string; ids: LineSet }>> {
    if (!Number.isInteger(numGroups) || numGroups < 1) {
      throw new RangeError(
        `numGroups must be a positive integer, received ${numGroups}`,
      );
    }
    assertReferences(lines);

    // 1. What every file gets, which elements stay together, and styles
    const { shared, elements, coupling, clusterSizes } =
      await this.resolveElements(lines);

    // 2. Distribute clusters into N groups (greedy bin packing)
    const distributeStart = performance.now();
    // Opt-in (#379): weigh clusters by the lines they need instead of by
    // their number of elements.
    const weights =
      this.config.balanceBy === "size"
        ? clusterWeights(lines, elements, clusterSizes, shared)
        : clusterSizes;
    const elementCounts = distribute(
      elements,
      clusterSizes,
      weights,
      numGroups,
    );
    this.emitProgressEvent("distribute", distributeStart);

    // 3. Read the relationships that may have to change per group
    const relationsStart = performance.now();
    const types = this.relationTypes(lines);
    const relations = await readRelations(lines, types, elements);
    this.emitProgressEvent("relations", relationsStart);

    // 4. Resolve deps for all groups
    const resolveStart = performance.now();
    /** By `groupId`. A group without elements has no file and no entry. */
    const groups = elementCounts.map((elementCount, groupId) =>
      elementCount > 0
        ? createGroup(lines, shared, groupId, elementCount, outputPath(groupId))
        : undefined,
    );
    const groupsData = groups.filter(
      (group): group is GroupData => group !== undefined,
    );
    for (const [element, group] of elements) {
      collectDependencies(lines, element, groups[group]!.fileIds, elements);
    }
    for (const { relation, member } of coupling) {
      const group = groups[elements.get(member) ?? -1];
      if (group) collectDependencies(lines, relation, group.fileIds, elements);
    }
    for (const { fileIds } of groupsData) {
      await resolveStyles(lines, fileIds, elements);
    }
    placeRelations(lines, relations, groups, elements);
    // Lines no group received (#375), and refs to relationships a group
    // lacks (#374).
    includeUnassigned(
      lines,
      relations,
      types,
      groupsData,
      elements,
      (message, id, type) =>
        this.onSplitWarning.trigger({ message, context: { id, type } }),
    );
    dropMissingRelations(relations, groups);
    for (const group of groupsData) group.totalIds = group.fileIds.size;
    this.emitProgressEvent("resolve", resolveStart);
    this.onSplitsResolved.trigger({ data: groupsData });

    // 5. Which files each line goes to, for the write pass
    const buildIndexStart = performance.now();
    const parts = indexParts(lines, groupsData);
    this.emitProgressEvent("build-index", buildIndexStart);

    // 6. Write output files
    const writeStart = performance.now();
    await writeParts(this.io, lines, groupsData, parts);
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
   * @param lines - The source file, see {@link IfcSplitter}.
   * @param elementIds - Array of IFC entity IDs (`#id`) for the building elements to extract. Non-element or missing IDs are skipped, each reported through {@link onExtractWarning}.
   * @param outputPath - Path for the output IFC file.
   * @returns the IFC ids written to the output file.
   * @throws {Error} if none of `elementIds` resolves to a building element. No
   * output file is produced in that case.
   * @throws {Error} if the index of `lines` has no references.
   */
  async extract(
    lines: LineResolver,
    elementIds: number[],
    outputPath: string,
  ): Promise<LineSet> {
    assertReferences(lines);

    // 1. What every file gets, which elements stay together, and styles
    const { shared, elements, coupling } = await this.resolveElements(lines);

    // 2. The clusters of the requested elements are group 0, others have none
    const wanted = new Set<number>();
    for (const id of elementIds) {
      const cluster = elements.get(id);
      if (cluster !== undefined) {
        wanted.add(cluster);
      } else if (lines.index.getLineType(id) !== 0) {
        const type = lines.getLineTypeName(id);
        this.onExtractWarning.trigger({
          message: `Skipping #${id}: type '${type}' is not a building element`,
          context: { id, type },
        });
      } else {
        this.onExtractWarning.trigger({
          message: `Skipping #${id}: not found`,
          context: { id },
        });
      }
    }
    if (wanted.size === 0) throw new Error("No valid element IDs found.");
    let elementCount = 0;
    for (const [id, cluster] of elements) {
      const isWanted = wanted.has(cluster);
      if (isWanted) elementCount++;
      elements.set(id, isWanted ? 0 : -1);
    }

    // 3. The relationships first: what they bring in needs its styles too
    const relationsStart = performance.now();
    const group = createGroup(lines, shared, 0, elementCount, outputPath);
    const types = this.relationTypes(lines);
    const relations = await readRelations(lines, types, elements);
    placeRelations(lines, relations, [group], elements);
    this.emitProgressEvent("relations", relationsStart);

    // 4. Collect all dependencies
    const resolveStart = performance.now();
    for (const [element, owner] of elements) {
      if (owner === 0) {
        collectDependencies(lines, element, group.fileIds, elements);
      }
    }
    for (const { relation, member } of coupling) {
      if (elements.get(member) === 0) {
        collectDependencies(lines, relation, group.fileIds, elements);
      }
    }
    await resolveStyles(lines, group.fileIds, elements);
    dropMissingRelations(relations, [group]);
    this.emitProgressEvent("resolve", resolveStart);

    // 5. Write output
    const writeStart = performance.now();
    await writeParts(this.io, lines, [group], indexParts(lines, [group]));
    this.emitProgressEvent("write", writeStart);

    return group.fileIds;
  }

  /**
   * The stages that `split` and `extract` share. Elements come with the number
   * of their cluster, which the caller replaces by their group.
   */
  private async resolveElements(lines: LineResolver) {
    // Identify spatial structure (shared in all files)
    const spatialStart = performance.now();
    const shared = await sharedLines(lines, this.config.spatialTypes);
    this.emitProgressEvent("spatial", spatialStart);

    // Find what couples elements
    const voidFillStart = performance.now();
    const coupling = await couplingRelations(lines, "void-fill");
    this.emitProgressEvent("void-fill", voidFillStart);

    // Find which lines styles belong to
    const styleMapsStart = performance.now();
    await warmUpStyles(lines);
    this.emitProgressEvent("style-maps", styleMapsStart);

    // Identify all building elements
    const classifyStart = performance.now();
    const elements: Elements = new Map();
    const codes = new Set(
      Array.from(this.config.elementTypes, (type) => lines.getTypeCode(type)),
    );
    for (const id of lines.index.getAllLines()) {
      if (codes.has(lines.index.getLineType(id))) elements.set(id, -1);
    }
    this.emitProgressEvent("classify", classifyStart);

    const aggregateStart = performance.now();
    coupling.push(...(await couplingRelations(lines, "aggregate", elements)));
    this.emitProgressEvent("aggregate", aggregateStart);

    const clusterStart = performance.now();
    const clusterSizes = buildClusters(elements, coupling);
    this.emitProgressEvent("cluster", clusterStart);

    return { shared, elements, coupling, clusterSizes };
  }

  /** What the splitter does with the lines of each type that the file has */
  private relationTypes(lines: LineResolver) {
    const types = new Map<number, RelationType>();
    return (id: number): RelationType => {
      const code = lines.index.getLineType(id);
      let type = types.get(code);
      if (!type) {
        const name = lines.getLineTypeName(id);
        const isRewritten = name !== undefined && shouldRewriteType(name);
        type = {
          name,
          isRelation: name?.startsWith("IFCREL") ?? false,
          isRewritten,
          list: isRewritten ? this.config.listArgIndex(name) ?? -1 : -1,
        };
        types.set(code, type);
      }
      return type;
    };
  }

  protected emitProgressEvent(stage: IfcSplitterStage, start: number) {
    this.onProgress.trigger({
      stage,
      timeElapsed: performance.now() - start,
    });
  }
}

function assertReferences(lines: LineResolver) {
  if (lines.index.hasReferences) return;
  throw new Error(
    "The splitter needs an index with references: CreateLineIndex(file, { references: true })",
  );
}

function createGroup(
  lines: LineResolver,
  shared: LineSet,
  groupId: number,
  elementCount: number,
  filePath: string,
): GroupData {
  const fileIds = lines.collect([]);
  addAll(fileIds, shared);
  return {
    groupId,
    fileIds,
    rewrittenLines: new Map(),
    elementCount,
    totalIds: 0,
    filePath,
  };
}

/**
 * Gives each cluster to the group that has the least so far, the heaviest
 * clusters first, and replaces the cluster of each element by its group.
 * @returns the number of elements of each group
 */
function distribute(
  elements: Elements,
  clusterSizes: number[],
  weights: number[],
  numGroups: number,
): number[] {
  const order = weights
    .map((_, i) => i)
    .sort((a, b) => weights[b] - weights[a]);
  const groupWeights = new Array<number>(numGroups).fill(0);
  const elementCounts = new Array<number>(numGroups).fill(0);
  const groupOf = new Array<number>(weights.length);
  for (const cluster of order) {
    let lightest = 0;
    for (let g = 1; g < numGroups; g++) {
      if (groupWeights[g] < groupWeights[lightest]) lightest = g;
    }
    groupOf[cluster] = lightest;
    groupWeights[lightest] += weights[cluster];
    elementCounts[lightest] += clusterSizes[cluster];
  }
  for (const [id, cluster] of elements) elements.set(id, groupOf[cluster]);
  return elementCounts;
}
