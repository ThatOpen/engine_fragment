import * as THREE from "three";
import {
  TileData,
  LodClass,
  normalizationValue,
  VirtualMeshManager,
  VirtualShellManager,
  VirtualCircleExtrusionManager,
} from "../virtual-meshes";
import {
  ObjectClass,
  CurrentLod,
  DataBuffer,
  limitOf2Bytes,
  TileRequestClass,
  SnappingClass,
  LodMode,
  VirtualMultithreadingConfig,
} from "../../model/model-types";
import { VirtualBoxController } from "../../bounding-boxes";
import {
  CRC,
  CameraUtils,
  MultiBufferData,
  TransformHelper,
  MiscHelper,
  BoxUtils,
} from "../../utils";

import { Connection } from "../../multithreading/connection";
import {
  RepresentationClass,
  Model,
  Meshes,
  Sample,
  Representation,
} from "../../../../Schema";
import { ItemConfigController } from "./item-config-controller";
import { MeshConnection } from "../../multithreading/mesh-connection";
import { threadSeq } from "../../multithreading/thread-seq";
import { RaycastController } from "./raycast-controller";
import { VirtualMemoryController } from "./virtual-memory-controller";

type VirtualMeshes = Map<RepresentationClass, VirtualMeshManager>;

export type VirtualTileData = {
  modelId: string;
  connection: Connection;
  multithreading?: VirtualMultithreadingConfig;
  model: Model;
  boxes: VirtualBoxController;
  items: ItemConfigController;
  materials: number[];
};

enum TileDimension {
  SMALL = 0,
  MEDIUM = 1,
  LARGE = 2,
}

export class VirtualTilesController {
  meshes: Meshes;
  tilesUpdated = false;

  /** `generate` is still building the tiles (it yields between steps): updates wait for it, see `update`. */
  private _generating = false;

  private static _graphicMemoryConsumed = 0;

  private readonly _sampleAmount: number;
  private readonly _tileDimension: number;
  private readonly _tileBySample: Array<number | number[]>;
  private readonly _lodBySample: number[];
  private readonly _virtualMeshes: VirtualMeshes = new Map();
  private readonly _meshConnection: MeshConnection;
  private readonly _samples: ItemConfigController;
  /**
   * Samples whose cached highlight id no longer means what it meant (#344): highlight ids are reclaimed when nothing is
   * highlighted (`forgetHighlights`) and the same numbers handed out again for other definitions, so comparing ids alone said
   * «unchanged» and the meshes kept the old colour. Compared as changed until the sample is written again.
   */
  private readonly _staleHighlight: Uint8Array;
  private readonly _tileIdGenerator = new CRC();
  private readonly _tiles = new Map<number, TileData>();
  private readonly _tilesChanged = new Set<number>();
  private readonly _sizeByTile = new Map<number, number>();
  private readonly _samplesDimensions: DataBuffer;
  private readonly _sampleLodClass: DataBuffer;
  private readonly _sampleLodState: DataBuffer;
  private readonly _sampleLodSize: DataBuffer;
  private readonly _boxes: VirtualBoxController;
  private readonly _items: ItemConfigController;
  private readonly _materials: number[];
  private readonly _modelId: string;
  private readonly _model: Model;

  private readonly _lastView = {
    rotation: new THREE.Vector3(),
    location: new THREE.Vector3(),
  };
  private readonly _params = {
    updateTime: 16,
    updateSamples: 64,
    updateviewOrientation: (8 * Math.PI) / 180,
    updateViewPosition: 256,
    smallTileSize: 0.32,
    mediumTileSize: 4,
    smallObjectSize: 2,
    smallScreenSize: 2,
    mediumScreenSize: 4,
    largeScreenSize: 16,
    tempTileDataSize: 6,
    tileIdIncrement: 1,
    tileSizeMultiplier: 10,
    minTileDimension: 32,
    tileDimensionFactor: 8,
  };

  private readonly _temp = {
    sample: new Sample(),
    representation: new Representation(),
    vector: new THREE.Vector3(),
    matrix: new THREE.Matrix4(),
    transform: new THREE.Matrix4(),
    boundingBox: new THREE.Box3(),
    sampleGeometry: {} as any,
    box: new THREE.Box3(),
    raycastPoints: [] as any[],
    tileData: {
      positionCount: this._params.tempTileDataSize,
      objectClass: ObjectClass.LINE,
      positionBuffer: new Float32Array(this._params.tempTileDataSize),
    } as TileData,
    tileCenter: new THREE.Vector3(),
    tile: {
      objectClass: ObjectClass.LINE,
      positionCount: 6,
    } as TileData,
    viewDimension: 0,
    pastFieldOfview: 0,
  };

  private _currentSample = 0;
  /**
   * Whether the sweep may rewind to the largest samples on the next big
   * view change. Cleared by a rewind, set again when the cursor wraps, so
   * the sweep rewinds at most once per full lap (see {@link rewindSweep}).
   */
  private _rewindArmed = true;
  private _virtualPlanes: THREE.Plane[] = [];
  private _changedSamples = 0;
  private _virtualView: any;

  /**
   * Per-sample frustum verdict from the spatial hierarchy, refreshed on
   * every real view change: 1 = the sample's box is provably outside
   * the frustum/clipping planes (skip all per-sample plane math in
   * {@link fetchLodLevel}), 0 = candidate (run the exact per-sample
   * test as before, so the final classification is unchanged). All
   * zeroes when no view or lookup exists — the pass then behaves
   * exactly like the flat version.
   */
  private _outsideMask: Uint8Array;

  private _lodMode = LodMode.DEFAULT;

  constructor(data: VirtualTileData) {
    this._modelId = data.modelId;
    this._model = data.model;
    this._boxes = data.boxes;
    this._items = data.items;
    this._materials = data.materials;
    this._meshConnection = new MeshConnection(
      data.modelId,
      data.connection,
      data.multithreading,
    );
    this.meshes = data.model.meshes() as Meshes;
    this._sampleAmount = this.meshes.samplesLength();
    this._samples = new ItemConfigController(this._sampleAmount);
    this._staleHighlight = new Uint8Array(this._sampleAmount);
    this._samplesDimensions = new Int32Array(this._sampleAmount);
    this._sampleLodClass = new Uint8Array(this._sampleAmount);
    this._sampleLodState = new Uint8Array(this._sampleAmount);
    this._sampleLodSize = new Float32Array(this._sampleAmount);
    this._outsideMask = new Uint8Array(this._sampleAmount);
    this._tileDimension = this.computeTileSize();
    this._tileBySample = new Array(this._sampleAmount);
    this._lodBySample = new Array(this._sampleAmount);
    this.init();
  }

  /**
   * The highlight ids were reclaimed (`VirtualMaterialController.reclaimHighlights`): every sample that held one is compared as
   * changed on the next pass, whatever number it gets now (#344).
   */
  forgetHighlights() {
    for (let id = 0; id < this._sampleAmount; id++) {
      if (this._samples.getHighlight(id) !== 0) this._staleHighlight[id] = 1;
    }
  }

  restart() {
    this.resetUpdateProcess();
    this._meshConnection.clean();
  }

  fetchSample(id: number, lod: CurrentLod) {
    this.fetchSampleAndRepresentation(id);
    const mesh = this.fetchCurrentMesh();
    const sample = this.sampleTemplate(id);
    sample.geometries = this.sampleGeoms(sample, lod, mesh);
    return sample;
  }

  fetchGeometry(id: number) {
    this.meshes.representations(id, this._temp.representation);
    const mesh = this.fetchCurrentMesh();
    return mesh.fetchMeshes(id, true);
  }

  dispose() {
    this._meshConnection.dispose();
    for (const [, mesh] of this._virtualMeshes) {
      mesh.dispose();
    }
    // The tile memory counter is shared by every model on this worker and
    // only eviction used to decrement it, so a disposed model's realized
    // tiles stayed counted and pushed the worker toward overflow for good.
    for (const [, tile] of this._tiles) {
      if (!tile.notVirtual) continue;
      tile.notVirtual = false;
      VirtualTilesController._graphicMemoryConsumed -= tile.usedMemory!;
    }
  }

  async generate(
    onProgress?: (progress: number) => void,
    throwIfAborted?: () => void,
  ) {
    this._generating = true;
    try {
      await this.generateTiles(onProgress, throwIfAborted);
    } finally {
      this._generating = false;
    }
  }

  private async generateTiles(
    onProgress?: (progress: number) => void,
    throwIfAborted?: () => void,
  ) {
    for (const [, mesh] of this._virtualMeshes) {
      mesh.setupTemplates();
    }
    const step = Math.max(1, Math.floor(this._sampleAmount / 20));
    // Fill tiles in descending sample-dimension order (the same order the
    // cull sweep uses) instead of file order. A tile's index buffer is
    // laid out in insertion order and the per-sample LOD decision is
    // driven by screen size, so with size-sorted samples the geometry /
    // wires / invisible cut through a tile becomes one or two contiguous
    // runs instead of dozens of interleaved ones — and every visible run
    // is a separate `geometry.groups` entry, i.e. a separate draw call on
    // the main thread. Tile membership itself is unchanged.
    const yielder = VirtualTilesController.createYielder();
    try {
      for (let i = 0; i < this._sampleAmount; i++) {
        this.generateSampleInTiles(this._samplesDimensions[i]);
        if (i % step === 0) {
          onProgress?.(i / this._sampleAmount);
          // Yield the worker thread so progress messages get dispatched
          // and pending ABORT_MODEL messages can be processed. The yield
          // is not a timer: browsers clamp nested timers to 4 ms, so
          // yielding with setTimeout at every step made each load wait
          // 60-80 ms even for a model of a few items, such as an editor
          // delta model. Yielding less often instead (after a time budget)
          // saves the same wait, but then a load shorter than the budget
          // cannot be aborted once it has started.
          await yielder.wait();
          throwIfAborted?.();
        }
      }
    } finally {
      yielder.close();
    }
    this.setupTileVisibilityAndHighlight();
  }

  /**
   * A way to give the event loop a turn without the minimum delay of a
   * timer. In a browser or a worker it is a message posted to a channel of
   * our own: a task like any other, so messages that were already waiting
   * (an abort) are delivered first. Node handles a port's messages in a row
   * without letting anything else in, so setImmediate is used there.
   * Falls back to a timer where there is neither.
   */
  private static createYielder() {
    if (typeof setImmediate === "function") {
      return {
        wait: () =>
          new Promise<void>((resolve) => {
            setImmediate(resolve);
          }),
        close: () => {},
      };
    }
    if (typeof MessageChannel === "undefined") {
      return {
        wait: () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          }),
        close: () => {},
      };
    }
    const { port1, port2 } = new MessageChannel();
    let resume: (() => void) | null = null;
    port1.onmessage = () => {
      const resolve = resume;
      resume = null;
      resolve?.();
    };
    return {
      wait: () =>
        new Promise<void>((resolve) => {
          resume = resolve;
          port2.postMessage(null);
        }),
      close: () => {
        port1.onmessage = null;
        port1.close();
        port2.close();
      },
    };
  }

  setupView(view: any) {
    const previous = this._virtualView;
    this._virtualView = view;
    VirtualMemoryController.setCapacity(view.meshThreshold);
    if (previous && this.viewEquals(previous, view)) {
      // Same view as before (typically a forced update used as a
      // completion fence): adopt the new view object (it may carry a
      // fresh graphicThreshold) but skip the full re-cull. If the
      // previous pass already finished, emit a FINISH directly so
      // main-side `forceUpdateFinish` fences settle; if a pass is
      // still running, its natural FINISH will carry this RPC's seq
      // because the stamp is read at emission time.
      this.setupViewPlanes();
      if (this.tilesUpdated) {
        this.emitFinish();
      }
      return;
    }
    // FINISH means "the latest view is complete", so the pass count
    // starts over and a FINISH still queued for the superseded view is
    // dropped. The sweep itself carries on from where it is: tile state
    // is kept, and a rewind to the largest samples is rate-limited.
    this.restart();
    this.updateOrientationIfNeeded();
    this.updatePositionIfNeeded();
    this.setupViewPlanes();
    this.updateOutsideMask();
  }

  /**
   * Rebuilds {@link _outsideMask} from the spatial hierarchy for the
   * current view. One hierarchy walk per view change replaces the
   * per-sample plane tests for everything that is provably outside —
   * with a zoomed-in camera that is typically most of the model. Falls
   * back to all-candidates (no skipping) when the model has no lookup
   * (empty model) or no view yet.
   */
  private updateOutsideMask() {
    const lookup = this._boxes.lookup;
    const frustum = this._virtualView?.cameraFrustum;
    if (!lookup || !frustum) {
      this._outsideMask.fill(0);
      return;
    }
    const clipping = this._virtualView.clippingPlanes ?? [];
    lookup.fillOutsideFrustumMask(clipping, frustum, this._outsideMask);
  }

  updateVirtualMeshes(itemIds: number[]) {
    if (!itemIds || !this._virtualView) {
      return;
    }
    for (const itemId of itemIds) {
      this.updateItem(itemId);
    }
    this.restart();
  }

  getSampleTransform(id: number) {
    this.fetchSampleAndRepresentation(id);
    const sample = this.sampleTemplate(id);
    return sample.transform;
  }

  /**
   * For every loaded tile that contains at least one of the given items,
   * returns the index-buffer chunks those items occupy in the tile.
   *
   * Lets a renderer clone the tile mesh sharing its `geometry.attributes`
   * and `index`, then add `geometry.groups` for just the returned chunks
   * to draw only the outlined slices. No highlight bookkeeping, no
   * per-item slot allocation, no material array growth.
   *
   * Samples are stored in the tile in insertion order with locations
   * `0..N-1`; `indexLocation[i]` is the start of sample `i` in the tile's
   * index buffer, so a contiguous run of in-set samples maps to a single
   * `(position, size)` chunk.
   *
   * @param itemIds - Internal item ids to look up. Public callers go
   *   through {@link VirtualFragmentsModel.getItemDrawChunks}, which
   *   accepts localIds and converts.
   * @returns One entry per affected tile. `position[i]` and `size[i]`
   *   are parallel arrays giving start index and index count.
   */
  getDrawChunksForItems(
    itemIds: Set<number>,
  ): Array<{ tileId: number; position: Uint32Array; size: Uint32Array }> {
    const result: Array<{
      tileId: number;
      position: Uint32Array;
      size: Uint32Array;
    }> = [];
    if (itemIds.size === 0) return result;

    for (const [tileId, tile] of this._tiles) {
      // `notVirtual === true` means the tile has been realized (buffers
      // exist, a CREATE message was sent to main thread). Virtual
      // placeholders have nothing to outline.
      if (!tile.notVirtual) continue;
      const totalIndices = tile.indexCount ?? 0;
      if (!totalIndices) continue;

      const positions: number[] = [];
      const sizes: number[] = [];
      let runStart = -1;
      let location = 0;
      for (const [sample] of tile.sampleLocation) {
        const inSet = itemIds.has(this.itemId(sample));
        if (inSet) {
          if (runStart < 0) runStart = location;
        } else if (runStart >= 0) {
          const startIdx = tile.indexLocation[runStart];
          const endIdx = tile.indexLocation[location];
          positions.push(startIdx);
          sizes.push(endIdx - startIdx);
          runStart = -1;
        }
        location++;
      }
      if (runStart >= 0) {
        const startIdx = tile.indexLocation[runStart];
        positions.push(startIdx);
        sizes.push(totalIndices - startIdx);
      }

      if (positions.length === 0) continue;
      result.push({
        tileId,
        position: new Uint32Array(positions),
        size: new Uint32Array(sizes),
      });
    }

    return result;
  }

  async update(time: number) {
    // Not while `generate` is still building the tiles (#352): it yields between steps, and their visibilities
    // and highlights only exist once it ends, so an update in one of those yields threw «Malformed tile!» as an
    // unhandled rejection. The update is only answered; the next one after the load does the work.
    if (this._generating) {
      this.notifyUpdateFinished();
      return;
    }
    this.updateTiles(time);
    for (const tileId of this._tilesChanged) {
      const tile = this._tiles.get(tileId) as TileData;
      this._meshConnection.process({
        tileRequestClass: TileRequestClass.UPDATE,
        modelId: this._modelId,
        tileId,
        objectClass: tile.objectClass,
        material: tile.materialId as number,
        tileData: this.getTileData(tile),
        currentLod: tile.lod as number,
      });
    }
    this._tilesChanged.clear();
    // After the tile updates of this tick, never before: main resolves
    // `update(true)` and drains its queue when FINISH lands, so anything
    // sent after it waits for the next timed update to reach the screen.
    this.notifyUpdateFinished();
  }

  raycast(
    representation: Representation,
    ray: THREE.Ray,
    frustum: THREE.Frustum,
    snap?: SnappingClass,
  ) {
    this._temp.raycastPoints = [];
    const rClass = representation.representationClass();
    const mesh = this._virtualMeshes.get(rClass) as VirtualMeshManager;
    this.manageRaycast(mesh, representation, ray, frustum, snap);
    return this._temp.raycastPoints;
  }

  setLodMode(lodMode: LodMode) {
    this._lodMode = lodMode;
    this.restart();
  }

  private init() {
    const shells = new VirtualShellManager(this._modelId, this.meshes);
    const shellsRepresentation = shells.getRepresentation();
    this._virtualMeshes.set(shellsRepresentation, shells);
    const ces = new VirtualCircleExtrusionManager(this._modelId, this.meshes);
    const cesRepresentation = ces.getRepresentation();
    this._virtualMeshes.set(cesRepresentation, ces);
    this.processSamplesDimension();
    this.fetchSampleLodSize();
  }

  private initSampleLod(id: number) {
    this.fetchSampleAndRepresentation(id);
    const mesh = this.fetchCurrentMesh();
    this._sampleLodClass[id] = mesh.getLodClass();
    this._sampleLodState[id] = CurrentLod.INVISIBLE;
  }

  private fetchSampleAndRepresentation(id: number) {
    this.meshes.samples(id, this._temp.sample);
    this.meshes.representations(
      this._temp.sample.representation(),
      this._temp.representation,
    );
  }

  private fetchCurrentMesh() {
    const rClass = this._temp.representation.representationClass();
    return this._virtualMeshes.get(rClass) as VirtualMeshManager;
  }

  private fetchCurrentMaterial() {
    const materialId = this._temp.sample.material();
    return this._materials[materialId];
  }

  private fetchSampleLodSize() {
    for (let i = 0; i < this._sampleAmount; i++) {
      this.initSampleLod(i);
      TransformHelper.getBox(this._temp.representation, this._temp.box);
      this._sampleLodSize[i] = BoxUtils.getWidth(this._temp.box);
    }
  }

  private setupTileVisibilityAndHighlight() {
    for (const [, tile] of this._tiles) {
      tile.visibilities = new MultiBufferData<boolean>(tile.size, false);
      tile.highlights = new MultiBufferData<number>(tile.size, 0);
    }
  }

  private addLodToTile(mesh: VirtualMeshManager, id: number, material: number) {
    if (mesh.getLodClass() === LodClass.AABB) {
      this.addBoxLodToTile(id, material);
      return;
    }

    if (mesh.getLodClass() === LodClass.CUSTOM) {
      this.addCustomLodToTile(mesh, id, material);
    }
  }

  private addBoxLodToTile(id: number, material: number) {
    this._lodBySample[id] = this.lodTileAppendSample(id, material);
  }

  private notifyUpdateFinished() {
    const noficationNotSentYet = !this.tilesUpdated;
    const samplesUpdated = this._changedSamples >= this._sampleAmount;
    const updateFinished = samplesUpdated && noficationNotSentYet;
    if (!updateFinished) {
      return;
    }
    this.emitFinish();
    this.tilesUpdated = true;
  }

  private emitFinish() {
    this._meshConnection.process({
      tileRequestClass: TileRequestClass.FINISH,
      modelId: this._modelId,
      // Stamp with the highest seq this worker has seen on incoming
      // RPCs. Because RPC handlers serialize with the update tick on
      // the worker (single-threaded JS), any RPC that finished before
      // this tick has had its state changes processed during it — so
      // any tile updates emitted in this batch reflect those RPCs'
      // effects. Main uses the stamp to resolve `forceUpdateFinish`
      // waiters precisely, no buffer / poll required.
      seq: threadSeq.lastSeen,
    });
  }

  /**
   * Structural equality of two worker-side views, covering every field
   * the culling/LOD pass reads. `graphicThreshold` is deliberately
   * ignored — it only budgets the invisible-tile cache, so a change in
   * it must not trigger a full re-cull (the new value still takes
   * effect because the caller stores the incoming view first).
   */
  private viewEquals(a: any, b: any): boolean {
    if (
      a.fov !== b.fov ||
      a.orthogonalDimension !== b.orthogonalDimension ||
      a.viewSize !== b.viewSize ||
      a.graphicQuality !== b.graphicQuality
    ) {
      return false;
    }
    if (!this.vectorEquals(a.cameraPosition, b.cameraPosition)) {
      return false;
    }
    const aPlanes = a.cameraFrustum.planes;
    const bPlanes = b.cameraFrustum.planes;
    for (let i = 0; i < aPlanes.length; i++) {
      if (!this.planeEquals(aPlanes[i], bPlanes[i])) {
        return false;
      }
    }
    const aClipping = a.clippingPlanes || [];
    const bClipping = b.clippingPlanes || [];
    if (aClipping.length !== bClipping.length) {
      return false;
    }
    for (let i = 0; i < aClipping.length; i++) {
      if (!this.planeEquals(aClipping[i], bClipping[i])) {
        return false;
      }
    }
    return true;
  }

  private planeEquals(a: THREE.Plane, b: THREE.Plane) {
    return a.constant === b.constant && this.vectorEquals(a.normal, b.normal);
  }

  private vectorEquals(a: THREE.Vector3, b: THREE.Vector3) {
    return a.x === b.x && a.y === b.y && a.z === b.z;
  }

  private updatePositionIfNeeded() {
    const positionThreshold = this._params.updateViewPosition;
    const pos = this._virtualView.cameraPosition;
    const positionChange = pos.distanceToSquared(this._lastView.location);
    const positionNeedsUpdate = positionChange > positionThreshold;
    if (positionNeedsUpdate && this.rewindSweep()) {
      this._lastView.location.copy(pos);
    }
  }

  /**
   * Restarts the sweep at the largest samples, so a big view change
   * repaints what dominates the screen first. At most once per full lap:
   * under continuous motion (#300) every refresh crossed a threshold, the
   * sweep kept going back to the start and the smaller samples were never
   * revisited until the camera stopped. Returns whether the cursor is now
   * at the start of the sweep.
   */
  private rewindSweep() {
    if (!this._rewindArmed && this._currentSample !== 0) {
      return false;
    }
    this._currentSample = 0;
    this._rewindArmed = false;
    return true;
  }

  private updateCurrentSample() {
    this._currentSample++;
    if (this._currentSample >= this._sampleAmount) {
      this._currentSample = 0;
      this._rewindArmed = true;
    }
    this._changedSamples++;
  }

  private processSamplesDimension() {
    for (let i = 0; i < this._sampleAmount; i++) {
      this._samplesDimensions[i] = i;
    }
    this._samplesDimensions.sort((a, b) => {
      const bDimension = this._boxes.dimensionOf(b);
      const aDimension = this._boxes.dimensionOf(a);
      return bDimension - aDimension;
    });
  }

  /**
   * Defensive only. A camera-less main thread sends a model-containing frustum
   * rather than omitting one, so this should always be true in practice —
   * but the field is untyped across the worker boundary, and dereferencing
   * it unguarded is what turns a missing frustum into a crash on every
   * frame instead of a degraded view.
   */
  private get hasCameraFrustum() {
    return !!this._virtualView.cameraFrustum;
  }

  private setupViewPlanes() {
    this._virtualPlanes = [];
    if (this.hasCameraFrustum) {
      for (const plane of this._virtualView.cameraFrustum.planes) {
        this._virtualPlanes.push(plane);
      }
    }
    if (this._virtualView.clippingPlanes) {
      for (const plane of this._virtualView.clippingPlanes) {
        this._virtualPlanes.push(plane);
      }
    }
  }

  private updateOrientationIfNeeded() {
    const orientation = this.getCurrentViewOrientation();
    // No frustum → no camera → orientation tracking is meaningless.
    if (!orientation) return;
    const orientationThreshold = this._params.updateviewOrientation;
    const orientationChange = orientation.angleTo(this._lastView.rotation);
    const orientationNeedsUpdate = orientationChange > orientationThreshold;
    if (orientationNeedsUpdate && this.rewindSweep()) {
      this._lastView.rotation.copy(orientation);
    }
  }

  private getCurrentViewOrientation() {
    if (!this.hasCameraFrustum) {
      return undefined;
    }
    return this._virtualView.cameraFrustum.planes[4].normal;
  }

  private resetUpdateProcess() {
    this._changedSamples = 0;
    this.tilesUpdated = false;
  }

  private manageRaycast(
    mesh: VirtualMeshManager,
    repr: Representation,
    ray: THREE.Ray,
    frustum: THREE.Frustum,
    snap?: SnappingClass,
  ) {
    const found = RaycastController.cast(mesh, repr, ray, frustum, snap);
    if (found) {
      for (const point of found) {
        point.representationClass = mesh.getObjectClass();
        this._temp.raycastPoints.push(point);
      }
    }
  }

  private setTileShellBuffer(tile: TileData) {
    if (
      tile.usedMemory === undefined ||
      tile.objectClass !== ObjectClass.SHELL
    ) {
      return;
    }
    // Per-vertex localId is stored as 4 contiguous bytes per vertex.
    // Bound on the main thread as `BufferAttribute(buf, 4, false)`,
    // the GPU picker shader reads the localId as `attribute vec4 id`
    // (each component a 0–255 float) and writes those bytes
    // unchanged into `gl_FragColor` — no decode math, no precision
    // games, full uint32 range. Stored as `Uint8Array(N * 4)`, which
    // is the same byte cost as the previous `Float32Array(N)` per-
    // vertex storage but supports the full localId range exactly.
    tile.ids = new Uint8Array((tile.positionCount! / 3) * 4);
    tile.usedMemory += tile.ids.byteLength;
  }

  private getTileWhenSamplePut(
    tileId: number,
    tileData: TileData,
    material: number,
  ) {
    let tile = this._tiles.get(tileId);
    if (tile === undefined) {
      const lod = tileData.lod || CurrentLod.GEOMETRY;
      tile = this.newTile(tileData.objectClass, material, lod);
      this._tiles.set(tileId, tile);
    }
    return tile;
  }

  private getPerspTrueDim(fov: number, distance: number) {
    const radFactor = Math.PI / 180;
    const tan = Math.tan(fov * 0.5 * radFactor);
    return distance * tan;
  }

  private getTileHighlight(tile: TileData, locations: number[]) {
    let highlightData: any = undefined as any;
    let highlightIds: any = undefined as any;
    const highlights = tile.highlights;
    if (!highlights) {
      return { highlightData: undefined, highlightIds: undefined };
    }

    const highlightSize = highlights.size((id) => id !== 0);
    if (highlightSize > 0) {
      highlightIds = new Uint16Array(highlightSize);
      const f = (id: number) => id !== 0;
      const c = (id: number, data: number) => (highlightIds[id] = data);
      highlightData = MultiBufferData.get(highlights, locations, f, c);
    }

    return { highlightData, highlightIds };
  }

  private setupTileSampleAttributes(
    tile: TileData,
    location: number,
    geometry: any,
    sample: any,
  ) {
    const resultPosition = tile.vertexLocation[location] * 3;
    for (let i = 0; i < geometry.positionBuffer!.length; i += 3) {
      this._temp.vector.fromArray(geometry.positionBuffer!, i);
      this._temp.vector.applyMatrix4(this._temp.matrix);
      this._temp.vector.toArray(tile.positionBuffer!, resultPosition + i);
    }

    if (tile.normalBuffer) {
      const resultPosition = tile.vertexLocation[location] * 3;
      for (let i = 0; i < geometry.normalBuffer!.length; i += 3) {
        this._temp.vector.fromArray(geometry.normalBuffer!, i);
        this._temp.vector.transformDirection(this._temp.matrix);
        this._temp.vector.multiplyScalar(normalizationValue);
        this._temp.vector.toArray(tile.normalBuffer!, resultPosition + i);
      }
    }

    if (tile.indexBuffer) {
      const indicesPosition = tile.indexLocation[location];
      const position = tile.vertexLocation[location];
      for (let i = 0; i < geometry.indexCount!; i++) {
        const result = geometry.indexBuffer![i] + position;
        tile.indexBuffer[i + indicesPosition] = result;
      }
    }

    if (tile.faceIdBuffer && geometry.faceIdBuffer) {
      // We define an offset to the ID to force that different samples have different face IDs
      const sampleOffset = sample.sample * 100;
      const start = tile.vertexLocation[location];
      const end = start + geometry.positionCount! / 3;
      for (let i = start; i < end; i++) {
        tile.faceIdBuffer[i] = geometry.faceIdBuffer[i - start] + sampleOffset;
      }
    }

    if (geometry.objectClass === ObjectClass.SHELL) {
      const start = tile.vertexLocation[location];
      const end = start + geometry.positionCount! / 3;
      // Per-vertex `id` attribute on tile geometry stores the internal
      // **itemId** (the FlatBuffer's `sample.item()` index, also the key
      // for `boxes.sampleOf`). We chose itemId rather than the user-
      // facing `localId` because picker consumers that need geometry —
      // snap, item-shell extraction — can pull samples for an itemId
      // in O(1) via `boxes.sampleOf`, whereas a localId-keyed fetch
      // has to scan the whole sample table to find matches. That scan
      // dominates first-snap latency on big models (~1 s on superbig).
      //
      // Consumers that want the user-facing localId translate via the
      // `meshes_items[itemId] → localIds[..]` path
      // (`getLocalIdsFromItemIds`). The CREATE request also carries the
      // tile's localIds (see `getTileLocalIds`).
      //
      // Encoding: `itemId + 1` so the decoded `0` byte stays reserved
      // as the "no item under cursor" void sentinel — itemId 0 is a
      // valid item, so we can't write it raw. Decoder subtracts 1.
      const itemId = this.itemId(sample.sample);
      const encoded = (itemId + 1) >>> 0;
      // Big-endian byte split of the uint32 encoded value. The picker
      // shader reads this as `attribute vec4 id` (itemSize=4,
      // normalized=false) and writes it straight to gl_FragColor, so
      // the readback yields the four bytes in the same order. Top
      // byte uses division (not `>>> 24`) because JS bitwise ops are
      // 32-bit signed and would mishandle ids with the high bit set.
      const b0 = Math.floor(encoded / 0x1000000) & 0xff;
      const b1 = Math.floor(encoded / 0x10000) & 0xff;
      const b2 = Math.floor(encoded / 0x100) & 0xff;
      const b3 = encoded & 0xff;
      const buf = tile.ids! as Uint8Array;
      for (let i = start; i < end; i++) {
        const o = i * 4;
        buf[o] = b0;
        buf[o + 1] = b1;
        buf[o + 2] = b2;
        buf[o + 3] = b3;
      }
    }
  }

  private getTileVisibility(tile: TileData, locations: number[]) {
    if (!tile.visibilities) {
      throw new Error("Fragments: Malformed tile!");
    }
    if (tile.visibilities.fullOf(false)) {
      return undefined;
    }
    const filter = (data: boolean) => data;
    return MultiBufferData.get(tile.visibilities!, locations, filter);
  }

  private memoryOverflow(factor = 1) {
    const current = VirtualTilesController._graphicMemoryConsumed;
    const available = this._virtualView.graphicThreshold * factor;
    return current > available;
  }

  private updateMesh(sample: number) {
    let current = this.fetchLodLevel(sample);
    const past = this._sampleLodState[sample];
    current = this.hideHighlightedLods(current, sample);
    if (current === past) {
      this.updateSampleIfSeen(current, sample);
      return;
    }
    this.updateVisible(past, current, sample);
  }

  private tileLoadSample(tile: TileData, sample: any, geomIndex: number) {
    const location = tile.sampleLocation.get(sample.sample) as number;
    const geometry = this.getSampleGeometries(sample, geomIndex);
    this.setupTileLocation(tile, geometry, sample);
    this.fetchSampleTransform(tile, sample);
    this.setupTileSampleAttributes(tile, location, geometry, sample);
  }

  private updateSampleIfSeen(current: CurrentLod, sample: number) {
    if (current !== CurrentLod.INVISIBLE) {
      this.updateSample(sample, current);
    }
  }

  private hideHighlightedLods(current: CurrentLod, _sample: number) {
    return current;
  }

  private updateVisible(past: CurrentLod, current: CurrentLod, sample: number) {
    if (past !== CurrentLod.INVISIBLE) {
      this.makeSampleInvisible(sample, past);
    }
    const isSeen = current !== CurrentLod.INVISIBLE;
    if (isSeen) {
      this.updateSample(sample, current);
    }
    this._samples.setVisible(sample, isSeen);
    this._sampleLodState[sample] = current;
  }

  private makeInvisibleFromTile(tileId: number, sample: number) {
    const tile = this._tiles.get(tileId) as TileData;
    this.updateTileData(tile, sample, false, 0);
    this.deleteTileIfNeeded(tile, tileId);
  }

  private updateSample(id: number, lod: CurrentLod) {
    const itemId = this.itemId(id);
    const visible = this._items.visible(itemId);
    const highlight = this._items.getHighlight(itemId);
    const changed = this.hasChanged(id, lod, visible, highlight);
    if (changed) {
      this.setSample(id, visible, highlight, lod);
    }
  }

  private hasHighlightChanged(id: number, highlight: number) {
    if (this._staleHighlight[id] === 1) return true;
    const currentHighlight = this._samples.getHighlight(id);
    return highlight !== currentHighlight;
  }

  private hasVisibleChanged(id: number, visible: boolean) {
    const currentVisible = this._samples.visible(id);
    return visible !== currentVisible;
  }

  private newTile(objectClass: ObjectClass, material: number, lod: CurrentLod) {
    const tile = {} as Partial<TileData>;
    tile.notVirtual = false;
    tile.materialId = material;
    tile.indexLocation = [];
    tile.box = new THREE.Box3();
    tile.objectClass = objectClass;
    tile.lod = lod;
    tile.normalCount = 0;
    tile.indexCount = 0;
    tile.vertexLocation = [];
    tile.size = 0;
    tile.geometriesLocation = [];
    tile.positionCount = 0;
    tile.sampleLocation = new Map();
    tile.faceIdBuffer = new Uint32Array(0);
    return tile as TileData;
  }

  private createLod(box: THREE.Box3) {
    const line = TransformHelper.boxSize(box);
    const position = this._temp.tileData.positionBuffer;
    if (!position) {
      throw new Error("Fragments: Malformed tiles!");
    }
    position[0] = line.start.x;
    position[1] = line.start.y;
    position[2] = line.start.z;
    position[3] = line.end.x;
    position[4] = line.end.y;
    position[5] = line.end.z;
    return this._temp.tileData;
  }

  private sampleTemplate(id: number) {
    const sample = this._temp.sample;
    const representation = this._temp.representation;
    TransformHelper.get(sample, this.meshes, this._temp.transform);
    TransformHelper.getBox(representation, this._temp.boundingBox);
    this._temp.sampleGeometry.sample = id;
    const materialId = sample.material();
    this._temp.sampleGeometry.material = this._materials[materialId];
    this._temp.sampleGeometry.transform = this._temp.transform;
    this._temp.sampleGeometry.aabb = this._temp.boundingBox;
    delete this._temp.sampleGeometry.geometries;

    const reprIndex = this._temp.sample.representation();
    const reprId = this.meshes.representationIds(reprIndex);
    this._temp.sampleGeometry.representationId = reprId;

    return this._temp.sampleGeometry;
  }

  private makeSampleInvisible(id: number, lod: CurrentLod) {
    const tileIds = this.getTileIds(id, lod);
    if (!tileIds) {
      return;
    }
    const callback = (tileId: number) => this.makeInvisibleFromTile(tileId, id);
    MiscHelper.forEach(tileIds, callback);
  }

  private setSample(id: number, vis: boolean, high: number, lod: CurrentLod) {
    this._samples.setVisible(id, vis);
    this._samples.setHighlight(id, high);
    this._staleHighlight[id] = 0;
    const tileIds = this.getTileIds(id, lod);
    if (tileIds === undefined) return;
    MiscHelper.forEach(tileIds, (tileId) => {
      // A tile draws a sample either with its own material (`visible`)
      // or with its highlight, never both: the highlight replaces the
      // material, otherwise a transparent one shows the opaque original
      // through it (#318). A hidden sample gets neither (#287).
      this.updateTile(tileId, id, vis ? high : 0, vis && high === 0);
    });
  }

  private getTileIds(sample: number, lod: number) {
    if (lod === CurrentLod.GEOMETRY) {
      return this._tileBySample[sample];
    }
    return this._lodBySample[sample];
  }

  private addBasicTileData(a: TileData, sample: number, id: number) {
    a.sampleLocation.set(sample, a.size);
    a.size++;
    a.geometriesLocation.push(id);
    a.indexLocation.push(a.indexCount || 0);
    a.vertexLocation.push((a.positionCount || 0) / 3);
  }

  private buildNewVirtualTile(tile: TileData, tileId: number) {
    this.constructTile(tile);
    this.loadTile(tileId, tile);
    tile.notVirtual = true;
    delete tile.indexBuffer;
    delete tile.positionBuffer;
    delete tile.normalBuffer;
    delete tile.faceIdBuffer;
    delete tile.ids;
  }

  private deleteTileIfNeeded(tile: TileData, tileId: number) {
    const shouldDelete = this.getShouldDeleteTile(tile);
    if (shouldDelete) {
      this.deleteGeometry(tileId);
      tile.notVirtual = false;
      VirtualTilesController._graphicMemoryConsumed -= tile.usedMemory!;
      return;
    }
    this._tilesChanged.add(tileId);
  }

  private getShouldDeleteTile(tile: TileData) {
    if (!tile.visibilities || !tile.highlights) {
      throw new Error("Fragments: Malformed tile!");
    }
    const invisible = tile.visibilities.fullOf(false);
    const noHighlight = tile.highlights.fullOf(0);
    const memoryOverflow = this.memoryOverflow();
    if (!(invisible && noHighlight && memoryOverflow)) return false;
    // A retained item's tile stays while the memory over budget is within RETAIN_SHARE of it (#303).
    if (this._retainedItems.size && this.holdsRetained(tile) && !this.memoryOverflow(1 + VirtualTilesController.RETAIN_SHARE)) {
      return false;
    }
    return true;
  }

  /**
   * Items whose realized tiles are kept when the tile cache is over budget (`FragmentsModel.retainItems`): an app that
   * draws them from the tiles' geometry (an outline of the selection) keeps it when the camera moves away (#303).
   * Bounded: kept only while the memory used stays under (1 + RETAIN_SHARE) × the budget. Empty by default: nothing changes.
   */
  setRetainedItems(itemIds: Iterable<number> | null) {
    this._retainedItems = new Set(itemIds ?? []);
  }

  /** How much over the memory budget the tiles of retained items may keep the cache (a share of the budget). */
  static RETAIN_SHARE = 0.25;

  private _retainedItems = new Set<number>();

  private holdsRetained(tile: TileData) {
    for (const [sample] of tile.sampleLocation) {
      if (this._retainedItems.has(this.itemId(sample))) return true;
    }
    return false;
  }

  private checkTileMemoryOverflow(tileId: number, tileData: TileData) {
    const tile = this._tiles.get(tileId);
    const bufferSize = tile ? tile.positionCount! : 0;
    const totalSize = bufferSize + tileData.positionCount!;
    const memoryOverflow = totalSize > limitOf2Bytes;
    return memoryOverflow;
  }

  private updateTileData(
    tile: TileData,
    sample: number,
    visible: boolean,
    highlight: number,
  ) {
    if (!tile.visibilities || !tile.highlights) {
      throw new Error("Fragments: Malformed tile!");
    }
    const id = tile.sampleLocation.get(sample) as number;
    tile.visibilities.update(id, visible);
    tile.highlights.update(id, highlight);
  }

  private getKeepUpdating(sampleId: number, time: number) {
    const maxTime = this._params.updateTime;
    const minSamples = this._params.updateSamples;
    const samplesLeft = sampleId < this._sampleAmount;
    const passedTime = performance.now() - time;
    const isFirstSamples = sampleId < minSamples;
    const timeLeft = passedTime < maxTime || isFirstSamples;
    const shouldKeepUpdating = samplesLeft && timeLeft;
    return shouldKeepUpdating;
  }

  private computeTileSize() {
    const dimension = this._boxes.fullBox.getSize(this._temp.vector);
    const maxDimension = Math.max(dimension.x, dimension.y, dimension.z);
    const fraction = maxDimension / this._params.tileDimensionFactor;
    const maxIntFraction = Math.ceil(fraction);
    return Math.max(this._params.minTileDimension, maxIntFraction);
  }

  private newTileId(sample: number, material: number, tileData: TileData) {
    this.logBufferOverflowIfNeeded(tileData);
    const lod = tileData.lod || CurrentLod.GEOMETRY;
    const code = this.generateTileCode(sample, material, tileData, lod);
    const tileSize = this._sizeByTile.get(code) || 1;
    let tileId = code + tileSize - 1;
    const memoryOverflow = this.checkTileMemoryOverflow(tileId, tileData);
    if (memoryOverflow) {
      tileId += this._params.tileIdIncrement;
      this._sizeByTile.set(code, tileSize + 1);
    }
    return tileId;
  }

  private logBufferOverflowIfNeeded(tileData: TileData) {
    const geometrySize = tileData.positionCount! / 3;
    if (geometrySize > limitOf2Bytes) {
      console.log("Fragments: Buffer overflow");
    }
  }

  private fetchLodLevel(sample: number) {
    if (this._lodMode === LodMode.ALL_VISIBLE) {
      this.meshes.samples(sample, this._temp.sample);
      const itemId = this._temp.sample.item();
      const isSeen = this._items.visible(itemId);
      if (!isSeen) {
        return CurrentLod.INVISIBLE;
      }
      return CurrentLod.GEOMETRY;
    }

    // Hierarchy verdict first: samples in branches that miss the view
    // entirely skip the per-sample plane math. Candidates (mask 0) go
    // through the exact same test as before, so the classification any
    // sample ends up with is unchanged.
    if (this._outsideMask[sample]) {
      return CurrentLod.INVISIBLE;
    }

    const item = this._boxes.get(sample);
    const notClipped = CameraUtils.collides(item, this._virtualPlanes);
    if (!notClipped) {
      return CurrentLod.INVISIBLE;
    }

    this.meshes.samples(sample, this._temp.sample);
    const itemId = this._temp.sample.item();
    const isSeen = this._items.visible(itemId);
    if (!isSeen) {
      return CurrentLod.INVISIBLE;
    }

    const quality = this._virtualView.graphicQuality;
    const dimension = this._boxes.dimensionOf(sample);
    const offset = item.distanceToPoint(this._virtualView.cameraPosition);
    const screenDimension = this.screenSize(dimension, offset);

    const isSmall = dimension < this._params.smallObjectSize;
    const isLarge = !isSmall;

    const smallScreen = this._params.smallScreenSize * quality;
    const mediumScreen = this._params.mediumScreenSize * quality;
    const largeScreen = this._params.largeScreenSize * quality;

    const isSmallInScreen = screenDimension < smallScreen;
    const isMediumInScreen = screenDimension < mediumScreen;
    const isLargeInScreen = screenDimension < largeScreen;

    const smallAndFar = isSmall && isMediumInScreen;
    const largeAndVeryFar = isLarge && isSmallInScreen;
    const smallAndClose = isSmall && isLargeInScreen;
    const largeAndFar = isLarge && isMediumInScreen;

    if (smallAndFar || largeAndVeryFar) {
      return CurrentLod.INVISIBLE;
    }

    if (this._lodMode === LodMode.ALL_GEOMETRY) {
      return CurrentLod.GEOMETRY;
    }

    if (smallAndClose || largeAndFar) {
      return CurrentLod.WIRES;
    }

    const lodSize = this._sampleLodSize[sample];
    const screenSize = this.screenSize(lodSize, offset);
    const wireLimit = Math.max(mediumScreen, this._params.mediumScreenSize);
    const isWireLike = screenSize < wireLimit;
    if (isWireLike) {
      return CurrentLod.WIRES;
    }

    return CurrentLod.GEOMETRY;
  }

  private generateTileCode(
    sample: number,
    material: number,
    tile: TileData,
    lod: CurrentLod,
  ) {
    this._tileIdGenerator.reset();
    this.processTileDataId(tile, material, lod);
    const box = this.processTileSpatialId(sample, lod);
    this.processTileDimensionId(box);
    return this._tileIdGenerator.value;
  }

  private processTileDataId(tile: TileData, material: number, lod: CurrentLod) {
    this._tileIdGenerator.compute(
      tile.objectClass !== undefined ? tile.objectClass : 0,
    );
    this._tileIdGenerator.compute(material);
    this._tileIdGenerator.compute(lod);
  }

  private deleteGeometry(tileId: number) {
    this._meshConnection.process({
      tileRequestClass: TileRequestClass.DELETE,
      modelId: this._modelId,
      tileId,
    });
  }

  private processTileSpatialId(sample: number, lod: CurrentLod) {
    const x = this._temp.tileCenter.x;
    const y = this._temp.tileCenter.y;
    const z = this._temp.tileCenter.z;
    const box = this._boxes.get(sample);
    box.getCenter(this._temp.tileCenter);
    const tileDimension = this.getTileDimension(lod);
    const tx = x - (x % tileDimension);
    const ty = y - (y % tileDimension);
    const tz = z - (z % tileDimension);
    this._tileIdGenerator.compute(tx);
    this._tileIdGenerator.compute(ty);
    this._tileIdGenerator.compute(tz);
    return box;
  }

  private addCustomLodToTile(
    mesh: VirtualMeshManager,
    id: number,
    material: number,
  ) {
    const lods = this.meshData(mesh, false, CurrentLod.WIRES) as TileData;
    this._sampleLodSize[id] = lods.lodThickness || 0;
    this._lodBySample[id] = this.putSampleInTiles(id, material, lods) as number;
  }

  private getTileLocations(tile: TileData) {
    if (tile.indexCount) {
      return tile.indexLocation;
    }
    return tile.vertexLocation;
  }

  private getTileDimension(lod: CurrentLod) {
    let tileDimension = this._tileDimension;
    if (lod === CurrentLod.GEOMETRY) {
      tileDimension *= this._params.tileSizeMultiplier;
    }
    return tileDimension;
  }

  private processTileDimensionId(box: THREE.Box3) {
    const sizeCategory = this.getTileDimensionClass(box);
    this._tileIdGenerator.compute(sizeCategory);
  }

  private tileAppend(a: TileData, b: TileData, sample: number, id: number) {
    this.addBasicTileData(a, sample, id);
    this.tileAppendAttribute(a, b, "indexCount", false);
    this.tileAppendAttribute(a, b, "positionCount", false);
    this.tileAppendAttribute(a, b, "normalCount", false);
    this.tileAppendAttribute(a, b, "materialId", true);
  }

  private putSampleInTiles(
    sample: number,
    material: number,
    tiles: TileData | TileData[],
  ) {
    let tileIds: number | number[] = undefined as any;
    const onSamplePut = (tileData: TileData, id: number) => {
      const tileId = this.newTileId(sample, material, tileData);
      tileIds = this.getTileIdsWhenSamplePut(tileIds, tileId);
      const tile = this.getTileWhenSamplePut(tileId, tileData, material);
      this.tileAppend(tile, tileData, sample, id);
    };
    MiscHelper.forEach(tiles, onSamplePut);
    return tileIds;
  }

  private hasLodChanged(id: number, lod: CurrentLod) {
    const currentLod = this._sampleLodState[id];
    return lod !== currentLod;
  }

  private getTileIdsWhenSamplePut(tileIds: number | number[], tileId: number) {
    if (tileIds === undefined) {
      tileIds = tileId;
    } else if (typeof tileIds === "number") {
      if (tileIds !== tileId) tileIds = [tileIds, tileId];
    } else if (!tileIds.includes(tileId)) {
      tileIds.push(tileId);
    }
    return tileIds;
  }

  private updateTile(
    tileId: number,
    sample: number,
    highlight: number,
    visible: boolean,
  ) {
    const tile = this._tiles.get(tileId) as TileData;
    this.updateTileData(tile, sample, visible, highlight);
    if (tile.notVirtual) {
      this._tilesChanged.add(tileId);
      return;
    }
    this.buildNewVirtualTile(tile, tileId);
  }

  private getLodTileWhenPutSample(tileId: number, material: number) {
    let tile = this._tiles.get(tileId);
    if (!tile) {
      const objectClass = this._temp.tile.objectClass;
      tile = this.newTile(objectClass, material, CurrentLod.WIRES);
      this._tiles.set(tileId, tile);
    }
    return tile;
  }

  private lodTileAppendSample(sample: number, material: number) {
    const wires = CurrentLod.WIRES;
    const tempTile = this._temp.tile;
    const tileId = this.generateTileCode(sample, material, tempTile, wires);
    const tile = this.getLodTileWhenPutSample(tileId, material);
    this.tileAppend(tile, tempTile, sample, 0);
    return tileId;
  }

  private addSampleToTile(
    mesh: VirtualMeshManager,
    id: number,
    material: number,
  ) {
    const meshes = this.meshData(mesh, false, CurrentLod.GEOMETRY);
    this._tileBySample[id] = this.putSampleInTiles(id, material, meshes);
  }

  private setTileBuffer(
    tile: TileData,
    key: "index" | "normal",
    unsigned: boolean,
  ) {
    if (tile.usedMemory === undefined) {
      return;
    }
    const count = tile[`${key}Count`] as number;
    if (count > 0) {
      const buffer = unsigned ? new Uint16Array(count) : new Int16Array(count);
      tile[`${key}Buffer`] = buffer;
      tile.usedMemory += buffer.byteLength;
    }
  }

  private updateTiles(time: number) {
    const needsUpdate = this._changedSamples < this._sampleAmount;
    const viewAvailable = this._virtualView !== undefined;
    if (!viewAvailable || !needsUpdate) {
      return;
    }
    let keepUpdating = true;
    let updatingSampleId = 0;
    while (keepUpdating) {
      const meshId = this._samplesDimensions[this._currentSample];
      this.updateMesh(meshId);
      this.updateCurrentSample();
      updatingSampleId++;
      keepUpdating = this.getKeepUpdating(updatingSampleId, time);
    }
  }

  private sampleGeoms(sample: any, lod: CurrentLod, mesh: VirtualMeshManager) {
    if (mesh.getLodClass() === LodClass.AABB && lod === CurrentLod.WIRES) {
      return this.createLod(sample.aabb);
    }
    return this.meshData(mesh, true, lod);
  }

  private generateSampleInTiles(id: number) {
    this.fetchSampleAndRepresentation(id);
    const material = this.fetchCurrentMaterial();
    const mesh = this.fetchCurrentMesh();
    this.addSampleToTile(mesh, id, material);
    this.addLodToTile(mesh, id, material);
  }

  private buildSampleInTile(
    tile: TileData,
    position: number,
    sample: any,
    isStart: boolean,
    id: number,
  ) {
    const found = tile.geometriesLocation[position];
    this.tileLoadSample(tile, sample, found);
    if (isStart) {
      const box = this._boxes.get(id);
      this._temp.vector.copy(tile.location!);
      this._temp.vector.negate();
      box.translate(this._temp.vector);
      tile.box.union(box);
    }
  }

  private getSampleGeometries(sample: any, geomIndex: number) {
    if (Array.isArray(sample.geometries)) {
      return sample.geometries[geomIndex];
    }
    return sample.geometries;
  }

  private constructTile(tile: TileData) {
    if (tile.positionBuffer === undefined) {
      tile.positionBuffer = new Float32Array(tile.positionCount!);
      tile.usedMemory = tile.positionBuffer.byteLength;
      this.setTileBuffer(tile, "index", true);
      this.setTileBuffer(tile, "normal", false);
      this.setTileShellBuffer(tile);
      tile.faceIdBuffer = new Uint32Array(tile.positionCount! / 3);
      tile.usedMemory += tile.faceIdBuffer.byteLength;
    }
    const isStart = !tile.location;
    for (const [id, position] of tile.sampleLocation) {
      const sample = this.fetchSample(id, tile.lod!);
      if (sample && sample.geometries) {
        this.buildSampleInTile(tile, position, sample, isStart, id);
      }
    }
  }

  private fetchSampleTransform(tile: TileData, sample: any) {
    this._temp.vector.copy(tile.location!);
    this._temp.vector.negate();
    this._temp.matrix.identity();
    this._temp.matrix.setPosition(this._temp.vector);
    this._temp.matrix.multiply(sample.transform);
  }

  private hasChanged(id: number, lod: CurrentLod, vis: boolean, high: number) {
    const lodNeedsChanged = this.hasLodChanged(id, lod);
    const visibleChangd = this.hasVisibleChanged(id, vis);
    const highlightChanged = this.hasHighlightChanged(id, high);
    return lodNeedsChanged || visibleChangd || highlightChanged;
  }

  private setupTileLocation(tile: TileData, geometry: any, sample: any) {
    if (tile.location) {
      return;
    }
    const result = new THREE.Vector3();
    result.fromArray(geometry.positionBuffer!);
    result.applyMatrix4(sample.transform);
    tile.location = result;
  }

  private getTileData(tile: TileData) {
    const locations = this.getTileLocations(tile);
    const visibilityData = this.getTileVisibility(tile, locations);
    const highlight = this.getTileHighlight(tile, locations);
    const { highlightData, highlightIds } = highlight;
    return { visibilityData, highlightData, highlightIds };
  }

  private updateMemoryOnTileLoad(tile: TileData) {
    VirtualTilesController._graphicMemoryConsumed += tile.usedMemory!;
  }

  private fetchTileMatrixOnLoad(tile: TileData) {
    if (tile.location) {
      this._temp.matrix.identity();
      this._temp.matrix.setPosition(tile.location);
    }
  }

  private updateItem(itemId: number) {
    const sampleIds = this._boxes.sampleOf(itemId);
    if (sampleIds) {
      for (const sampleId of sampleIds) {
        this.updateMesh(sampleId);
      }
    }
  }

  private screenSize(dimension: number, distance: number) {
    const viewDimension = this.getViewDimension(distance);
    const screenDimension = dimension / viewDimension;
    return screenDimension * this._virtualView.viewSize;
  }

  private getTileDimensionClass(box: THREE.Box3) {
    const size = box.min.distanceToSquared(box.max);
    const small = this._params.smallTileSize;
    const medium = this._params.mediumTileSize;

    if (size > medium) {
      return TileDimension.LARGE;
    }

    if (size > small) {
      return TileDimension.MEDIUM;
    }

    return TileDimension.SMALL;
  }

  private getViewDimension(distance: number) {
    if (this._virtualView.orthogonalDimension) {
      return this._virtualView.orthogonalDimension;
    }
    const currentFov = this._virtualView.fov;
    const fovChanged = currentFov !== this._temp.pastFieldOfview;
    if (fovChanged) {
      this._temp.viewDimension = this.getPerspTrueDim(currentFov, 1);
      this._temp.pastFieldOfview = currentFov;
    }
    return distance * this._temp.viewDimension;
  }

  private loadTile(tileId: number, tile: TileData) {
    const tileData = this.getTileData(tile);
    this.fetchTileMatrixOnLoad(tile);
    const faceIds = this.getFaceIds(tile);
    this._meshConnection.process({
      tileRequestClass: TileRequestClass.CREATE,
      modelId: this._modelId,
      objectClass: tile.objectClass,
      tileId,
      itemId: undefined,
      tileData,
      indices: tile.indexBuffer,
      positions: tile.positionBuffer,
      normals: tile.normalBuffer,
      faceIds,
      itemIds: tile.ids,
      localIds: this.getTileLocalIds(tile),
      material: tile.materialId,
      matrix: this._temp.matrix.clone(),
      aabb: tile.box.clone(),
      currentLod: tile.lod,
    });
    this.updateMemoryOnTileLoad(tile);
  }

  /**
   * The localIds of the items a tile holds, each once. Sent with the
   * tile's CREATE so the main thread can keep `FragmentsModel.visibleItems`
   * without decoding the `id` attribute, which holds internal itemIds.
   */
  private getTileLocalIds(tile: TileData) {
    const localIds = new Set<number>();
    // Consecutive samples usually belong to the same item.
    let lastItemId = -1;
    for (const [sample] of tile.sampleLocation) {
      const itemId = this.itemId(sample);
      if (itemId === lastItemId) continue;
      lastItemId = itemId;
      const localIdIndex = this.meshes.meshesItems(itemId);
      if (localIdIndex === null) continue;
      const localId = this._model.localIds(localIdIndex);
      if (localId === null) continue;
      localIds.add(localId);
    }
    return Uint32Array.from(localIds);
  }

  private getFaceIds(tile: TileData) {
    const tempColor = new THREE.Color();
    const faceIdBuffer = tile.faceIdBuffer!;
    const faceIds = new Float32Array(faceIdBuffer.length * 3);
    for (let i = 0; i < faceIdBuffer.length; i++) {
      const id = faceIdBuffer[i];
      tempColor.set(0x000000 + id);
      faceIds[i * 3] = tempColor.r;
      faceIds[i * 3 + 1] = tempColor.g;
      faceIds[i * 3 + 2] = tempColor.b;
    }
    return faceIds;
  }

  private meshData(mesh: VirtualMeshManager, allowVoid: boolean, lod: number) {
    const id = this._temp.representation.id();
    const customLod = mesh.getLodClass() === LodClass.CUSTOM;
    const wiresLod = lod === CurrentLod.WIRES;
    if (customLod && wiresLod) {
      const meshWithLod = mesh as any;
      const result = meshWithLod.fetchLod(id, allowVoid);
      return result;
    }
    const result = mesh.fetchMeshes(id, allowVoid);
    return result;
  }

  private tileAppendAttribute(
    a: TileData,
    b: TileData,
    name: keyof TileData,
    equal: boolean,
  ) {
    if (b[name] === undefined) {
      return;
    }

    if (equal) {
      (a[name] as any) = b[name] as any;
      return;
    }

    (a[name] as any) += b[name] as any;
  }

  private itemId(sample: number) {
    this.meshes.samples(sample, this._temp.sample);
    return this._temp.sample.item();
  }
}
