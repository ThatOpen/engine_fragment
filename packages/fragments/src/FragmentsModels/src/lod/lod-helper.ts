import * as THREE from "three";
import { LineMaterialParameters } from "three/examples/jsm/Addons.js";
import { LODGeometry } from "./lod-geometry";
import { LodShaders } from "./lod-shaders";
import { LODMesh } from "./lod-mesh";
import { classicGhostOpacity, trackGhostOpacity } from "../model/ghost-opacity";

export class LodHelper {
  static tempVec = new THREE.Vector3();
  static tempBox = new THREE.Box3();

  static setupLodMeshResize(mesh: LODMesh) {
    mesh.onBeforeRender = (renderer) => {
      renderer.getSize(mesh.material[0].lodSize);
    };
  }

  static setupLodAttributes(geometry: THREE.InstancedBufferGeometry): void {
    geometry.setIndex(LodHelper.indices);
    geometry.setAttribute("position", LodHelper.vertices);
  }

  static setLodBuffer(
    lodGeometry: LODGeometry,
    data: Float32Array,
    onFinish?: () => void,
  ) {
    let itemFirst = lodGeometry.getItemFirst();
    let itemLast = lodGeometry.getItemLast();
    let dataBuffer = this.setItemFirst(lodGeometry, itemFirst, data, itemLast);
    const result = this.resetAttributes(itemFirst, dataBuffer, data, itemLast);
    ({ itemFirst, dataBuffer, itemLast } = result);
    this.setupFinish(onFinish, dataBuffer);
    lodGeometry.setAttribute("itemFirst", itemFirst);
    lodGeometry.setAttribute("itemLast", itemLast);
    this.setLodInstanceCount(lodGeometry, data);
  }

  /**
   * The number of line instances a LOD geometry draws, set from its segments. Left at `Infinity`, the WebGL renderer
   * clamps it to the attributes, but the WebGPU renderer issued `drawIndexed(18, Infinity)` and drew nothing. Also bound
   * to the LAST filled segment: the buffer is sized to the reserved count, and an empty tail of (0,0,0) or non-finite
   * slots would be drawn as streaks to the origin. Only the tail is trimmed (no reorder), so the per-instance item filter
   * keeps its mapping.
   */
  private static setLodInstanceCount(geometry: THREE.InstancedBufferGeometry, data: Float32Array) {
    const ok = (v: number) => Number.isFinite(v);
    const zero = (x: number, y: number, z: number) => x === 0 && y === 0 && z === 0;
    const n = data.length - (data.length % 6);
    let last = -6; // → 0 instances when no segment is valid
    for (let o = n - 6; o >= 0; o -= 6) {
      const fx = data[o], fy = data[o + 1], fz = data[o + 2];
      const lx = data[o + 3], ly = data[o + 4], lz = data[o + 5];
      if (zero(fx, fy, fz) || zero(lx, ly, lz)) continue;
      if (!ok(fx) || !ok(fy) || !ok(fz) || !ok(lx) || !ok(ly) || !ok(lz)) continue;
      last = o;
      break;
    }
    geometry.instanceCount = last / 6 + 1;
  }

  static setLodVisibility(lodGeometry: LODGeometry, visible: any): void {
    const itemFilter = this.setupItemFilter(lodGeometry);
    this.applyVisibilityState(lodGeometry, visible, itemFilter);
    itemFilter.needsUpdate = true;
  }

  static getInterAttribute(
    geometry: THREE.InstancedBufferGeometry,
    name: string,
  ) {
    return geometry.getAttribute(name) as THREE.InterleavedBufferAttribute;
  }

  static computeLodSphere(geometry: LODGeometry) {
    if (!geometry.boundingSphere) {
      return;
    }
    const itemFirst = geometry.getItemFirst();
    if (itemFirst) {
      const midPoint = LodHelper.getLodMidPoint(geometry, itemFirst);
      const radius = LodHelper.getLodRadius(midPoint, itemFirst);
      geometry.boundingSphere.radius = radius;
    }
  }

  static newLodMaterialParams(parameters: LineMaterialParameters) {
    const customUniforms = {
      lodColor: { value: new THREE.Color(parameters.color) },
      lodSize: { value: new THREE.Vector2(1, 1) },
      lodOpacity: { value: parameters.opacity ?? 1 },
      highlightColor: { value: new THREE.Color(1, 1, 1) },
      highlightOpacity: { value: 1 },
      // Ghost (x-ray) screen-door keep-fraction for LOD lines; only read when
      // the GHOST_LOD define is set (see lod-shaders / material-manager).
      uLodGhostOpacity: { value: classicGhostOpacity() },
    };

    const uniforms = THREE.UniformsUtils.merge([
      THREE.UniformsLib.common,
      customUniforms,
    ]);
    // The merge clones the uniforms: the material's own copy is the one
    // recorded (see ghost-opacity.ts).
    trackGhostOpacity(uniforms.uLodGhostOpacity);
    const transparent = parameters.transparent ?? false;

    // No explicit glslVersion: three already compiles every non-raw
    // ShaderMaterial as "#version 300 es", which is what lets the fragment
    // shader declare the extra MRT outputs of the deferred capture (see
    // LodShaders.fragment / CAPTURE_EMISSION), while keeping three's
    // location-0 gl_FragColor shim. Setting GLSL3 here would strip that shim.
    return {
      uniforms,
      transparent,
      vertexShader: LodShaders.vertex,
      fragmentShader: LodShaders.fragment,
    };
  }

  static setLodFilter(geometry: LODGeometry, data: any): void {
    const itemFilter = geometry.getItemFilter();
    const bufferData = itemFilter.array as Float32Array;

    for (let i = 0; i < data.position.length; ++i) {
      const first = data.position[i] / 2;
      const size = data.size[i] / 2;
      if (size === 0xffffffff) {
        bufferData.fill(1, first);
      } else {
        bufferData.fill(1, first, first + size);
      }
    }
    itemFilter.needsUpdate = true;
  }

  static setLodHighlight(geometry: LODGeometry, data: any): void {
    const itemFilter = geometry.getItemFilter();
    const bufferData = itemFilter.array as Float32Array;

    for (let i = 0; i < data.position.length; ++i) {
      const first = data.position[i] / 2;
      const size = data.size[i] / 2;
      if (size === 0xffffffff) {
        bufferData.fill(2, first);
      } else {
        bufferData.fill(2, first, first + size);
      }
    }
    itemFilter.needsUpdate = true;
  }

  // Writes a per-instance highlight color over the same chunk ranges that
  // setLodHighlight flags as highlighted, so each item keeps its own color at
  // LOD/WIRES distance instead of all collapsing to a single uniform (#230).
  // `colors[i]` is parallel to `data`'s chunks; undefined entries are skipped.
  static setLodHighlightColors(
    geometry: LODGeometry,
    data: any,
    colors: (THREE.Color | undefined)[],
  ): void {
    const itemFilter = geometry.getItemFilter();
    if (!itemFilter) return;
    const count = itemFilter.count;

    let colorAttr = this.getInstancedAttribute(geometry, "itemHighlightColor");
    if (!colorAttr || colorAttr.count !== count) {
      // Default white matches the previous highlightColor uniform default for
      // any highlighted-but-uncolored instance.
      colorAttr = new THREE.InstancedBufferAttribute(
        new Float32Array(count * 3).fill(1),
        3,
      );
      geometry.setAttribute("itemHighlightColor", colorAttr);
    }

    const bufferData = colorAttr.array as Float32Array;
    for (let i = 0; i < data.position.length; ++i) {
      const color = colors[i];
      if (!color) continue;
      const first = Math.floor(data.position[i] / 2);
      const size = data.size[i] / 2;
      // Clamp to `count`. The "all" sentinel (and any oversized size) must not
      // run the loop past the instance count: Array.fill clamps internally, but
      // this manual loop would otherwise spin billions of times and hang.
      const end = size === 0xffffffff ? count : Math.min(first + size, count);
      for (let inst = first; inst < end; ++inst) {
        bufferData[inst * 3] = color.r;
        bufferData[inst * 3 + 1] = color.g;
        bufferData[inst * 3 + 2] = color.b;
      }
    }
    colorAttr.needsUpdate = true;
  }

  static getInstancedAttribute(
    geometry: THREE.InstancedBufferGeometry,
    name: string,
  ) {
    return geometry.getAttribute(name) as THREE.InstancedBufferAttribute;
  }

  static computeLodBox(geometry: LODGeometry) {
    if (!geometry.boundingBox) {
      return;
    }
    const position = geometry.getItemFirst();
    if (position) {
      const buffer = position.data.array;
      geometry.boundingBox.setFromArray(buffer);
      return;
    }
    geometry.boundingBox.makeEmpty();
  }

  private static setDataBuffer(
    dataBuffer: THREE.InstancedInterleavedBuffer | null,
    itemFirst: THREE.InterleavedBufferAttribute,
    data: Float32Array,
  ) {
    dataBuffer = itemFirst.data as THREE.InstancedInterleavedBuffer;
    dataBuffer.array = data;
    dataBuffer.needsUpdate = true;
    return dataBuffer;
  }

  private static disposeAllData(geometry: THREE.InstancedBufferGeometry) {
    delete geometry.attributes.itemFilter;
    delete geometry.attributes.itemHighlightColor;
    delete geometry.attributes.position;
    geometry.index = null;
    geometry.dispose();
    LodHelper.setupLodAttributes(geometry);
  }

  private static setItemFirst(
    lodGeometry: LODGeometry,
    itemFirst: THREE.InterleavedBufferAttribute,
    data: Float32Array,
    itemLast: THREE.InterleavedBufferAttribute,
  ) {
    let dataBuffer: THREE.InstancedInterleavedBuffer | null = null;
    if (itemFirst) {
      const sizeMatch = data.length === itemFirst.data.array.length;
      if (sizeMatch) {
        dataBuffer = this.setDataBuffer(dataBuffer, itemFirst, data);
      } else {
        (itemFirst as any) = undefined;
        (itemLast as any) = undefined;
        this.disposeAllData(lodGeometry);
      }
    }
    return dataBuffer;
  }

  private static setupFinish(
    onFinish: (() => void) | undefined,
    dataBuffer: THREE.InstancedInterleavedBuffer,
  ) {
    if (onFinish) {
      dataBuffer.onUploadCallback = onFinish;
    }
  }

  private static resetAttributes(
    itemFirst: THREE.InterleavedBufferAttribute,
    dataBuffer: THREE.InstancedInterleavedBuffer | null,
    data: Float32Array,
    itemLast: THREE.InterleavedBufferAttribute,
  ) {
    // None yet, or one of another size: the attributes need a new one
    if (!dataBuffer) {
      dataBuffer = new THREE.InstancedInterleavedBuffer(data, 6, 1);
      itemFirst = new THREE.InterleavedBufferAttribute(dataBuffer, 3, 0);
      itemLast = new THREE.InterleavedBufferAttribute(dataBuffer, 3, 3);
    }
    return { itemFirst, dataBuffer, itemLast };
  }

  private static setupItemFilter(lodGeometry: LODGeometry) {
    const itemFirst = lodGeometry.getItemFirst();
    const size = itemFirst.count;

    let itemFilter = lodGeometry.getItemFilter();
    if (itemFilter) {
      itemFilter.array.fill(0);
    } else {
      // Float, as both LOD materials read it (`attribute float itemFilter`, TSL `attribute("itemFilter", "float")`):
      // a Uint8Array made three's WebGL2 backend of the WebGPURenderer declare it as an integer input and bind it
      // as a float, and every instanced LOD draw was dropped with INVALID_OPERATION (#359). 3 more bytes per instance.
      itemFilter = new THREE.InstancedBufferAttribute(new Float32Array(size), 1);
      lodGeometry.setAttribute("itemFilter", itemFilter);
    }
    return itemFilter;
  }

  private static applyVisibilityState(
    lodGeometry: LODGeometry,
    visible: any,
    itemFilter: THREE.InstancedBufferAttribute,
  ) {
    if (visible === true) {
      itemFilter.array.fill(1);
      return;
    }

    if (visible) {
      this.setLodFilter(lodGeometry, visible as any);
    }
  }

  private static getLodMidPoint(
    geometry: LODGeometry,
    itemFirst: THREE.InterleavedBufferAttribute,
  ) {
    const midpoint = geometry.boundingSphere!.center;
    this.tempBox.setFromArray(itemFirst.data.array);
    this.tempBox.getCenter(midpoint);
    return midpoint;
  }

  private static getLodRadius(
    midPoint: THREE.Vector3,
    itemFirst: THREE.InterleavedBufferAttribute,
  ) {
    let threshold = 0;
    const size = itemFirst.data.array.length;
    for (let i = 0; i < size; i += 3) {
      const dataBuffer = itemFirst.data.array;
      LodHelper.tempVec.fromArray(dataBuffer, i);
      const distance = midPoint.distanceToSquared(LodHelper.tempVec);
      threshold = Math.max(threshold, distance);
    }
    return Math.sqrt(threshold);
  }

  // prettier-ignore
  /** @internal Shared by every LOD geometry (see LODGeometry.dispose). */
  static readonly vertices = new THREE.Float32BufferAttribute(
    [
      -1, 2, 0, 
       1, 2, 0, 
      -1, 1, 0, 
       1, 1, 0, 
      -1, 0, 0, 
       1, 0, 0, 
      -1,-1, 0, 
       1,-1, 0,
    ],
    3,
  );

  // prettier-ignore
  /** @internal Shared by every LOD geometry (see LODGeometry.dispose). */
  static readonly indices = new THREE.Uint8BufferAttribute(
    [
      0, 2, 1, 
      2, 3, 1, 
      2, 4, 3, 
      4, 5, 3, 
      4, 6, 5, 
      6, 7, 5
    ],
    1,
  );
}
