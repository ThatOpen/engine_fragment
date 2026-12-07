import { describe, expect, test, vi } from "vitest";
import * as THREE from "three";
import { GridsManager } from "./grids-manager";

// Issue #364: dispose() took each child of the grids group for a line, but
// the children are grid groups with the axis lines nested inside, so it threw
// and skipped the rest of the cleanup.

const gridData = {
  id: 1,
  transform: new THREE.Matrix4().toArray(),
  uAxes: [{ tag: "A", curve: [0, 0, 0, 10, 0, 0] }],
  vAxes: [{ tag: "1", curve: [0, 0, 0, 0, 10, 0] }],
  wAxes: [],
};

describe("GridsManager.dispose (issue #364)", () => {
  test("disposes the nested axis lines and the materials without throwing", async () => {
    const model = { _invoke: async () => [gridData] } as any;
    const manager = new GridsManager(model);
    const grids = (await manager.getGrids()) as THREE.Object3D | undefined;

    const lines: THREE.Line[] = [];
    (manager as any)._grids.traverse((object: THREE.Object3D) => {
      if ((object as THREE.Line).isLine) lines.push(object as THREE.Line);
    });
    expect(lines).toHaveLength(2);
    const spies = lines.map((line) => vi.spyOn(line.geometry, "dispose"));
    const material = vi.spyOn((manager as any)._gridMaterial, "dispose");

    expect(() => manager.dispose()).not.toThrow();
    for (const spy of spies) expect(spy).toHaveBeenCalledOnce();
    expect(material).toHaveBeenCalledOnce();
    expect(grids === undefined || grids.children.length === 0).toBe(true);
  });

  test("adds each grid once", async () => {
    const model = { _invoke: async () => [gridData] } as any;
    const manager = new GridsManager(model);
    await manager.getGrids();
    expect((manager as any)._grids.children).toHaveLength(1);
  });
});
