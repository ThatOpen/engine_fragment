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

/** A unique representation of the file, left after exact duplicates are removed. */
export interface BaseRepresentation {
  /** Unique within one conversion only. */
  id: number;
  /**
   * Area (m²) and volume (m³) of the mesh. Unlike the bounding box, they don't
   * change when the geometry is rotated. Only set for shells read from element
   * meshes, so not for swept disks (rebars) or space boundaries.
   */
  metrics?: { area: number; volume: number };
}

/** A representation whose geometry could be read. */
export interface LoadedRepresentation extends BaseRepresentation {
  /** Don't modify it, as it is stored if the representation is left out of the result. */
  geometry: GeometryData;
}

/** A representation whose geometry could not be read. */
export interface LoadFailure extends BaseRepresentation {
  /** What was thrown. */
  error: unknown;
}

/** A {@link LoadedRepresentation} with its instances, known once all the geometry has been read. */
export interface ImportedRepresentation extends LoadedRepresentation {
  /**
   * Every instance in the output model. An element that has several is
   * returned several times. Can only be read until
   * {@link IRepresentationResolver.resolve} is done.
   */
  instances: Iterable<RepresentationInstance>;
}

/** A {@link LoadFailure} with its instances, known once all the geometry has been read. */
export interface FailedRepresentation extends LoadFailure {
  /** The same as {@link ImportedRepresentation.instances}. */
  instances: Iterable<RepresentationInstance>;
}

/** What {@link IRepresentationResolver.resolve} decides on. */
export interface ResolveContext {
  /** The representations of the output model. */
  representations: readonly ImportedRepresentation[];
  /**
   * The representations that need a geometry from the resolver. Those it leaves
   * out are missing from the output model. They are logged only when there is
   * no resolver.
   */
  failed: readonly FailedRepresentation[];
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
 */
export interface IRepresentationResolver {
  /**
   * Called once for each output model, when its geometry has been read.
   * Anything it throws fails the conversion.
   * @returns what to store for each representation, by
   * {@link ImportedRepresentation.id}. Those left out are stored as they are,
   * or not at all if they {@link ResolveContext.failed}.
   */
  resolve(
    context: ResolveContext,
  ): Promise<Map<number, ResolvedRepresentation>>;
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
