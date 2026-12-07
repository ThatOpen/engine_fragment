import { afterEach, describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Pako from "pako";
import { VirtualFragmentsModel } from "../virtual-fragments-model";
import { VirtualTilesController } from "./virtual-tiles-controller";

// #303: tiles of the items an app draws from (an outline of the selection) were evicted when the cache went over
// budget. `retainItems` keeps them, up to (1 + RETAIN_SHARE) × the budget; nothing changes without it.
const frag = (name: string) =>
  fileURLToPath(new URL(`../../../../../../../resources/frags/${name}`, import.meta.url));

const loaded = async () => {
  const connection: any = { fetch: async () => {}, fetchMeshCompute: () => {} };
  const inflated = Pako.inflate(readFileSync(frag("small_test.frag")));
  const data = inflated.buffer.slice(inflated.byteOffset, inflated.byteOffset + inflated.byteLength);
  const model = new VirtualFragmentsModel("m", data, connection, {
    multithreading: { meshConnectionThreshold: 0, meshConnectionRate: 0 },
  } as any);
  await model.setupData();
  return model;
};

const consumed = (value: number) => {
  (VirtualTilesController as any)._graphicMemoryConsumed = value;
};

afterEach(() => consumed(0));

describe("retained items' tiles", () => {
  test("stay over budget only while within the retain share", async () => {
    const model = await loaded();
    const tiles = (model as any).tiles;
    tiles._virtualView = { graphicThreshold: 100 };
    const [, tile] = [...tiles._tiles][0];
    const [sample] = [...tile.sampleLocation.keys()];
    const itemId = tiles.itemId(sample);

    consumed(110);
    expect(tiles.getShouldDeleteTile(tile)).toBe(true); // over budget, nothing retained: evicted as before
    tiles.setRetainedItems([itemId]);
    expect(tiles.getShouldDeleteTile(tile)).toBe(false); // retained, 10 % over: kept
    consumed(130);
    expect(tiles.getShouldDeleteTile(tile)).toBe(true); // retained, but 30 % over: evicted
    tiles.setRetainedItems(null);
    consumed(110);
    expect(tiles.getShouldDeleteTile(tile)).toBe(true);
  });
});
