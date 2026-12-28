import { readFile } from "fs/promises";
import * as path from "path";
import * as THREE from "three";
import { beforeAll, describe, expect, test, vi } from "vitest";
import {
  IfcImporter,
  type ImportedRepresentation,
  type IRepresentationResolver,
  type ResolveContext,
} from "..";
import { SingleThreadedFragmentsModel } from "../../../FragmentsModels";
import type { ShellData } from "../../../Utils";
import { GeomsFbUtils } from "../../../Utils/shells";

const assetDir = path.resolve(import.meta.dirname, "../../../../../..");
const webIfcDir = path.dirname(import.meta.resolve("web-ifc"));

const GUID_A = "0PlateAAAAAAAAAAAAAAAA0";
const GUID_B = "0PlateBBBBBBBBBBBBBBBB0";

/** Rounded to 0.1 mm, deduplicated and sorted, so point order doesn't matter. */
const corners = (points: Iterable<THREE.Vector3>) =>
  [
    ...new Set(
      Array.from(points, (p) =>
        p
          .toArray()
          .map((v) => Math.round(v * 1e4) + 0)
          .join(),
      ),
    ),
  ].sort();

/**
 * The mesh of each plate, with its corners relative to the model's origin.
 * @param modelId Has to be unique, as geometry is cached by model id.
 */
const readPlates = (modelId: string, bytes: Uint8Array) => {
  const model = new SingleThreadedFragmentsModel(modelId, bytes);
  const ids = model.getLocalIdsByGuids([GUID_A, GUID_B]) as number[];
  return model.getItemsGeometry(ids).map((meshes) => {
    expect(meshes).toHaveLength(1);
    const [{ representationId, positions, transform }] = meshes;
    const points: THREE.Vector3[] = [];
    for (let i = 0; i < positions!.length; i += 3) {
      points.push(
        new THREE.Vector3().fromArray(positions!, i).applyMatrix4(transform),
      );
    }
    return { representationId, corners: corners(points) };
  });
};

/** The corners of a representation, placed with the given transform. */
const placedCorners = (
  { geometry }: ImportedRepresentation,
  transform: THREE.Matrix4,
) =>
  corners(
    (geometry as ShellData).points.map((p) =>
      new THREE.Vector3().fromArray(p).applyMatrix4(transform),
    ),
  );

/**
 * The two plates of `dedup_repro.ifc` differ only in where their holes are.
 */
describe("representationResolver", () => {
  let bytes: Uint8Array;
  let plain: Uint8Array;

  const convert = (representationResolver?: IRepresentationResolver) => {
    const importer = new IfcImporter();
    importer.wasm = { path: webIfcDir + path.sep, absolute: true };
    return importer.process({
      id: "resolver",
      bytes,
      raw: true,
      representationResolver,
    });
  };

  beforeAll(async () => {
    bytes = await readFile(
      path.resolve(assetDir, "resources/ifc/dedup_repro.ifc"),
    );
    plain = await convert();
  }, 60_000);

  test("stores the representations that resolve leaves out as they are", async () => {
    const resolve = vi.fn(async (_: ResolveContext) => new Map());
    const unchanged = await convert({ resolve });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls[0][0].representations).toHaveLength(2);
    expect(Buffer.from(unchanged).equals(Buffer.from(plain))).toBe(true);
  }, 60_000);

  test("gives resolve the instances of each representation", async () => {
    const [plainA, plainB] = readPlates("instances", plain);
    let reps: readonly ImportedRepresentation[] = [];
    let found: { guid: string; corners: string[] }[][] = [];
    await convert({
      resolve: async ({ representations }) => {
        // The instances stay readable while it waits
        await new Promise((done) => {
          setTimeout(done);
        });
        reps = representations;
        found = reps.map((rep) =>
          Array.from(rep.instances, (instance) => ({
            guid: instance.guid,
            corners: placedCorners(
              rep,
              instance.getTransform(new THREE.Matrix4()),
            ),
          })),
        );
        return new Map();
      },
    });
    for (const { metrics } of reps) {
      expect(metrics!.area).toBeGreaterThan(0);
      expect(metrics!.volume).toBeGreaterThan(0);
    }
    expect(found).toEqual([
      [{ guid: GUID_A, corners: plainA.corners }],
      [{ guid: GUID_B, corners: plainB.corners }],
    ]);
    expect(() => Array.from(reps[0].instances)).toThrow("during resolve()");
  }, 60_000);

  test("stores representations that resolve to the same geometry once", async () => {
    const [plainA, plainB] = readPlates("before-merge", plain);
    expect(plainA.representationId).not.toBe(plainB.representationId);
    expect(plainA.corners).not.toEqual(plainB.corners);

    // Both plates become plate A, moved and turned away from where it was.
    const position = new THREE.Vector3(1, 2, 3);
    const rotation = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 0, 1),
      Math.PI / 2,
    );
    let plateAInPlaceOfB: string[] = [];
    const merged = await convert({
      resolve: async ({ representations }) => {
        const [repA, repB] = representations;
        const [instanceB] = repB.instances;
        plateAInPlaceOfB = placedCorners(
          repA,
          instanceB.getTransform(new THREE.Matrix4()),
        );

        const shell = repA.geometry as ShellData;
        const inverse = rotation.clone().invert();
        const points = shell.points.map((p) =>
          new THREE.Vector3()
            .fromArray(p)
            .sub(position)
            .applyQuaternion(inverse),
        );
        const geometry: ShellData = {
          ...shell,
          points: points.map((p) => p.toArray()),
          bbox: new THREE.Box3().setFromPoints(points),
        };
        const resolved = { geometry, transform: { position, rotation } };
        return new Map(representations.map(({ id }) => [id, resolved]));
      },
    });

    const [mergedA, mergedB] = readPlates("merged", merged);
    expect(mergedA.representationId).toBe(mergedB.representationId);
    expect(mergedA.corners).toEqual(plainA.corners);
    // Plate B has the shape of plate A, but stays where it was.
    expect(mergedB.corners).toEqual(plateAInPlaceOfB);
    expect(mergedB.corners).not.toEqual(plainA.corners);
  }, 60_000);

  test("fails with what the resolver throws", async () => {
    const error = new Error("resolve failed");
    const resolve = () => Promise.reject(error);
    await expect(convert({ resolve })).rejects.toBe(error);
  }, 60_000);

  test("gives resolve the geometries that could not be read", async () => {
    const error = new Error("broken geometry");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const breakPlateA = () =>
      vi.spyOn(GeomsFbUtils, "getShellData").mockImplementationOnce(() => {
        throw error;
      });
    try {
      breakPlateA();
      const resolve = vi.fn(async (_: ResolveContext) => new Map());
      await convert({ resolve });
      const { representations, errors } = resolve.mock.calls[0][0];
      expect(representations).toHaveLength(1);
      expect(errors).toEqual([
        {
          geometryId: expect.any(Number),
          elementId: expect.any(Number),
          error,
        },
      ]);
      expect(errors[0].error).toBe(error);
      const message = `Fragments: Problematic geometry: ${errors[0].geometryId}`;
      expect(log).not.toHaveBeenCalledWith(message);

      breakPlateA();
      await convert();
      expect(log).toHaveBeenCalledWith(message);
    } finally {
      vi.restoreAllMocks();
    }
  }, 60_000);
});
