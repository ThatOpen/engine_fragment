import * as WEBIFC from "web-ifc";
import { Builder } from "flatbuffers";
import * as TFB from "../../../../Schema";
import { RawEntityAttrs } from "./types";
import { ifcValueTypeName } from "./value-type-name";
import { IfcImporter } from "../..";
import {
  FragmentsIfcUtils,
  ifcCategoryMap,
  getProvenanceMetadata,
} from "../../../../Utils";
import { ProcessData } from "../types";
import {
  ALIGNMENT_CATEGORY,
  AlignmentData,
  GRID_CATEGORY,
  GridData,
} from "../../../../FragmentsModels";

export interface PropertiesProcessData extends ProcessData {
  geometryProcessedLocalIDs: number[];
  alignments?: AlignmentData[];
  grids?: GridData[];
  maxLocalID: number;
}

export class IfcPropertyProcessor {
  private _lengthUnitsFactor = 1;
  private _attributesOffsets: number[] = [];
  private _relationsMap: Record<number, { [name: string]: number[] }> = {};

  // Tracks entities already placed in the spatial structure so an item
  // reachable by more than one relation (e.g. an alignment aggregated to the
  // project and also referenced by a bridge) is listed once, not duplicated.
  private _spatialVisited = new Set<number>();
  /** Category of the items that can be in the spatial structure, by express ID. */
  private _spatialCategories = new Map<number, string>();
  private _guids: string[] = [];
  private _guidsItems: number[] = [];
  private _uniqueAttributes = new Set<string>();
  private _uniqueRelNames = new Set<string>();
  private _maxLocalID = 0;

  private _ifcApi: WEBIFC.IfcAPI | null = null;
  private _modelOpen = false;
  wasm = {
    path: "/node_modules/web-ifc/",
    absolute: false,
  };

  webIfcSettings: WEBIFC.LoaderSettings = {};

  readonly expressIDs: number[] = [];

  readonly classes: string[] = [];

  async getIfcApi() {
    if (!this._ifcApi) {
      const ifcApi = new WEBIFC.IfcAPI();
      ifcApi.SetWasmPath(this.wasm.path, this.wasm.absolute);
      await ifcApi.Init();
      ifcApi.SetLogLevel(WEBIFC.LogLevel.LOG_LEVEL_OFF);
      this._ifcApi = ifcApi;
    }
    return this._ifcApi;
  }

  /**
   * Reads properties from an already open web-ifc model instead of the file.
   * @remarks The model must have ID 0. The processor disposes the instance
   * when it finishes.
   */
  useOpenModel(ifcApi: WEBIFC.IfcAPI) {
    ifcApi.SetLogLevel(WEBIFC.LogLevel.LOG_LEVEL_OFF);
    this._ifcApi = ifcApi;
    this._modelOpen = true;
  }

  private async getSchema(modelId = 0) {
    const ifcApi = await this.getIfcApi();
    const schema = ifcApi.GetModelSchema(modelId);
    if (!schema) {
      throw new Error("Fragments: IFC Schema not found");
    }
    if (schema.startsWith("IFC2X3")) {
      return "IFC2X3";
    }
    if (schema.startsWith("IFC4") && schema.replace("IFC4", "") === "") {
      return "IFC4";
    }
    if (schema.startsWith("IFC4X")) {
      return "IFC4X3";
    }
    return schema;
  }

  constructor(
    private _serializer: IfcImporter,
    private _builder: Builder,
  ) {}

  private unwrapValue(value: any): any {
    if (value === null || value === undefined) {
      return value;
    }
    if (typeof value === "object" && "value" in value) {
      return this.unwrapValue(value.value);
    }
    return value;
  }

  async process(data: PropertiesProcessData) {
    // Open the IFC
    const ifcApi = await this.getIfcApi();
    this._maxLocalID = data.maxLocalID + 1;

    if (this._modelOpen) {
      // The geometry step left the model open (IfcImporter.parseOnce).
    } else if (data.readFromCallback && data.readCallback) {
      ifcApi.OpenModelFromCallback(data.readCallback, this.webIfcSettings);
    } else if (data.bytes) {
      await ifcApi.OpenModel(data.bytes, this.webIfcSettings);
    } else {
      throw new Error("Fragments: No data provided");
    }

    // Both replacements write metres, so both need the factor (#380).
    if (
      this._serializer.replaceStoreyElevation ||
      this._serializer.replaceSiteElevation
    ) {
      await this.setLengthUnitsFactor();
    }

    const modelClasses = ifcApi
      .GetAllTypesOfModel(0)
      .map((entry) => entry.typeID);

    const schema = await this.getSchema();
    const schemaNamespace = (WEBIFC as any)[schema];
    if (!schemaNamespace) {
      throw new Error(`Fragments: Model schema not recognized.`);
    }

    // First process items that been processed by geometry processor

    const itemsWithGeom = data.geometryProcessedLocalIDs;
    await this.processItems(itemsWithGeom);
    const visitedItems = new Set(itemsWithGeom);
    data.progressCallback?.(0.6, {
      process: "attributes",
      state: "start",
      entitiesProcessed: itemsWithGeom.length,
    });

    // Now process the rest of items

    const classes = new Set([
      ...this._serializer.classes.abstract,
      ...this._serializer.classes.elements,
    ]);

    const toProcess = modelClasses.filter((type) => classes.has(type));
    const categoryPercentage = 0.15 / toProcess.length;

    for (const [index, entityClass] of toProcess.entries()) {
      const classEntities = ifcApi.GetLineIDsWithType(0, entityClass);
      if (classEntities.size() === 0) continue;
      const items: number[] = [];
      for (let index = 0; index < classEntities.size(); index++) {
        const id = classEntities.get(index);
        if (visitedItems.has(id)) continue;
        items.push(id);
      }
      if (items.length === 0) continue;
      await this.processItems(items);
      data.progressCallback?.(categoryPercentage * (index + 1) + 0.6, {
        process: "attributes",
        state: index + 1 === toProcess.length ? "finish" : "inProgress",
        class: ifcCategoryMap[entityClass],
        entitiesProcessed: items.length,
      });
    }

    // Opt-in: the profiles that material profiles point to (#373)
    if (this._serializer.includeMaterialProfileDefinitions) {
      await this.processMaterialProfileDefinitions(classes);
    }

    // Now process alignments

    const alignments = data.alignments;
    if (alignments) {
      this.processCustomItems(alignments, ALIGNMENT_CATEGORY);
    }

    // Now process grids
    const grids = data.grids;
    if (grids) {
      this.processCustomItems(grids, GRID_CATEGORY);
    }

    const relations = new Set([...this._serializer.relations.keys()]);
    const relsToProcess = modelClasses.filter((type) => relations.has(type));
    const relsPercentage = 0.15 / relsToProcess.length;

    for (const [index, rel] of relsToProcess.entries()) {
      const state = (() => {
        if (index === 0) return "start";
        if (index + 1 === relsToProcess.length) return "finish";
        return "inProgress";
      })();
      await this.processRelations([rel]);
      data.progressCallback?.(relsPercentage * (index + 1) + 0.75, {
        process: "relations",
        state,
        class: ifcCategoryMap[rel],
      });
    }

    const { relIndicesVector, relsVector } = this.getRelationsVector();
    const { guidsVector, guidsItemsVector } = this.getGuidsVector();
    const metadataOffset = await this.getMetadataOffset();
    const attributesVector = this.getAttributesVector();
    const uniqueAttributesVector = this.getUniqueAttributesVector();
    const relNamesVector = this.getRelNamesVector();

    const localIdsVector = TFB.Model.createLocalIdsVector(
      this._builder,
      this.expressIDs,
    );

    const categoriesVector = this.getCategoriesVector();

    const spatialStrutureOffset = await this.getSpatialStructureOffset();

    this.clean();

    return {
      relIndicesVector,
      relsVector,
      guidsVector,
      guidsItemsVector,
      metadataOffset,
      attributesVector,
      localIdsVector,
      categoriesVector,
      spatialStrutureOffset,
      uniqueAttributesVector,
      relNamesVector,
      newMaxLocalID: this._maxLocalID,
    };
  }

  /**
   * Imports the profile definitions referenced by the imported
   * IfcMaterialProfile (`Profile`) and IfcProfileProperties
   * (`ProfileDefinition`) items, and the profiles those are made of, instead
   * of every profile of the file (#373).
   */
  private async processMaterialProfileDefinitions(classes: Set<number>) {
    const ifcApi = await this.getIfcApi();
    const imported = new Set(this.expressIDs);
    const pending: number[] = [];

    const handleId = (value: any) =>
      value && typeof value === "object" && value.type === 5
        ? (value.value as number)
        : undefined;

    const queue = (value: any) => {
      const values = Array.isArray(value) ? value : [value];
      for (const entry of values) {
        const id = handleId(entry);
        if (id === undefined || imported.has(id)) continue;
        imported.add(id);
        pending.push(id);
      }
    };

    const sources: [number, string][] = [
      [WEBIFC.IFCMATERIALPROFILE, "Profile"],
      [WEBIFC.IFCPROFILEPROPERTIES, "ProfileDefinition"],
    ];
    for (const [sourceClass, attrName] of sources) {
      if (!classes.has(sourceClass)) continue;
      const ids = ifcApi.GetLineIDsWithType(0, sourceClass);
      for (let i = 0; i < ids.size(); i++) {
        const attrs = ifcApi.GetLine(0, ids.get(i)) as any;
        if (attrs) queue(attrs[attrName]);
      }
    }

    // Composite, derived and mirrored profiles are made of other profiles.
    for (let i = 0; i < pending.length; i++) {
      const attrs = ifcApi.GetLine(0, pending[i]) as any;
      if (!attrs) continue;
      queue(attrs.Profiles);
      queue(attrs.ParentProfile);
    }

    if (pending.length > 0) await this.processItems(pending);
  }

  private async processItems(items: number[]) {
    const ifcApi = await this.getIfcApi();
    for (let index = 0; index < items.length; index++) {
      const expressID = items[index];
      try {
        const attrs = ifcApi.GetLine(0, expressID) as RawEntityAttrs;
        if (!attrs) continue;

        // @ts-ignore
        const className = ifcCategoryMap[attrs.type];
        this.classes.push(className);
        this.expressIDs.push(expressID);
        await this.serializeAttributes(expressID, attrs);
        if (this._serializer.includeMaterialProperties) {
          this.addMaterialPropertiesInverse(expressID, attrs);
        }
      } catch (e) {
        console.log(
          `Problem reading properties for ${expressID}. If many items are problematic, it may be a problem with the category you are trying to process. You can remove it and try again.`,
        );
        console.log(e);
        await new Promise((resolve) => {
          setTimeout(resolve, 100);
        });
        continue;
      }
    }
  }

  private async processCustomItems(
    customItems: AlignmentData[] | GridData[],
    category: string,
  ) {
    for (const customItem of customItems) {
      const expressID = this._maxLocalID++;
      const attrValue = JSON.stringify(customItem);
      const attrName = "data";
      const attrType = "UNDEFINED";
      const hash = JSON.stringify([attrName, attrValue, attrType]);
      const attrOffset = this._builder.createSharedString(hash);
      if (this._serializer.includeUniqueAttributes) {
        this._uniqueAttributes.add(hash);
      }

      const dataVector = TFB.Attribute.createDataVector(this._builder, [
        attrOffset,
      ]);

      const attributesOffset = TFB.Attribute.createAttribute(
        this._builder,
        dataVector,
      );

      // @ts-ignore
      this.classes.push(category);
      this.expressIDs.push(expressID);
      this._attributesOffsets.push(attributesOffset);
    }
  }

  // `IfcMaterial.HasProperties` is the IFC4 inverse of
  // `IfcMaterialProperties.Material` (and of the IFC2X3
  // `IfcExtendedMaterialProperties` subtype). web-ifc only exposes the forward
  // `Material` reference, and the generic attribute pass records just that
  // direction, so without this the material's properties are serialized but
  // unreachable from an element. Synthesize the inverse on the material so the
  // path element -> HasAssociations -> material -> HasProperties -> material
  // properties works (issue #249). No-op for anything that isn't material
  // properties, so it's safe to call for every processed item.
  private addMaterialPropertiesInverse(
    expressID: number,
    attrs: RawEntityAttrs,
  ) {
    const type = attrs.type as unknown as number;
    if (
      type !== WEBIFC.IFCMATERIALPROPERTIES &&
      type !== WEBIFC.IFCEXTENDEDMATERIALPROPERTIES
    ) {
      return;
    }
    const material = attrs.Material;
    const materialID =
      material && typeof material === "object" && "value" in material
        ? (material as { value: unknown }).value
        : undefined;
    if (typeof materialID === "number") {
      this.addRelation(materialID, "HasProperties", [expressID]);
    }
  }

  private addRelation(expressID: number, relName: string, ids: number[]) {
    if (!this._relationsMap[expressID]) this._relationsMap[expressID] = {};
    if (!this._relationsMap[expressID][relName])
      this._relationsMap[expressID][relName] = [];
    for (const id of ids) {
      this._relationsMap[expressID][relName].push(id);
    }
    if (this._serializer.includeRelationNames) {
      this._uniqueRelNames.add(relName);
    }
  }

  private async getAbsoluteElevation(
    placement: number,
    height: { value: number },
  ) {
    const ifcApi = await this.getIfcApi();

    const localPlacementAttrs = ifcApi.GetLine(0, placement);

    let relPlacementAttrs: RawEntityAttrs | undefined;

    if (
      localPlacementAttrs?.RelativePlacement &&
      "value" in localPlacementAttrs.RelativePlacement &&
      typeof localPlacementAttrs.RelativePlacement.value === "number"
    ) {
      relPlacementAttrs = ifcApi.GetLine(
        0,
        localPlacementAttrs.RelativePlacement.value,
      );
    }

    let locationAttrs: RawEntityAttrs | undefined;

    if (
      relPlacementAttrs?.Location &&
      "value" in relPlacementAttrs.Location &&
      typeof relPlacementAttrs.Location.value === "number"
    ) {
      locationAttrs = ifcApi.GetLine(0, relPlacementAttrs.Location.value);
    }

    if (
      locationAttrs?.Coordinates &&
      Array.isArray(locationAttrs.Coordinates) &&
      "value" in locationAttrs.Coordinates[2] &&
      typeof locationAttrs.Coordinates[2].value === "number"
    ) {
      height.value += locationAttrs.Coordinates[2].value;
    }

    if (
      localPlacementAttrs?.PlacementRelTo &&
      "value" in localPlacementAttrs.PlacementRelTo &&
      typeof localPlacementAttrs.PlacementRelTo.value === "number"
    ) {
      await this.getAbsoluteElevation(
        localPlacementAttrs.PlacementRelTo.value,
        height,
      );
    }
  }

  async setLengthUnitsFactor() {
    const ifcApi = await this.getIfcApi();
    this._lengthUnitsFactor = FragmentsIfcUtils.getUnitsFactor(ifcApi);
  }

  async serializeAttributes(expressID: number, attrs: RawEntityAttrs) {
    const attrOffsets: number[] = [];
    let guid: string | null = null;

    if (
      this._serializer.replaceSiteElevation &&
      attrs.type &&
      typeof attrs.type === "number" &&
      attrs.type === WEBIFC.IFCSITE &&
      attrs.ObjectPlacement &&
      "value" in attrs.ObjectPlacement &&
      typeof attrs.ObjectPlacement.value === "number"
    ) {
      const height = { value: 0 };
      await this.getAbsoluteElevation(attrs.ObjectPlacement.value, height);
      attrs.RefElevation = new WEBIFC.IFC4X3.IfcLengthMeasure(
        height.value * this._lengthUnitsFactor,
      );
    }

    if (
      this._serializer.replaceStoreyElevation &&
      attrs.type &&
      typeof attrs.type === "number" &&
      attrs.type === WEBIFC.IFCBUILDINGSTOREY &&
      attrs.ObjectPlacement &&
      "value" in attrs.ObjectPlacement &&
      typeof attrs.ObjectPlacement.value === "number"
    ) {
      const height = { value: 0 };
      await this.getAbsoluteElevation(attrs.ObjectPlacement.value, height);
      attrs.Elevation = new WEBIFC.IFC4X3.IfcLengthMeasure(
        height.value * this._lengthUnitsFactor,
      );
    }

    let index = 0;
    for (const [attrName, attrValue] of Object.entries(attrs)) {
      if (typeof attrValue === "number" || typeof attrValue === "boolean")
        continue;
      if (
        this._serializer.attributesToExclude.has(attrName) ||
        attrValue === null ||
        attrValue === undefined
      ) {
        index++;
        continue;
      }

      // Array attributes are **usually** references to other entities
      // They must be added as a relation
      // When they are not references to other entities, the value of them all
      // is taken and packed into a single array
      if (Array.isArray(attrValue)) {
        const noHandles = attrValue.filter((handle) => handle.type !== 5);

        if (noHandles.length > 0) {
          const noHandlesValue = noHandles.map((handle) =>
            this.unwrapValue(handle.value),
          ) as number[];

          const attrData = [attrName, noHandlesValue];
          attrData.push(ifcValueTypeName(noHandles[0]) ?? "UNDEFINED");

          const hash = JSON.stringify(attrData);
          const attrOffset = this._builder.createSharedString(hash);
          attrOffsets.push(attrOffset);
        }

        const handles = attrValue.filter((handle) => handle.type === 5);
        const ids = handles.map((handle) => handle.value) as number[];
        this.addRelation(expressID, attrName, ids);
        index++;
        continue;
      }

      // Handle both wrapped values (with .value and .type) and unwrapped primitives
      let value: any;
      let type: number | undefined;

      if (
        typeof attrValue === "object" &&
        attrValue !== null &&
        "type" in attrValue
      ) {
        // Value is wrapped in an object with type information
        value = attrValue.value;
        type = attrValue.type;
      } else if (typeof attrValue === "string") {
        // Unwrapped string value
        value = attrValue;
        type = undefined;
      } else {
        // Other cases - treat as unwrapped value
        value = attrValue;
        type = undefined;
      }

      if (type === 5) {
        // Type 5 values are references to other entities
        // They must be added as a relation
        if (typeof value !== "number") continue;
        this.addRelation(expressID, attrName, [value]);
      } else {
        // Unwrap nested value objects (handles IFCREAL(), IFCINTEGER(), etc.)
        const unwrappedValue = this.unwrapValue(value);

        if (attrName === "GlobalId" && typeof unwrappedValue === "string") {
          guid = unwrappedValue;
          index++;
          continue;
        }
        // name and value must always be at index 0 and 1
        // other data can be set starting index 2
        const attrData = [attrName, unwrappedValue];

        // Infer type name from the attrValue object or from the actual value type
        let dataTypeName = ifcValueTypeName(attrValue) ?? "UNDEFINED";

        // If still undefined, infer from the unwrapped value's type
        if (dataTypeName === "UNDEFINED" || dataTypeName === "OBJECT") {
          if (typeof unwrappedValue === "number") {
            // Check if it's an integer or real number
            dataTypeName = Number.isInteger(unwrappedValue)
              ? "IFCINTEGER"
              : "IFCREAL";
          } else if (typeof unwrappedValue === "string") {
            dataTypeName = "IFCLABEL";
          } else if (typeof unwrappedValue === "boolean") {
            dataTypeName = "IFCBOOLEAN";
          }
        }

        attrData.push(dataTypeName);
        const hash = JSON.stringify(attrData);
        const attrOffset = this._builder.createSharedString(hash);
        attrOffsets.push(attrOffset);
        if (this._serializer.includeUniqueAttributes) {
          this._uniqueAttributes.add(hash);
        }
      }

      index++;
    }

    const dataVector = TFB.Attribute.createDataVector(
      this._builder,
      attrOffsets,
    );
    const attributeOffset = TFB.Attribute.createAttribute(
      this._builder,
      dataVector,
    );

    this._attributesOffsets.push(attributeOffset);
    if (guid) {
      this._guids.push(guid);
      this._guidsItems.push(expressID);
    }
  }

  getAttributesVector() {
    const attributesVector = TFB.Model.createAttributesVector(
      this._builder,
      this._attributesOffsets,
    );
    return attributesVector;
  }

  getUniqueAttributesVector() {
    const offsets: number[] = [];
    for (const hash of this._uniqueAttributes) {
      const offset = this._builder.createSharedString(hash);
      offsets.push(offset);
    }
    const uniqueAttributesVector = TFB.Model.createUniqueAttributesVector(
      this._builder,
      offsets,
    );
    return uniqueAttributesVector;
  }

  getRelNamesVector() {
    const offsets: number[] = [];
    for (const name of this._uniqueRelNames) {
      const offset = this._builder.createSharedString(name);
      offsets.push(offset);
    }
    const relationNamesVector = TFB.Model.createRelationNamesVector(
      this._builder,
      offsets,
    );
    return relationNamesVector;
  }

  getGuidsVector() {
    const guidOffsets: number[] = [];
    for (const guid of this._guids) {
      const offset = this._builder.createString(guid);
      guidOffsets.push(offset);
    }
    const guidsVector = TFB.Model.createGuidsVector(this._builder, guidOffsets);
    const guidsItemsVector = TFB.Model.createGuidsItemsVector(
      this._builder,
      this._guidsItems,
    );
    return { guidsVector, guidsItemsVector };
  }

  async processRelations(rels: number[]) {
    const ifcApi = await this.getIfcApi();
    for (const entityClass of rels) {
      const relNames = this._serializer.relations.get(entityClass);
      if (!relNames) continue;
      const { forRelating, forRelated } = relNames;
      const classEntities = ifcApi.GetLineIDsWithType(0, entityClass);
      if (classEntities.size() === 0) continue;
      for (let index = 0; index < classEntities.size(); index++) {
        const expressID = classEntities.get(index);
        try {
          const attrs = ifcApi.GetLine(0, expressID) as Record<string, any>;
          if (!attrs) continue;
          const attrKeys = Object.keys(attrs);
          const relatingKey = attrKeys.find((attr) =>
            attr.startsWith("Relating"),
          );
          const relatedKey = attrKeys.find((attr) =>
            attr.startsWith("Related"),
          );
          if (!(relatingKey && relatedKey)) continue;

          // The relating attribute may be unset/null in valid IFC. Skip if so.
          const relatingAttr = attrs[relatingKey];
          if (
            !relatingAttr ||
            relatingAttr.value === undefined ||
            relatingAttr.value === null
          ) {
            continue;
          }
          const relatingID = relatingAttr.value;

          const rawRelatedIDs = attrs[relatedKey];
          let relatedIDs: number[] = [];
          if (Array.isArray(rawRelatedIDs)) {
            // Filter out null entries (e.g. virtual boundaries with no element).
            relatedIDs = rawRelatedIDs
              .filter(
                (related) =>
                  related &&
                  related.value !== undefined &&
                  related.value !== null,
              )
              .map(({ value }: { value: number }) => value);
          } else if (
            rawRelatedIDs &&
            rawRelatedIDs.value !== undefined &&
            rawRelatedIDs.value !== null
          ) {
            relatedIDs = [rawRelatedIDs.value];
          }

          // Nothing valid to relate (e.g. a virtual space boundary) → skip.
          if (relatedIDs.length === 0) continue;

          this.addRelation(relatingID, forRelating, relatedIDs);
          for (const relatedID of relatedIDs) {
            this.addRelation(relatedID, forRelated, [relatingID]);
          }
        } catch (e) {
          console.log(`Problem reading relations for ${expressID}`);
          console.log(e);
          continue;
        }
      }
    }
  }

  getRelationsVector(clean = false) {
    const rels: number[] = [];
    const ids: number[] = [];
    for (const [expressID, entityRels] of Object.entries(this._relationsMap)) {
      if (clean && !this.expressIDs.includes(Number(expressID))) continue; // very expensive
      const definitions: number[] = [];
      for (const [attrName, _rels] of Object.entries(entityRels)) {
        let rels = _rels;
        if (clean) {
          rels = _rels.filter((id) => this.expressIDs.includes(id)); // very expensive
          if (rels.length === 0) continue;
        }
        const hash = JSON.stringify([attrName, ...rels]);
        const offset = this._builder.createSharedString(hash);
        definitions.push(offset);
      }
      if (clean && definitions.length === 0) continue;
      // ids.push(this._expressIDs.indexOf(Number(expressID)))
      ids.push(Number(expressID));
      const dataVector = TFB.Relation.createDataVector(
        this._builder,
        definitions,
      );
      const relOffset = TFB.Relation.createRelation(this._builder, dataVector);
      rels.push(relOffset);
    }
    const relsVector = TFB.Model.createRelationsVector(this._builder, rels);
    const relIndicesVector = TFB.Model.createRelationsItemsVector(
      this._builder,
      ids,
    );
    return { relIndicesVector, relsVector };
  }

  getCategoriesVector() {
    const classesOffset = this.classes.map((name) =>
      this._builder.createSharedString(name),
    );
    const categoriesVector = TFB.Model.createCategoriesVector(
      this._builder,
      classesOffset,
    );
    return categoriesVector;
  }

  async getMetadataOffset() {
    const ifcApi = await this.getIfcApi();
    const schema = ifcApi.GetModelSchema(0);

    const rawNames = ifcApi.GetHeaderLine(0, WEBIFC.FILE_NAME);
    const rawDescription = ifcApi.GetHeaderLine(0, WEBIFC.FILE_DESCRIPTION);

    const names: string[] = [];
    this.getMetadataRecursively(rawNames.arguments, names);

    const descriptions: string[] = [];
    this.getMetadataRecursively(rawDescription.arguments, descriptions);

    const crs = this.extractCRS(ifcApi);

    const importSettings = this._serializer.includeImportSettings
      ? {
          version: 1,
          sourceCounts: Object.fromEntries(
            ifcApi
              .GetAllTypesOfModel(0)
              .map(({ typeID }) => [
                ifcApi.GetNameFromTypeCode(typeID).toUpperCase(),
                ifcApi.GetLineIDsWithType(0, typeID).size(),
              ]),
          ),
          retainedCounts: this.classes.reduce<Record<string, number>>(
            (counts, category) => {
              counts[category] = (counts[category] ?? 0) + 1;
              return counts;
            },
            {},
          ),
          excludedAttributes: [...this._serializer.attributesToExclude].sort(),
          relations: Object.fromEntries(this._serializer.relations),
          materialProperties: this._serializer.includeMaterialProperties,
        }
      : undefined;

    const metadata = {
      schema,
      names,
      descriptions,
      crs,
      ...getProvenanceMetadata(),
      ...(importSettings ? { importSettings } : {}),
    } as any;

    const metadataOffset = this._builder.createString(JSON.stringify(metadata));
    return metadataOffset;
  }

  private extractCRS(ifcApi: WEBIFC.IfcAPI) {
    // Try IFCPROJECTEDCRS first, then fall back to IFCCOORDINATEREFERENCESYSTEM
    let crsEntity: any = null;
    try {
      const ids = ifcApi.GetLineIDsWithType(0, WEBIFC.IFCPROJECTEDCRS);
      if (ids.size() > 0) {
        crsEntity = ifcApi.GetLine(0, ids.get(0));
      }
    } catch {
      // IFCPROJECTEDCRS may not exist in older IFC schemas
    }

    if (!crsEntity) {
      try {
        const ids = ifcApi.GetLineIDsWithType(
          0,
          WEBIFC.IFCCOORDINATEREFERENCESYSTEM,
        );
        if (ids.size() > 0) {
          crsEntity = ifcApi.GetLine(0, ids.get(0));
        }
      } catch {
        // Not available
      }
    }

    if (!crsEntity) {
      return null;
    }

    const name = this.unwrapValue(crsEntity.Name) ?? null;
    const description = this.unwrapValue(crsEntity.Description) ?? null;
    const geodeticDatum = this.unwrapValue(crsEntity.GeodeticDatum) ?? null;
    const verticalDatum = this.unwrapValue(crsEntity.VerticalDatum) ?? null;
    const mapProjection = this.unwrapValue(crsEntity.MapProjection) ?? null;
    const mapZone = this.unwrapValue(crsEntity.MapZone) ?? null;

    // Resolve MapUnit reference to get the unit name
    let mapUnit: string | null = null;
    try {
      const unitRef = crsEntity.MapUnit;
      if (unitRef && typeof unitRef === "object" && unitRef.type === 5) {
        const unitEntity = ifcApi.GetLine(0, unitRef.value);
        if (unitEntity) {
          const unitName = this.unwrapValue(unitEntity.Name);
          if (unitName) {
            mapUnit = String(unitName);
          }
        }
      }
    } catch {
      // Unit resolution failed
    }

    // Extract IFCMAPCONVERSION if present
    let mapConversion = null;
    try {
      const convIds = ifcApi.GetLineIDsWithType(0, WEBIFC.IFCMAPCONVERSION);
      if (convIds.size() > 0) {
        const conv = ifcApi.GetLine(0, convIds.get(0));
        mapConversion = {
          eastings: this.unwrapValue(conv.Eastings) ?? 0,
          northings: this.unwrapValue(conv.Northings) ?? 0,
          orthogonalHeight: this.unwrapValue(conv.OrthogonalHeight) ?? 0,
          xAxisAbscissa: this.unwrapValue(conv.XAxisAbscissa) ?? 1,
          xAxisOrdinate: this.unwrapValue(conv.XAxisOrdinate) ?? 0,
          scale: this.unwrapValue(conv.Scale) ?? 1,
        };
      }
    } catch {
      // IFCMAPCONVERSION may not exist
    }

    return {
      name,
      description,
      geodeticDatum,
      verticalDatum,
      mapProjection,
      mapZone,
      mapUnit,
      mapConversion,
    };
  }

  private getMetadataRecursively(source: any[], target: string[]) {
    for (const item of source) {
      if (item === null || item === undefined) continue;
      if (Array.isArray(item)) {
        this.getMetadataRecursively(item, target);
      }
      if ("value" in item && typeof item.value === "string") {
        target.push(item.value);
      }
    }
  }

  /**
   * Finds the category of each item that can be reached from the roots.
   * @remarks Only of those, and not of all items: most are property values,
   * and a Map cannot hold more than 2^24 entries.
   */
  private findSpatialCategories(roots: number[], inverseAttributes: string[]) {
    const reachable = new Set(roots);
    // A Set also iterates over what is added to it meanwhile.
    for (const id of reachable) {
      for (const attrName of inverseAttributes) {
        const relations = this._relationsMap[id]?.[attrName];
        if (!relations) continue;
        for (const relatedID of relations) reachable.add(relatedID);
      }
    }

    const categories = new Map<number, string>();
    for (let i = 0; i < this.expressIDs.length; i++) {
      const id = this.expressIDs[i];
      if (!reachable.has(id) || categories.has(id)) continue;
      categories.set(id, this.classes[i]);
    }
    return categories;
  }

  private getEntityDecomposition(
    expressID: number,
    inverseAttributes: string[],
  ) {
    const offsets: number[] = [];

    for (const attrName of inverseAttributes) {
      const relations = this._relationsMap[expressID]?.[attrName];
      if (!relations) continue;

      const entityGroups: { [type: string]: number[] } = {};
      for (const relatedID of relations) {
        if (this._spatialVisited.has(relatedID)) continue;
        const entityClass = this._spatialCategories.get(relatedID);
        if (!entityClass) continue;
        this._spatialVisited.add(relatedID);
        if (!entityGroups[entityClass]) entityGroups[entityClass] = [];
        entityGroups[entityClass].push(relatedID);
      }

      for (const category in entityGroups) {
        const entities = entityGroups[category];
        const childrenOffsets = entities.map((id) =>
          this.getEntityDecomposition(id, inverseAttributes),
        );
        const childrenVector = TFB.SpatialStructure.createChildrenVector(
          this._builder,
          childrenOffsets,
        );
        const categoryOffset = this._builder.createSharedString(category);

        TFB.SpatialStructure.startSpatialStructure(this._builder);
        TFB.SpatialStructure.addCategory(this._builder, categoryOffset);
        TFB.SpatialStructure.addChildren(this._builder, childrenVector);
        const offset = TFB.SpatialStructure.endSpatialStructure(this._builder);
        offsets.push(offset);
      }
    }

    const childrenVector = TFB.SpatialStructure.createChildrenVector(
      this._builder,
      offsets,
    );
    TFB.SpatialStructure.startSpatialStructure(this._builder);
    TFB.SpatialStructure.addLocalId(this._builder, expressID);
    TFB.SpatialStructure.addChildren(this._builder, childrenVector);
    const offset = TFB.SpatialStructure.endSpatialStructure(this._builder);

    return offset;
  }

  async getSpatialStructureOffset() {
    const ifcApi = await this.getIfcApi();
    const ifcClass = WEBIFC.IFCPROJECT;
    const classEntities = [...ifcApi.GetLineIDsWithType(0, ifcClass)];
    // The project roots are the entry points; mark them visited so a stray
    // reference back to them can't re-nest the whole tree.
    this._spatialVisited = new Set<number>(classEntities);
    // Beyond the classic containment/aggregation relations, we follow:
    //   - ReferencesElements (IfcRelReferencedInSpatialStructure): IFC4x3
    //     alignments attach to the spatial element (e.g. IfcBridge) by
    //     reference, not containment, so this is how IfcAlignment is reached.
    //   - IsNestedBy (IfcRelNests): IfcAlignment nests its
    //     IfcAlignmentHorizontal / IfcAlignmentVertical / IfcReferent, and
    //     those nest their segments, via IfcRelNests.
    // Without both, alignment layouts were absent from getSpatialStructure()
    // even though the items exist in the model (issue #743).
    const inverseAttributes = [
      "IsDecomposedBy",
      "ContainsElements",
      "ReferencesElements",
      "IsNestedBy",
    ];
    this._spatialCategories = this.findSpatialCategories(
      classEntities,
      inverseAttributes,
    );
    const childrenOffsets = classEntities.map((id) =>
      this.getEntityDecomposition(id, inverseAttributes),
    );

    const categoryOffset = this._builder.createSharedString("IFCPROJECT");
    const childrenVector = TFB.SpatialStructure.createChildrenVector(
      this._builder,
      childrenOffsets,
    );
    TFB.SpatialStructure.startSpatialStructure(this._builder);
    TFB.SpatialStructure.addCategory(this._builder, categoryOffset);
    TFB.SpatialStructure.addChildren(this._builder, childrenVector);
    const offset = TFB.SpatialStructure.endSpatialStructure(this._builder);
    return offset;
  }

  clean() {
    this._ifcApi?.Dispose();
    this._ifcApi = null;
    this._modelOpen = false;
    this._guids = [];
    this._guidsItems = [];
    this._attributesOffsets = [];
    this._relationsMap = {};
    this._spatialVisited.clear();
    this._spatialCategories.clear();
    this._uniqueAttributes.clear();
    this._uniqueRelNames.clear();
    (this.expressIDs as any) = [];
    (this.classes as any) = [];
  }
}
