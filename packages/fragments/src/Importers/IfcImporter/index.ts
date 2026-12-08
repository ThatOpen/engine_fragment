import * as fb from "flatbuffers";
import { MathUtils } from "three";
import pako from "pako";
import * as WEBIFC from "web-ifc";
import * as TFB from "../../Schema";
import {
  IfcPropertyProcessor,
  IfcGeometryProcessor,
  ifcClasses,
  ProcessData,
} from "./src";
import {
  DataSet,
  GeometryProcessSettings,
  ifcCategoryMap,
  ifcRelationsMap,
  geometryTypes,
} from "../../Utils";

/**
 * An objet to convert IFC files into fragments.
 */
export class IfcImporter {
  private _builder: fb.Builder | null = null;

  /** Configuration for the web-ifc WASM module
   * @property {string} path - The path to the web-ifc WASM files
   * @property {boolean} absolute - Whether the path is absolute or relative
   */
  wasm = {
    path: "/node_modules/web-ifc/",
    absolute: false,
  };

  webIfcSettings: WEBIFC.LoaderSettings = {
    COORDINATE_TO_ORIGIN: true,
  };

  /**
   * Include source/retained entity counts and import settings in the model
   * metadata. Consumers can distinguish missing IFC data from information
   * deliberately omitted during conversion. Disabled by default.
   */
  includeImportSettings = false;

  /** A set of attribute names to exclude from serialization.
   */
  attributesToExclude = new Set([
    "Representation",
    "ObjectPlacement",
    "CompositionType",
    "OwnerHistory",
  ]);

  geometryProcessSettings: GeometryProcessSettings = {
    // TODO: Test to see if this is the correct threshold
    // if not applied, some geometries take too long to process
    threshold: 3000,
    precision: 1000000,
    normalPrecision: 10000000,
    planePrecision: 1000,
    faceThreshold: 0.6,
    forceTransparentSpaces: true,
  };

  /**
   * @summary Defines the relationships between IFC entities.
   * @description This map defines the relationships between IFC entities, specifying the relationship type,
   * and the properties that define the relationship in both directions.
   *
   * The keys of the map are IFC relationship types (e.g., `IFCRELDEFINESBYPROPERTIES`).
   * The values are objects that define the properties for relating and related entities.
   *
   * - `forRelating`: The property name on the relating entity.
   * - `forRelated`: The property name on the related entity.
   */
  relations = new Map([
    [
      WEBIFC.IFCRELDEFINESBYPROPERTIES,
      { forRelating: "DefinesOccurrence", forRelated: "IsDefinedBy" },
    ],
    [
      WEBIFC.IFCRELDEFINESBYTYPE,
      { forRelating: "ObjectTypeOf", forRelated: "IsDefinedBy" },
    ],
    [
      WEBIFC.IFCRELASSOCIATESMATERIAL,
      { forRelated: "HasAssociations", forRelating: "AssociatedTo" },
    ],
    [
      WEBIFC.IFCRELAGGREGATES,
      { forRelated: "Decomposes", forRelating: "IsDecomposedBy" },
    ],
    [
      WEBIFC.IFCRELCONTAINEDINSPATIALSTRUCTURE,
      { forRelated: "ContainedInStructure", forRelating: "ContainsElements" },
    ],
    // Needed for the spatial structure to include IFC4x3 alignment layouts:
    // alignments attach to the spatial element by reference (not containment)
    // and nest their horizontal/vertical/referent children via IfcRelNests
    // (issue #743).
    [
      WEBIFC.IFCRELREFERENCEDINSPATIALSTRUCTURE,
      {
        forRelated: "ReferencedInStructures",
        forRelating: "ReferencesElements",
      },
    ],
    [WEBIFC.IFCRELNESTS, { forRelated: "Nests", forRelating: "IsNestedBy" }],
  ]);

  /**
   * @summary A map containing sets of IFC classes, categorized into 'elements' and 'abstract'.
   * @remarks The 'elements' category contains a set of IFC classes representing physical elements.
   * The 'abstract' category contains a set of abstract IFC classes, including materials, properties, classifications, etc.
   */
  classes = {
    elements: new DataSet<number>([...ifcClasses.elements]),
    abstract: new DataSet<number>([
      ...ifcClasses.base,
      ...ifcClasses.materials,
      ...ifcClasses.properties,
      ...ifcClasses.units,
      ...ifcClasses.types,
    ]),
  };

  /**
   * Whether to include unique attributes from the imported IFC data.
   */
  includeUniqueAttributes = false;

  /**
   * Whether to include relation names from the imported IFC data.
   */
  includeRelationNames = false;

  /**
   * Whether to replace the IfcBuildingStorey.Elevation with the absolute storey elevation.
   * @remarks The value is calculated taking into consideration the relative positions between entities
   * and it is always given in meters.
   */
  replaceStoreyElevation = true;

  /**
   * Whether to replace the IfcSite.RefElevation with the absolute site elevation.
   * @remarks The value is calculated taking into consideration the relative positions between entities
   * and it is always given in meters.
   */
  replaceSiteElevation = true;

  /**
   * Whether to keep IfcSite.RefElevation and IfcBuildingStorey.Elevation as
   * they come in the file, in the file's length unit. Opt-in; defaults to false.
   * @remarks When true, {@link replaceSiteElevation} and
   * {@link replaceStoreyElevation} never overwrite a value the file has. A
   * storey without Elevation gets the z of its own placement (what IFC says
   * the value must equal), and only if {@link replaceStoreyElevation} is on.
   * A site without RefElevation keeps it empty: the height above sea level
   * can't be derived from the placements.
   */
  keepFileElevations = false;

  /**
   * Whether the generated materials should render both faces (double-sided)
   * instead of just the front face.
   * @remarks Some exporters (e.g. certain Revit pipelines) produce geometry
   * whose winding is not consistent, so front-face-only rendering can hide
   * those faces. Enable this to render both sides. Defaults to false
   * (front-face only) to match the previous behavior.
   */
  doubleSidedMaterials = false;

  /**
   * Whether to import each material's own property sets (`IfcMaterialProperties`
   * in IFC4, `IfcExtendedMaterialProperties` in IFC2X3).
   * @remarks Off by default to keep the output lean. These entities link to
   * their material through a direct `Material` attribute rather than an
   * `IfcRel*`, so when enabled the importer also synthesizes the inverse
   * `HasProperties` relation on the material, making the properties reachable as
   * element -> material -> material properties. See issue #249.
   */
  includeMaterialProperties = false;

  /**
   * Whether to import the MEP connectivity graph: the ports of distribution
   * elements (`IfcDistributionPort`) and the relations between them and their
   * elements.
   * @remarks Off by default because it grows every model's relation graph for
   * something most don't need. When enabled, the ports are imported as data and
   * these relations are kept, each with its two inverse names:
   * - `IfcRelConnectsPorts`, port to port: `ConnectedTo` on the relating port and
   *   `ConnectedFrom` on the related one.
   * - `IfcRelNests`, IFC4's port to element: `IsNestedBy` on the element and
   *   `Nests` on the port (kept by default already).
   * - `IfcRelConnectsPortToElement`, IFC2X3's port to element: `ContainedIn` on
   *   the port and `HasPorts` on the element.
   * So a viewer can walk element -> its ports -> the ports they connect to ->
   * their elements, and select a whole connected network. See
   * platform_services#27.
   */
  includeMepConnectivity = false;

  /**
   * Whether to import the profile definitions (`IfcProfileDef`) that material
   * profiles point to, so an app can show a beam's cross-section (e.g.
   * "HEA 200") next to its material.
   * @remarks Off by default. When enabled, only the profiles referenced by an
   * imported `IfcMaterialProfile` (`Profile`) or `IfcProfileProperties`
   * (`ProfileDefinition`) are imported, plus the profiles those are made of,
   * not every profile of the file (adding the profile classes to
   * `classes.abstract` would also import the ones only used by extrusions).
   * See issue #373.
   */
  includeMaterialProfileDefinitions = false;

  /**
   * If set, ignores the items that are further away to the origin than this value.
   * Keep in mind that if your IFC is correctly georreferenced, this value should never
   * be too high. If it's too high, it's either because your file uses absolute coordinates,
   * (which is a very bad idea, and usually due to a poor IFC export) or because there are
   * objects that are very, very far away (very unlikely).
   */
  distanceThreshold: number | null = 100000;

  /**
   * Whether to read geometry and properties from a single parse of the file.
   * @remarks Off by default, which parses the file twice: once for geometry,
   * and once more in a new web-ifc instance for properties. Enabling it keeps
   * the geometry step's web-ifc instance open for the properties, which skips
   * the second parse (and the second pass over `readCallback`) and avoids
   * holding two parsed copies of the file in memory. The output is the same
   * either way.
   */
  parseOnce = false;

  private get builder() {
    if (!this._builder) {
      throw new Error("Fragments: Builder not initialized");
    }
    return this._builder;
  }

  /**
   * Processes IFC data and converts it into a fragments format.
   * @param data Configuration object for processing.
   * @param data.bytes Raw IFC file data as Uint8Array.
   * @param data.raw Whether to return raw uncompressed data. If false, the output fragments will be smaller.
   * @param data.readFromCallback Whether to read data from a callback function. Useful for node.js.
   * @param data.readCallback Callback function to read IFC data. Useful for node.js.
   */
  async process(data: ProcessData) {
    this._builder = new fb.Builder(1024);

    // Opt-in material property sets (issue #249). Added here rather than in the
    // `classes` initializer so toggling the flag after construction still works.
    if (this.includeMaterialProperties) {
      for (const materialPropertyClass of ifcClasses.materialProperties) {
        this.classes.abstract.add(materialPropertyClass);
      }
    }

    // Opt-in MEP connectivity (platform_services#27): the ports, and the
    // relations that tie them to each other and to their elements.
    if (this.includeMepConnectivity) {
      for (const portClass of ifcClasses.ports) {
        this.classes.abstract.add(portClass);
      }
      this.relations.set(WEBIFC.IFCRELCONNECTSPORTS, {
        forRelated: "ConnectedFrom",
        forRelating: "ConnectedTo",
      });
      this.relations.set(WEBIFC.IFCRELNESTS, {
        forRelated: "Nests",
        forRelating: "IsNestedBy",
      });
      this.relations.set(WEBIFC.IFCRELCONNECTSPORTTOELEMENT, {
        forRelated: "HasPorts",
        forRelating: "ContainedIn",
      });
    }

    // Get geometry

    const geometryProcessor = new IfcGeometryProcessor(this);
    geometryProcessor.wasm = this.wasm;
    geometryProcessor.webIfcSettings = this.webIfcSettings;
    geometryProcessor.keepModelOpen = this.parseOnce;
    const geomData = { ...data, builder: this.builder };
    const geoms = await geometryProcessor.process(geomData);
    const { modelMesh, maxLocalID, localIDs, alignments, grids, ifcAPI } =
      geoms;

    // Get properties

    const properties = new IfcPropertyProcessor(this, this.builder);
    properties.wasm = this.wasm;
    properties.webIfcSettings = this.webIfcSettings;
    if (ifcAPI) properties.useOpenModel(ifcAPI);
    const propsArgs = {
      ...data,
      geometryProcessedLocalIDs: localIDs,
      alignments,
      grids,
      maxLocalID,
    };
    const propsData = await properties.process(propsArgs);
    const {
      relIndicesVector,
      relsVector,
      guidsVector,
      guidsItemsVector,
      metadataOffset,
      localIdsVector,
      spatialStrutureOffset,
      attributesVector,
      categoriesVector,
      uniqueAttributesVector,
      relNamesVector,
      newMaxLocalID,
    } = propsData;

    const guid = data.id ?? MathUtils.generateUUID();
    const guidRef = this.builder.createString(guid);

    TFB.Model.startModel(this.builder);
    TFB.Model.addMeshes(this.builder, modelMesh);
    TFB.Model.addMetadata(this.builder, metadataOffset);
    TFB.Model.addAttributes(this.builder, attributesVector);
    TFB.Model.addUniqueAttributes(this.builder, uniqueAttributesVector);
    TFB.Model.addRelationNames(this.builder, relNamesVector);
    TFB.Model.addLocalIds(this.builder, localIdsVector);
    TFB.Model.addCategories(this.builder, categoriesVector);
    TFB.Model.addRelationsItems(this.builder, relIndicesVector);
    TFB.Model.addRelations(this.builder, relsVector);
    TFB.Model.addGuidsItems(this.builder, guidsItemsVector);
    TFB.Model.addGuids(this.builder, guidsVector);
    TFB.Model.addSpatialStructure(this.builder, spatialStrutureOffset);
    TFB.Model.addGuid(this.builder, guidRef);
    TFB.Model.addMaxLocalId(this.builder, newMaxLocalID);
    const outData = TFB.Model.endModel(this.builder);

    this.builder.finish(outData);
    const outBytes = this.builder.asUint8Array();
    this.clean();

    const content = data.raw ? outBytes : pako.deflate(outBytes);

    data.progressCallback?.(1, {
      process: "conversion",
      state: "finish",
    });

    return content;
  }

  /**
   * Adds all attributes to the classes. Use this with precaution because it can increase the size of the output fragments.
   */
  addAllAttributes() {
    for (const categoryString in ifcCategoryMap) {
      const category = parseInt(categoryString, 10);
      if (geometryTypes.has(category)) {
        continue;
      }
      this.classes.abstract.add(category);
    }
    this.attributesToExclude = new Set();
  }

  /**
   * Adds all relations to the relations map. Use this with precaution because it can increase the size of the output fragments.
   */
  addAllRelations() {
    this.relations = new Map(ifcRelationsMap);
  }

  private clean() {
    this._builder?.clear();
    this._builder = null;
  }
}

export * from "./src/types";
