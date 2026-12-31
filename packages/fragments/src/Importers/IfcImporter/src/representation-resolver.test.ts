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
  GeometryParsingError,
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

  test("stores a representation unchanged when resolve() leaves it out", async () => {
    const resolve = vi.fn(async (_: ResolveContext) => new Map());
    const unchanged = await convert({ resolve });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls[0][0].representations).toHaveLength(2);
    expect(Buffer.from(unchanged).equals(Buffer.from(plain))).toBe(true);
  }, 60_000);

  test("passes each representation with its instances, readable only during resolve()", async () => {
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

  test("stores a geometry once when several representations resolve to it", async () => {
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

  test("rejects the conversion with the error that resolve() throws", async () => {
    const error = new Error("resolve failed");
    const resolve = () => Promise.reject(error);
    await expect(convert({ resolve })).rejects.toBe(error);
  }, 60_000);

  test("releases the elements after resolve(), even if a representation is kept", async () => {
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

  describe("geometry that can't be parsed", () => {
    const cause = new Error("broken geometry");
    const invalid = { isParseError: true, type: "invalid", cause };
    const { getShellData } = GeomsFbUtils;

    /** Makes one of the geometries of the next conversion fail. */
    const breakGeometry = (position: number) => {
      let count = 0;
      vi.spyOn(GeomsFbUtils, "getShellData").mockImplementation((data) => {
        if (count++ === position) throw cause;
        return getShellData.call(GeomsFbUtils, data);
      });
    };

    /** Why each representation failed, with the guids of its instances. */
    const readFailed = ({ failed }: ResolveContext) =>
      failed.map((representation) => ({
        isParseError: representation.error instanceof GeometryParsingError,
        type: representation.error.type,
        cause: representation.error.cause,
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

    const boundaryGuid = "0BoundaryAAAAAAAAAAAAA0";

    /** @param loop The points of the boundary's face, out of #201 to #204. */
    const withSpaceBoundary = (loop: string) =>
      edit(
        /ENDSEC;\s*END-ISO/,
        [
          "#200=IFCSPACE('0SpaceAAAAAAAAAAAAAAAA0',$,'Space',$,$,#9,$,$,.ELEMENT.,.INTERNAL.,$);",
          "#201=IFCCARTESIANPOINT((0.,0.,0.));",
          "#202=IFCCARTESIANPOINT((1000.,0.,0.));",
          "#203=IFCCARTESIANPOINT((1000.,0.,1000.));",
          "#204=IFCCARTESIANPOINT((0.,0.,1000.));",
          `#205=IFCPOLYLOOP(${loop});`,
          "#206=IFCFACEOUTERBOUND(#205,.T.);",
          "#207=IFCPLANE(#2);",
          "#208=IFCFACESURFACE((#206),#207,.T.);",
          "#209=IFCCONNECTIONSURFACEGEOMETRY(#208,$);",
          `#210=IFCRELSPACEBOUNDARY2NDLEVEL('${boundaryGuid}',$,$,$,#200,#102,#209,.PHYSICAL.,.INTERNAL.,$,$);`,
          "ENDSEC;",
          "END-ISO",
        ].join("\n"),
      );

    let log: MockInstance<typeof console.log>;

    beforeEach(() => {
      log = vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    test("is left out of the model without a resolver, or when resolve() leaves it out", async () => {
      breakGeometry(0);
      const withoutResolver = await convert();
      expect(log).toHaveBeenCalledWith(
        new GeometryParsingError("invalid", 47, { cause }),
      );

      log.mockClear();
      breakGeometry(0);
      let failed: ReturnType<typeof readFailed> = [];
      const leftOut = await convert({
        resolve: async (context) => {
          failed = readFailed(context);
          return new Map();
        },
      });
      expect(log).not.toHaveBeenCalled();
      expect(failed).toEqual([{ ...invalid, guids: [GUID_A] }]);
      expect(Buffer.from(leftOut).equals(Buffer.from(withoutResolver))).toBe(
        true,
      );
    }, 60_000);

    test("is logged with its own id for each use, without a resolver", async () => {
      const message = (id: number) =>
        new GeometryParsingError("invalid", id, { cause }).message;
      const logged = () =>
        log.mock.calls.map(([entry]) =>
          entry instanceof Error ? entry.message : entry,
        );

      // Plate B is an instance of the shape of plate A
      breakGeometry(0);
      await convert(undefined, {
        bytes: edit(/(#105=IFCMAPPEDITEM\()#89/, "$1#49"),
      });
      expect(logged()).toEqual([message(47), message(47)]);

      // Plate B has a shape of its own, with the points of plate A
      log.mockClear();
      breakGeometry(0);
      const text = new TextDecoder().decode(bytes);
      const [, points] = text.match(/#10=(IFCCARTESIANPOINTLIST3D.*)/)!;
      await convert(undefined, {
        bytes: edit(/#50=IFCCARTESIANPOINTLIST3D.*/, `#50=${points}`),
      });
      expect(logged()).toEqual([message(47), message(87)]);
    }, 60_000);

    test("is replaced by the geometry it resolves to", async () => {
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
        name: "several elements use it",
        // Plate B is an instance of the shape of plate A
        input: () => edit(/(#105=IFCMAPPEDITEM\()#89/, "$1#49"),
      },
      {
        name: "it has an exact duplicate",
        // Plate B has a shape of its own, with the points of plate A
        input: () => {
          const text = new TextDecoder().decode(bytes);
          const [, points] = text.match(/#10=(IFCCARTESIANPOINTLIST3D.*)/)!;
          return edit(/#50=IFCCARTESIANPOINTLIST3D.*/, `#50=${points}`);
        },
      },
    ])(
      "is passed once with all its instances, when $name",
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
        expect(failed).toEqual([{ ...invalid, guids: [GUID_A, GUID_B] }]);
        const [plateA, plateB] = readPlates(`replaced ${name}`, replaced);
        expect(plateA.representationId).toBe(plateB.representationId);
        expect(plateA.corners).not.toEqual(plateB.corners);
      },
      60_000,
    );

    describe("of type empty", () => {
      const empty = { isParseError: true, type: "empty", cause: undefined };

      /** Both plates are instances of a shape without any faces. */
      const emptyPlates = () => {
        const text = new TextDecoder()
          .decode(bytes)
          .replace(/#47=.*/, "#47=IFCPOLYGONALFACESET(#10,.T.,(),$);")
          .replace(/(#105=IFCMAPPEDITEM\()#89/, "$1#49");
        return new TextEncoder().encode(text);
      };

      test("is passed once with all its instances, and can be replaced", async () => {
        let failed: ReturnType<typeof readFailed> = [];
        let geometry: GeometryData;
        await convert({
          resolve: async ({ representations }) => {
            geometry = representations[0].geometry;
            return new Map();
          },
        });
        const replaced = await convert(
          {
            resolve: async (context) => {
              failed = readFailed(context);
              return new Map(
                context.failed.map(({ id }) => [id, { geometry }]),
              );
            },
          },
          { bytes: emptyPlates() },
        );
        expect(failed).toEqual([{ ...empty, guids: [GUID_A, GUID_B] }]);
        expect(log).not.toHaveBeenCalled();
        const [plateA, plateB] = readPlates("replaced empty", replaced);
        expect(plateA.representationId).toBe(plateB.representationId);
        // Plate B is 300 mm from plate A, along the Y axis of the file
        const movedA = plateA.corners.map((corner) => {
          const [x, y, z] = corner.split(",").map(Number);
          return [x, y, z - 3000].join();
        });
        expect(plateB.corners).toEqual(movedA.sort());
      }, 60_000);

      test("is left out of the model when resolve() leaves it out", async () => {
        const leftOut = await convert(
          { resolve: async () => new Map() },
          { bytes: emptyPlates() },
        );
        const model = new SingleThreadedFragmentsModel("empty", leftOut);
        expect(model.getItemsIdsWithGeometry()).toHaveLength(0);
      }, 60_000);

      test("is passed for a rebar", async () => {
        const data = edit(
          /ENDSEC;\s*END-ISO/,
          [
            "#200=IFCCARTESIANPOINT((0.,0.,0.));",
            "#201=IFCPOLYLINE((#200,#200));",
            "#202=IFCSWEPTDISKSOLID(#201,10.,$,$,$);",
            "#203=IFCSHAPEREPRESENTATION(#3,'Body','AdvancedSweptSolid',(#202));",
            "#204=IFCPRODUCTDEFINITIONSHAPE($,$,(#203));",
            "#205=IFCREINFORCINGBAR('0RebarAAAAAAAAAAAAAAAA0',$,'Bar',$,$,#9,#204,$,$,$,$,$,$,$);",
            "ENDSEC;",
            "END-ISO",
          ].join("\n"),
        );
        let failed: ReturnType<typeof readFailed> = [];
        await convert(
          {
            resolve: async (context) => {
              failed = readFailed(context);
              return new Map();
            },
          },
          { bytes: data },
        );
        expect(failed).toEqual([
          { ...empty, guids: ["0RebarAAAAAAAAAAAAAAAA0"] },
        ]);
      }, 60_000);

      test("is passed for a space boundary", async () => {
        let failed: ReturnType<typeof readFailed> = [];
        await convert(
          {
            resolve: async (context) => {
              failed = readFailed(context);
              return new Map();
            },
          },
          { bytes: withSpaceBoundary("(#201,#202)"), spaceBoundaries: true },
        );
        expect(failed).toEqual([{ ...empty, guids: [boundaryGuid] }]);
      }, 60_000);
    });

    test("is of type unsupported for a space boundary on a surface that can't be read", async () => {
      const text = new TextDecoder()
        .decode(withSpaceBoundary("(#201,#202,#203,#204)"))
        .replace(/#208=.*/, "#208=IFCCURVEBOUNDEDPLANE(#207,#205,());");
      let failed: ReturnType<typeof readFailed> = [];
      await convert(
        {
          resolve: async (context) => {
            failed = readFailed(context);
            return new Map();
          },
        },
        { bytes: new TextEncoder().encode(text), spaceBoundaries: true },
      );
      expect(failed).toEqual([
        {
          isParseError: true,
          type: "unsupported",
          cause: undefined,
          guids: [boundaryGuid],
        },
      ]);
    }, 60_000);

    test("is of type invalid for a space boundary that throws, and can be replaced", async () => {
      const data = withSpaceBoundary("(#201,#202,#203,#204)");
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
      expect(failed).toEqual([{ ...invalid, guids: [boundaryGuid] }]);
      const model = new SingleThreadedFragmentsModel("boundary", replaced);
      const ids = model.getLocalIdsByGuids([GUID_A, boundaryGuid]) as number[];
      const [[plate], [boundary]] = model.getItemsGeometry(ids);
      expect(boundary.representationId).toBe(plate.representationId);
    }, 60_000);
  });
});
