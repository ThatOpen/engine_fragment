import { readFile } from "fs/promises";
import * as path from "path";
import * as THREE from "three";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SingleThreadedFragmentsModel } from "../../single-threading";
import { VirtualFragmentsModel } from "../virtual-fragments-model";

const fragPath = path.resolve(
  import.meta.dirname,
  "../../../../../../../resources/frags/small_test.frag",
);

describe("RaycastController.rectangleRaycast", () => {
  let model: SingleThreadedFragmentsModel;
  let virtualModel: VirtualFragmentsModel;

  beforeAll(async () => {
    const bytes = new Uint8Array(await readFile(fragPath));
    model = new SingleThreadedFragmentsModel("rectangle", bytes);
    await model.ready;
    // eslint-disable-next-line dot-notation
    virtualModel = model["_virtualModel"];
  });

  afterAll(() => model.dispose());

  /** Items selected looking down on the center of the model, by a square that is `scale` times its diagonal. */
  function select(scale: number, fullyInside: boolean) {
    const box = virtualModel.boxes.fullBox;
    const center = box.getCenter(new THREE.Vector3());
    const length = box.getSize(new THREE.Vector3()).length();
    const half = (length * scale) / 2;
    const camera = new THREE.OrthographicCamera(
      -half,
      half,
      half,
      -half,
      0.01,
      3 * length,
    );
    camera.position.copy(center).add(new THREE.Vector3(0, length, 0));
    camera.lookAt(center);
    camera.updateMatrixWorld();
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(
        camera.projectionMatrix,
        camera.matrixWorldInverse,
      ),
    );
    return virtualModel.raycaster.rectangleRaycast(frustum, [], fullyInside);
  }

  test("selects every item when the rectangle holds the model", () => {
    const touching = select(2, false);
    expect(touching.length).toBeGreaterThan(0);
    expect(new Set(select(2, true))).toEqual(new Set(touching));
  });

  test("a crossing selection holds the window selection and the items cut", () => {
    const touching = select(0.2, false);
    const inside = select(0.2, true);
    expect(touching).toEqual(expect.arrayContaining(inside));
    expect(touching.length).toBeGreaterThan(inside.length);
    expect(touching.length).toBeLessThan(select(2, false).length);
  });
});
