import * as THREE from "three";
import type { RawTransformData } from "../../../../Utils/edit";
import { GeomsFbUtils } from "../../../../Utils/shells";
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

/** Reused, as there can be close to a million transforms to read. */
const tempTransform: RawTransformData = {
  position: [0, 0, 0],
  xDirection: [1, 0, 0],
  yDirection: [0, 1, 0],
};

function setLocalMatrix(target: THREE.Matrix4, { data }: IfcLocalTransform) {
  const { position, xDirection, yDirection } = tempTransform;
  for (let i = 0; i < 3; i++) {
    position[i] = data[i];
    xDirection[i] = data[i + 3];
    yDirection[i] = data[i + 6];
  }
  return GeomsFbUtils.matrixFromTransform(tempTransform, target);
}

/**
 * Decides which geometries a conversion stores: all the ones it reads or, with
 * a resolver from the caller, the ones that one resolves to.
 */
export class RepresentationResolver implements IRepresentationResolver {
  /** The position of each id in the representations. Only filled for a custom resolver. */
  private _repIdToIndex = new Map<number, number>();

  private _representations: ImportedRepresentation[] = [];

  private _custom?: IRepresentationResolver;

  /** @param custom The resolver of the caller, if any. */
  constructor(custom?: IRepresentationResolver) {
    this._custom = custom;
  }

  /**
   * Adds a representation of the file.
   * @remarks The custom resolver only gets it in {@link resolve}. The reader
   * calls this, and would take an error of the custom resolver for broken
   * geometry and carry on.
   */
  add(representation: ImportedRepresentation) {
    this._representations.push(representation);
    if (!this._custom) return;
    this._repIdToIndex.set(representation.id, this._representations.length - 1);
  }

  /**
   * Hands the representations to the custom resolver, and asks it what to store
   * for each.
   * @returns an empty map without one, as they are all stored as they are.
   */
  resolve(context: ResolveContext): Map<number, ResolvedRepresentation> {
    if (!this._custom) return new Map();
    for (const representation of this._representations) {
      this._custom.add(representation);
    }
    return this._custom.resolve(context);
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
    if (!this._custom) return this._representations;

    const instances = this.createContext(items, localTransforms);
    let resolved: Map<number, ResolvedRepresentation>;
    try {
      resolved = this.resolve(instances.context);
    } finally {
      instances.close();
    }
    const representations = this._representations;
    // Lets go of the geometry that gets replaced
    this._representations = [];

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
          const { position, xDirection, yDirection } =
            GeomsFbUtils.transformFromMatrix(
              local.multiply(replacement.matrix),
              tempTransform,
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
        const item = items[itemIndices[i]];
        const { element } = item;
        const { localTransformID } = element.geometries[slots[i]];
        yield {
          elementId: element.id,
          guid: element.guid,
          type: element.type,
          getTransform(target) {
            assertOpen();
            GeomsFbUtils.matrixFromTransform(item, target);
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
