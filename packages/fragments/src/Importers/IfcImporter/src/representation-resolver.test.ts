import { readFile } from "fs/promises";
import * as path from "path";
import { setFlagsFromString } from "v8";
import { runInNewContext } from "vm";
import * as THREE from "three";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
  type MockInstance,
} from "vitest";
import {
  IfcImporter,
  type GeometryData,
  type ImportedRepresentation,
  type IRepresentationResolver,
  type ResolveContext,
} from "..";
import { SingleThreadedFragmentsModel } from "../../../FragmentsModels";
import type { ShellData } from "../../../Utils";
import { RepresentationResolver } from "./geometry/representation-resolver";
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

  const convert = (
    representationResolver?: IRepresentationResolver,
    options: { bytes?: Uint8Array; spaceBoundaries?: boolean } = {},
  ) => {
    const importer = new IfcImporter();
    importer.wasm = { path: webIfcDir + path.sep, absolute: true };
    importer.geometryProcessSettings.processIfcRelSpaceBoundarySecondLevel =
      options.spaceBoundaries;
    return importer.process({
      id: "resolver",
      bytes: options.bytes ?? bytes,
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

  test("a representation that the resolver keeps doesn't keep the elements", async () => {
    setFlagsFromString("--expose_gc");
    const gc = runInNewContext("gc") as () => void;
    let kept: ImportedRepresentation | undefined;
    const run = async () => {
      const resolver = new RepresentationResolver({
        resolve: async ({ representations }) => {
          [kept] = representations;
          expect(Array.from(kept.instances)).toHaveLength(1);
          return new Map();
        },
      });
      resolver.add({ id: 1, geometry: {} as GeometryData });
      const instance = {
        id: 1,
        color: [1, 1, 1, 1],
        localTransformID: null,
      };
      const items = [
        {
          element: { id: 2, type: 0, guid: GUID_A, geometries: [instance] },
          position: [0, 0, 0],
          xDirection: [1, 0, 0],
          yDirection: [0, 1, 0],
        },
      ];
      const data = [0, 0, 0, 1, 0, 0, 0, 1, 0];
      await resolver.buildGeometries(items, [{ id: 0, data }]);
      return new WeakRef(items);
    };
    const items = await run();
    // A WeakRef holds its target until the current job is done
    await new Promise((done) => {
      setTimeout(done);
    });
    gc();
    expect(kept!.id).toBe(1);
    expect(items.deref()).toBeUndefined();
  });

  describe("with geometry that could not be read", () => {
    const error = new Error("broken geometry");
    const { getShellData } = GeomsFbUtils;

    /** Makes one of the geometries of the next conversion fail. */
    const breakGeometry = (position: number) => {
      let count = 0;
      vi.spyOn(GeomsFbUtils, "getShellData").mockImplementation((data) => {
        if (count++ === position) throw error;
        return getShellData.call(GeomsFbUtils, data);
      });
    };

    /** The failed representations, with the guids of their instances. */
    const readFailed = ({ failed }: ResolveContext) =>
      failed.map((representation) => ({
        error: representation.error,
        guids: Array.from(representation.instances, ({ guid }) => guid),
      }));

    /** Stores the failed representations as the first one that was read. */
    const replaceFailed = ({ representations, failed }: ResolveContext) => {
      const [{ geometry }] = representations;
      return new Map(failed.map(({ id }) => [id, { geometry }]));
    };

    const edit = (from: RegExp, to: string) => {
      const text = new TextDecoder().decode(bytes);
      expect(text).toMatch(from);
      return new TextEncoder().encode(text.replace(from, to));
    };

    let log: MockInstance<typeof console.log>;

    beforeEach(() => {
      log = vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    test("logs it without a resolver, and leaves it out of the model", async () => {
      breakGeometry(0);
      const withoutResolver = await convert();
      const message = expect.stringContaining("Problematic geometry");
      expect(log).toHaveBeenCalledWith(message);

      log.mockClear();
      breakGeometry(0);
      let failed: ReturnType<typeof readFailed> = [];
      const leftOut = await convert({
        resolve: async (context) => {
          failed = readFailed(context);
          return new Map();
        },
      });
      expect(log).not.toHaveBeenCalledWith(message);
      expect(failed).toEqual([{ error, guids: [GUID_A] }]);
      expect(Buffer.from(leftOut).equals(Buffer.from(withoutResolver))).toBe(
        true,
      );
    }, 60_000);

    test("stores the geometry that the resolver replaces it with", async () => {
      breakGeometry(0);
      let plateBInPlaceOfA: string[] = [];
      const replaced = await convert({
        resolve: async (context) => {
          const [instance] = context.failed[0].instances;
          plateBInPlaceOfA = placedCorners(
            context.representations[0],
            instance.getTransform(new THREE.Matrix4()),
          );
          return replaceFailed(context);
        },
      });
      const [plateA, plateB] = readPlates("replaced", replaced);
      expect(plateA.representationId).toBe(plateB.representationId);
      expect(plateA.corners).toEqual(plateBInPlaceOfA);
      expect(plateB.corners).toEqual(readPlates("read", plain)[1].corners);
    }, 60_000);

    test.each([
      {
        name: "used by several elements",
        // Plate B is an instance of the shape of plate A
        input: () => edit(/(#105=IFCMAPPEDITEM\()#89/, "$1#49"),
      },
      {
        name: "with exact duplicates",
        // Plate B has a shape of its own, with the points of plate A
        input: () => {
          const text = new TextDecoder().decode(bytes);
          const [, points] = text.match(/#10=(IFCCARTESIANPOINTLIST3D.*)/)!;
          return edit(/#50=IFCCARTESIANPOINTLIST3D.*/, `#50=${points}`);
        },
      },
    ])(
      "gives every instance of one $name",
      async ({ name, input }) => {
        let geometry: GeometryData;
        await convert({
          resolve: async ({ representations }) => {
            geometry = representations[0].geometry;
            return new Map();
          },
        });
        breakGeometry(0);
        let failed: ReturnType<typeof readFailed> = [];
        const replaced = await convert(
          {
            resolve: async (context) => {
              failed = readFailed(context);
              expect(context.representations).toHaveLength(0);
              return new Map(
                context.failed.map(({ id }) => [id, { geometry }]),
              );
            },
          },
          { bytes: input() },
        );
        expect(failed).toEqual([{ error, guids: [GUID_A, GUID_B] }]);
        const [plateA, plateB] = readPlates(`replaced ${name}`, replaced);
        expect(plateA.representationId).toBe(plateB.representationId);
        expect(plateA.corners).not.toEqual(plateB.corners);
      },
      60_000,
    );

    test("gives those of space boundaries", async () => {
      const guid = "0BoundaryAAAAAAAAAAAAA0";
      const data = edit(
        /ENDSEC;\s*END-ISO/,
        [
          "#200=IFCSPACE('0SpaceAAAAAAAAAAAAAAAA0',$,'Space',$,$,#9,$,$,.ELEMENT.,.INTERNAL.,$);",
          "#201=IFCCARTESIANPOINT((0.,0.,0.));",
          "#202=IFCCARTESIANPOINT((1000.,0.,0.));",
          "#203=IFCCARTESIANPOINT((1000.,0.,1000.));",
          "#204=IFCCARTESIANPOINT((0.,0.,1000.));",
          "#205=IFCPOLYLOOP((#201,#202,#203,#204));",
          "#206=IFCFACEOUTERBOUND(#205,.T.);",
          "#207=IFCPLANE(#2);",
          "#208=IFCFACESURFACE((#206),#207,.T.);",
          "#209=IFCCONNECTIONSURFACEGEOMETRY(#208,$);",
          `#210=IFCRELSPACEBOUNDARY2NDLEVEL('${guid}',$,$,$,#200,#102,#209,.PHYSICAL.,.INTERNAL.,$,$);`,
          "ENDSEC;",
          "END-ISO",
        ].join("\n"),
      );
      // The two plates are read before it
      breakGeometry(2);
      let failed: ReturnType<typeof readFailed> = [];
      const replaced = await convert(
        {
          resolve: async (context) => {
            failed = readFailed(context);
            return replaceFailed(context);
          },
        },
        { bytes: data, spaceBoundaries: true },
      );
      expect(failed).toEqual([{ error, guids: [guid] }]);
      const model = new SingleThreadedFragmentsModel("boundary", replaced);
      const ids = model.getLocalIdsByGuids([GUID_A, guid]) as number[];
      const [[plate], [boundary]] = model.getItemsGeometry(ids);
      expect(boundary.representationId).toBe(plate.representationId);
    }, 60_000);
  });
});
