import * as THREE from "three";
import type {
  ResolveContext,
  ImportedRepresentation,
  IRepresentationResolver,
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

/** Builds a matrix the way a stored transform is read: Z is X cross Y. */
function setMatrix(
  target: THREE.Matrix4,
  position: number[],
  directions: number[],
) {
  const [px, py, pz] = position;
  const [xx, xy, xz, yx, yy, yz] = directions;
  // prettier-ignore
  return target.set(
    xx, yx, xy * yz - xz * yy, px,
    xy, yy, xz * yx - xx * yz, py,
    xz, yz, xx * yy - xy * yx, pz,
    0, 0, 0, 1,
  );
}

function setLocalMatrix(target: THREE.Matrix4, { data }: IfcLocalTransform) {
  return setMatrix(target, data.slice(0, 3), data.slice(3));
}

/**
 * Decides which geometries a conversion stores: all the ones it reads or, with
 * a resolver from the caller, the ones that one resolves to.
 */
export class RepresentationResolver implements IRepresentationResolver {
  /** The position of each id in the representations. Only filled for a custom resolver. */
  private _repIdToIndex = new Map<number, number>();

  private _representations: StoredGeometry[] = [];

  private _addErrors: unknown[] = [];

  private _custom?: IRepresentationResolver;

  /** @param custom The resolver of the caller, if any. */
  constructor(custom?: IRepresentationResolver) {
    this._custom = custom;
  }

  /**
   * Adds a representation of the file, and hands it to the custom resolver, if any.
   * @remarks The reader takes errors thrown here for broken geometry and
   * carries on, so they are kept for {@link resolve} to throw.
   */
  add(representation: ImportedRepresentation) {
    this._representations.push(representation);
    if (!this._custom) return;
    this._repIdToIndex.set(representation.id, this._representations.length - 1);
    try {
      this._custom.add(representation);
    } catch (error) {
      this._addErrors.push(error);
    }
  }

  /**
   * Asks the custom resolver what to store for each representation.
   * @returns an empty map without one, as they are all stored as they are.
   */
  resolve(context: ResolveContext): Map<number, ResolvedRepresentation> {
    if (this._addErrors.length > 0) {
      throw new AggregateError(
        this._addErrors,
        `Fragments: The representation resolver failed for ${this._addErrors.length} of ${this._repIdToIndex.size} representations`,
      );
    }
    return this._custom?.resolve(context) ?? new Map();
  }

  /**
   * With a custom resolver, updates the geometry ids and local transforms of
   * `items` to what it resolves to, and adds the local transforms they need to
   * `localTransforms`. Without one, they don't change.
   * @returns the geometries to store.
   */
  buildGeometries(
    items: PlacedElement[],
    localTransforms: IfcLocalTransform[],
  ): StoredGeometry[] {
    const representations = this._representations;
    // Lets go of the geometry that gets replaced
    this._representations = [];
    if (!this._custom) return representations;

    const instances = this.createContext(items, localTransforms);
    let resolved: Map<number, ResolvedRepresentation>;
    try {
      resolved = this.resolve(instances.context);
    } finally {
      instances.close();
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

    for (const [importedId, index] of this._repIdToIndex) {
      const { geometry, transform }: ResolvedRepresentation =
        resolved.get(importedId) ?? representations[index];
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
          const e = local.multiply(replacement.matrix).elements;
          localTransforms.push({
            id: newId,
            data: [e[12], e[13], e[14], e[0], e[1], e[2], e[4], e[5], e[6]],
          });
          replacement.localTransforms.set(previousId, newId);
        }
        instance.localTransformID = newId;
      }
    }

    return geometries;
  }

  private createContext(
    items: PlacedElement[],
    localTransforms: IfcLocalTransform[],
  ) {
    let open = true;
    const assertOpen = () => {
      if (!open) {
        throw new Error(
          "Fragments: The instances of a representation can only be read during resolve()",
        );
      }
    };

    /** Built on first use, as not every resolver needs it. */
    let index: InstanceIndex | null = null;
    const local = new THREE.Matrix4();

    function* iterate(
      { starts, itemIndices, slots }: InstanceIndex,
      order: number,
    ): Generator<RepresentationInstance> {
      for (let i = starts[order]; i < starts[order + 1]; i++) {
        assertOpen();
        const { element, position, xDirection, yDirection } =
          items[itemIndices[i]];
        const { localTransformID } = element.geometries[slots[i]];
        yield {
          elementId: element.id,
          guid: element.guid,
          type: element.type,
          getTransform(target) {
            assertOpen();
            setMatrix(target, position, [...xDirection, ...yDirection]);
            setLocalMatrix(local, localTransforms[localTransformID ?? 0]);
            return target.multiply(local);
          },
        };
      }
    }

    const context: ResolveContext = {
      instancesOf: (representationId) => {
        assertOpen();
        const order = this._repIdToIndex.get(representationId);
        if (order === undefined) {
          throw new Error(
            `Fragments: Unknown representation ${representationId}`,
          );
        }
        index ??= this.indexInstances(items);
        return iterate(index, order);
      },
    };

    return {
      context,
      close: () => {
        open = false;
        index = null;
      },
    };
  }

  private indexInstances(items: PlacedElement[]): InstanceIndex {
    const starts = new Uint32Array(this._repIdToIndex.size + 1);
    for (const { element } of items) {
      for (const { id } of element.geometries) {
        starts[this._repIdToIndex.get(id)! + 1]++;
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
        const at = next[this._repIdToIndex.get(geometries[slot].id)!]++;
        itemIndices[at] = i;
        slots[at] = slot;
      }
    }
    return { starts, itemIndices, slots };
  }
}
