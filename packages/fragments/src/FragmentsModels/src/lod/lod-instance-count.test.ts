import { describe, expect, it } from "vitest";
import { LODGeometry } from "./lod-geometry";
import { LodHelper } from "./lod-helper";

// WebGPU: a LOD geometry left at instanceCount = Infinity was drawn with drawIndexed(18, Infinity) and showed
// nothing. The count is now the number of segments, up to the last filled one.
describe("LOD line instance count", () => {
  const segment = (x: number) => [x, 0, 0, x + 1, 1, 1];

  it("is the number of segments", () => {
    const geometry = new LODGeometry();
    LodHelper.setLodBuffer(geometry, new Float32Array([...segment(1), ...segment(2), ...segment(3)]));
    expect(geometry.instanceCount).toBe(3);
  });

  it("leaves out an empty tail of reserved slots", () => {
    const geometry = new LODGeometry();
    const data = new Float32Array([...segment(1), ...segment(2), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    LodHelper.setLodBuffer(geometry, data);
    expect(geometry.instanceCount).toBe(2);
  });

  it("is 0 when no segment is filled", () => {
    const geometry = new LODGeometry();
    LodHelper.setLodBuffer(geometry, new Float32Array(12));
    expect(geometry.instanceCount).toBe(0);
  });
});
