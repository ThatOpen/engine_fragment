import { describe, expect, it } from "vitest";
import { LODGeometry } from "./lod-geometry";
import { LodHelper } from "./lod-helper";

// #370: every LOD geometry shares LodHelper.indices / LodHelper.vertices. three deletes the GL buffers of
// whatever is attached when a geometry's "dispose" event fires, so a tile disposed with the shared buffers
// attached deleted them for every other LOD geometry.
describe("LODGeometry.dispose", () => {
  it("does not hand the shared index and position to three's dispose", () => {
    const a = new LODGeometry();
    const b = new LODGeometry();
    let seenIndex: unknown = "unset";
    let seenPosition: unknown = "unset";
    a.addEventListener("dispose", () => {
      seenIndex = a.index;
      seenPosition = a.attributes.position;
    });
    a.dispose();
    expect(seenIndex).toBeNull();
    expect(seenPosition).toBeUndefined();
    // The other geometry keeps them, and so does the disposed one afterwards (as LodHelper leaves a geometry).
    expect(b.index).toBe(LodHelper.indices);
    expect(b.attributes.position).toBe(LodHelper.vertices);
    expect(a.index).toBe(LodHelper.indices);
    expect(a.attributes.position).toBe(LodHelper.vertices);
  });
});
