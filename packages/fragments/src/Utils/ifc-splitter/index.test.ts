import { readFile } from "fs/promises";
import * as path from "path";
import { expect, test, vi } from "vitest";
import {
  ELEMENT_TYPES,
  IfcSplitter,
  IfcSplitterConfig,
  IfcSplitterGroupsEvent,
  IfcSplitterIO,
  IfcSplitterProgressEvent,
  IfcSplitterWarningEvent,
  listIdxByType,
  SPATIAL_TYPES,
} from ".";
import { SingleThreadedFragmentsModel } from "../../FragmentsModels";
import { IfcImporter } from "../../Importers";
import { IfcSplitterNode } from "./node";

const assetDir = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
);

const webIfcDir = path.dirname(import.meta.resolve("web-ifc"));

const syntheticIfc = (types: string[]) =>
  [
    "ISO-10303-21;",
    "HEADER;",
    "ENDSEC;",
    "DATA;",
    ...types.map(
      (type, i) => `#${i + 1}=${type}('guid${i + 1}',$,$,$,$,$,$,$);`,
    ),
    "ENDSEC;",
    "END-ISO-10303-21;",
  ].join("\n");

const syntheticIfcWithWalls = (wallCount: number) =>
  syntheticIfc(new Array<string>(wallCount).fill("IFCWALL"));

interface SinkState {
  text: string;
  closed: boolean;
  aborted: boolean;
}

/**
 * In-memory {@link IfcSplitterIO}. Captures what each output file received and,
 * when `failOnRead` is set, errors that Nth read partway through so the write
 * pass fails while every output sink is still open.
 */
class MemoryIO implements IfcSplitterIO {
  readonly sinks = new Map<string, SinkState>();

  private reads = 0;

  constructor(
    private readonly source: string,
    private readonly failOnRead = 0,
  ) {}

  async readableStream(): Promise<ReadableStream<string>> {
    this.reads += 1;
    const shouldFail = this.reads === this.failOnRead;
    const lines = this.source.split("\n");
    let i = 0;
    return new ReadableStream<string>({
      pull(controller) {
        if (shouldFail && i === 5) {
          controller.error(new Error("read failed"));
          return;
        }
        if (i >= lines.length) {
          controller.close();
          return;
        }
        controller.enqueue(lines[i]);
        i += 1;
      },
    });
  }

  async writableStream(filePath: string): Promise<WritableStream<string>> {
    const state: SinkState = { text: "", closed: false, aborted: false };
    this.sinks.set(filePath, state);
    return new WritableStream<string>({
      write(chunk) {
        state.text += chunk;
      },
      close() {
        state.closed = true;
      },
      abort() {
        state.aborted = true;
      },
    });
  }
}

/** The config the constructor merged with the defaults */
const mergedConfigOf = (config?: IfcSplitterConfig) =>
  // protected field
  // eslint-disable-next-line dot-notation
  new IfcSplitter(new MemoryIO(""), config)["config"];

test.each<[string, readonly string[]]>([
  ["ELEMENT_TYPES", ELEMENT_TYPES],
  ["SPATIAL_TYPES", SPATIAL_TYPES],
])("%s is frozen", (_, types) => {
  const mutable = types as string[];
  const before = [...types];

  expect(Object.isFrozen(types)).toBe(true);
  // Modules are strict mode, so a write to a frozen array throws instead of
  // failing silently.
  expect(() => mutable.push("IFCMYELEMENT")).toThrow(TypeError);
  expect(() => {
    mutable[0] = "IFCMYELEMENT";
  }).toThrow(TypeError);
  expect(() => mutable.pop()).toThrow(TypeError);
  expect(types).toEqual(before);
});

test.each<[string, IfcSplitterConfig | undefined]>([
  ["is omitted", undefined],
  ["is empty", {}],
  [
    "declares its fields out as undefined",
    {
      elementTypes: undefined,
      spatialTypes: undefined,
      listArgIndex: undefined,
    },
  ],
])("config falls back to the defaults when it %s", (_, config) => {
  const merged = mergedConfigOf(config);

  expect(merged.elementTypes).toEqual(new Set(ELEMENT_TYPES));
  expect(merged.spatialTypes).toEqual(new Set(SPATIAL_TYPES));
  expect(merged.listArgIndex).toBe(listIdxByType);
});

test("config overrides only the fields it declares", () => {
  const elementTypes = ["IFCANNOTATION"];
  const listArgIndex = () => 1;

  const merged = mergedConfigOf({ elementTypes, listArgIndex });

  expect(merged.elementTypes).toEqual(new Set(elementTypes));
  expect(merged.listArgIndex).toBe(listArgIndex);
  expect(merged.spatialTypes).toEqual(new Set(SPATIAL_TYPES));
});

// The merged config has to actually reach the passes that use it, so each
// option is checked against the lines it puts in (or keeps out of) the output.
const linesOf = (state: SinkState | undefined) =>
  [...state!.text.matchAll(/^#\d+=\w+/gm)].map(([line]) => line);

test("elementTypes decides what counts as a splittable element", async () => {
  const source = syntheticIfc(["IFCWALL", "IFCWALL", "IFCANNOTATION"]);
  const [byDefault, extended] = await Promise.all(
    [undefined, { elementTypes: ["IFCANNOTATION"] }].map(async (config) => {
      const io = new MemoryIO(source);
      await new IfcSplitter(io, config).split(
        "in.ifc",
        2,
        (groupId) => `out_${groupId}.ifc`,
      );
      return [...io.sinks.values()].map(linesOf);
    }),
  );

  // What is not an element goes to every part (#375).
  expect(byDefault).toEqual([
    ["#1=IFCWALL", "#3=IFCANNOTATION"],
    ["#2=IFCWALL", "#3=IFCANNOTATION"],
  ]);
  expect(extended).toEqual([["#1=IFCWALL", "#2=IFCWALL", "#3=IFCANNOTATION"]]);
});

test("spatialTypes decides what is shared across every group", async () => {
  // The storey references the first wall: as spatial structure it takes
  // everything it references to every group; otherwise it is an ordinary
  // line that only fits the group of that wall (#375).
  const source = [
    "ISO-10303-21;",
    "HEADER;",
    "ENDSEC;",
    "DATA;",
    "#1=IFCWALL('guid1',$,$,$,$,$,$,$);",
    "#2=IFCWALL('guid2',$,$,$,$,$,$,$);",
    "#3=IFCBUILDINGSTOREY('guid3',$,$,$,$,#1,$,$,$,$);",
    "ENDSEC;",
    "END-ISO-10303-21;",
  ].join("\n");
  const [byDefault, none] = await Promise.all(
    [undefined, { spatialTypes: [] }].map(async (config) => {
      const io = new MemoryIO(source);
      await new IfcSplitter(io, config).split(
        "in.ifc",
        2,
        (groupId) => `out_${groupId}.ifc`,
      );
      return [...io.sinks.values()].map(linesOf);
    }),
  );

  expect(byDefault).toEqual([
    ["#1=IFCWALL", "#3=IFCBUILDINGSTOREY"],
    ["#1=IFCWALL", "#2=IFCWALL", "#3=IFCBUILDINGSTOREY"],
  ]);
  expect(none).toEqual([["#1=IFCWALL", "#3=IFCBUILDINGSTOREY"], ["#2=IFCWALL"]]);
});

test("listArgIndex returning undefined skips the type entirely", async () => {
  const source = [
    "ISO-10303-21;",
    "HEADER;",
    "ENDSEC;",
    "DATA;",
    "#1=IFCWALL('guid1',$,$,$,$,$,$,$);",
    "#2=IFCPROPERTYSET('guid2',$,'Pset',$,(#3));",
    "#3=IFCPROPERTYSINGLEVALUE('P',$,IFCLABEL('v'),$);",
    "#4=IFCRELDEFINESBYPROPERTIES('guid4',$,$,$,(#1),#2);",
    "ENDSEC;",
    "END-ISO-10303-21;",
  ].join("\n");
  const [byDefault, skipped] = await Promise.all(
    [
      undefined,
      {
        // Delegating to the exported default for everything else.
        listArgIndex: (ifcType: string) =>
          ifcType === "IFCRELDEFINESBYPROPERTIES"
            ? undefined
            : listIdxByType(ifcType),
      },
    ].map(async (config) => {
      const io = new MemoryIO(source);
      await new IfcSplitter(io, config).split("in.ifc", 1, () => "out.ifc");
      return linesOf(io.sinks.get("out.ifc"));
    }),
  );

  expect(byDefault).toEqual([
    "#1=IFCWALL",
    "#2=IFCPROPERTYSET",
    "#3=IFCPROPERTYSINGLEVALUE",
    "#4=IFCRELDEFINESBYPROPERTIES",
  ]);
  // The relation itself is dropped. What only it referenced is no longer
  // lost with it: lines no part receives go to every part (#375).
  expect(skipped).toEqual([
    "#1=IFCWALL",
    "#2=IFCPROPERTYSET",
    "#3=IFCPROPERTYSINGLEVALUE",
  ]);
});

test("split releases every output writer when the write pass fails", async () => {
  const io = new MemoryIO(syntheticIfcWithWalls(2), 2);
  const splitter = new IfcSplitter(io);

  await expect(
    splitter.split("in.ifc", 2, (groupId) => `out_${groupId}.ifc`),
  ).rejects.toThrow("read failed");

  expect(io.sinks.size).toBe(2);
  for (const [name, state] of io.sinks) {
    expect(state.aborted, `${name} aborted`).toBe(true);
    expect(state.closed, `${name} closed`).toBe(false);
  }
});

test("extract releases the output writer when the write pass fails", async () => {
  const io = new MemoryIO(syntheticIfcWithWalls(2), 2);
  const splitter = new IfcSplitter(io);

  await expect(splitter.extract("in.ifc", [1], "out.ifc")).rejects.toThrow(
    "read failed",
  );

  expect(io.sinks.get("out.ifc")?.aborted).toBe(true);
  expect(io.sinks.get("out.ifc")?.closed).toBe(false);
});

// Regression: `collectDeps` marked an id visited BEFORE looking up its refs, so
// an id that is only ever referenced — never defined by a line of its own — was
// reported in the group's id set. It cannot be, since nothing is written for it.
test("split never reports an id the source does not define", async () => {
  const source = [
    "ISO-10303-21;",
    "HEADER;",
    "ENDSEC;",
    "DATA;",
    // Dangling reference: no line defines #999.
    "#1=IFCWALL('guid1',$,$,$,$,#999,$,$);",
    // '#' inside a quoted string, which the ref scanner reads as a reference.
    "#2=IFCWALL('guid2 (see #99999)',$,$,$,$,$,$,$);",
    "ENDSEC;",
    "END-ISO-10303-21;",
  ].join("\n");
  const defined = new Set(
    [...source.matchAll(/^#(\d+)=/gm)].map((m) => Number(m[1])),
  );
  const io = new MemoryIO(source);
  const splitter = new IfcSplitter(io);

  const splitMap = await splitter.split(
    "in.ifc",
    2,
    (groupId) => `out_${groupId}.ifc`,
  );

  expect(splitMap.size).toBe(2);
  for (const [groupId, { ids }] of splitMap) {
    const undefined_ = [...ids].filter((id) => !defined.has(id));
    expect(undefined_, `group ${groupId} reports undefined ids`).toEqual([]);
  }
});

// Regression: group membership used to live in a `1 << g` bitmask over a
// Uint32Array, so group 32 aliased group 0, group 33 aliased group 1, and so
// on — silently duplicating elements into the wrong output files.
test.each([1, 32, 33, 64, 100])(
  "split into %i groups keeps every group distinct",
  async (numGroups) => {
    const io = new MemoryIO(syntheticIfcWithWalls(numGroups));
    const splitter = new IfcSplitter(io);

    const splitMap = await splitter.split(
      "in.ifc",
      numGroups,
      (groupId) => `out_${groupId}.ifc`,
    );

    expect(splitMap.size).toBe(numGroups);
    expect(io.sinks.size).toBe(numGroups);

    // One wall per group, and each wall lands in exactly one output file.
    const owners = new Map<number, string[]>();
    for (const [name, state] of io.sinks) {
      expect(state.closed, `${name} closed`).toBe(true);
      const walls = [...state.text.matchAll(/^#(\d+)=IFCWALL/gm)].map((m) =>
        Number(m[1]),
      );
      expect(walls, `${name} wall count`).toHaveLength(1);
      const existing = owners.get(walls[0]) ?? [];
      owners.set(walls[0], [...existing, name]);
    }

    expect(owners.size, "every wall assigned exactly once").toBe(numGroups);
    for (const [wall, files] of owners) {
      expect(files, `#${wall} owners`).toHaveLength(1);
    }
  },
);

// More groups requested than there are element clusters: the surplus groups
// yield no GroupData and no output file at all. `groupId` — not the array
// index — is what ties an entry back to the requested group.
test("split into more groups than clusters skips the empty ones", async () => {
  const wallCount = 3;
  const numGroups = 10;
  const io = new MemoryIO(syntheticIfcWithWalls(wallCount));
  const splitter = new IfcSplitter(io);
  const onSplitsResolved = vi.fn<(event: IfcSplitterGroupsEvent) => unknown>();
  splitter.onSplitsResolved.add(onSplitsResolved);

  const splitMap = await splitter.split(
    "in.ifc",
    numGroups,
    (groupId) => `out_${groupId}.ifc`,
  );

  const { data } = onSplitsResolved.mock.calls[0][0];

  // No null padding out to numGroups, and no file for the empty groups.
  expect(data).toHaveLength(wallCount);
  expect(data.every((group) => group !== null)).toBe(true);
  expect(splitMap.size).toBe(wallCount);
  expect(io.sinks.size).toBe(wallCount);

  // Each entry still knows which requested group it came from.
  expect(data.map(({ groupId }) => groupId)).toEqual([0, 1, 2]);
  for (const group of data) {
    expect(group.filePath, `groupId ${group.groupId}`).toBe(
      `out_${group.groupId}.ifc`,
    );
    expect(io.sinks.get(group.filePath)?.closed).toBe(true);
  }

  // The surplus groups produced nothing at all.
  for (let g = wallCount; g < numGroups; g++) {
    expect(io.sinks.has(`out_${g}.ifc`), `out_${g}.ifc`).toBe(false);
  }
});

test.each([0, -1, 1.5, NaN])(
  "split rejects numGroups=%s",
  async (numGroups) => {
    const splitter = new IfcSplitterNode();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const readableStream = vi.spyOn((splitter as any).io, "readableStream");
    await expect(
      splitter.split(
        path.resolve(assetDir, "resources/ifc/school_str.ifc"),
        numGroups,
        () => path.resolve(import.meta.dirname, ".tmp", "unreachable.ifc"),
      ),
    ).rejects.toThrow(RangeError);
    // rejected before any I/O happened
    expect(readableStream).not.toHaveBeenCalled();
  },
);

test("split ifc", async () => {
  const splitter = new IfcSplitterNode();
  const inputPath = path.resolve(assetDir, "resources/ifc/school_str.ifc");
  const onProgress = vi.fn<(event: IfcSplitterProgressEvent) => unknown>();
  const onSplitsResolved = vi.fn<(event: IfcSplitterGroupsEvent) => unknown>();
  const onExtractWarning = vi.fn<(event: IfcSplitterWarningEvent) => unknown>();
  splitter.onProgress.add(onProgress);
  splitter.onSplitsResolved.add(onSplitsResolved);
  splitter.onExtractWarning.add(onExtractWarning);
  const splitCount = 10;
  const splitMap = await splitter.split(inputPath, splitCount, (groupId) =>
    path.resolve(
      __dirname,
      ".tmp",
      `split_${String(groupId + 1).padStart(3, "0")}.ifc`,
    ),
  );

  expect(onProgress.mock.calls.map(([{ stage }]) => stage)).toEqual([
    "parse",
    "spatial",
    "void-fill",
    "style-maps",
    "classify",
    "aggregate",
    "cluster",
    "distribute",
    "relations",
    "resolve",
    "build-index",
    "write",
  ]);
  expect(onSplitsResolved).toHaveBeenCalledOnce();

  const { data } = onSplitsResolved.mock.calls[0][0];
  // Every group is non-empty here, so groupId matches position 1:1.
  expect(data.map(({ groupId }) => groupId)).toEqual([
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
  ]);
  // The exact per-group counts changed with #372 (rebars and the IFC4 MEP
  // classes are elements now), #374 and #375 (lines that went to no part).
  // Pin what must hold instead.
  for (const { elementCount, totalIds, rewrittenLines, fileIds } of data) {
    expect(elementCount).toBeGreaterThan(0);
    expect(rewrittenLines.size).toBeGreaterThan(0);
    expect(totalIds).toBe(fileIds.size);
  }
  // #372: every reinforcing bar of the input reaches exactly one part.
  const barsOf = (text: string) =>
    text.match(/^#\d+=\s*IFCREINFORCINGBAR\(/gm)?.length ?? 0;
  const inputBars = barsOf(await readFile(inputPath, "utf8"));
  let outputBars = 0;
  for (const { filePath } of data) {
    outputBars += barsOf(await readFile(filePath, "utf8"));
  }
  expect(inputBars).toBeGreaterThan(0);
  expect(outputBars).toBe(inputBars);

  expect(onExtractWarning).not.toHaveBeenCalled();

  expect(splitMap.size).toBe(splitCount);
  for (const { groupId, filePath, fileIds } of data) {
    expect(splitMap.get(groupId), filePath).toEqual({
      path: filePath,
      ids: fileIds,
    });
  }
}, 60_000);

// Regression: extract used to resolve dependencies (including resolveStyles)
// before rewriting relationship lines. Entities pulled into the output only by
// the relations pass therefore never got their presentation styles resolved:
// their IfcStyledItem bindings — and the style chain behind them (surface
// style, rendering, colour) — were silently dropped. Nothing references a
// styled item, so the output has no dangling refs and no warning fires; the
// geometry just loses its render style. The relations pass must run before
// dependency resolution so resolveStyles covers relation-discovered geometry.
test("extract keeps the styled items of every included geometry item", async () => {
  const splitter = new IfcSplitterNode();
  const inputPath = path.resolve(assetDir, "resources/ifc/school_str.ifc");
  const outputPath = path.resolve(__dirname, ".tmp", "styled.ifc");

  const extractedIds = await splitter.extract(inputPath, [501], outputPath);

  const source = await readFile(inputPath, "utf8");

  // Every styled item in the source whose target geometry was extracted must
  // be extracted too, along with the styles it binds.
  const missingStyledItems: number[] = [];
  const missingStyles: number[] = [];
  for (const m of source.matchAll(/^#(\d+)\s*=\s*IFCSTYLEDITEM\((.*)$/gm)) {
    const styledItemId = Number(m[1]);
    const [target, ...styleRefs] = [...m[2].matchAll(/#(\d+)/g)].map((r) =>
      Number(r[1]),
    );
    if (!extractedIds.has(target)) continue;
    if (!extractedIds.has(styledItemId)) {
      missingStyledItems.push(styledItemId);
      continue;
    }
    for (const styleId of styleRefs) {
      if (!extractedIds.has(styleId)) missingStyles.push(styleId);
    }
  }

  expect(missingStyledItems, "styled items of included geometry").toHaveLength(
    0,
  );
  expect(missingStyles, "styles bound by included styled items").toHaveLength(
    0,
  );
}, 60_000);

test("extract ifc", async () => {
  const splitter = new IfcSplitterNode();
  const inputPath = path.resolve(assetDir, "resources/ifc/school_str.ifc");
  const outputPath = path.resolve(__dirname, ".tmp", "extracted.ifc");
  const onProgress = vi.fn<(event: IfcSplitterProgressEvent) => unknown>();
  const onSplitsResolved = vi.fn<(event: IfcSplitterGroupsEvent) => unknown>();
  const onExtractWarning = vi.fn<(event: IfcSplitterWarningEvent) => unknown>();
  splitter.onProgress.add(onProgress);
  splitter.onSplitsResolved.add(onSplitsResolved);
  splitter.onExtractWarning.add(onExtractWarning);

  const idsToExtract = [501];
  const extractedIds = await splitter.extract(
    inputPath,
    idsToExtract,
    outputPath,
  );

  expect(onProgress.mock.calls.map(([{ stage }]) => stage)).toEqual([
    "parse",
    "spatial",
    "void-fill",
    "style-maps",
    "classify",
    "aggregate",
    "cluster",
    "relations",
    "resolve",
    "write",
  ]);

  expect(onSplitsResolved).not.toHaveBeenCalled();
  expect(onExtractWarning).not.toHaveBeenCalled();

  // The exact count changed with #372/#374 (only the dependencies of the
  // extracted copy of each relationship are written now).
  expect(extractedIds.size).toBeGreaterThan(0);

  expect(idsToExtract.every((id) => extractedIds.has(id))).toBeTruthy();

  const importer = new IfcImporter();
  importer.addAllAttributes();
  importer.addAllRelations();
  importer.wasm = { path: webIfcDir + path.sep, absolute: true };
  importer.webIfcSettings.COORDINATE_TO_ORIGIN = false;
  const fixtureFrag = await importer.process({
    bytes: await readFile(inputPath),
  });
  const fixtureModel = new SingleThreadedFragmentsModel("fixture", fixtureFrag);
  const extractedFrag = await importer.process({
    bytes: await readFile(outputPath),
  });
  const extractedModel = new SingleThreadedFragmentsModel(
    "extracted",
    extractedFrag,
  );
  // Absolute sampleId/representationId values depend on the importer's
  // dedup internals (the #238 hash change shifted them all), so pin the
  // shape only; the cross-model comparisons below carry the equivalence.
  expect(extractedModel.getItemsGeometry(idsToExtract)).toEqual([
    [
      expect.objectContaining({
        localId: 501,
        sampleId: expect.any(Number),
        representationId: expect.any(Number),
      }),
    ],
  ]);
  expect(fixtureModel.getItemsGeometry(idsToExtract)).toEqual([
    [
      expect.objectContaining({
        localId: 501,
        sampleId: expect.any(Number),
        representationId: expect.any(Number),
      }),
    ],
  ]);
  const comparisons = await Promise.all(
    [
      {
        message: "getGuidsByLocalIds",
        action: (model: SingleThreadedFragmentsModel) =>
          model.getGuidsByLocalIds(idsToExtract),
      },
      {
        message: "getItemsData",
        action: (model: SingleThreadedFragmentsModel) =>
          model.getItemsData(idsToExtract),
      },
      {
        message: "getItemsChildren",
        action: (model: SingleThreadedFragmentsModel) =>
          model.getItemsChildren(idsToExtract),
      },
      {
        message: "getMaterials",
        action: (model: SingleThreadedFragmentsModel) =>
          model.getMaterials(idsToExtract),
      },
      {
        message: "getRelations",
        action: (model: SingleThreadedFragmentsModel) =>
          model.getRelations(idsToExtract),
      },
      {
        message: "getSamples",
        action: async (model: SingleThreadedFragmentsModel) =>
          [...(await model.getSamples(idsToExtract))].map(
            ([, { item, localTransform, material }]) => ({
              item,
              localTransform,
              material,
            }),
          ),
      },
    ].map(async ({ message, action }) => ({
      message,
      actual: await action(extractedModel),
      expected: await action(fixtureModel),
    })),
  );

  comparisons.map(({ message, actual, expected }) =>
    expect.soft(actual, message).toEqual(expected),
  );
}, 60_000);
