import { ByteBuffer } from "flatbuffers";
import { describe, expect, test } from "vitest";
import * as path from "path";
import { IfcImporter } from "..";
import * as TFB from "../../../Schema";

// Importer fixes checked on small hand-written IFC files. Nothing here reads
// real-world models.

const webIfcDir = path.dirname(import.meta.resolve("web-ifc"));

/** Converting in-process takes a few seconds. */
const CONVERSION_TIMEOUT = 60_000;

/** Wraps DATA lines into a complete STEP file. */
function ifcFile(schema: string, dataLines: string[]) {
  return [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1');",
    "FILE_NAME('synthetic.ifc','2026-12-07T00:00:00',(''),(''),'','','');",
    `FILE_SCHEMA(('${schema}'));`,
    "ENDSEC;",
    "DATA;",
    ...dataLines,
    "ENDSEC;",
    "END-ISO-10303-21;",
  ].join("\n");
}

function newImporter(setup?: (importer: IfcImporter) => void) {
  const importer = new IfcImporter();
  importer.wasm = { path: webIfcDir + path.sep, absolute: true };
  setup?.(importer);
  return importer;
}

interface ConvertedItem {
  localId: number;
  category: string;
  attributes: Record<string, any>;
}

/** Converts an IFC text and returns every item with its category and attributes. */
async function convert(
  text: string,
  setup?: (importer: IfcImporter) => void,
) {
  const bytes = new TextEncoder().encode(text);
  const frag = await newImporter(setup).process({ bytes, raw: true });
  const model = TFB.Model.getRootAsModel(new ByteBuffer(frag));
  const items: ConvertedItem[] = [];
  for (let i = 0; i < model.localIdsLength(); i++) {
    const attributes: Record<string, any> = {};
    const attr = model.attributes(i);
    if (attr) {
      for (let j = 0; j < attr.dataLength(); j++) {
        const [name, value] = JSON.parse(attr.data(j) as string);
        attributes[name] = value;
      }
    }
    items.push({
      localId: model.localIds(i) as number,
      category: model.categories(i) as string,
      attributes,
    });
  }
  return { model, items, frag };
}

function itemsOf(items: ConvertedItem[], category: string) {
  return items.filter((item) => item.category === category);
}

/**
 * A site, a building and a storey with one wall. `unitLines` must define the
 * length unit and end with `#2=IFCUNITASSIGNMENT(...)`; ids from #3 on are
 * fixed, so the unit lines may only use #1 and #2 (or ids above #900).
 */
function elevationsFile(options: {
  unitLines: string[];
  siteZ: number;
  buildingZ: number;
  storeyZ: number;
  /** `null` writes `$` (no value). */
  storeyElevation: number | null;
  /** Defaults to 123456; `null` writes `$` (no value). */
  siteRefElevation?: number | null;
}) {
  const { unitLines, siteZ, buildingZ, storeyZ, storeyElevation } = options;
  const step = (value: number | null) =>
    value === null ? "$" : value.toFixed(3);
  const siteRefElevation = step(
    options.siteRefElevation === undefined ? 123456 : options.siteRefElevation,
  );
  return ifcFile("IFC4", [
    ...unitLines,
    "#3=IFCCARTESIANPOINT((0.,0.,0.));",
    "#4=IFCAXIS2PLACEMENT3D(#3,$,$);",
    "#5=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#4,$);",
    "#6=IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,#5,$,.MODEL_VIEW.,$);",
    "#7=IFCPROJECT('0000000000000000000001',$,'Project',$,$,$,$,(#5),#2);",
    `#8=IFCCARTESIANPOINT((0.,0.,${siteZ.toFixed(3)}));`,
    "#9=IFCAXIS2PLACEMENT3D(#8,$,$);",
    "#10=IFCLOCALPLACEMENT($,#9);",
    `#11=IFCSITE('0000000000000000000002',$,'Site',$,$,#10,$,$,.ELEMENT.,$,$,${siteRefElevation},$,$);`,
    `#12=IFCCARTESIANPOINT((0.,0.,${buildingZ.toFixed(3)}));`,
    "#13=IFCAXIS2PLACEMENT3D(#12,$,$);",
    "#14=IFCLOCALPLACEMENT(#10,#13);",
    "#15=IFCBUILDING('0000000000000000000003',$,'Building',$,$,#14,$,$,.ELEMENT.,$,$,$);",
    `#16=IFCCARTESIANPOINT((0.,0.,${storeyZ.toFixed(3)}));`,
    "#17=IFCAXIS2PLACEMENT3D(#16,$,$);",
    "#18=IFCLOCALPLACEMENT(#14,#17);",
    `#19=IFCBUILDINGSTOREY('0000000000000000000004',$,'Ground',$,$,#18,$,$,.ELEMENT.,${step(storeyElevation)});`,
    "#20=IFCRELAGGREGATES('0000000000000000000005',$,$,$,#7,(#11));",
    "#21=IFCRELAGGREGATES('0000000000000000000006',$,$,$,#11,(#15));",
    "#22=IFCRELAGGREGATES('0000000000000000000007',$,$,$,#15,(#19));",
    "#23=IFCCARTESIANPOINT((0.,0.));",
    "#24=IFCAXIS2PLACEMENT2D(#23,$);",
    "#25=IFCRECTANGLEPROFILEDEF(.AREA.,$,#24,1.,1.);",
    "#26=IFCDIRECTION((0.,0.,1.));",
    "#27=IFCEXTRUDEDAREASOLID(#25,#4,#26,1.);",
    "#28=IFCSHAPEREPRESENTATION(#6,'Body','SweptSolid',(#27));",
    "#29=IFCPRODUCTDEFINITIONSHAPE($,$,(#28));",
    "#30=IFCLOCALPLACEMENT(#18,#4);",
    "#31=IFCWALL('0000000000000000000008',$,'Wall',$,$,#30,#29,$,.STANDARD.);",
    "#32=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000009',$,$,$,(#31),#19);",
  ]);
}

const millimetres = [
  "#1=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);",
  "#2=IFCUNITASSIGNMENT((#1));",
];

describe("IfcImporter elevations and length unit (issue #380)", () => {
  test(
    "RefElevation is scaled to metres when only replaceSiteElevation is on",
    async () => {
      const text = elevationsFile({
        unitLines: millimetres,
        siteZ: 1000,
        buildingZ: 0,
        storeyZ: 0,
        storeyElevation: 0,
      });
      const { items } = await convert(text, (importer) => {
        importer.replaceStoreyElevation = false;
        importer.replaceSiteElevation = true;
      });
      const [site] = itemsOf(items, "IFCSITE");
      expect(site.attributes.RefElevation).toBeCloseTo(1, 6);
    },
    CONVERSION_TIMEOUT,
  );

  test(
    "an IfcConversionBasedUnit is converted with its ConversionFactor (inch)",
    async () => {
      const text = elevationsFile({
        unitLines: [
          "#901=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
          "#902=IFCDIMENSIONALEXPONENTS(1,0,0,0,0,0,0);",
          "#903=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.0254),#901);",
          "#1=IFCCONVERSIONBASEDUNIT(#902,.LENGTHUNIT.,'INCH',#903);",
          "#2=IFCUNITASSIGNMENT((#1));",
        ],
        siteZ: 0,
        buildingZ: 0,
        storeyZ: 120,
        storeyElevation: 120,
      });
      const { items } = await convert(text);
      const [storey] = itemsOf(items, "IFCBUILDINGSTOREY");
      expect(storey.attributes.Elevation).toBeCloseTo(3.048, 6);
    },
    CONVERSION_TIMEOUT,
  );

  test(
    "an unnamed conversion based unit falls back to its ConversionFactor",
    async () => {
      const text = elevationsFile({
        unitLines: [
          "#901=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);",
          "#902=IFCDIMENSIONALEXPONENTS(1,0,0,0,0,0,0);",
          "#903=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(500.),#901);",
          "#1=IFCCONVERSIONBASEDUNIT(#902,.LENGTHUNIT.,'HALFMETRE',#903);",
          "#2=IFCUNITASSIGNMENT((#1));",
        ],
        siteZ: 0,
        buildingZ: 0,
        storeyZ: 4,
        storeyElevation: 4,
      });
      const { items } = await convert(text);
      const [storey] = itemsOf(items, "IFCBUILDINGSTOREY");
      expect(storey.attributes.Elevation).toBeCloseTo(2, 6);
    },
    CONVERSION_TIMEOUT,
  );

  test(
    "every SI prefix is known (kilometre)",
    async () => {
      const text = elevationsFile({
        unitLines: [
          "#1=IFCSIUNIT(*,.LENGTHUNIT.,.KILO.,.METRE.);",
          "#2=IFCUNITASSIGNMENT((#1));",
        ],
        siteZ: 0,
        buildingZ: 0,
        storeyZ: 0.003,
        storeyElevation: 0.003,
      });
      const { items } = await convert(text);
      const [storey] = itemsOf(items, "IFCBUILDINGSTOREY");
      expect(storey.attributes.Elevation).toBeCloseTo(3, 6);
    },
    CONVERSION_TIMEOUT,
  );

  test(
    "millimetres and the default options keep converting as before",
    async () => {
      const text = elevationsFile({
        unitLines: millimetres,
        siteZ: 0,
        buildingZ: 5000,
        storeyZ: 3000,
        storeyElevation: 3000,
      });
      const { items } = await convert(text);
      const [storey] = itemsOf(items, "IFCBUILDINGSTOREY");
      // Absolute z in metres, as replaceStoreyElevation documents.
      expect(storey.attributes.Elevation).toBeCloseTo(8, 6);
    },
    CONVERSION_TIMEOUT,
  );
});

/** A spatial chain Site > parent > part with one element under the part. */
describe("IfcImporter keepFileElevations (issue #380)", () => {
  // Millimetres, RefElevation 123456, site at z 1000, building at z 5000 on
  // the site, storey at z 3000 on the building.
  const placed = {
    unitLines: millimetres,
    siteZ: 1000,
    buildingZ: 5000,
    storeyZ: 3000,
  };

  test("is off by default", () => {
    expect(new IfcImporter().keepFileElevations).toBe(false);
  });

  test(
    "off, RefElevation and Elevation are still replaced as before",
    async () => {
      const text = elevationsFile({ ...placed, storeyElevation: 3000 });
      const { items } = await convert(text);
      const [site] = itemsOf(items, "IFCSITE");
      const [storey] = itemsOf(items, "IFCBUILDINGSTOREY");
      expect(site.attributes.RefElevation).toBeCloseTo(1, 6);
      expect(storey.attributes.Elevation).toBeCloseTo(9, 6);
    },
    CONVERSION_TIMEOUT,
  );

  test(
    "on, RefElevation and Elevation keep the file values",
    async () => {
      const text = elevationsFile({ ...placed, storeyElevation: 3000 });
      const { items } = await convert(text, (importer) => {
        importer.keepFileElevations = true;
      });
      const [site] = itemsOf(items, "IFCSITE");
      const [storey] = itemsOf(items, "IFCBUILDINGSTOREY");
      expect(site.attributes.RefElevation).toBe(123456);
      expect(storey.attributes.Elevation).toBe(3000);
    },
    CONVERSION_TIMEOUT,
  );

  test(
    "on, a storey without Elevation gets its local placement z",
    async () => {
      const text = elevationsFile({ ...placed, storeyElevation: null });
      const { items } = await convert(text, (importer) => {
        importer.keepFileElevations = true;
      });
      const [storey] = itemsOf(items, "IFCBUILDINGSTOREY");
      expect(storey.attributes.Elevation).toBe(3000);
    },
    CONVERSION_TIMEOUT,
  );

  test(
    "on, a missing Elevation stays missing when replaceStoreyElevation is off",
    async () => {
      const text = elevationsFile({ ...placed, storeyElevation: null });
      const { items } = await convert(text, (importer) => {
        importer.keepFileElevations = true;
        importer.replaceStoreyElevation = false;
      });
      const [storey] = itemsOf(items, "IFCBUILDINGSTOREY");
      expect(storey.attributes.Elevation).toBeUndefined();
    },
    CONVERSION_TIMEOUT,
  );

  test(
    "on, a site without RefElevation keeps it empty (sea level can't be derived)",
    async () => {
      const text = elevationsFile({
        ...placed,
        storeyElevation: 3000,
        siteRefElevation: null,
      });
      const { items } = await convert(text, (importer) => {
        importer.keepFileElevations = true;
      });
      const [site] = itemsOf(items, "IFCSITE");
      expect(site.attributes.RefElevation).toBeUndefined();
    },
    CONVERSION_TIMEOUT,
  );
});

function spatialChainFile(parentLine: string, partLine: string, element: string) {
  return ifcFile("IFC4X3_ADD2", [
    "#1=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
    "#2=IFCUNITASSIGNMENT((#1));",
    "#3=IFCCARTESIANPOINT((0.,0.,0.));",
    "#4=IFCAXIS2PLACEMENT3D(#3,$,$);",
    "#5=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#4,$);",
    "#6=IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,#5,$,.MODEL_VIEW.,$);",
    "#7=IFCPROJECT('0000000000000000000001',$,'Project',$,$,$,$,(#5),#2);",
    "#10=IFCLOCALPLACEMENT($,#4);",
    "#11=IFCSITE('0000000000000000000002',$,'Site',$,$,#10,$,$,$,$,$,$,$,$);",
    "#12=IFCRELAGGREGATES('0000000000000000000003',$,$,$,#7,(#11));",
    "#15=IFCLOCALPLACEMENT(#10,#4);",
    parentLine,
    "#19=IFCLOCALPLACEMENT(#15,#4);",
    partLine,
    "#21=IFCRELAGGREGATES('0000000000000000000006',$,$,$,#11,(#16));",
    "#22=IFCRELAGGREGATES('0000000000000000000007',$,$,$,#16,(#20));",
    "#23=IFCCARTESIANPOINT((0.,0.));",
    "#24=IFCAXIS2PLACEMENT2D(#23,$);",
    "#25=IFCRECTANGLEPROFILEDEF(.AREA.,$,#24,1.,1.);",
    "#26=IFCDIRECTION((0.,0.,1.));",
    "#29=IFCEXTRUDEDAREASOLID(#25,#4,#26,1.);",
    "#30=IFCSHAPEREPRESENTATION(#6,'Body','SweptSolid',(#29));",
    "#31=IFCPRODUCTDEFINITIONSHAPE($,$,(#30));",
    "#34=IFCLOCALPLACEMENT(#19,#4);",
    `#35=${element}('0000000000000000000008',$,'Element',$,$,#34,#31,$);`,
    "#36=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000009',$,$,$,(#35),#20);",
  ]);
}

describe("IfcImporter IFC4X3 spatial elements (issue #381)", () => {
  const cases: [string, string, string][] = [
    [
      "IFCROAD",
      "#16=IFCROAD('0000000000000000000004',$,'Road',$,$,#15,$,$,$,$);",
      "#20=IFCROADPART('0000000000000000000005',$,'Part',$,$,#19,$,$,$,$,$);",
    ],
    [
      "IFCRAILWAY",
      "#16=IFCRAILWAY('0000000000000000000004',$,'Railway',$,$,#15,$,$,$,$);",
      "#20=IFCRAILWAYPART('0000000000000000000005',$,'Part',$,$,#19,$,$,$,$,$);",
    ],
    [
      "IFCFACILITY",
      "#16=IFCFACILITY('0000000000000000000004',$,'Facility',$,$,#15,$,$,$);",
      "#20=IFCFACILITYPARTCOMMON('0000000000000000000005',$,'Part',$,$,#19,$,$,$,$,$);",
    ],
    [
      "IFCMARINEFACILITY",
      "#16=IFCMARINEFACILITY('0000000000000000000004',$,'Marine',$,$,#15,$,$,$,$);",
      "#20=IFCMARINEPART('0000000000000000000005',$,'Part',$,$,#19,$,$,$,$,$);",
    ],
  ];

  for (const [name, parentLine, partLine] of cases) {
    test(
      `${name} and its part are imported, and the element hangs below them`,
      async () => {
        const text = spatialChainFile(parentLine, partLine, "IFCBUILTELEMENT");
        const { items } = await convert(text);
        const categories = new Set(items.map((item) => item.category));
        const partCategory = partLine.slice(4, partLine.indexOf("("));
        expect(categories.has(name)).toBe(true);
        expect(categories.has(partCategory)).toBe(true);
        expect(categories.has("IFCBUILTELEMENT")).toBe(true);
      },
      CONVERSION_TIMEOUT,
    );
  }
});

describe("IfcImporter IFC2X3-only element classes (issue #365)", () => {
  for (const name of [
    "IFCELECTRICDISTRIBUTIONPOINT",
    "IFCELECTRICALELEMENT",
    "IFCEQUIPMENTELEMENT",
  ]) {
    test(
      `${name} is imported`,
      async () => {
        const distributionFunction =
          name === "IFCELECTRICDISTRIBUTIONPOINT" ? ",.ALARMPANEL.,$" : "";
        const text = ifcFile("IFC2X3", [
          "#1=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
          "#2=IFCUNITASSIGNMENT((#1));",
          "#3=IFCCARTESIANPOINT((0.,0.,0.));",
          "#4=IFCAXIS2PLACEMENT3D(#3,$,$);",
          "#5=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#4,$);",
          "#7=IFCPROJECT('0000000000000000000001',$,'Project',$,$,$,$,(#5),#2);",
          "#10=IFCLOCALPLACEMENT($,#4);",
          "#11=IFCBUILDINGSTOREY('0000000000000000000002',$,'Storey',$,$,#10,$,$,.ELEMENT.,0.);",
          "#12=IFCRELAGGREGATES('0000000000000000000003',$,$,$,#7,(#11));",
          "#23=IFCCARTESIANPOINT((0.,0.));",
          "#24=IFCAXIS2PLACEMENT2D(#23,$);",
          "#25=IFCRECTANGLEPROFILEDEF(.AREA.,$,#24,1.,1.);",
          "#26=IFCDIRECTION((0.,0.,1.));",
          "#29=IFCEXTRUDEDAREASOLID(#25,#4,#26,1.);",
          "#30=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#29));",
          "#31=IFCPRODUCTDEFINITIONSHAPE($,$,(#30));",
          "#34=IFCLOCALPLACEMENT(#10,#4);",
          `#35=${name}('0000000000000000000008',$,'Element',$,$,#34,#31,$${distributionFunction});`,
          "#36=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000009',$,$,$,(#35),#11);",
        ]);
        const { items } = await convert(text);
        expect(itemsOf(items, name)).toHaveLength(1);
      },
      CONVERSION_TIMEOUT,
    );
  }
});

describe("IfcImporter includeMaterialProfileDefinitions (issue #373)", () => {
  const text = ifcFile("IFC4", [
    "#1=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
    "#2=IFCUNITASSIGNMENT((#1));",
    "#3=IFCCARTESIANPOINT((0.,0.,0.));",
    "#4=IFCAXIS2PLACEMENT3D(#3,$,$);",
    "#5=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#4,$);",
    "#7=IFCPROJECT('0000000000000000000001',$,'Project',$,$,$,$,(#5),#2);",
    "#23=IFCCARTESIANPOINT((0.,0.));",
    "#24=IFCAXIS2PLACEMENT2D(#23,$);",
    "#40=IFCMATERIAL('S235',$,$);",
    "#41=IFCISHAPEPROFILEDEF(.AREA.,'HEA 200',#24,0.2,0.19,0.0065,0.01,0.018,$,$);",
    "#42=IFCMATERIALPROFILE($,$,#40,#41,$,$);",
    "#43=IFCMATERIALPROFILESET('HEA 200 S235',$,(#42),$);",
    "#50=IFCRECTANGLEPROFILEDEF(.AREA.,'only extruded',#24,1.,1.);",
  ]);

  test("is off by default", () => {
    expect(newImporter().includeMaterialProfileDefinitions).toBe(false);
  });

  test(
    "imports no profile by default",
    async () => {
      const { items } = await convert(text);
      expect(itemsOf(items, "IFCISHAPEPROFILEDEF")).toHaveLength(0);
      expect(itemsOf(items, "IFCRECTANGLEPROFILEDEF")).toHaveLength(0);
    },
    CONVERSION_TIMEOUT,
  );

  test(
    "imports only the profiles that material profiles reference",
    async () => {
      const { items } = await convert(text, (importer) => {
        importer.includeMaterialProfileDefinitions = true;
      });
      const [profile] = itemsOf(items, "IFCISHAPEPROFILEDEF");
      expect(profile?.localId).toBe(41);
      expect(profile?.attributes.ProfileName).toBe("HEA 200");
      expect(itemsOf(items, "IFCRECTANGLEPROFILEDEF")).toHaveLength(0);
    },
    CONVERSION_TIMEOUT,
  );
});
