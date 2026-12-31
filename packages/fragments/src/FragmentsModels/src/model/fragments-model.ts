import * as THREE from "three";
import {
  AttributesUniqueValuesParams,
  AttrsChange,
  BIMMesh,
  CurrentLod,
  HighlightDefinition,
  Identifier,
  IndexEntry,
  ItemInformationType,
  ItemsDataConfig,
  ItemSelectionType,
  ItemsQueryConfig,
  ItemsQueryParams,
  LodMode,
  MaterialDefinition,
  ModelUid,
  RaycastData,
  RectangleRaycastData,
  RelsChange,
  ResultInputType,
  SelectionInputType,
  SnappingRaycastData,
  VirtualModelConfig,
  WorkerRequest,
} from "./model-types";

import { Cloned } from "../multithreading/cloned";
import { FragmentsConnection } from "../multithreading/fragments-connection";
import type { RemoteMethods } from "../multithreading/remote-methods";
import { MiscHelper } from "../utils";
import { MeshManager } from "./mesh-manager";

import { DataMap, EditRequest, Event } from "../../../Utils";
import { Editor } from "../edit";
import { AlignmentsManager } from "./alignments-manager";
import { BoxManager } from "./box-manager";
import { CoordinatesManager } from "./coordinates-manager";
import { DataManager } from "./data-manager";
import { EditManager } from "./edit-manager";
import { IFragmentsModel } from "./fragments-model-interface";
import { GridsConfig, GridsManager } from "./grids-manager";
import { HighlightManager } from "./highlight-manager";
import { ItemsManager } from "./items-manager";
import { MaterialManager } from "./material-manager";
import { RaycastManager } from "./raycast-manager";
import { SectionManager } from "./section-manager";
import { SequenceManager } from "./sequence-manager";
import { SetupManager } from "./setup-manager";
import { ViewManager } from "./view-manager";
import { VisibilityManager } from "./visibility-manager";

/** What a {@link FragmentsModel} is made of. */
type FragmentsModelOptions = {
  modelId: string;
  uid: ModelUid;
  meshManager: MeshManager;
  threads: FragmentsConnection;
  editor: Editor;
  threadGroup?: string;
};

/**
 * The main class for managing a 3D model loaded from a fragments file. Handles geometry, materials, visibility, highlighting, sections, and more. This class orchestrates multiple specialized managers to handle different aspects of the model like mesh management, item data, raycasting, etc. It maintains the overall state and provides the main interface for interacting with the model. The model data is loaded and processed asynchronously across multiple threads.
 */
export class FragmentsModel implements IFragmentsModel<true> {
  /**
   * A map of attribute changes that have occurred in the model.
   * The key is the local ID of the item, and the value is the change.
   */
  readonly attrsChanges = new Map<number, AttrsChange>();

  /**
   * A map of relation changes that have occurred in the model.
   * The key is the local ID of the item, and the value is the change.
   */
  readonly relsChanges = new Map<number, RelsChange>();

  /**
   * The connection to the threads that handle the model data.
   */
  readonly threads: FragmentsConnection;

  /**
   * A map of tiles that have been loaded for the model.
   * The key is the tile ID, and the value is the tile.
   */
  readonly tiles = new DataMap<string | number, BIMMesh>();

  /**
   * Event triggered after a view update cycle finishes processing.
   * Listeners receive this FragmentsModel instance, allowing queries
   * like {@link getItemsByVisibility} to retrieve seen/unseen elements.
   */
  readonly onViewUpdated = new Event<FragmentsModel>();

  /**
   * The localIds of the items held by at least one live tile of this
   * model. Updated automatically as tiles are created and deleted by
   * the mesh manager; an item held by several tiles stays until the
   * last of them is deleted. Tiles live while they are loaded, so this
   * is not a per-frame frustum test: an item hidden with `setVisible`
   * or out of view stays here until its tiles are deleted.
   */
  readonly visibleItems = new Set<number>();

  /**
   * The object that represents the model in the Three.js scene.
   */
  object = new THREE.Object3D();

  /**
   * The graphics quality of the model. It ranges from 0 (lowest) to 1 (highest).
   */
  graphicsQuality = 0;

  deltaModelId: string | null = null;

  private readonly _boxManager = new BoxManager();
  private readonly _itemsManager = new ItemsManager();
  private readonly _coordinatesManager = new CoordinatesManager();
  private readonly _setupManager = new SetupManager();
  private readonly _viewManager = new ViewManager();
  private readonly _raycastManager = new RaycastManager();
  private readonly _visibilityManager = new VisibilityManager();
  private readonly _highlightManager = new HighlightManager();
  private readonly _sectionManager = new SectionManager();
  private readonly _dataManager = new DataManager();
  private readonly _sequenceManager = new SequenceManager();
  private readonly _bbox = new THREE.Box3();
  private readonly _alignmentsManager: AlignmentsManager;
  private readonly _gridsManager: GridsManager;
  private readonly _meshManager: MeshManager;
  private readonly _editManager = new EditManager();
  private readonly _editor: Editor;

  private _isProcessing = false;
  private _isLoaded = false;
  private _frozen = false;
  private _isSetup = false;

  private readonly _modelId: string;
  // Aborted as soon as dispose() is called; an in-flight load listens to it.
  private readonly _lifetime = new AbortController();
  private _disposal: Promise<void> | null = null;

  private static _deltaModelId = "isDeltaModel";
  private _parentModelId: string | null = null;

  /**
   * The ID of the model.
   */
  get modelId() {
    return this._modelId;
  }

  /**
   * Internal key of the model, see {@link ModelUid}. Don't use this directly.
   */
  readonly _uid: ModelUid;

  /**
   * Internal signal, aborted as soon as {@link dispose} is called. Don't use
   * this directly.
   */
  get _disposedSignal(): AbortSignal {
    return this._lifetime.signal;
  }

  /**
   * The bounding box of the whole model.
   */
  get box() {
    return this._bbox.clone().applyMatrix4(this.object.matrixWorld);
  }

  /**
   * Whether the model is busy loading data.
   */
  get isBusy() {
    const arePendingRequests = this._meshManager.requests.arePending;
    return !this._isLoaded || this._isProcessing || arePendingRequests;
  }

  /**
   * Whether the model should stop updating..
   */
  get frozen() {
    return Boolean(this._frozen);
  }

  /**
   * Whether the model should stop updating..
   */
  set frozen(value: boolean) {
    if (value === this._frozen) return;
    this._frozen = value;
    if (value) return;
    this._refreshView();
  }

  /**
   * The event that is triggered when the clipping planes are needed in the thread.
   * Set this method to pass your Three.js clipping planes to the model.
   *
   * @deprecated Pass the planes with the `clippingPlanes` option of
   * {@link FragmentsModels.load}, or call {@link useClippingPlanes} after
   * loading. This callback keeps working; whichever of the two was set last
   * is the one the model uses.
   */
  get getClippingPlanesEvent() {
    return this._viewManager.getClippingPlanesEvent;
  }

  /**
   * The event that is triggered when the clipping planes are needed in the thread.
   * Set this method to pass your Three.js clipping planes to the model.
   *
   * @deprecated Pass the planes with the `clippingPlanes` option of
   * {@link FragmentsModels.load}, or call {@link useClippingPlanes} after
   * loading. This callback keeps working; whichever of the two was set last
   * is the one the model uses.
   */
  set getClippingPlanesEvent(value: () => THREE.Plane[]) {
    this._viewManager.getClippingPlanesEvent = value;
  }

  /**
   * The clipping planes the model culls against, in world space. This is the
   * array passed to {@link useClippingPlanes} (or the `clippingPlanes` load
   * option) itself, not a copy.
   */
  get clippingPlanes(): THREE.Plane[] {
    return this._viewManager.getClippingPlanesEvent();
  }

  get camera() {
    return this._viewManager.currentCamera;
  }

  get isDeltaModel() {
    return this.object.userData[FragmentsModel._deltaModelId];
  }

  get parentModelId() {
    return this._parentModelId;
  }

  /**
   * The thread group this model was loaded into, or `undefined` if it was
   * loaded into the default pool. Set once at load time, never changes.
   */
  readonly threadGroup: string | undefined;

  /**
   * The constructor of the fragments model. Don't use this directly. Use the {@link FragmentsModels.load} instead.
   */
  constructor(options: FragmentsModelOptions);
  /**
   * @deprecated Use {@link FragmentsModels.load}, or pass a single object.
   */
  constructor(
    modelId: string,
    meshManager: MeshManager,
    threads: FragmentsConnection,
    editor: Editor,
    threadGroup?: string,
  );
  constructor(
    ...args:
      | [options: FragmentsModelOptions]
      | [
          modelId: string,
          meshManager: MeshManager,
          threads: FragmentsConnection,
          editor: Editor,
          threadGroup?: string,
        ]
  ) {
    const { modelId, uid, meshManager, threads, editor, threadGroup } =
      args.length === 1 ? args[0] : FragmentsModel.fromPositional(...args);
    this._modelId = modelId;
    this._uid = uid;
    this.object.name = modelId;
    this.object.up.set(0, 0, 1);
    this._meshManager = meshManager;
    this.threads = threads;
    this._editor = editor;
    this.threadGroup = threadGroup;
    this._alignmentsManager = new AlignmentsManager(this);
    this._gridsManager = new GridsManager(this);
    this.tiles.onItemSet.add(({ value: mesh }) => this.object.add(mesh));
    this.tiles.onBeforeDelete.add(({ value: mesh }) => {
      this.object.remove(mesh);
      mesh.geometry.dispose();
      MiscHelper.forEach(mesh.material, (mat) => mat.dispose());
    });
  }

  /** The options the deprecated positional constructor stands for. */
  private static fromPositional(
    modelId: string,
    meshManager: MeshManager,
    threads: FragmentsConnection,
    editor: Editor,
    threadGroup?: string,
  ): FragmentsModelOptions {
    const uid = meshManager._newUid();
    // The caller doesn't know the uid, so it can't record the group itself.
    if (threadGroup !== undefined) {
      threads.setModelThreadGroup(uid, threadGroup);
    }
    return { modelId, uid, meshManager, threads, editor, threadGroup };
  }

  /**
   * Dispose the model. Use this when you're done with the model.
   * If you use the {@link FragmentsModels.dispose} method, this will be called automatically for all models.
   *
   * It takes effect before it returns: the model leaves
   * {@link FragmentsModels.models}, its load (if still in flight) is
   * aborted, later requests to it reject, and its modelId can be loaded
   * again right away. The returned promise resolves once the worker has
   * deleted the model too. Calling it again returns the same promise.
   *
   * @param options.keepInScene - If true, frees the model's worker slot
   *   and registry entries but leaves the THREE object, tiles, materials,
   *   alignments and grids in place. Caller must finalize the visual
   *   cleanup later via {@link finalizeDispose}. Used by `editor.save()` to
   *   swap in a freshly loaded model without a blank frame.
   */
  dispose(options?: { keepInScene?: boolean }): Promise<void> {
    // Once: a second call (an editor reset after the model was disposed by
    // hand, two owners tearing down the same model) waits for the first
    // instead of releasing everything again, which threw in
    // GridsManager.dispose.
    if (!this._disposal) {
      this._lifetime.abort();
      this._isLoaded = false;
      this.visibleItems.clear();
      this.onViewUpdated.reset();
      this._disposal = this._dataManager.dispose(
        this,
        this._meshManager,
        this._alignmentsManager,
        this._gridsManager,
        options,
      );
    }
    return this._disposal;
  }

  /**
   * Finalize a deferred dispose. Removes the THREE object from its parent,
   * tears down the tile meshes and the model's materials, and disposes the
   * model's alignments and grids.
   *
   * Only call this after `dispose({ keepInScene: true })`.
   */
  finalizeDispose() {
    this._dataManager.disposeScene({
      model: this,
      meshes: this._meshManager,
      alignments: this._alignmentsManager,
      grids: this._gridsManager,
    });
  }

  /**
   * Get the spatial structure of the model.
   */
  getSpatialStructure() {
    return this._dataManager.getSpatialStructure(this);
  }

  /**
   * Get the local IDs corresponding to the specified GUIDs.
   * @param guids - Array of GUIDs to look up.
   */
  getLocalIdsByGuids(guids: string[]) {
    return this._dataManager.getLocalIdsByGuids(this, guids);
  }

  /**
   * Translate internal `itemId`s into user-facing `localId`s, preserving
   * order. Used by GPU-readback pickers that recover item ids from the
   * per-vertex `id` attribute and need to map back to the public id
   * space.
   */
  getLocalIdsFromItemIds(itemIds: Iterable<number>) {
    return this._dataManager.getLocalIdsFromItemIds(this, itemIds);
  }

  /**
   * Get all the categories of the model.
   */
  getCategories() {
    return this._dataManager.getCategories(this);
  }

  /**
   * Get the names of every user-defined index stored on this model. See the
   * `ModelIndex` schema for the supported shapes.
   */
  getIndexNames() {
    return this._dataManager.getIndexNames(this);
  }

  /**
   * Describe the shape of a named index without performing any lookups.
   * Returns `null` if no index with that name exists.
   */
  getIndexInfo(name: string) {
    return this._dataManager.getIndexInfo(this, name);
  }

  /**
   * Get the keys of an index. Useful for keys-only indexes (membership tests,
   * iteration) but valid for any mode. Number keys come back as a
   * `Uint32Array`, string keys as `string[]`.
   */
  getIndexKeys<K extends string | number>(name: string) {
    return this._dataManager.getIndexKeys<K>(this, name);
  }

  /**
   * Get key at given index.
   * Useful for keys-only indexes but valid for any mode.
   */
  getIndexKey<K extends string | number>(name: string, index: number) {
    return this._dataManager.getIndexKey<K>(this, name, index);
  }

  /**
   * Get the values of an index. Useful for inverse lookups.
   */
  getIndexValues<V extends string | number>(name: string) {
    return this._dataManager.getIndexValues<V>(this, name);
  }

  /**
   * Test whether a key exists in the named index without resolving its value.
   */
  hasIndexEntry<K extends string | number>(name: string, key: K) {
    return this._dataManager.hasIndexEntry(this, name, key);
  }

  /**
   * Forward lookup of a single entry in the named index. The return shape
   * depends on the index mode (see {@link IndexEntry}).
   */
  getIndexEntry<K extends string | number, V extends IndexEntry>(
    name: string,
    key: K,
  ) {
    return this._dataManager.getIndexEntry<K, V>(this, name, key);
  }

  /**
   * Inverse lookup. For an index with forward direction `key -> value`,
   * returns every key that maps to `value`. The inverse map is built lazily
   * on first call and cached for the model's lifetime.
   */
  getInverseIndexEntry<K extends string | number, V extends string | number>(
    name: string,
    value: K,
  ) {
    return this._dataManager.getInverseIndexEntry<K, V>(this, name, value);
  }

  getItemsWithGeometryCategories() {
    return this._dataManager.getItemsWithGeometryCategories(this);
  }

  /**
   * Get all the items of the model that have geometry.
   */
  getItemsWithGeometry() {
    return this._dataManager.getItemsWithGeometry(this);
  }

  /**
   * Get all the items ids of the model that have geometry.
   */
  getItemsIdsWithGeometry() {
    return this._dataManager.getItemsIdsWithGeometry(this);
  }

  /**
   * Get the metadata of the model. Returns null if the model was saved without
   * metadata.
   */
  getMetadata<T extends Record<string, any> = Record<string, any>>() {
    return this._dataManager.getMetadata<T>(this);
  }

  /**
   * Get the Coordinate Reference System (CRS) data of the model, if available.
   * Returns null if the source IFC file did not contain IFCPROJECTEDCRS
   * or IFCCOORDINATEREFERENCESYSTEM entities.
   */
  getCRS() {
    return this._dataManager.getCRS(this);
  }

  /**
   * Get the GUIDs corresponding to the specified local IDs.
   * @param localIds - Array of local IDs to look up.
   */
  getGuidsByLocalIds(localIds: number[]) {
    return this._dataManager.getGuidsByLocalIds(this, localIds);
  }

  /**
   * Get the buffer of the model.
   * @param raw - Whether to get the raw buffer. If false, it will be compressed.
   */
  getBuffer(raw = false) {
    return this._dataManager.getBuffer(this, raw);
  }

  /**
   * Get a buffer containing only the specified items and their associated geometry.
   * @param localIds - The local IDs of the items to include.
   * @param raw - Whether to get the raw buffer. If false, it will be compressed.
   */
  getSubsetBuffer(localIds: number[], raw = false) {
    return this._invoke("getSubsetBuffer", [localIds, raw]);
  }

  /**
   * Get all the items of the model that belong to the specified category.
   * @param category - The category to look up.
   */
  getItemsOfCategories(categories: RegExp[]) {
    return this._dataManager.getItemsOfCategories(this, categories);
  }

  async getGuids() {
    const guids = await this._invoke("getGuids", []);
    return guids;
  }

  /**
   * Get all the local IDs of the model.
   */
  async getLocalIds() {
    const localIds = await this._invoke("getLocalIds", []);
    return localIds;
  }

  /**
   * Retrieves items based on the specified query parameters.
   *
   * @param params - The query parameters used to filter and retrieve items.
   * @param config - Optional query configuration.
   * @returns A promise that resolves to the items matching the query.
   */
  getItemsByQuery(params: ItemsQueryParams, config?: ItemsQueryConfig) {
    return this._dataManager.getItemsByQuery(this, params, config);
  }

  // TODO: Fix, this is wrong
  async getItemsMaterialDefinition(localIds: number[]) {
    const result = await this._invoke("getItemsMaterialDefinition", [localIds]);
    return result.map(({ definition, localIds }) => ({
      definition: MaterialManager.restoreColor(definition),
      localIds,
    }));
  }

  /**
   * Retrieves the geometry data for the specified local IDs.
   *
   * The returned data is structured as an array of arrays of `MeshData`,
   * which contains the necessary information to reconstruct a `THREE.BufferGeometry`.
   *
   * The result has one entry per item that has geometry, not one per
   * requested ID: IDs without geometry of their own are skipped (e.g. an IFC
   * wall whose geometry belongs to its `IfcBuildingElementPart`s), so the
   * entries are not aligned with `localIds`. Read the item of each entry from
   * its `MeshData.localId`:
   * ```ts
   * const geometries = await model.getItemsGeometry([wall, layerA, layerB]);
   * const byId = new Map(geometries.map((meshes) => [meshes[0].localId, meshes]));
   * ```
   *
   * @param localIds - An array of local IDs for which the geometry data is requested.
   * @param lod - The level of detail for the geometry (optional).
   */
  getItemsGeometry(localIds: number[], lod = CurrentLod.GEOMETRY) {
    return this._editManager.getItemsGeometry(this, localIds, lod);
  }

  getGeometries(ids: number[]) {
    return this._editManager.getGeometries(this, ids);
  }

  /**
   * Retrieves the total volume of items based on their local IDs.
   *
   * @param localIds An array of local IDs representing the items.
   * @returns A promise that resolves to the total volume of the specified items.
   */
  async getItemsVolume(localIds: number[]) {
    const volume = await this._invoke("getItemsVolume", [localIds]);
    return volume;
  }

  /**
   * Retrieves the names of all attributes associated with the model.
   *
   * @returns A promise that resolves to an array of strings, where each string is the name of an attribute.
   */
  async getAttributeNames() {
    const names = await this._invoke("getAttributeNames", []);
    return names;
  }

  /**
   * Retrieves the attribute values associated with the model.
   *
   * @returns A promise that resolves to an array of attribute values.
   */
  async getAttributeValues() {
    const values = await this._invoke("getAttributeValues", []);
    return values;
  }

  async getAttributesUniqueValues(
    params: AttributesUniqueValuesParams[],
  ): Promise<Record<string, { value: any; localIds: number[] }[]>> {
    return this._invoke("getAttributesUniqueValues", [params]);
  }

  /**
   * Retrieves the attribute types associated with the model.
   *
   * @returns A promise that resolves to an array of attribute types.
   */
  async getAttributeTypes() {
    const types = await this._invoke("getAttributeTypes", []);
    return types;
  }

  /**
   * Retrieves the names of all relations associated with this model.
   *
   * @returns A promise that resolves to an array of strings, where each string is the name of a relation.
   */
  async getRelationNames() {
    const names = await this._invoke("getRelationNames", []);
    return names;
  }

  /**
   * Get the maximum local ID of the model.
   */
  getMaxLocalId() {
    return this._dataManager.getMaxLocalId(this);
  }

  /**
   * Get an item by its ID.
   * @param id - The ID of the item to look up.
   */
  getItem(id: Identifier) {
    return this._itemsManager.getItem(this, id);
  }

  /**
   * Get the spatial structure children of the specified items.
   * @param ids - The IDs of the items to look up.
   */
  getItemsChildren(ids: Identifier[]) {
    return this._itemsManager.getItemsChildren(this, ids);
  }

  /**
   * Get all the data of the specified items.
   *
   * By default, the API returns the item’s built-in attributes only.
   * Relations are not traversed unless explicitly enabled via the `config`
   * parameter.
   *
   * @param ids - The IDs of the items to look up.
   * @param config - The configuration of the items data. By default, all
   * built-in attributes are returned and no relations are loaded.
   *
   * @example
   * // Retrieve all built-in attributes and all related entities (full graph)
   * await getItemsData(ids, {
   *   attributesDefault: true,
   *   relationsDefault: { attributes: true, relations: true },
   * });
   *
   * @example
   * // Retrieve built-in attributes and Property Sets only (via IsDefinedBy)
   * await getItemsData(ids, {
   *   attributesDefault: true,
   *   relations: {
   *     IsDefinedBy: { attributes: true, relations: true },
   *     DefinesOccurrence: { attributes: false, relations: false },
   *   },
   * });
   */
  getItemsData(ids: Identifier[], config?: Partial<ItemsDataConfig>) {
    return this._itemsManager.getItemsData(this, ids, config);
  }

  /**
   * Get the absolute positions of the specified items.
   * @param localIds - The local IDs of the items to look up.
   */
  getPositions(localIds?: number[]) {
    return this._coordinatesManager.getPositions(this, localIds);
  }

  /**
   * Gets coordinates of the model.
   */
  getCoordinates() {
    return this._coordinatesManager.getCoordinates(this);
  }

  /**
   * Retrieves the coordination matrix for the current model.
   *
   * This method utilizes the `_coordinatesManager` to compute and return a
   * `THREE.Matrix4` object based on the original model coordinates.
   */
  getCoordinationMatrix() {
    return this._coordinatesManager.getCoordinationMatrix(this);
  }

  /**
   * Get the merged bounding box of the specified items.
   * @param localIds - The local IDs of the items to look up.
   */
  getMergedBox(localIds: number[]) {
    return this._boxManager.getMergedBox(this, localIds);
  }

  /**
   * Get the individual bounding boxes of the specified items.
   * @param localIds - The local IDs of the items to look up.
   */
  getBoxes(localIds?: number[]) {
    return this._boxManager.getBoxes(this, localIds);
  }

  /**
   * Get the absolute alignments of the model (if any).
   */
  getAlignments() {
    return this._alignmentsManager.getAlignments();
  }

  /**
   * Get the horizontal alignments of the model (if any).
   */
  getHorizontalAlignments() {
    return this._alignmentsManager.getHorizontalAlignments();
  }

  /**
   * Get the vertical alignments of the model (if any).
   */
  getVerticalAlignments() {
    return this._alignmentsManager.getVerticalAlignments();
  }

  /**
   * Get the civil alignment styles of the model (if any).
   */
  getAlignmentStyles() {
    return this._alignmentsManager.getAlignmentStyles();
  }

  /**
   * Get the grids of the model (if any).
   *
   * Returns a `THREE.Group` with one child per grid (each child is a `THREE.Group`
   * that carries `userData.id = localId` and `userData.kind = "grid"`).
   *
   * Each grid's children are `THREE.Group` instances with `userData.kind = "axis"`,
   * acting as an axis container.
   * A `THREE.LINE` instance with `userData.kind = "line"` is appended to it.
   *
   * When opting in to showing labels, two `THREE.SHAPE` instances with
   * `userData.kind = "label"` and `userData.index` (the label's index, `0` or `1`)
   * are appended to the axis container.
   *
   * All grid's descendants (`"axis"`, `"line"`, `"label"`) carry `userData.tag` (the axis label value)
   * and `userData.axis` (`"uAxes"`, `"vAxes"`, or `"wAxes"`).
   */
  getGrids(config?: GridsConfig) {
    return this._gridsManager.getGrids(config);
  }

  /**
   * The shared material used to render every grid axis line.
   * Mutating its properties (color, opacity, dash sizes, etc.) updates all
   * rendered grid lines immediately. Use `setGridMaterial` to swap to a
   * different material instance.
   */
  getGridMaterial() {
    return this._gridsManager.getGridMaterial();
  }

  /**
   * Replace the shared grid material. The previous material is disposed
   * after the swap.
   */
  setGridMaterial(material: THREE.LineBasicMaterial) {
    this._gridsManager.setGridMaterial(material);
  }

  /**
   * The shared material used to render every grid axis label.
   * Mutating its properties (color, opacity, dash sizes, etc.) updates all
   * rendered grid labels immediately. Use `setGridLabelMaterial` to swap to a
   * different material instance.
   */
  getGridLabelMaterial() {
    return this._gridsManager.getLabelMaterial();
  }

  /**
   * Replace the shared grid label material. The previous material is disposed
   * after the swap.
   */
  setGridLabelMaterial(material: THREE.Material) {
    this._gridsManager.setLabelMaterial(material);
  }

  /**
   * Sets a camera for the model. The model will use it to load tiles dinamically depending on the users view
   * (e.g. hiding items that are not in the view, setting the LOD to far away items, etc).
   * @param camera - The camera to use.
   */
  useCamera(camera: THREE.PerspectiveCamera | THREE.OrthographicCamera) {
    this._viewManager.useCamera(camera);
  }

  /**
   * Sets the clipping planes the model culls against, in world space. Pass
   * the same array your renderer clips with (e.g. `renderer.clippingPlanes`):
   * the model keeps the reference and reads it on every view refresh, so
   * adding, removing or moving planes in place is picked up without calling
   * this again. Assigning a new array to `renderer.clippingPlanes` is not:
   * call this again with the new array.
   * @param planes - The clipping planes to use.
   */
  useClippingPlanes(planes: THREE.Plane[]) {
    this._viewManager.getClippingPlanesEvent = () => planes;
  }

  /**
   * Sets the LOD / culling mode of the model.
   * @param lodMode - The LOD / culling mode to set.
   */
  setLodMode(lodMode: LodMode) {
    return this._viewManager.setLodMode(this, lodMode);
  }

  /**
   * Performs a rectangle raycast on the model.
   * @param data - The data of the rectangle raycast.
   */
  rectangleRaycast(data: RectangleRaycastData) {
    return this._raycastManager.rectangleRaycast(this, data);
  }

  /**
   * Performs a raycast on the model.
   * @param data - The data of the raycast.
   */
  raycast(data: RaycastData) {
    return this._raycastManager.raycast(this, data);
  }

  /**
   * Performs a raycast on the model and returns all the results.
   * @param data - The data of the raycast.
   */
  raycastAll(data: RaycastData) {
    return this._raycastManager.raycastAll(this, data);
  }

  /**
   * Performs a raycast on the model with snapping.
   * @param data - The data of the raycast.
   */
  raycastWithSnapping(data: SnappingRaycastData) {
    return this._raycastManager.raycastWithSnapping(this, data);
  }

  /**
   * Sets the visibility of the specified items.
   * @param localIds - The local IDs of the items to set the visibility of.
   * @param visible - Whether the items should be visible.
   */
  async setVisible(localIds: number[] | undefined, visible: boolean) {
    await this._invoke("setVisible", [localIds, visible]);
  }

  /**
   * Toggles the visibility of the specified items.
   * @param localIds - The local IDs of the items to toggle the visibility of.
   */
  async toggleVisible(localIds?: number[]) {
    await this._invoke("toggleVisible", [localIds]);
  }

  /**
   * Gets the items by visibility.
   * @param visible - Whether the items should be visible.
   */
  getItemsByVisibility(visible: boolean) {
    return this._visibilityManager.getItemsByVisibility(this, visible);
  }

  /**
   * Gets the items by visibility.
   * @param localIds - The local IDs of the items to get the visibility of.
   */
  getVisible(localIds: number[]) {
    return this._visibilityManager.getVisible(this, localIds);
  }

  /**
   * Resets the visibility of all items.
   */
  resetVisible() {
    return this._visibilityManager.resetVisible(this);
  }

  /**
   * Highlights the specified items.
   * @param localIds - The local IDs of the items to highlight. If undefined, all items will be highlighted.
   * @param highlightMaterial - The material to use for the highlight, or a highlight {@link getItemsHighlight} returned.
   */
  highlight(
    localIds: number[] | undefined,
    highlightMaterial: HighlightDefinition,
  ) {
    return this._highlightManager.highlight(this, localIds, highlightMaterial);
  }

  /**
   * Applies a color to the specified items while preserving original material properties.
   * @param localIds - The local IDs of the items to color. If undefined, all items will be colored.
   * @param color - The color to apply.
   */
  setColor(localIds: number[] | undefined, color: MaterialDefinition["color"]) {
    return this._highlightManager.setColor(this, localIds, color);
  }

  /**
   * Resets the color of the specified items to their original color while preserving other highlight properties (like opacity).
   * @param localIds - The local IDs of the items to reset color for. If undefined, all items will be affected.
   */
  resetColor(localIds: number[] | undefined) {
    return this._highlightManager.resetColor(this, localIds);
  }

  /**
   * Applies an opacity to the specified items while preserving original material properties (like color).
   * @param localIds - The local IDs of the items to change opacity for. If undefined, all items will be affected.
   * @param opacity - The opacity to apply (0 to 1).
   */
  setOpacity(localIds: number[] | undefined, opacity: number) {
    return this._highlightManager.setOpacity(this, localIds, opacity);
  }

  /**
   * Resets the opacity of the specified items to their original opacity while preserving other highlight properties (like color).
   * @param localIds - The local IDs of the items to reset opacity for. If undefined, all items will be affected.
   */
  resetOpacity(localIds: number[] | undefined) {
    return this._highlightManager.resetOpacity(this, localIds);
  }

  /**
   * Ghosts (x-rays) items through a per-model GPU state texture, with no
   * per-item recolor, so it scales to millions of elements. Ghosted surfaces
   * are desaturated and drawn with a screen-door (see
   * `FragmentsModels.setGhostOpacity`). Replaces the previous ghost set. It is
   * renderer state only: highlights, visibility, picking and the worker are
   * not touched.
   * @param localIds - The key set. With `invert=false`, these items are
   *   ghosted; with `invert=true`, everything EXCEPT these is ghosted. Pass the
   *   SMALL side (e.g. the selection); the table is sized by it.
   * @param invert - Ghost the complement of `localIds` instead.
   */
  async setGhostItems(localIds: number[], invert = false) {
    // The shader keys on the INTERNAL item id (the value baked into the `id`
    // attribute), not the localId, so convert first.
    let itemIds: number[] = [];
    if (localIds.length > 0) {
      itemIds = await this.ghostItemIds(localIds);
    }
    this._meshManager.materials.setGhostItems(this._uid, itemIds, invert);
  }

  /**
   * Un-ghosts the given items in place (makes them NOT ghosted), leaving the
   * rest of the ghost state intact. Pair with visibility: showing an item
   * should also clear its ghost. No-op if no ghost is active.
   * @param localIds - The items to un-ghost.
   */
  async unsetGhostItems(localIds: number[]) {
    if (localIds.length === 0) return;
    const itemIds = await this.ghostItemIds(localIds);
    this._meshManager.materials.unsetGhostItems(this._uid, itemIds);
  }

  /** Clears the ghost (x-ray) of this model, restoring the full material. */
  clearGhost() {
    this._meshManager.materials.clearGhost(this._uid);
  }

  /**
   * The internal item ids of the given localIds (a worker round-trip). These
   * are the ids the geometry carries per vertex, which GPU lookups such as the
   * ghost key on. LocalIds with no item are left out.
   * @param localIds - The local IDs to convert.
   */
  async getItemIdsByLocalIds(localIds: number[]) {
    return this.threads.invoke(this._uid, "getItemIdsByLocalIds", [
      localIds,
    ]) as Promise<(number | null)[]>;
  }

  private async ghostItemIds(localIds: number[]) {
    return (await this.getItemIdsByLocalIds(localIds)).filter(
      (id): id is number => id !== null && id !== undefined,
    );
  }

  /**
   * Gets the highlight of the specified items: one entry per item, undefined
   * for an item without a highlight. A highlight that preserves the item's
   * original material only holds the properties it changes, see
   * {@link HighlightDefinition}.
   * @param localIds - The local IDs of the items to get the highlight of. If undefined, it will return the highlight of all items.
   */
  getItemsHighlight(localIds?: number[]) {
    return this._highlightManager.getHighlight(this, localIds);
  }

  /**
   * Gets the highlight of the specified items.
   * @deprecated Use {@link getItemsHighlight}, which returns the same. The
   * type of this one is wrong: an item without a highlight has undefined, and
   * a highlight can lack some properties.
   * @param localIds - The local IDs of the items to get the highlight of. If undefined, it will return the highlight of all items.
   */
  getHighlight(localIds?: number[]) {
    return this.getItemsHighlight(localIds) as Promise<MaterialDefinition[]>;
  }

  /**
   * Resets the highlight of the specified items.
   * @param localIds - The local IDs of the items to reset the highlight of. If undefined, it will reset the highlight of all items.
   */
  resetHighlight(localIds?: number[]) {
    return this._highlightManager.resetHighlight(this, localIds);
  }

  /**
   * Gets the item IDs of the items that are highlighted.
   */
  getHighlightItemIds() {
    return this._highlightManager.getHighlightItemIds(this);
  }

  /**
   * Gets the section (edges and fills) between the model and a given clipping plane.
   * @param plane - The plane to get the section of.
   * @param localIds - The local IDs of the items to get the section of. If undefined, it will return the section of all items.
   */
  getSection(plane: THREE.Plane, localIds?: number[]) {
    return this._sectionManager.getSection(this, plane, localIds);
  }

  /**
   * Gets all the materials IDs of the model.
   */
  getMaterialsIds() {
    return this._editManager.getMaterialsIds(this);
  }

  /**
   * Gets the materials of the model.
   * @param localIds - The local IDs of the materials to get. If undefined, it will return all materials.
   */
  getMaterials(localIds?: Iterable<number>) {
    return this._editManager.getMaterials(this, localIds);
  }

  /**
   * Gets all the representations IDs of the model.
   */
  getRepresentationsIds() {
    return this._editManager.getRepresentationsIds(this);
  }

  /**
   * Gets the representations of the model.
   * @param localIds - The local IDs of the representations to get. If undefined, it will return all representations.
   */
  getRepresentations(localIds?: Iterable<number>) {
    return this._editManager.getRepresentations(this, localIds);
  }

  /**
   * Gets all the local transforms IDs of the model.
   */
  getLocalTransformsIds() {
    return this._editManager.getLocalTransformsIds(this);
  }

  /**
   * Gets the local transforms of the model.
   * @param localIds - The local IDs of the local transforms to get. If undefined, it will return all local transforms.
   */
  getLocalTransforms(localIds?: Iterable<number>) {
    return this._editManager.getLocalTransforms(this, localIds);
  }

  /**
   * Gets all the global transforms IDs of the model.
   */
  getGlobalTransformsIds() {
    return this._editManager.getGlobalTransformsIds(this);
  }

  /**
   * Gets the global transforms of the model.
   * @param localIds - The local IDs of the global transforms to get. If undefined, it will return all global transforms.
   */
  getGlobalTransforms(localIds?: Iterable<number>) {
    return this._editManager.getGlobalTransforms(this, localIds);
  }

  /**
   * Gets all the samples IDs of the model.
   */
  getSamplesIds() {
    return this._editManager.getSamplesIds(this);
  }

  /**
   * Gets the samples of the model.
   * @param localIds - The local IDs of the samples to get. If undefined, it will return all samples.
   */
  getSamples(localIds?: Iterable<number>) {
    return this._editManager.getSamples(this, localIds);
  }

  /**
   * Returns per-tile index-buffer chunks for the given items. Each entry
   * carries a tile id and parallel `position` / `size` Uint32Arrays giving
   * the start index and index count of every contiguous run of vertices
   * belonging to one of `localIds` in that tile's index buffer.
   *
   * Lets a renderer clone a tile mesh sharing its `geometry.attributes`
   * and `index`, then call `geometry.addGroup(position[i], size[i], 0)`
   * for each chunk to draw only the matching slices. No highlight
   * material slot is allocated; the call is read-only.
   */
  getItemDrawChunks(localIds: Iterable<number>) {
    return this._dataManager.getItemDrawChunks(this, localIds);
  }

  /**
   * Gets all the items IDs of the model.
   */
  getItemsIds() {
    return this._editManager.getItemsIds(this);
  }

  /**
   * Gets the items of the model.
   * @param localIds - The local IDs of the items to get. If undefined, it will return all items.
   */
  getItems(localIds?: Iterable<number>) {
    return this._editManager.getItems(this, localIds);
  }

  /**
   * Gets the relations of the model.
   * @param localIds - The local IDs of the relations to get. If undefined, it will return all relations.
   */
  getRelations(localIds?: number[]) {
    return this._editManager.getRelations(this, localIds);
  }

  /**
   * Gets the global transforms IDs of the items of the model.
   * @param ids - The local IDs of the items to get the global transforms IDs of.
   */
  getGlobalTransformsIdsOfItems(ids: number[]) {
    return this._editManager.getGlobalTransformsIdsOfItems(this, ids);
  }

  /**
   * @deprecated Misspelled. Use
   * {@link FragmentsModel.getGlobalTransformsIdsOfItems} instead.
   */
  getGlobalTranformsIdsOfItems(ids: number[]) {
    return this.getGlobalTransformsIdsOfItems(ids);
  }

  /**
   * Gets the edited elements of the model.
   */
  getEditedElements() {
    return this._editManager.getEditedElements(this);
  }

  /**
   * Processes a sequence of actions in the worker and computes the result based on the provided input.
   *
   * @param result - The type of item information to compute, used to select the appropriate result function.
   * @param fromItems - An array of selection types, each corresponding to an items selector function.
   * @param input - The initial input data to be processed by the sequence of actions.
   * @returns The computed result after processing the sequence of actions, or `null` if the result function is not found.
   * @experimental
   */
  getSequenced<T extends ItemInformationType, U extends ItemSelectionType>(
    result: T,
    fromItems: U[],
    inputs?: {
      selector?: Partial<Record<U, SelectionInputType<U>>>;
      result?: ResultInputType<T>;
    },
  ) {
    return this._sequenceManager.getSequenced(this, result, fromItems, inputs);
  }

  async handleRequest(request: Cloned<WorkerRequest>) {
    await this._meshManager.requests.handleRequest(this._meshManager, request);
  }

  /**
   * Internal method to call a method of the model on its worker. Don't use
   * this directly. The arguments and the result are copied between threads,
   * so class instances in the result arrive as plain objects, see
   * {@link Cloned}.
   * @param method - The name of the method.
   * @param args - The arguments of the method. Optional only when every
   * parameter of the method is.
   */
  _invoke<K extends keyof RemoteMethods>(
    method: K,
    ...[args]: [] extends Parameters<RemoteMethods[K]>
      ? [args?: Parameters<RemoteMethods[K]>]
      : [args: Parameters<RemoteMethods[K]>]
  ): Promise<Cloned<Awaited<ReturnType<RemoteMethods[K]>>>> {
    // Otherwise the connection rejects it naming the uid, which means nothing
    // to whoever holds the model (or one of its items).
    if (this._lifetime.signal.aborted) {
      const error = new Error(
        `Fragments: model "${this.modelId}" is disposed.`,
      );
      return Promise.reject(error);
    }
    // A call made while the model is being set up waits in the connection
    // (#343).
    return this.threads.invoke<Awaited<ReturnType<RemoteMethods[K]>>>(
      this._uid,
      method,
      args,
    );
  }

  /**
   * Internal method to get the delta model holding this model's edits, if
   * it is loaded. Don't use this directly.
   */
  _getDeltaModel() {
    if (this.deltaModelId === null) return undefined;
    return this._meshManager.list.get(this.deltaModelId);
  }

  _getElements(localIds: Iterable<number>) {
    return this._editManager.getElements(this, localIds);
  }

  /**
   * Fast snap-only fetch keyed by **itemId**. See
   * `EditManager.getItemSnapData`. Internal — picker / SnapResolver
   * consume this. App code should keep using `_getElements` (localId).
   */
  _getItemSnapData(itemId: number) {
    return this._editManager.getItemSnapData(this, itemId);
  }

  /**
   * Internal method to finish processing. Don't use this directly.
   */
  _finishProcessing() {
    this._isProcessing = false;
    this.onViewUpdated.trigger(this);
  }

  _setDeltaModel(modelId: string) {
    this.object.userData[FragmentsModel._deltaModelId] = true;
    this._parentModelId = modelId;
  }

  /**
   * Internal method to refresh the view of the model. You shouldn't call this directly. Instead, use {@link FragmentsModels.update}.
   */
  async _refreshView(force = false) {
    // A disposed model has nothing left to show.
    const disposed = this._lifetime.signal;
    if (this.frozen || disposed.aborted) return;
    // Only mark the model busy when a REFRESH_VIEW was actually
    // dispatched — a skipped (unchanged-view) refresh produces no
    // FINISH, so setting the flag would leave `isBusy` stuck. The
    // flag flips before the worker can emit the resulting FINISH
    // (mesh batches flush at least one macrotask later), so there is
    // no window where the FINISH could be consumed first.
    const mainPromise = this._viewManager
      .refreshView(this, this._meshManager, force)
      .then((sent) => {
        if (sent) this._isProcessing = true;
      });
    const deltaPromise = this._editor._update(this);
    try {
      await Promise.all([mainPromise, deltaPromise]);
    } catch (error) {
      // Disposing the model mid-refresh rejects the refresh if it drops the
      // model's worker. Callers often don't await refreshes (see `frozen`).
      if (!disposed.aborted) throw error;
    }
  }

  /**
   * Internal method to set up the model. Don't use this directly.
   */
  async _setup(
    data: ArrayBuffer | Uint8Array,
    raw?: boolean,
    config?: VirtualModelConfig,
  ) {
    if (this._isSetup) return;
    const setup = this._setupManager.setup(this, this._bbox, data, raw, config);
    // What is asked of this model meanwhile (e.g. from a
    // `models.list.onItemSet` handler, by any path to the worker) waits for
    // the worker to have it, instead of failing with "Model not found" (#343).
    this.threads._trackSetup(this._uid, setup);
    await setup;
    this._isLoaded = true;
    this._isProcessing = true;
    this._isSetup = true;
  }

  /**
   * Internal method to edit the model. Don't use this directly.
   * @param requests - The requests to edit the model.
   */
  _edit(requests: EditRequest[]) {
    return this._editManager.edit(this, requests);
  }

  /**
   * Internal method to reset the model. Don't use this directly.
   */
  _reset() {
    return this._editManager.reset(this);
  }

  /**
   * Internal method to save the model. Don't use this directly.
   */
  _save() {
    return this._editManager.save(this);
  }

  /**
   * Internal method to get the requests of the model. Don't use this directly.
   */
  _getRequests() {
    return this._editManager.getRequests(this);
  }

  /**
   * Internal method to get the requests added since an earlier call. Don't use this directly.
   * @param from - The `count` the earlier call returned.
   * @param generation - The `generation` the earlier call returned.
   */
  _getRequestsSince(from: number, generation: number) {
    return this._editManager.getRequestsSince(this, from, generation);
  }

  /**
   * Internal method to set the requests of the model. Don't use this directly.
   * @param data - The data to set the requests of the model.
   */
  _setRequests(data: {
    requests?: EditRequest[];
    undoneRequests?: EditRequest[];
  }) {
    return this._editManager.setRequests(this, data);
  }

  /**
   * Internal method to select a request of the model. Don't use this directly.
   * @param index - The index of the request to select.
   */
  _selectRequest(index: number) {
    return this._editManager.selectRequest(this, index);
  }
}
