import * as THREE from "three";
import { GeomsFbUtils } from "../../../../Utils/shells";
import type {
  ResolveContext,
  IRepresentationResolver,
  LoadedRepresentation,
  LoadFailure,
  RepresentationInstance,
  ResolvedRepresentation,
} from "../types";
import type {
  GeometryData,
  IfcElement,
  IfcLocalTransform,
} from "./ifc-file-reader";

/** A geometry to store, with the id the elements refer to it by. */
export interface StoredGeometry {
  id: number;
  geometry: GeometryData;
}

interface PlacedElement {
  element: IfcElement;
  position: number[];
  xDirection: number[];
  yDirection: number[];
}

/**
 * The instances grouped by representation, in flat arrays, as models can have close
 * to a million. Those of the n-th representation go from `starts[n]` to
 * `starts[n + 1]`.
 */
interface InstanceIndex {
  starts: Uint32Array;
  /** The position of the element in the items. */
  itemIndices: Uint32Array;
  /** The position of the instance in the element's geometries. */
  slots: Uint32Array;
}

/** What the instances are read from. */
interface ContextSource {
  representations: LoadedRepresentation[];
  failed: LoadFailure[];
  items: PlacedElement[];
  localTransforms: IfcLocalTransform[];
}

function setLocalMatrix(target: THREE.Matrix4, { data }: IfcLocalTransform) {
  return GeomsFbUtils.matrixFromTransform(
    {
      position: data.slice(0, 3),
      xDirection: data.slice(3, 6),
      yDirection: data.slice(6, 9),
    },
    target,
  );
}

function indexInstances({
  representations,
  failed,
  items,
}: ContextSource): InstanceIndex {
  const orders = new Map(
    [...representations, ...failed].map(({ id }, i) => [id, i]),
  );
  const starts = new Uint32Array(orders.size + 1);
  for (const { element } of items) {
    for (const { id } of element.geometries) {
      starts[orders.get(id)! + 1]++;
    }
  }
  for (let i = 1; i < starts.length; i++) starts[i] += starts[i - 1];

  const count = starts[starts.length - 1];
  const itemIndices = new Uint32Array(count);
  const slots = new Uint32Array(count);
  const next = starts.slice();
  for (let i = 0; i < items.length; i++) {
    const { geometries } = items[i].element;
    for (let slot = 0; slot < geometries.length; slot++) {
      const at = next[orders.get(geometries[slot].id)!]++;
      itemIndices[at] = i;
      slots[at] = slot;
    }
  }
  return { starts, itemIndices, slots };
}

/** Removes the instances of some representations, and the items left without any. */
function removeInstances(items: PlacedElement[], ids: Set<number>) {
  let count = 0;
  for (const item of items) {
    const { element } = item;
    element.geometries = element.geometries.filter(({ id }) => !ids.has(id));
    if (element.geometries.length > 0) items[count++] = item;
  }
  items.length = count;
}

/**
 * Decides which geometries a conversion stores: all the ones it reads or, with
 * a resolver from the caller, the ones that one resolves to.
 */
export class RepresentationResolver {
  private _representations: LoadedRepresentation[] = [];

  private _failed: LoadFailure[] = [];

  private _custom?: IRepresentationResolver;

  /** @param custom The resolver of the caller, if any. */
  constructor(custom?: IRepresentationResolver) {
    this._custom = custom;
  }

  /** Adds a representation of the file. */
  add(representation: LoadedRepresentation) {
    this._representations.push(representation);
  }

  /**
   * Adds a representation whose geometry could not be read, for the custom
   * resolver to replace.
   */
  addFailed(representation: LoadFailure) {
    this._failed.push(representation);
  }

  /**
   * With a custom resolver, updates the geometry ids and local transforms of
   * `items` to what it resolves to, and adds the local transforms they need to
   * `localTransforms`. Removes the instances of failed representations that it
   * leaves out. Without one, they don't change.
   * @returns the geometries to store.
   */
  async buildGeometries(
    items: PlacedElement[],
    localTransforms: IfcLocalTransform[],
  ): Promise<StoredGeometry[]> {
    const representations = this._representations;
    const failed = this._failed;
    this._representations = [];
    this._failed = [];
    if (!this._custom) return representations;

    const { context, close } = this.createContext({
      representations,
      failed,
      items,
      localTransforms,
    });
    let resolved: Map<number, ResolvedRepresentation>;
    try {
      resolved = await this._custom.resolve(context);
    } finally {
      close();
    }

    const geometries: StoredGeometry[] = [];
    /**
     * The id each geometry is stored under: that of the first representation
     * that resolves to it.
     */
    const outputIds = new Map<GeometryData, number>();
    /** What the instances of each imported representation change to. */
    const replacements = new Map<
      number,
      {
        outputId: number;
        matrix: THREE.Matrix4 | null;
        /** The local transform to use in place of each existing one. */
        localTransforms: Map<number, number>;
      }
    >();

    const missing = new Set<number>();
    for (const representation of [...representations, ...failed]) {
      const importedId = representation.id;
      const entry: ResolvedRepresentation | undefined =
        resolved.get(importedId) ??
        ("geometry" in representation ? representation : undefined);
      if (!entry) {
        missing.add(importedId);
        continue;
      }
      const { geometry, transform } = entry;
      let outputId = outputIds.get(geometry);
      if (outputId === undefined) {
        outputId = importedId;
        outputIds.set(geometry, outputId);
        geometries.push({ id: outputId, geometry });
      }
      const matrix = transform
        ? new THREE.Matrix4().compose(
            transform.position ?? new THREE.Vector3(),
            (transform.rotation ?? new THREE.Quaternion()).clone().normalize(),
            new THREE.Vector3(1, 1, 1),
          )
        : null;
      replacements.set(importedId, {
        outputId,
        matrix,
        localTransforms: new Map(),
      });
    }

    if (missing.size > 0) removeInstances(items, missing);

    const local = new THREE.Matrix4();
    for (const { element } of items) {
      for (const instance of element.geometries) {
        const replacement = replacements.get(instance.id)!;
        instance.id = replacement.outputId;
        if (!replacement.matrix) continue;

        const previousId = instance.localTransformID ?? 0;
        let newId = replacement.localTransforms.get(previousId);
        if (newId === undefined) {
          newId = localTransforms.length;
          setLocalMatrix(local, localTransforms[previousId]);
          const { position, xDirection, yDirection } =
            GeomsFbUtils.transformFromMatrix(
              local.multiply(replacement.matrix),
            );
          localTransforms.push({
            id: newId,
            data: [...position, ...xDirection, ...yDirection],
          });
          replacement.localTransforms.set(previousId, newId);
        }
        instance.localTransformID = newId;
      }
    }

    return geometries;
  }

  private createContext(data: ContextSource) {
    /**
     * Let go of on closing, so a representation that the custom resolver keeps
     * doesn't keep every element.
     */
    let source: ContextSource | null = data;
    /**
     * Read here because the closures below share one scope: if any of them used
     * `data`, all of them would keep it after closing.
     */
    const failedStart = data.representations.length;
    const read = () => {
      if (!source) {
        throw new Error(
          "Fragments: The instances of a representation can only be read during resolve()",
        );
      }
      return source;
    };

    /** Built on first use, as not every resolver needs it. */
    let index: InstanceIndex | null = null;
    const local = new THREE.Matrix4();

    function* iterate(order: number): Generator<RepresentationInstance> {
      index ??= indexInstances(read());
      const { starts, itemIndices, slots } = index;
      for (let i = starts[order]; i < starts[order + 1]; i++) {
        const item = read().items[itemIndices[i]];
        const { element } = item;
        const { localTransformID } = element.geometries[slots[i]];
        yield {
          elementId: element.id,
          guid: element.guid,
          type: element.type,
          getTransform(target) {
            const { localTransforms } = read();
            GeomsFbUtils.matrixFromTransform(item, target);
            setLocalMatrix(local, localTransforms[localTransformID ?? 0]);
            return target.multiply(local);
          },
        };
      }
    }

    const instancesAt = (order: number) => ({
      [Symbol.iterator]: () => iterate(order),
    });

    const context: ResolveContext = {
      representations: data.representations.map((representation, i) => ({
        ...representation,
        instances: instancesAt(i),
      })),
      failed: data.failed.map((representation, i) => ({
        ...representation,
        instances: instancesAt(failedStart + i),
      })),
    };

    return {
      context,
      close: () => {
        source = null;
        index = null;
      },
    };
  }
}
