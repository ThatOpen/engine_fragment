import { afterEach, describe, expect, test, vi } from "vitest";
import * as WEBIFC from "web-ifc";
import { FragmentsIfcUtils } from "./ifc-utils";

// The length unit factor (#380), read on hand-written web-ifc lines.

const ref = (value: number) => ({ type: 5, value });
const label = (value: string) => ({ type: 3, value });
const enumOf = (value: string) => ({ type: 3, value });

/** A fake web-ifc API over a map of lines. Line 1 is the unit assignment. */
function api(lines: Record<number, any>, assignments = [1]) {
  return {
    GetLineIDsWithType: (_modelId: number, type: number) => {
      const ids = type === WEBIFC.IFCUNITASSIGNMENT ? assignments : [];
      return { size: () => ids.length, get: (i: number) => ids[i] };
    },
    GetLine: (_modelId: number, id: number) => lines[id],
  } as unknown as WEBIFC.IfcAPI;
}

function siUnit(prefix: string | null, name = "METRE", type = "LENGTHUNIT") {
  return {
    UnitType: enumOf(type),
    Prefix: prefix === null ? null : enumOf(prefix),
    Name: enumOf(name),
  };
}

/** A conversion based length unit `name` = `amount` x line 4 (a metre). */
function conversionUnit(name: string, amount: number | null) {
  return {
    1: { Units: [ref(2)] },
    2: {
      UnitType: enumOf("LENGTHUNIT"),
      Name: label(name),
      ConversionFactor: amount === null ? null : ref(3),
    },
    3: { ValueComponent: { type: 4, value: amount }, UnitComponent: ref(4) },
    4: siUnit(null),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("FragmentsIfcUtils.getUnitsFactor (#380)", () => {
  test("every SI prefix of the metre", () => {
    const factor = (prefix: string | null) =>
      FragmentsIfcUtils.getUnitsFactor(
        api({ 1: { Units: [ref(2)] }, 2: siUnit(prefix) }),
      );
    expect(factor(null)).toBe(1);
    expect(factor("MILLI")).toBe(1e-3);
    expect(factor("KILO")).toBe(1e3);
    expect(factor("MICRO")).toBe(1e-6);
  });

  test("a conversion based unit by its ConversionFactor", () => {
    const factor = FragmentsIfcUtils.getUnitsFactor(
      api(conversionUnit("CUBIT", 0.4572)),
    );
    expect(factor).toBeCloseTo(0.4572, 10);
  });

  test("the usual names are read first, as FOOT always was", () => {
    // A file whose FOOT says 0.3 m keeps converting as before.
    const factor = FragmentsIfcUtils.getUnitsFactor(
      api(conversionUnit("FOOT", 0.3)),
    );
    expect(factor).toBe(0.3048);
  });

  test("a US survey foot whose ConversionFactor can't be read", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const factor = FragmentsIfcUtils.getUnitsFactor(
      api(conversionUnit("US SURVEY FOOT", null)),
    );
    expect(factor).toBe(1200 / 3937);
    expect(warn).not.toHaveBeenCalled();
  });

  test("the last length unit assigned wins, as before", () => {
    const factor = FragmentsIfcUtils.getUnitsFactor(
      api({
        1: { Units: [ref(2), ref(3), ref(4)] },
        2: siUnit("MILLI"),
        3: siUnit(null, "SQUARE_METRE", "AREAUNIT"),
        4: siUnit("CENTI"),
      }),
    );
    expect(factor).toBe(1e-2);
  });

  test("no units assigned: metres, said on the console", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(FragmentsIfcUtils.getUnitsFactor(api({}, []))).toBe(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  test("no length unit among the units: metres, said on the console", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const factor = FragmentsIfcUtils.getUnitsFactor(
      api({
        1: { Units: [ref(2)] },
        2: siUnit(null, "SQUARE_METRE", "AREAUNIT"),
      }),
    );
    expect(factor).toBe(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  test("a length unit that can't be read: metres, said on the console", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const factor = FragmentsIfcUtils.getUnitsFactor(
      api(conversionUnit("FURLONG", null)),
    );
    expect(factor).toBe(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  test("a metre read without warnings", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    FragmentsIfcUtils.getUnitsFactor(
      api({ 1: { Units: [ref(2)] }, 2: siUnit("MILLI") }),
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
