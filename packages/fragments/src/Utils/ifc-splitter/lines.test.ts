import { IfcAPI } from "web-ifc";
import { describe, expect, test } from "vitest";
import { IfcSplitter, type IfcSplitterGroupsEvent } from ".";
import { MemoryIO, openLines } from "./test-utils";

// What the splitter leaves to the LineResolver of web-ifc: how lines are read,
// and how the changed ones are written.

const header =
  "FILE_DESCRIPTION((''),'2;1');FILE_NAME('n','',(''),(''),'','','');FILE_SCHEMA(('IFC4'));";
const file = (dataLines: string[]) =>
  `ISO-10303-21;\nHEADER;\n${header}\nENDSEC;\nDATA;\n${dataLines.join("\n")}\nENDSEC;\nEND-ISO-10303-21;\n`;

const splitText = async (source: string | Uint8Array, parts: number) => {
  const io = new MemoryIO();
  const splitter = new IfcSplitter(io);
  const events: IfcSplitterGroupsEvent[] = [];
  splitter.onSplitsResolved.add((event) => events.push(event));
  const result = await splitter.split(
    await openLines(typeof source === "string" ? source : new Blob([source])),
    parts,
    (g) => `${g}`,
  );
  return {
    outputs: [...io.sinks.values()].map(({ text }) => text),
    data: events[0].data,
    result,
  };
};

describe("IfcSplitter reads lines like web-ifc", () => {
  test("a # in a text is not a reference", async () => {
    const lines = [
      "#1=IFCWALL('a',$,'wall #10',$,$,$,$,$,$);",
      "#2=IFCWALL('b',$,'W',$,$,$,$,$,$);",
      "#10=IFCCARTESIANPOINT((0.,0.,0.));",
      "#11=IFCLOCALPLACEMENT($,#12);",
      "#12=IFCAXIS2PLACEMENT3D(#10,$,$);",
      "#3=IFCWALL('c',$,'W',$,$,#11,$,$,$);",
    ];
    const { result } = await splitText(file(lines), 3);
    // Only the wall that is placed at the point has it.
    expect([0, 1, 2].map((g) => [...result.get(g)!.ids])).toEqual([
      [1],
      [2],
      [3, 10, 11, 12],
    ]);
  });

  test("lines are copied as they are, in the order of the file", async () => {
    const lines = [
      "#9 = IFCWALL( 'a' , $,'W' /* a comment; */,$,$,\n  $,$,$,$ ) ;",
      "#4=IFCCARTESIANPOINT((1.50E-3,-0.,1.));",
      "#2=IFCPROPERTYSINGLEVALUE('it''s \\X2\\00E9\\X0\\',$,IFCLABEL('(#4,'),$);",
    ];
    const { outputs, data } = await splitText(file(lines), 1);
    expect(outputs).toEqual([file(lines)]);
    expect(data[0].rewrittenLines.size).toBe(0);
  });

  test("the encoding of texts is kept", async () => {
    const source = Buffer.from(
      file(["#1=IFCWALL('a',$,'T\xfcr',$,$,$,$,$,$);"]),
      "latin1",
    );
    const { outputs } = await splitText(source, 1);
    expect(outputs[0]).toBe(source.toString("latin1"));
  });

  test("the last line with an id counts, and only that one is written", async () => {
    const { outputs } = await splitText(
      file([
        "#1=IFCWALL('a',$,'old',$,$,$,$,$,$);",
        "#1=IFCWALL('a',$,'new',$,$,$,$,$,$);",
      ]),
      1,
    );
    expect(outputs[0].match(/^#.*$/gm)).toEqual([
      "#1=IFCWALL('a',$,'new',$,$,$,$,$,$);",
    ]);
  });

  test("the output has the header of the source and opens in web-ifc", async () => {
    const { outputs } = await splitText(
      file(["#1=IFCWALL('a',$,'W',$,$,$,$,$,$);"]).replace(
        "HEADER;",
        "HEADER;\n/* made up */",
      ),
      1,
    );
    expect(outputs[0]).toContain(header);
    const api = new IfcAPI();
    await api.Init();
    const model = api.OpenModel(new TextEncoder().encode(outputs[0]));
    expect(api.GetModelSchema(model)).toBe("IFC4");
    expect(api.GetLine(model, 1).Name.value).toBe("W");
  });
});

describe("IfcSplitter changes relationships", () => {
  const walls = [1, 2, 3].map(
    (id) => `#${id}=IFCWALL('w${id}',$,$,$,$,$,$,$,$);`,
  );

  test("only the list changes, and only where it has to", async () => {
    const { outputs, data } = await splitText(
      file([
        ...walls,
        "#4=IFCPROPERTYSET('p',$,'it''s; #1',$,());",
        "#5 = IFCRELDEFINESBYPROPERTIES('r',$,'it''s; #1',$,( #1, #2,#3 ),#4);",
        "#6=IFCRELDEFINESBYPROPERTIES('s',$,$,$,( #1 ),#4);",
      ]),
      3,
    );
    expect(data.map(({ rewrittenLines }) => [...rewrittenLines])).toEqual(
      [1, 2, 3].map((id) => [[5, [{ position: 4, references: [id] }]]]),
    );
    outputs.forEach((text, i) => {
      expect(text).toContain(
        `IFCRELDEFINESBYPROPERTIES('r',$,'it''s; #1',$,(#${i + 1}),#4);`,
      );
    });
    // #6 has all its members in the first part.
    expect(outputs[0]).toContain("('s',$,$,$,( #1 ),#4);");
    expect(outputs[1]).not.toContain("#6=");
  });

  test("elements that many relationships couple stay in one part", async () => {
    // A chain in which each opening is of two walls, which IFC does not allow.
    const { result } = await splitText(
      file([
        ...walls,
        "#4=IFCOPENINGELEMENT('o1',$,$,$,$,$,$,$,$);",
        "#5=IFCOPENINGELEMENT('o2',$,$,$,$,$,$,$,$);",
        "#6=IFCRELVOIDSELEMENT('v1',$,$,$,#3,#4);",
        "#7=IFCRELVOIDSELEMENT('v2',$,$,$,#1,#4);",
        "#8=IFCRELVOIDSELEMENT('v3',$,$,$,#1,#5);",
        "#9=IFCRELVOIDSELEMENT('v4',$,$,$,#2,#5);",
      ]),
      2,
    );
    expect([...result.values()].map(({ ids }) => [...ids])).toEqual([
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
    ]);
  });

  test("a line longer than what is written at once, and many lines", async () => {
    const points = Array.from(
      { length: 150_000 },
      (_, i) => `#${i + 10}=IFCCARTESIANPOINT((${i}.,0.,0.));`,
    );
    const lines = [
      ...points,
      `#1=IFCPOLYLINE((${points.map((_, i) => `#${i + 10}`).join(",")}));`,
      "#2=IFCWALL('a',$,$,$,$,$,#1,$,$);",
      "#3=IFCWALL('b',$,$,$,$,$,#1,$,$);",
    ];
    const { outputs } = await splitText(file(lines), 2);
    expect(outputs).toEqual([
      file(lines.filter((line) => !line.startsWith("#3="))),
      file(lines.filter((line) => !line.startsWith("#2="))),
    ]);
  });

  test("extract skips what is not an element, and reports it", async () => {
    const io = new MemoryIO();
    const splitter = new IfcSplitter(io);
    const warnings: string[] = [];
    splitter.onExtractWarning.add(({ message }) => warnings.push(message));
    const lines = await openLines(
      file([...walls, "#4=IFCCARTESIANPOINT((0.,0.));", "#5=IFCNOTATYPE($);"]),
    );
    const ids = await splitter.extract(lines, [2, 4, 5, 99], "out");
    expect([...ids]).toEqual([2]);
    expect(warnings).toEqual([
      "Skipping #4: type 'IFCCARTESIANPOINT' is not a building element",
      "Skipping #5: type 'undefined' is not a building element",
      "Skipping #99: not found",
    ]);
    await expect(splitter.extract(lines, [4], "none")).rejects.toThrow(
      "No valid element IDs found.",
    );
    expect(io.sinks.has("none")).toBe(false);
  });
});
