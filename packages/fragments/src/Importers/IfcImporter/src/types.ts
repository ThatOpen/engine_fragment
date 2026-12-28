import type * as THREE from "three";
import type { ModelLoadCallback } from "web-ifc";
import type { GeometryData } from "./geometry/ifc-file-reader";

export type {
  CircleExtrusionData,
  GeometryData,
} from "./geometry/ifc-file-reader";

export interface ProgressData {
  process: "geometries" | "attributes" | "relations" | "conversion";
  state: "start" | "inProgress" | "finish";
  class?: string;
  entitiesProcessed?: number;
}

/** A unique representation of the file, as given to {@link IRepresentationResolver.add}. */
export interface ImportedRepresentation {
  /** Unique within one conversion only. */
  id: number;
  geometry: GeometryData;
  /**
   * Area (m²) and volume (m³) of the mesh. Unlike the bounding box, they don't
   * change when the geometry is rotated. Only set for shells read from element
   * meshes, so not for swept disks (rebars) or space boundaries.
   */
  metrics?: { area: number; volume: number };
}

/** One placement of a representation in the model, by an element. */
export interface RepresentationInstance {
  elementId: number;
  guid: string;
  /** The web-ifc type code of the element. */
  type: number;
  /**
   * Writes the transform of this instance in the model into `target`. It is
   * relative to the origin of the model, so it doesn't include the model's
   * coordinates.
   * @returns `target`
   */
  getTransform(target: THREE.Matrix4): THREE.Matrix4;
}

/** What {@link IRepresentationResolver.resolve} can read. Only valid during that call. */
export interface ResolveContext {
  /**
   * Every instance of a representation in the output model. An element that has
   * several is returned several times.
   * @param representationId The {@link ImportedRepresentation.id}.
   */
  instancesOf(representationId: number): Iterable<RepresentationInstance>;
}

/** The geometry stored in place of an {@link ImportedRepresentation}. */
export interface ResolvedRepresentation {
  /**
   * Stored once for all the representations that resolve to this same object.
   * Its `bbox` must match its contents.
   */
  geometry: GeometryData;
  /**
   * Applied to {@link geometry} to match the representation it replaces,
   * rotation first. Leave it out if it already does.
   * @example
   * The representation sits 10 cm further along X than `geometry`:
   * ```typescript
   * { geometry, transform: { position: new THREE.Vector3(0.1, 0, 0) } }
   * ```
   */
  transform?: { position?: THREE.Vector3; rotation?: THREE.Quaternion };
}

/**
 * Lets the caller decide which representations are the same design, so they
 * are stored once.
 * @remarks Use a new object for each conversion, unless it resets its own state.
 */
export interface IRepresentationResolver {
  /**
   * Called once for each representation left after exact duplicates are
   * removed. Don't modify the geometry, as it is stored if {@link resolve}
   * leaves the representation out.
   * @remarks If it throws, the remaining representations are still given to it.
   * The conversion then fails with an `AggregateError` of everything it threw,
   * without calling {@link resolve}.
   */
  add(representation: ImportedRepresentation): void;
  /**
   * Called once, after the last {@link add}.
   * @returns what to store for each representation, by
   * {@link ImportedRepresentation.id}. Those left out are stored as they are.
   */
  resolve(context: ResolveContext): Map<number, ResolvedRepresentation>;
}

export interface ProcessData {
  id?: string;
  bytes?: Uint8Array;
  /**
   * @see {@link readCallback}
   * @default false
   */
  readFromCallback?: boolean;
  /**
   * Read ifc file incrementally, instead of passing {@link bytes}.
   *
   * @example node.js
   * ```typescript
   * import { open } from "node:fs/promises";
   *
   * const handle = await open(filePath, "r");
   * const chunkSize = 64 * 1024; // 64KB
   * const buffer = new Uint8Array(chunkSize);
   * const readCallback: ((offset: number) => {
   *   const bytesRead = readSync(handle.fd, buffer, 0, chunkSize, offset);
   *   return buffer.slice(0, bytesRead);
   * })
   * const output = await importer.process({ readFromCallback: true, readCallback });
   * await handle.close();
   * ```
   */
  readCallback?: ModelLoadCallback;
  raw?: boolean;
  /**
   * Merges representations the caller considers the same design.
   */
  representationResolver?: IRepresentationResolver;
  progressCallback?: (progress: number, data: ProgressData) => void;
}
