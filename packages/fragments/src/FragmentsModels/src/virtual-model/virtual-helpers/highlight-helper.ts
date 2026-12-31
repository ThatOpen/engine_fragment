import * as THREE from "three";
import { MaterialDefinition } from "../../model/model-types";
import { VirtualFragmentsModel } from "../virtual-fragments-model";

export class HighlightHelper {
  private readonly _highlightProps = [
    "color",
    "opacity",
    "transparent",
    "renderedFaces",
    "depthTest",
    "depthWrite",
    "polygonOffsetFactor",
    "polygonOffsetUnits",
  ];

  resetHighlight(model: VirtualFragmentsModel, items?: number[]): void {
    // No-args reset means "clear every item's highlight". Route directly
    // to itemConfig.clearHighlight() so we cover items that were added
    // after construction (e.g. via the EditAPI). Going through
    // getItemIdsFromLocalIds(undefined) would emit meshes_items values
    // instead of itemIds, which silently misses entries whose
    // localIdIndex doesn't coincide with their itemId — which happens on
    // any model where the sample order isn't the same as the item order.
    // Highlight ids index a material list that only ever grew, so a long
    // session could exhaust the 16-bit id space (#299). Once nothing is
    // highlighted no item references a highlight id, and all of them can
    // be handed back. A full reset needs no check; a partial one scans the
    // items (early exit on the first highlight), about 4 to 6 ns per item
    // when nothing is left highlighted. The scan is kept off the per-sample
    // paths on purpose: counting highlights in setHighlight instead measured
    // +1.3 to 4.5 ns on every call, and the tile pass calls it per sample.
    let nothingHighlighted = true;
    if (!items) {
      model.itemConfig.clearHighlight();
    } else {
      const itemIds = model.properties.getItemIdsFromLocalIds(items);
      this.resetHighlightForItems(itemIds, model);
      nothingHighlighted = !model.itemConfig.hasAnyHighlight();
    }
    if (nothingHighlighted) {
      model.materials.reclaimHighlights();
      // The same ids will be handed out again for other definitions: the tiles must not take a number they cached as unchanged (#344).
      model.tiles.forgetHighlights();
    }
    model.tiles.restart();
  }

  getHighlight(model: VirtualFragmentsModel, localIds?: number[]) {
    const found: MaterialDefinition[] = [];
    const itemIds = model.properties.getItemIdsFromLocalIds(localIds);
    const fetchEvent = this.getFetchEvent(model, found);
    model.traverse(itemIds, fetchEvent);
    return found;
  }

  getHighlightItems(model: VirtualFragmentsModel) {
    const found: number[] = [];
    const count = model.itemConfig.size;
    for (let itemId = 0; itemId < count; itemId++) {
      const hasHighlight = model.itemConfig.getHighlight(itemId);
      if (!hasHighlight) continue;
      const [localId] = model.properties.getLocalIdsFromItemIds([itemId]);
      found.push(localId);
    }
    return found;
  }

  highlight(
    model: VirtualFragmentsModel,
    items: number[] | undefined,
    material: MaterialDefinition,
  ) {
    const itemIds = model.properties.getItemIdsFromLocalIds(items);
    const materials: MaterialDefinition[] = [];
    const highlightEvent = this.getCheckEvent(model, material, materials);
    model.traverse(itemIds, highlightEvent);
    const ids = model.materials.transfer(materials);
    const createEvent = this.getCreateEvent(model, ids);
    model.traverse(itemIds, createEvent);
    model.tiles.updateVirtualMeshes(itemIds);
  }

  private hasEffectiveProperties(material: Partial<MaterialDefinition>) {
    const { preserveOriginalMaterial, ...rest } = material;
    return Object.keys(rest).length > 0;
  }

  private updateHighlightDefinition(
    model: VirtualFragmentsModel,
    items: number[] | undefined,
    updateFn: (current: MaterialDefinition) => Partial<MaterialDefinition>,
  ) {
    const itemIds = model.properties.getItemIdsFromLocalIds(items);
    const itemsToUpdate: number[] = [];
    const itemsToClear: number[] = [];
    const materials: MaterialDefinition[] = [];

    for (const itemId of itemIds) {
      const highlightId = model.itemConfig.getHighlight(itemId);
      if (highlightId) {
        const currentHighlight = model.materials.fetch(highlightId);
        const updated = updateFn(currentHighlight);
        if (this.hasEffectiveProperties(updated)) {
          const newMaterial = {
            ...updated,
            preserveOriginalMaterial: true,
          } as MaterialDefinition;
          materials.push(newMaterial);
          itemsToUpdate.push(itemId);
        } else {
          itemsToClear.push(itemId);
        }
      }
    }

    if (itemsToClear.length > 0) {
      for (const itemId of itemsToClear) {
        model.itemConfig.setHighlight(itemId, 0);
      }
    }

    if (itemsToUpdate.length > 0) {
      const ids = model.materials.transfer(materials);
      const createEvent = this.getCreateEvent(model, ids);
      model.traverse(itemsToUpdate, createEvent);
    }

    model.tiles.updateVirtualMeshes(itemIds);
  }

  setColor(
    model: VirtualFragmentsModel,
    items: number[] | undefined,
    color: MaterialDefinition["color"],
  ) {
    let normalizedColor = color;
    if (color && !color.isColor && typeof color.r === "number") {
      normalizedColor = new THREE.Color().setRGB(
        color.r,
        color.g,
        color.b,
        THREE.SRGBColorSpace
      );
    }
    const material = {
      color: normalizedColor,
      preserveOriginalMaterial: true,
      _explicitProps: ['color'],
    } as MaterialDefinition;
    this.highlight(model, items, material);
  }

  resetColor(model: VirtualFragmentsModel, items?: number[]) {
    this.updateHighlightDefinition(model, items, (current) => {
      const { color: _, ...rest } = current;
      return rest;
    });
  }

  setOpacity(
    model: VirtualFragmentsModel,
    items: number[] | undefined,
    opacity: number,
  ) {
    const material = {
      opacity,
      transparent: opacity < 1,
      preserveOriginalMaterial: true,
      _explicitProps: ['opacity', 'transparent'],
    } as MaterialDefinition;
    this.highlight(model, items, material);
  }

  resetOpacity(model: VirtualFragmentsModel, items?: number[]) {
    this.updateHighlightDefinition(model, items, (current) => {
      const { opacity: _o, transparent: _t, ...rest } = current;
      return rest;
    });
  }

  private getFetchEvent(
    model: VirtualFragmentsModel,
    found: MaterialDefinition[],
  ) {
    return (itemId: number) => {
      const id = model.itemConfig.getHighlight(itemId);
      if (id) {
        const result = model.materials.fetch(id);
        found.push(result);
        return;
      }
      found.push(undefined as any);
    };
  }

  private setHighlightProperty(
    newHigh: MaterialDefinition,
    pastHigh: MaterialDefinition,
    key: keyof MaterialDefinition,
  ) {
    if (newHigh[key] === undefined && pastHigh[key] !== undefined) {
      (newHigh[key] as any) = pastHigh[key];
    }
  }

  private getNewHighFromPast(
    model: VirtualFragmentsModel,
    past: number,
    highlightMaterial: MaterialDefinition,
  ) {
    const pastHigh = model.materials.fetch(past);
    const newHigh = { ...highlightMaterial } as MaterialDefinition;

    const pastExplicit: string[] = (pastHigh as any)._explicitProps || [];
    const newExplicit: string[] = (highlightMaterial as any)._explicitProps || [];

    if (pastExplicit.length > 0 || newExplicit.length > 0) {
      for (const prop of pastExplicit) {
        const key = prop as keyof MaterialDefinition;
        if (!newExplicit.includes(prop) && pastHigh[key] !== undefined) {
          (newHigh as any)[prop] = pastHigh[key];
        }
      }
      (newHigh as any)._explicitProps = [...new Set([...pastExplicit, ...newExplicit])];
    } else {
      for (const prop of this._highlightProps) {
        this.setHighlightProperty(newHigh, pastHigh, prop as keyof MaterialDefinition);
      }
    }

    return newHigh;
  }

  private getCheckEvent(
    model: VirtualFragmentsModel,
    highlightMaterial: MaterialDefinition,
    materials: MaterialDefinition[],
  ) {
    return (itemId: number) => {
      const past = model.itemConfig.getHighlight(itemId);
      if (past !== undefined) {
        const newHigh = this.getNewHighFromPast(model, past, highlightMaterial);
        materials.push(newHigh);
        return;
      }
      materials.push(highlightMaterial);
    };
  }

  private getCreateEvent(model: VirtualFragmentsModel, ids: number[]) {
    return (itemId: number, position: number) => {
      model.itemConfig.setHighlight(itemId, ids[position]);
    };
  }

  private resetHighlightForItems(
    itemIds: number[],
    model: VirtualFragmentsModel,
  ) {
    if (!itemIds) {
      model.itemConfig.clearHighlight();
      return;
    }
    for (const itemId of itemIds) {
      model.itemConfig.setHighlight(itemId, 0);
    }
  }
}
