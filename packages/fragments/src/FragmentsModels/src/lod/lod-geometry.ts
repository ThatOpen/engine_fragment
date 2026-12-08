import * as THREE from "three";
import { LodHelper } from "./lod-helper";

export class LODGeometry extends THREE.InstancedBufferGeometry {
  isLODGeometry = true;

  isFiltered(): boolean {
    const filter = this.getItemFilter();
    return Boolean(filter);
  }

  constructor() {
    super();
    LodHelper.setupLodAttributes(this);
  }

  /**
   * Disposes this geometry's own buffers only. Every LOD geometry shares the same index and position
   * (`LodHelper.indices` / `LodHelper.vertices`): three deletes the GL buffers of whatever is attached
   * when `dispose()` fires, so disposing one tile used to delete them for every other LOD geometry, whose
   * VAOs still pointed at them (`drawElementsInstanced`: INVALID_OPERATION, no buffer bound). They are
   * detached first and attached back afterwards, as `LodHelper` does when it resizes a geometry.
   */
  override dispose() {
    const sharedIndex = this.index === LodHelper.indices;
    const sharedPosition = this.attributes.position === LodHelper.vertices;
    if (sharedIndex) this.index = null;
    if (sharedPosition) delete this.attributes.position;
    super.dispose();
    if (sharedIndex) this.setIndex(LodHelper.indices);
    if (sharedPosition) this.setAttribute("position", LodHelper.vertices);
  }

  override computeBoundingBox() {
    if (!this.boundingBox) {
      this.boundingBox = new THREE.Box3();
    }
    LodHelper.computeLodBox(this);
  }

  override applyMatrix4(matrix: THREE.Matrix4) {
    this.applyTransformToBuffers(matrix);
    this.updateBounds();
    return this;
  }

  override computeBoundingSphere() {
    if (!this.boundingSphere) {
      this.boundingSphere = new THREE.Sphere();
    }
    LodHelper.computeLodSphere(this);
  }

  getItemFilter() {
    return LodHelper.getInstancedAttribute(this, "itemFilter");
  }

  getItemLast() {
    return LodHelper.getInterAttribute(this, "itemLast");
  }

  getItemFirst() {
    return LodHelper.getInterAttribute(this, "itemFirst");
  }

  private applyTransformToBuffers(matrix: THREE.Matrix4) {
    const first = this.getItemFirst();
    first.applyMatrix4(matrix);
    const last = this.getItemLast();
    last.applyMatrix4(matrix);
  }

  private updateBounds() {
    if (this.boundingBox) {
      this.computeBoundingBox();
    }
    if (this.boundingSphere) {
      this.computeBoundingSphere();
    }
  }
}
