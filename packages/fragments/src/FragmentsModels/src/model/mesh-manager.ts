import * as THREE from "three";
import { MaterialManager } from "./material-manager";
import {
  TileRequestClass,
  ObjectClass,
  CurrentLod,
  BIMMesh,
  ModelUid,
  CreateTileRequest,
  TileRequest,
  UpdateTileRequest,
} from "./model-types";
import { FragmentsModel } from "./fragments-model";
import { DataMap } from "../../../Utils";
import { RequestsManager } from "./requests-manager";
import { LODManager } from "./lod-manager";
import { LODMesh } from "../lod";
import type { Cloned } from "../multithreading/cloned";

/**
 * Since three r185, `updateWorldMatrix()` only recomputes an object whose
 * own flag is set, and a parent's move reaches children only on the
 * downward pass. A tile never sets its flag after creation, so moving an
 * already-rendered model left getWorldPosition, Box3.setFromObject... on
 * the old placement until the next render (#309). Tiles always recompute
 * here, as every three version up to r184 did. Renders use
 * `updateMatrixWorld()`, not this, so their cost does not change.
 */
function updateTileWorldMatrix(
  this: THREE.Object3D,
  updateParents?: boolean,
  updateChildren?: boolean,
) {
  // The third argument (`force`) exists since r185; older versions ignore it.
  (THREE.Object3D.prototype.updateWorldMatrix as any).call(
    this,
    updateParents,
    updateChildren,
    true,
  );
}

type FenceWaiter = {
  /** Per model, the seq of the refresh whose FINISH is still missing. */
  views: Map<ModelUid, number>;
  resolve: () => void;
};

/**
 * A class that manages the creation and updating of meshes in a Fragments model.
 */
export class MeshManager {
  /**
   * A map of FragmentsModel instances by their model ID.
   * `list.onItemSet` fires as soon as a load starts, before the model is set
   * up on its worker: use it for main-thread setup (camera, scene,
   * subscriptions). Calls into the model made from it wait until the model
   * is ready (#343). Use `FragmentsModels.onModelLoaded` to run code once the
   * model is fully loaded.
   */
  readonly list = new DataMap<string, FragmentsModel>();

  // The same models by uid, which is what the workers' messages carry. A
  // modelId can be reused by a newer model before a disposed one's last
  // messages arrive, a uid can't.
  private readonly _models = new Map<ModelUid, FragmentsModel>();
  private _lastUid = 0;

  readonly materials = new MaterialManager();
  readonly lod = new LODManager(this.materials);
  readonly requests = new RequestsManager();

  private readonly updateThreshold = 4;

  /**
   * Per model, how many live tiles hold each item of `visibleItems`.
   * Weak so a disposed model takes its counts with it.
   */
  private readonly _itemTileCounts = new WeakMap<
    FragmentsModel,
    Map<number, number>
  >();

  /**
   * Pending fence resolvers from `forceUpdateFinish` callers.
   * Each entry holds the refreshes that were unanswered at call time;
   * once every one of them has its FINISH, we drain the queue to
   * completion and resolve. Sorted insertion order isn't needed
   * — we walk the whole list on each FINISH.
   */
  private _fenceWaiters: FenceWaiter[] = [];

  /**
   * Per model, the seq of the last REFRESH_VIEW sent and the highest seq
   * stamped on one of its FINISHes. A single global seq is not enough
   * with several models: the stamp is the worker's latest seq, so the
   * FINISH of a model with a short pass carries the seq of the refresh
   * sent to the next model and released the fence while that one was
   * still sweeping.
   *
   * Only refreshes are tracked because they are the only requests the
   * worker is bound to answer with a FINISH. Waiting for the last seq
   * dispatched instead hung `update(true)` whenever any other request
   * (a pick, a data query, a request of another FragmentsModels
   * instance, which shares the seq counter) went out after the refresh:
   * no FINISH this instance receives ever carries that seq (#341).
   */
  private readonly _viewSeq = new Map<ModelUid, number>();
  private readonly _finishSeq = new Map<ModelUid, number>();

  private _onUpdate: () => void;

  constructor(onUpdate: () => void) {
    this._onUpdate = onUpdate;
    this.requests.onFinish = (seq, uid) => this.handleFinish(seq, uid);
    // Covers models put in the list directly instead of through _add().
    const register = ({ value }: { value: FragmentsModel }) => {
      this._models.set(value._uid, value);
    };
    this.list.onItemSet.add(register);
    this.list.onItemUpdated.add(register);
    this.list.onItemDeleted.add(() => {
      this.finishEmptyScene();
      this.resolveReadyWaiters();
    });
    this.list.onCleared.add(() => {
      this._viewSeq.clear();
      this._finishSeq.clear();
      this.finishEmptyScene();
    });
  }

  /**
   * Records that a REFRESH_VIEW with `seq` was sent for the model `uid`.
   * The worker answers every refresh with a FINISH once that view is done
   * (right away if it was already), so fences wait for it.
   */
  viewDispatched(uid: ModelUid, seq: number | undefined) {
    if (typeof seq === "number") this._viewSeq.set(uid, seq);
  }

  /**
   * Internal method to get a uid for a new model. Don't use this directly.
   */
  _newUid() {
    return ++this._lastUid as ModelUid;
  }

  /**
   * Internal method to register a model. Don't use this directly.
   */
  _add(model: FragmentsModel) {
    this._models.set(model._uid, model);
    this.list.set(model.modelId, model);
  }

  /**
   * Internal method to unregister a model. Its {@link list} entry is only
   * removed while it is still this model's. Don't use this directly.
   */
  _remove(model: FragmentsModel) {
    this._models.delete(model._uid);
    this._viewSeq.delete(model._uid);
    this._finishSeq.delete(model._uid);
    if (this.list.get(model.modelId) === model) {
      this.list.delete(model.modelId);
    } else {
      // No list event to do it: fences don't wait for this model anymore.
      this.resolveReadyWaiters();
    }
  }

  /**
   * Internal method to get a registered model by its uid. Don't use this
   * directly.
   */
  _get(uid: ModelUid) {
    return this._models.get(uid);
  }

  /**
   * Wait until every view refresh sent before this call has been
   * answered by its model's FINISH AND the resulting tile updates
   * have been applied on main. A worker handles its messages in
   * order, so whatever was sent to a model before its refresh is
   * reflected too. Replaces the old polling-based implementation:
   *
   *   - **Old**: `setInterval` re-running `update()` every `rate` ms
   *     until a FINISH arrived, plus a `buffer` setTimeout guarding
   *     against false-positive FINISHes from prior batches. Floor of
   *     ~rate + buffer ms even when the worker had nothing to do.
   *   - **New**: snapshot, per model, the seq of the refresh still
   *     unanswered, register a fence waiter, resolve the moment each
   *     of those models has a FINISH stamped with `seq >= snapshot`
   *     and the request queue has been drained. Zero polling; precise
   *     per-call settlement.
   *
   * Called from `FragmentsModels.update(true)`.
   */
  async forceUpdateFinish() {
    // Models whose last view has not been answered yet. Models with no
    // refresh in flight have nothing to finish and are not waited on.
    const views = new Map<ModelUid, number>();
    for (const [uid, seq] of this._viewSeq) {
      if ((this._finishSeq.get(uid) ?? 0) < seq) views.set(uid, seq);
    }
    const waiter: FenceWaiter = { views, resolve: () => {} };
    // No refresh is waiting for its FINISH: nothing to wait for. Drain
    // whatever's in the queue (may be empty) and return.
    if (this.list.size === 0 || this.isSettled(waiter)) {
      this.drainAll();
      return;
    }
    await new Promise<void>((resolve) => {
      waiter.resolve = resolve;
      this._fenceWaiters.push(waiter);
    });
  }

  private isSettled(waiter: FenceWaiter) {
    for (const [uid, seq] of waiter.views) {
      if (!this._models.has(uid)) continue;
      if ((this._finishSeq.get(uid) ?? 0) < seq) return false;
    }
    return true;
  }

  private finishEmptyScene() {
    if (this.list.size !== 0) return;
    // Removed models cannot produce further visible tile updates.
    // Subsequently loaded models still need their own worker FINISH.
    this.drainAll();
    const waiters = this._fenceWaiters;
    this._fenceWaiters = [];
    for (const waiter of waiters) waiter.resolve();
  }

  /**
   * Called by `RequestsManager` whenever a FINISH tile request lands
   * on main. The FINISH is stamped with the worker's `lastSeenSeq`
   * at emission time, which is also the highest RPC seq whose effects
   * are reflected in the batch carrying this FINISH.
   *
   * Walks the fence-waiter list and resolves any whose `targetSeq`
   * has now settled, draining the request queue first so the visual
   * effects are on screen by the time the awaiter wakes up.
   */
  private handleFinish(seq: number | undefined, uid?: ModelUid) {
    if (typeof seq === "number" && uid !== undefined) {
      if (seq > (this._finishSeq.get(uid) ?? 0)) {
        this._finishSeq.set(uid, seq);
      }
    }
    // Drain on every FINISH, whether or not anyone is awaiting a
    // fence. FINISH is the worker's "I'm done with this batch"
    // signal, which is exactly when we want to flush queued tile
    // UPDATEs to the renderer — without this, model-load CREATE
    // tiles, post-LOD UPDATEs, and similar would sit unread until
    // the next force-flush or interaction-driven `update()` call.
    // Bounded cost: FINISH only fires once per worker batch, not
    // per tile request, so this isn't a per-message ripple.
    this.drainAll();
    this.resolveReadyWaiters();
  }

  private resolveReadyWaiters() {
    if (this._fenceWaiters.length === 0) return;
    const ready: (() => void)[] = [];
    const remaining: FenceWaiter[] = [];
    for (const w of this._fenceWaiters) {
      if (this.isSettled(w)) ready.push(w.resolve);
      else remaining.push(w);
    }
    if (ready.length === 0) return;
    this._fenceWaiters = remaining;
    for (const r of ready) r();
  }

  /**
   * Process every queued tile request without the per-frame
   * `updateThreshold` cap. Used by force-flush paths where the
   * caller is explicitly waiting for everything to settle —
   * spreading the work across many frames there would just delay
   * the visual.
   */
  private drainAll() {
    while (this.requests.arePending) {
      const request = this.requests.list.shift();
      if (!request) continue;
      this.processTileRequest(request);
      this._onUpdate();
    }
  }

  update() {
    const start = performance.now();
    while (this.requests.arePending) {
      const request = this.requests.list.shift();
      if (!request) continue;
      this.processTileRequest(request);
      this._onUpdate();
      if (performance.now() - start > this.updateThreshold) return;
    }
  }

  private setTileData(mesh: BIMMesh, request: Cloned<CreateTileRequest>) {
    const { tileId, itemId, matrix, aabb } = request;
    this.setMeshData(mesh, tileId, itemId, matrix);
    this.setupBoundings(mesh, aabb);
    this.updateStatus(mesh, request);
  }

  private processTileRequest(request: Cloned<TileRequest>) {
    const model = this._models.get(request.uid);
    if (!model) return;
    if (request.tileRequestClass === TileRequestClass.CREATE) {
      if (request.objectClass === undefined) return;
      const tile = this.create(request);
      this.setTileData(tile, request);
      // A CREATE for a tile id still on main replaces that tile.
      this.untrackTileItems(model, model.tiles.get(request.tileId));
      const localIds = this.toLocalIds(request.localIds);
      tile.userData.itemIds = localIds;
      this.trackVisibleItems(model, localIds, true);
      model.tiles.set(tile.userData.tileId, tile);
    } else if (request.tileRequestClass === TileRequestClass.DELETE) {
      this.untrackTileItems(model, model.tiles.get(request.tileId));
      model.tiles.delete(request.tileId);
    } else if (request.tileRequestClass === TileRequestClass.UPDATE) {
      const tileObject = model.tiles.get(request.tileId);
      if (tileObject) this.updateStatus(tileObject, request);
    } else if (request.tileRequestClass === TileRequestClass.FINISH) {
      model._finishProcessing();
    }
  }

  private toLocalIds(localIds: ArrayLike<number> | undefined) {
    if (!localIds) return new Uint32Array(0);
    if (localIds instanceof Uint32Array) return localIds;
    return Uint32Array.from(localIds);
  }

  private untrackTileItems(model: FragmentsModel, tile?: BIMMesh) {
    const localIds = tile?.userData.itemIds;
    if (!localIds) return;
    tile.userData.itemIds = undefined;
    this.trackVisibleItems(model, localIds, false);
  }

  /**
   * Keeps `model.visibleItems` as the set of items held by at least one
   * live tile. An item can be in several tiles, so each one counts the
   * tiles that hold it and leaves the set when the last of them goes.
   */
  private trackVisibleItems(
    model: FragmentsModel,
    localIds: ArrayLike<number>,
    added: boolean,
  ) {
    let counts = this._itemTileCounts.get(model);
    if (!counts || model.visibleItems.size === 0) {
      // Also covers a model whose set was cleared by its dispose.
      counts = new Map();
      this._itemTileCounts.set(model, counts);
    }
    for (let i = 0; i < localIds.length; i++) {
      const localId = localIds[i];
      const count = counts.get(localId) ?? 0;
      if (added) {
        counts.set(localId, count + 1);
        if (count === 0) model.visibleItems.add(localId);
      } else if (count > 1) {
        counts.set(localId, count - 1);
      } else if (count === 1) {
        counts.delete(localId);
        model.visibleItems.delete(localId);
      }
    }
  }

  private createMesh(request: Cloned<CreateTileRequest>) {
    const { indices, positions, normals, itemIds, faceIds } = request;
    const geometry = new THREE.BufferGeometry();
    this.setIndex(geometry, indices);
    this.setPositions(positions, geometry);
    this.setNormals(normals, geometry);
    this.setItemIds(itemIds, geometry);
    this.setFaceIds(faceIds, geometry);
    const material = this.materials.getFromRequest(request);
    return new THREE.Mesh(geometry, [material]);
  }

  private setupBoundings(mesh: BIMMesh, aabb: Cloned<THREE.Box3>) {
    const { geometry } = mesh;
    // A copy without its prototype, see Cloned.
    const box = new THREE.Box3();
    box.min.copy(aabb.min);
    box.max.copy(aabb.max);
    const sphere = new THREE.Sphere();
    box.getBoundingSphere(sphere);
    geometry.boundingBox = box;
    geometry.boundingSphere = sphere;
  }

  private create(request: Cloned<CreateTileRequest>): BIMMesh {
    if (request.objectClass === ObjectClass.SHELL)
      return this.createMesh(request);
    if (request.objectClass === ObjectClass.LINE) {
      const geometry = new THREE.BufferGeometry();
      return this.lod.createMesh(geometry, request);
    }
    throw new Error(
      `Fragments: object class ${request.objectClass} is not supported.`,
    );
  }

  private updateStatus(
    mesh: BIMMesh,
    request: Cloned<CreateTileRequest | UpdateTileRequest>,
  ) {
    const {
      tileData: { highlightData, visibilityData },
      currentLod,
    } = request;

    const { geometry } = mesh;
    geometry.clearGroups();

    if (
      currentLod !== CurrentLod.WIRES &&
      this.applyCompactIndex(geometry, visibilityData, !!highlightData)
    ) {
      return;
    }

    this.lod.processMesh(mesh, request);

    if (!highlightData) return;

    if (currentLod === CurrentLod.WIRES) {
      this.lod.applyHighlight(mesh as LODMesh, request);
      return;
    }

    const materials = this.materials.createHighlights(mesh, request);
    mesh.material = materials;
  }

  /**
   * Minimum number of visibility runs before a shell tile switches from
   * one geometry.group per run (one draw call each) to a compacted index
   * buffer drawn with a single call. Small run counts stay on the group
   * path: the copy is not worth it and highlights need groups anyway.
   */
  private static readonly compactMinRuns = 3;

  /**
   * Rewrite the tile's GPU index with just the visible runs so the whole
   * tile is one draw call. Returns false (after restoring the full index
   * if it was compacted before) when the group path must be used:
   * LOD/wire meshes, tiles without a CPU index copy, highlighted tiles
   * (highlight groups address the full index) and tiles with few runs.
   */
  private applyCompactIndex(
    geometry: THREE.BufferGeometry,
    visibilityData: { position: ArrayLike<number>; size: ArrayLike<number> } | undefined,
    hasHighlight: boolean,
  ) {
    const full = geometry.userData.fullIndex as
      | Uint16Array
      | Uint32Array
      | undefined;
    const index = geometry.index;
    if (!full || !index) return false;

    const runs = visibilityData ? visibilityData.position.length : 0;
    if (hasHighlight || runs < MeshManager.compactMinRuns) {
      this.restoreFullIndex(geometry, full);
      return false;
    }

    const target = index.array as Uint16Array | Uint32Array;
    const { position, size } = visibilityData!;
    let count = 0;
    for (let i = 0; i < runs; i++) {
      const start = position[i];
      const isWhite = size[i] === this.white;
      const end = isWhite ? full.length : Math.min(full.length, start + size[i]);
      if (end <= start) continue;
      target.set(full.subarray(start, end), count);
      count += end - start;
    }

    index.needsUpdate = true;
    geometry.setDrawRange(0, count);
    geometry.addGroup(0, count, 0);
    geometry.userData.compactIndex = true;
    return true;
  }

  private restoreFullIndex(
    geometry: THREE.BufferGeometry,
    full: Uint16Array | Uint32Array,
  ) {
    if (!geometry.userData.compactIndex) return;
    const index = geometry.index!;
    (index.array as Uint16Array | Uint32Array).set(full);
    index.needsUpdate = true;
    geometry.setDrawRange(0, Infinity);
    geometry.userData.compactIndex = false;
  }

  // TODO: Deduplicate with other white values (LODManager, MaterialManager)
  private readonly white = 0xffffffff;

  private cleanAttributeMemory(geometry: THREE.BufferGeometry, name: string) {
    const attr = geometry.attributes[name] as THREE.BufferAttribute;
    attr.onUpload(this.deleteAttribute(geometry));
  }

  private setPositions(positions: any, geometry: THREE.BufferGeometry) {
    if (!positions) {
      throw new Error("Fragments: no positions provided to create the mesh.");
    }
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    this.cleanAttributeMemory(geometry, "position");
  }

  private setFaceIds(faceIds: any, geometry: THREE.BufferGeometry) {
    if (faceIds) {
      geometry.setAttribute("color", new THREE.BufferAttribute(faceIds, 3));
      this.cleanAttributeMemory(geometry, "color");
    }
  }

  private setIndex(geometry: THREE.BufferGeometry, indices: any) {
    if (!indices) {
      throw new Error("Fragments: no indices provided to create the mesh.");
    }
    // Unlike positions/normals, the index array is kept on the CPU: it is
    // the source for compacting the visible ranges of a tile into a
    // single draw call (see applyCompactIndex). The GPU-side attribute is
    // a same-sized copy whose content is rewritten in place, so the GL
    // buffer never has to be reallocated.
    const full = indices as Uint16Array | Uint32Array;
    const gpu = full.slice();
    geometry.setIndex(new THREE.BufferAttribute(gpu, 1));
    geometry.userData.fullIndex = full;
    geometry.userData.compactIndex = false;
  }

  private setNormals(normals: any, geometry: THREE.BufferGeometry) {
    if (normals) {
      geometry.setAttribute(
        "normal",
        new THREE.BufferAttribute(normals, 3, true),
      );
    }
    this.cleanAttributeMemory(geometry, "normal");
  }

  private setItemIds(itemIds: any, geometry: THREE.BufferGeometry) {
    if (itemIds) {
      // 4 bytes per vertex (the four bytes of the localId, big-
      // endian). Bound as `vec4` so the picker shader can pass
      // them straight to `gl_FragColor` and decode the full uint32
      // at the readback step.
      geometry.setAttribute("id", new THREE.BufferAttribute(itemIds, 4, false));
      this.cleanAttributeMemory(geometry, "id");
    }
  }

  private deleteAttribute(_geometry: THREE.BufferGeometry) {
    function callback(this: any) {
      delete this.array;
    }
    return callback;
  }

  private setMeshData(
    mesh: BIMMesh,
    tileId: number,
    itemId: number | undefined,
    copy: Cloned<THREE.Matrix4>,
  ) {
    // A copy without its prototype, see Cloned.
    const matrix = new THREE.Matrix4().fromArray(copy.elements);
    mesh.userData = { tileId, itemId };
    mesh.matrixAutoUpdate = false;
    mesh.applyMatrix4(matrix);
    mesh.matrix.copy(matrix);
    // We own `matrix` (matrixAutoUpdate is off), so we must say its world
    // matrix is stale: since three r185, `updateWorldMatrix()` skips objects
    // without this flag, and getWorldPosition, Box3.setFromObject, attach...
    // would read the identity until the next render (#309).
    mesh.matrixWorldNeedsUpdate = true;
    mesh.updateWorldMatrix = updateTileWorldMatrix;
  }
}
