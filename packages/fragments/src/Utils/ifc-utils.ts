import * as THREE from "three";
import * as WEBIFC from "web-ifc";

export class FragmentsIfcUtils {
  /**
   * The absolute placement of `item`, in three.js coordinates.
   * @param unitsFactor - Pass a precomputed {@link getUnitsFactor} to avoid
   * recalculating it.
   * @param modelId - The web-ifc model `item` belongs to.
   */
  static getAbsolutePlacement(
    webIfc: WEBIFC.IfcAPI,
    item: any,
    unitsFactor?: number,
    modelId = 0
  ) {
    const factor = unitsFactor ?? this.getUnitsFactor(webIfc, modelId);
    const ifcResult = new THREE.Matrix4();
    ifcResult.identity();

    // ObjectPlacement is optional in the IFC schema (e.g. IFCGRID and
    // IFCSPACE can omit it). When it's missing, fall back to the identity
    // placement; the IFC → three.js basis change below still applies.
    const placementId = item.ObjectPlacement?.value;
    if (placementId !== null && placementId !== undefined) {
      const placement = webIfc.GetLine(modelId, placementId);
      this.getAbsolutePlacementRecursively(
        webIfc,
        modelId,
        placement,
        ifcResult,
        factor
      );
    }

    // Transforms ifc coord system to three.js coord system
    // z = -y
    // y = z

    const tempMatrix = new THREE.Matrix4();
    tempMatrix.makeRotationX(-Math.PI / 2);
    ifcResult.premultiply(tempMatrix);

    return ifcResult;
  }

  /**
   * The factor that converts the model's length unit to metres.
   * @param modelId - The web-ifc model to read the units of.
   */
  static getUnitsFactor(ifcApi: WEBIFC.IfcAPI, modelId = 0) {
    // A model that says no length unit, or one that can't be read, is read in
    // metres, as before, but said so on the console.
    const unitAssignmentIds = ifcApi.GetLineIDsWithType(
      modelId,
      WEBIFC.IFCUNITASSIGNMENT
    );

    let result = 1;

    if (unitAssignmentIds.size() === 0) {
      console.warn(
        "[fragments] this IFC assigns no units: its lengths are read as metres."
      );
      return result;
    }

    let found = false;
    for (let i = 0; i < unitAssignmentIds.size(); i++) {
      const assignmentId = unitAssignmentIds.get(i);
      const assignmentAttrs = ifcApi.GetLine(modelId, assignmentId);

      for (const unitHandle of assignmentAttrs.Units) {
        const unit = ifcApi.GetLine(modelId, unitHandle.value);

        const value = unit.UnitType?.value;
        if (value !== "LENGTHUNIT") continue;

        // The last length unit assigned wins, as it always did.
        found = true;
        const factor = this.getLengthUnitFactor(ifcApi, modelId, unit, 0);
        if (factor === null) {
          const name = this.unwrap(unit?.Name) ?? "unnamed";
          console.warn(
            `[fragments] this IFC's length unit (${name}) could not be read: its lengths are read as metres.`
          );
        }
        result = factor ?? 1;
      }
    }

    if (!found) {
      console.warn(
        "[fragments] this IFC assigns no length unit: its lengths are read as metres."
      );
    }

    return result;
  }

  /** Factor of every IfcSIPrefix (#380: only MILLI, CENTI and DECI were known). */
  private static readonly _siPrefixes: Record<string, number> = {
    EXA: 1e18,
    PETA: 1e15,
    TERA: 1e12,
    GIGA: 1e9,
    MEGA: 1e6,
    KILO: 1e3,
    HECTO: 1e2,
    DECA: 1e1,
    DECI: 1e-1,
    CENTI: 1e-2,
    MILLI: 1e-3,
    MICRO: 1e-6,
    NANO: 1e-9,
    PICO: 1e-12,
    FEMTO: 1e-15,
    ATTO: 1e-18,
  };

  /**
   * Known conversion based length units. Read by name first, as FOOT always
   * was, so files whose ConversionFactor is wrong keep converting the same.
   */
  private static readonly _namedLengthUnits: Record<string, number> = {
    FOOT: 0.3048,
    INCH: 0.0254,
    YARD: 0.9144,
    MILE: 1609.344,
  };

  /**
   * Conversion based length units read by name only when their
   * ConversionFactor can't be read.
   */
  private static readonly _fallbackLengthUnits: Record<string, number> = {
    "US SURVEY FOOT": 1200 / 3937,
  };

  /**
   * The factor that converts one length unit (IfcSIUnit or
   * IfcConversionBasedUnit) to metres, or null when it can't be told.
   */
  private static getLengthUnitFactor(
    ifcApi: WEBIFC.IfcAPI,
    modelId: number,
    unit: any,
    depth: number,
  ): number | null {
    const name = this.unwrap(unit?.Name);
    const named =
      typeof name === "string"
        ? this._namedLengthUnits[name.toUpperCase()]
        : undefined;

    if (named !== undefined) return named;

    // IfcConversionBasedUnit: ConversionFactor is an IfcMeasureWithUnit,
    // value x factor of its own unit. Depth guards against cyclic files.
    const conversion = unit?.ConversionFactor;
    if (conversion && depth < 4) {
      try {
        const measureId = this.unwrap(conversion);
        const measure =
          typeof measureId === "number"
            ? ifcApi.GetLine(modelId, measureId)
            : conversion;
        const amount = Number(this.unwrap(measure?.ValueComponent));
        const unitId = this.unwrap(measure?.UnitComponent);
        if (Number.isFinite(amount) && amount > 0) {
          const baseUnit =
            typeof unitId === "number"
              ? ifcApi.GetLine(modelId, unitId)
              : undefined;
          const base = baseUnit
            ? this.getLengthUnitFactor(ifcApi, modelId, baseUnit, depth + 1)
            : 1;
          return amount * (base ?? 1);
        }
      } catch {
        // Falls back to the names and the SI prefix below.
      }
    }

    const fallback =
      typeof name === "string"
        ? this._fallbackLengthUnits[name.toUpperCase()]
        : undefined;
    if (fallback !== undefined) return fallback;

    // IfcSIUnit: the only SI length unit is the metre, scaled by its prefix.
    const prefix = this.unwrap(unit?.Prefix);
    if (typeof prefix === "string") {
      return prefix in this._siPrefixes ? this._siPrefixes[prefix] : null;
    }
    return name === "METRE" ? 1 : null;
  }

  private static unwrap(value: any): any {
    let current = value;
    for (let i = 0; i < 4; i++) {
      if (current === null || current === undefined) return current;
      if (typeof current !== "object" || !("value" in current)) break;
      current = current.value;
    }
    return current;
  }

  private static getAbsolutePlacementRecursively(
    webIfc: WEBIFC.IfcAPI,
    modelId: number,
    placement: any,
    result: THREE.Matrix4,
    unitsFactor: number
  ) {
    // Current relative placement
    const relativePlacementId = placement.RelativePlacement.value;
    const relativePlacement = webIfc.GetLine(modelId, relativePlacementId);

    const locationId = relativePlacement.Location.value;
    const zAxisRef = relativePlacement.Axis;
    const xAxisRef = relativePlacement.RefDirection;

    const pos = new THREE.Vector3(0, 0, 0);
    const zAxis = new THREE.Vector3(0, 0, 1);
    const xAxis = new THREE.Vector3(1, 0, 0);

    const locationData = webIfc.GetLine(modelId, locationId);
    if (locationData) {
      const [x, y, z] = locationData.Coordinates;
      pos.x = x.value * unitsFactor;
      pos.y = y.value * unitsFactor;
      pos.z = z.value * unitsFactor;
    }

    if (zAxisRef) {
      const zAxisData = webIfc.GetLine(modelId, zAxisRef.value);
      const [z1, z2, z3] = (
        zAxisData.DirectionRatios as (number | { value: number })[]
      ).map((v) => (typeof v === "number" ? v : v.value));
      zAxis.x = z1;
      zAxis.y = z2;
      zAxis.z = z3;
    }

    if (xAxisRef) {
      const xAxisData = webIfc.GetLine(modelId, xAxisRef.value);
      const [x1, x2, x3] = (
        xAxisData.DirectionRatios as (number | { value: number })[]
      ).map((v) => (typeof v === "number" ? v : v.value));
      xAxis.x = x1;
      xAxis.y = x2;
      xAxis.z = x3;
    }

    const yAxis = zAxis.clone().cross(xAxis);

    const tempMatrix = new THREE.Matrix4();

    // Transforms ifc coord system to three.js coord system
    // z = -y
    // y = z

    // prettier-ignore
    tempMatrix.fromArray([
      xAxis.x, xAxis.y, xAxis.z, 0,
      yAxis.x, yAxis.y, yAxis.z, 0,
      zAxis.x, zAxis.y, zAxis.z, 0,
      pos.x,   pos.y,   pos.z,   1,
    ]);

    result.premultiply(tempMatrix);

    // Parent placement
    if (!placement.PlacementRelTo || !placement.PlacementRelTo.value) return;
    const parentPlacementId = placement.PlacementRelTo.value;
    const parentPlacement = webIfc.GetLine(modelId, parentPlacementId);
    this.getAbsolutePlacementRecursively(
      webIfc,
      modelId,
      parentPlacement,
      result,
      unitsFactor
    );
  }
}
