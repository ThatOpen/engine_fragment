import { describe, expect, test } from "vitest";
import {
  ELEMENT_TYPES,
  IfcSplitter,
  IfcSplitterIO,
  IfcSplitterWarningEvent,
  listIdxByType,
} from ".";

// Splitter fixes checked on small hand-written IFC files (issues #372, #374,
// #375, #376, #379). Nothing here reads real-world models.

class MemoryIO implements IfcSplitterIO {
  readonly sinks = new Map<string, string>();

  constructor(private readonly source: string) {}

  async readableStream(): Promise<ReadableStream<string>> {
    const lines = this.source.split("\n");
    let i = 0;
    return new ReadableStream<string>({
      pull(controller) {
        if (i >= lines.length) controller.close();
        else controller.enqueue(lines[i++]);
      },
    });
  }

  async writableStream(filePath: string): Promise<WritableStream<string>> {
    this.sinks.set(filePath, "");
    const sinks = this.sinks;
    return new WritableStream<string>({
      write(chunk) {
        sinks.set(filePath, sinks.get(filePath) + chunk);
      },
    });
  }
}

const file = (dataLines: string[], schema = "IFC4") =>
  [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');",
    "FILE_NAME('synthetic.ifc','2026-12-07T00:00:00',(''),(''),'','','');",
    `FILE_SCHEMA(('${schema}'));`,
    "ENDSEC;",
    "DATA;",
    ...dataLines,
    "ENDSEC;",
    "END-ISO-10303-21;",
  ].join("\n");

/** Project, site, building and storey, ids #1 to #15. */
const spatial = (units = "#3=IFCUNITASSIGNMENT((#2));") => [
  "#1=IFCPROJECT('0000000000000000000001',$,'P',$,$,$,$,(#4),#3);",
  "#2=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);",
  units,
  "#4=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#6,$);",
  "#5=IFCCARTESIANPOINT((0.,0.,0.));",
  "#6=IFCAXIS2PLACEMENT3D(#5,$,$);",
  "#7=IFCLOCALPLACEMENT($,#6);",
  "#8=IFCSITE('0000000000000000000008',$,'S',$,$,#7,$,$,.ELEMENT.,$,$,$,$,$);",
  "#9=IFCBUILDING('0000000000000000000009',$,'B',$,$,#10,$,$,.ELEMENT.,$,$,$);",
  "#10=IFCLOCALPLACEMENT(#7,#6);",
  "#11=IFCBUILDINGSTOREY('0000000000000000000011',$,'EG',$,$,#12,$,$,.ELEMENT.,0.);",
  "#12=IFCLOCALPLACEMENT(#10,#6);",
  "#13=IFCRELAGGREGATES('0000000000000000000013',$,$,$,#1,(#8));",
  "#14=IFCRELAGGREGATES('0000000000000000000014',$,$,$,#8,(#9));",
  "#15=IFCRELAGGREGATES('0000000000000000000015',$,$,$,#9,(#11));",
];

/** An element with a 2-point (or 1-point) axis, ids #first to #first+6. */
const element = (
  first: number,
  type: string,
  name: string,
  tail = ",$,$",
  points = 2,
) => {
  const ids = Array.from({ length: 7 }, (_, i) => first + i);
  const [placement, p1, p2, line, rep, shape, el] = ids;
  const pointRefs = points === 2 ? `#${p1},#${p2}` : `#${p1}`;
  return [
    `#${placement}=IFCLOCALPLACEMENT(#12,#6);`,
    `#${p1}=IFCCARTESIANPOINT((0.,0.,0.));`,
    `#${p2}=IFCCARTESIANPOINT((1.,0.,0.));`,
    `#${line}=IFCPOLYLINE((${pointRefs}));`,
    `#${rep}=IFCSHAPEREPRESENTATION(#4,'Axis','Curve3D',(#${line}));`,
    `#${shape}=IFCPRODUCTDEFINITIONSHAPE($,$,(#${rep}));`,
    `#${el}=${type}('G${String(el).padStart(21, "0")}',$,'${name}',$,$,#${placement},#${shape}${tail});`,
  ];
};

const definedIds = (text: string) =>
  new Set(
    text
      .split("\n")
      .filter((l) => /^#\d+=/.test(l))
      .map((l) => Number(l.match(/^#(\d+)/)![1])),
  );

/** `#a -> #b` for every ref whose target is not defined in the same text. */
const dangling = (text: string) => {
  const ids = definedIds(text);
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (!/^#\d+=/.test(line)) continue;
    const body = line
      .replace(/'(?:[^']|'')*'/g, "''")
      .slice(line.indexOf("("));
    for (const m of body.matchAll(/#(\d+)/g)) {
      if (!ids.has(Number(m[1]))) out.push(`${line.match(/^#\d+/)![0]} -> #${m[1]}`);
    }
  }
  return out;
};

const split = async (
  source: string,
  parts: number,
  config?: ConstructorParameters<typeof IfcSplitter>[1],
) => {
  const io = new MemoryIO(source);
  const splitter = new IfcSplitter(io, config);
  const warnings: IfcSplitterWarningEvent[] = [];
  splitter.onSplitWarning.add((event) => warnings.push(event));
  await splitter.split("in.ifc", parts, (g) => `out_${g}.ifc`);
  return { outputs: [...io.sinks.values()], warnings };
};

describe("IfcSplitter default element types (issue #372)", () => {
  test("cover the element classes the importer converts", () => {
    for (const type of [
      "IFCREINFORCINGBAR",
      "IFCREINFORCINGMESH",
      "IFCTENDON",
      "IFCELEMENTASSEMBLY",
      "IFCDISCRETEACCESSORY",
      "IFCFASTENER",
      "IFCFURNITURE",
      "IFCPIPESEGMENT",
      "IFCDUCTSEGMENT",
    ]) {
      expect(ELEMENT_TYPES).toContain(type);
    }
  });

  test("reinforcing bars are distributed, each one into one part", async () => {
    const lines = [...spatial()];
    const bars: number[] = [];
    for (let i = 0; i < 4; i++) {
      const block = element(100 + i * 10, "IFCREINFORCINGBAR", `R${i}`, ",$,$,$,$,$,.MAIN.,$");
      lines.push(...block);
      bars.push(100 + i * 10 + 6);
    }
    lines.push(
      `#200=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000200',$,$,$,(${bars.map((b) => `#${b}`).join(",")}),#11);`,
    );
    const { outputs } = await split(file(lines), 2);
    const counts = outputs.map((text) => text.match(/=IFCREINFORCINGBAR\(/g)?.length ?? 0);
    expect(counts).toEqual([2, 2]);
  });
});

describe("IfcSplitter relationships across parts (issue #374)", () => {
  const ports = file([
    ...spatial(),
    ...element(100, "IFCFLOWSEGMENT", "S1", ",$"),
    ...element(107, "IFCDISTRIBUTIONPORT", "P1", ",.SOURCE.,$,$", 1),
    ...element(114, "IFCDISTRIBUTIONPORT", "P2", ",.SINK.,$,$", 1),
    ...element(121, "IFCFLOWSEGMENT", "S2", ",$"),
    ...element(128, "IFCDISTRIBUTIONPORT", "P3", ",.SOURCE.,$,$", 1),
    ...element(135, "IFCWALL", "W"),
    ...element(142, "IFCCOVERING", "C"),
    "#150=IFCRELNESTS('0000000000000000000150',$,$,$,#106,(#113,#120));",
    "#151=IFCRELNESTS('0000000000000000000151',$,$,$,#127,(#134));",
    "#152=IFCRELCONNECTSPORTS('0000000000000000000152',$,$,$,#120,#134,$);",
    "#153=IFCRELCOVERSBLDGELEMENTS('0000000000000000000153',$,$,$,#141,(#148));",
    "#154=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000154',$,$,$,(#106,#127,#141,#148),#11);",
  ]);

  const boundaries = file([
    ...spatial(),
    ...element(100, "IFCSPACE", "R1", ",$,.ELEMENT.,$,$"),
    ...element(107, "IFCSPACE", "R2", ",$,.ELEMENT.,$,$"),
    ...element(114, "IFCWALL", "W1"),
    ...element(121, "IFCWALL", "W2"),
    "#130=IFCRELAGGREGATES('0000000000000000000130',$,$,$,#11,(#106,#113));",
    "#131=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000131',$,$,$,(#120,#127),#11);",
    "#132=IFCRELSPACEBOUNDARY2NDLEVEL('0000000000000000000132',$,'b1',$,#106,#120,$,.PHYSICAL.,.INTERNAL.,$,#133);",
    "#133=IFCRELSPACEBOUNDARY2NDLEVEL('0000000000000000000133',$,'b2',$,#113,#120,$,.PHYSICAL.,.INTERNAL.,$,#132);",
    "#134=IFCRELSPACEBOUNDARY2NDLEVEL('0000000000000000000134',$,'b3',$,#113,#127,$,.PHYSICAL.,.EXTERNAL.,$,$);",
    "#135=IFCRELCONNECTSPATHELEMENTS('0000000000000000000135',$,$,$,$,#120,#127,(),(),.ATEND.,.ATSTART.);",
  ]);

  for (const [name, source] of [
    ["ports", ports],
    ["space boundaries", boundaries],
  ] as const) {
    for (const parts of [2, 3]) {
      test(`${name}, ${parts} parts: no part points at a line it lacks`, async () => {
        const { outputs } = await split(source, parts);
        for (const text of outputs) expect(dangling(text)).toEqual([]);
      });
    }
  }

  test("a port stays in the part of its host", async () => {
    const { outputs } = await split(ports, 3);
    for (const text of outputs) {
      const ids = definedIds(text);
      if (ids.has(106)) expect(ids.has(113) && ids.has(120)).toBe(true);
      if (ids.has(127)) expect(ids.has(134)).toBe(true);
    }
  });

  test("a single reference is not rewritten as a list", async () => {
    const { outputs } = await split(ports, 2);
    const all = outputs.join("\n");
    expect(all).toMatch(/^#150=IFCRELNESTS\([^)]*,\$,#106,\(#113,#120\)\);$/m);
    expect(all).not.toMatch(/\(#106\)/);
    expect(listIdxByType("IFCRELNESTS")).toBe(5);
    expect(listIdxByType("IFCRELCOVERSBLDGELEMENTS")).toBe(5);
  });

  test("relationships between parts are reported, not written with dangling refs", async () => {
    const { outputs, warnings } = await split(boundaries, 2);
    const written = new Set<number>();
    for (const text of outputs) for (const id of definedIds(text)) written.add(id);
    const warned = new Set(warnings.map(({ context }) => context.id));
    for (const id of [132, 133, 134, 135]) {
      expect(written.has(id) || warned.has(id), `#${id}`).toBe(true);
    }
  });
});

describe("IfcSplitter lines that no element references (issue #375)", () => {
  const sources: [string, string][] = [
    [
      "georeferencing, currency, material properties, layers",
      file([
        ...spatial("#3=IFCUNITASSIGNMENT((#2,#100,#101));"),
        "#100=IFCMONETARYUNIT('EUR');",
        "#101=IFCMONETARYUNIT('USD');",
        "#102=IFCCURRENCYRELATIONSHIP('rate',$,#100,#101,1.1,$,$);",
        "#103=IFCPROJECTEDCRS('EPSG:25832',$,$,$,$,$,$);",
        "#104=IFCMAPCONVERSION(#4,#103,500000.,5800000.,0.,$,$,$);",
        ...element(105, "IFCWALL", "W1"),
        ...element(112, "IFCWALL", "W2"),
        "#119=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000119',$,$,$,(#111,#118),#11);",
        "#120=IFCMATERIAL('Concrete',$,$);",
        "#121=IFCRELASSOCIATESMATERIAL('0000000000000000000121',$,$,$,(#111,#118),#120);",
        "#122=IFCPROPERTYSINGLEVALUE('Density',$,IFCMASSDENSITYMEASURE(2400.),$);",
        "#123=IFCMATERIALPROPERTIES('Pset_MaterialCommon',$,(#122),#120);",
        "#124=IFCCLASSIFICATION($,$,$,'Materials',$,$,$);",
        "#125=IFCCLASSIFICATIONREFERENCE($,'B1','Concrete',#124,$,$);",
        "#126=IFCMATERIALCLASSIFICATIONRELATIONSHIP((#125),#120);",
        "#127=IFCPRESENTATIONLAYERWITHSTYLE('L1',$,(#109,#116),$,.T.,.F.,.F.,());",
        "#128=IFCPRESENTATIONLAYERASSIGNMENT('L0',$,(#109,#116),$);",
      ]),
    ],
    [
      "declarations, systems",
      file([
        ...spatial(),
        ...element(100, "IFCWALL", "W1"),
        ...element(107, "IFCWALL", "W2"),
        "#114=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000114',$,$,$,(#106,#113),#11);",
        "#115=IFCWALLTYPE('0000000000000000000115',$,'WT',$,$,$,$,$,$,.STANDARD.);",
        "#116=IFCRELDECLARES('0000000000000000000116',$,$,$,#1,(#115));",
        "#117=IFCRELDEFINESBYTYPE('0000000000000000000117',$,$,$,(#106,#113),#115);",
        "#118=IFCDISTRIBUTIONSYSTEM('0000000000000000000118',$,'Heating',$,$,$,.HEATING.);",
        "#119=IFCRELSERVICESBUILDINGS('0000000000000000000119',$,$,$,#118,(#9));",
        "#120=IFCRELASSIGNSTOGROUP('0000000000000000000120',$,$,$,(#106),$,#118);",
      ]),
    ],
    [
      "property sets of spatial elements, zones in zones",
      file([
        ...spatial(),
        ...element(100, "IFCWALL", "W1"),
        ...element(107, "IFCWALL", "W2"),
        "#114=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000114',$,$,$,(#106,#113),#11);",
        "#115=IFCPROPERTYSINGLEVALUE('Wall',$,IFCLABEL('x'),$);",
        "#116=IFCPROPERTYSET('0000000000000000000116',$,'Pset_Wall',$,(#115));",
        "#117=IFCRELDEFINESBYPROPERTIES('0000000000000000000117',$,$,$,(#106),#116);",
        "#118=IFCPROPERTYSINGLEVALUE('Storey',$,IFCLABEL('x'),$);",
        "#119=IFCPROPERTYSET('0000000000000000000119',$,'Pset_Storey',$,(#118));",
        "#120=IFCRELDEFINESBYPROPERTIES('0000000000000000000120',$,$,$,(#11),#119);",
        "#121=IFCPROPERTYSINGLEVALUE('Building',$,IFCLABEL('x'),$);",
        "#122=IFCPROPERTYSET('0000000000000000000122',$,'Pset_Building',$,(#121));",
        "#123=IFCRELDEFINESBYPROPERTIES('0000000000000000000123',$,$,$,(#9),#122);",
        "#124=IFCPROPERTYSINGLEVALUE('Project',$,IFCLABEL('x'),$);",
        "#125=IFCPROPERTYSET('0000000000000000000125',$,'Pset_Project',$,(#124));",
        "#126=IFCRELDEFINESBYPROPERTIES('0000000000000000000126',$,$,$,(#1),#125);",
        "#127=IFCZONE('0000000000000000000127',$,'Zone',$,$,$);",
        "#128=IFCZONE('0000000000000000000128',$,'Outer zone',$,$,$);",
        "#129=IFCRELASSIGNSTOGROUP('0000000000000000000129',$,$,$,(#127),$,#128);",
        "#130=IFCRELASSIGNSTOGROUP('0000000000000000000130',$,$,$,(#106,#113),$,#127);",
      ]),
    ],
  ];

  for (const [name, source] of sources) {
    test(`${name}: every line reaches a part, and no part points at a line it lacks`, async () => {
      const { outputs, warnings } = await split(source, 2);
      expect(warnings).toEqual([]);
      const written = new Set<number>();
      for (const text of outputs) {
        for (const id of definedIds(text)) written.add(id);
        expect(dangling(text)).toEqual([]);
      }
      expect([...definedIds(source)].filter((id) => !written.has(id))).toEqual([]);
    });
  }

  test("a layer assignment only lists the representations of its part", async () => {
    const [, source] = sources[0];
    const { outputs } = await split(source, 2);
    const layers = outputs.map((text) => text.match(/^#128=.*$/m)?.[0]);
    expect(layers.sort()).toEqual([
      "#128=IFCPRESENTATIONLAYERASSIGNMENT('L0',$,(#109),$);",
      "#128=IFCPRESENTATIONLAYERASSIGNMENT('L0',$,(#116),$);",
    ]);
  });
});

describe("IfcSplitter STEP comments (issue #376)", () => {
  const source = file([
    ...spatial(),
    ...element(100, "IFCWALL", "W1"),
    "/* comment a */",
    ...element(107, "IFCWALL", "W2"),
    ...element(114, "IFCWALL", "W3").map((line, i) =>
      i === 6 ? `${line} /* comment b */` : line,
    ),
    "/* comment c; */",
    "/* a comment",
    "   over two lines */",
    ...element(121, "IFCWALL", "W4"),
    "#128=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000128',$,$,$,(#106,#113,#120,#127),#11);",
  ]);

  test("comments are skipped and every entity is written on its own", async () => {
    const { outputs } = await split(source, 2);
    const written = new Set<number>();
    for (const text of outputs) {
      for (const id of definedIds(text)) written.add(id);
      expect(dangling(text)).toEqual([]);
      expect(text).not.toContain("/*");
    }
    expect([...definedIds(source)].filter((id) => !written.has(id))).toEqual([]);
  });

  test("a comment marker inside a string is text", async () => {
    const text = file([
      ...spatial(),
      ...element(100, "IFCWALL", "W/*1*/"),
      "#107=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000107',$,$,$,(#106),#11);",
    ]);
    const { outputs } = await split(text, 1);
    expect(outputs[0]).toContain("'W/*1*/'");
  });
});

describe("IfcSplitter balanceBy (issue #379)", () => {
  // 4 walls: alternately heavy (200 points) and light (2 points).
  const lines = [...spatial()];
  const walls: number[] = [];
  let next = 100;
  for (let w = 0; w < 4; w++) {
    const pointCount = w % 2 === 0 ? 200 : 2;
    const points: number[] = [];
    for (let p = 0; p < pointCount; p++) {
      lines.push(`#${next}=IFCCARTESIANPOINT((${p}.,0.,0.));`);
      points.push(next++);
    }
    const [line, rep, shape, placement, wall] = [next, next + 1, next + 2, next + 3, next + 4];
    next += 5;
    lines.push(
      `#${line}=IFCPOLYLINE((${points.map((p) => `#${p}`).join(",")}));`,
      `#${rep}=IFCSHAPEREPRESENTATION(#4,'Axis','Curve3D',(#${line}));`,
      `#${shape}=IFCPRODUCTDEFINITIONSHAPE($,$,(#${rep}));`,
      `#${placement}=IFCLOCALPLACEMENT(#12,#6);`,
      `#${wall}=IFCWALL('G${String(wall).padStart(21, "0")}',$,'W${w}',$,$,#${placement},#${shape},$,$);`,
    );
    walls.push(wall);
  }
  lines.push(
    `#${next}=IFCRELCONTAINEDINSPATIALSTRUCTURE('G${String(next).padStart(21, "0")}',$,$,$,(${walls.map((w) => `#${w}`).join(",")}),#11);`,
  );
  const source = file(lines);
  const sizes = (outputs: string[]) =>
    outputs.map((text) => text.split("\n").length);

  test("is by number of elements by default", async () => {
    const { outputs } = await split(source, 2);
    const [a, b] = sizes(outputs);
    // Both heavy walls land in the same part.
    expect(Math.max(a, b) / Math.min(a, b)).toBeGreaterThan(5);
  });

  test("by size, the parts come out close in size", async () => {
    const { outputs } = await split(source, 2, { balanceBy: "size" });
    const [a, b] = sizes(outputs);
    expect(Math.max(a, b) / Math.min(a, b)).toBeLessThan(1.5);
  });
});
