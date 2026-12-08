import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { FragmentsModels } from "../../index";
import { FragmentsModel } from "./fragments-model";

// A model disposed twice (an editor reset after the delta model was disposed by hand, two owners tearing down the
// same model) released everything again and threw in GridsManager.dispose ("reading 'dispose'" of the material it
// had already cleared). The second call now waits for the first.

const realWindow = (globalThis as any).window;
beforeAll(() => {
  (globalThis as any).window = { innerWidth: 1920, innerHeight: 1080, screen: { width: 1920, height: 1080 }, devicePixelRatio: 1 };
});
afterAll(() => {
  (globalThis as any).window = realWindow;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const load = async () => {
  const deletes: string[] = [];
  const threads = {
    activeThreadCount: 1,
    fetch: async (request: any) => {
      if (request.class !== undefined && String(request.modelId) && request.view === undefined) deletes.push(String(request.class));
    },
    invoke: async () => {},
    delete: async (id: string) => {
      deletes.push(`threads.delete ${id}`);
    },
  };
  vi.spyOn(FragmentsModel.prototype, "_setup").mockImplementation(async function (this: any) {
    this.threads = threads;
  });
  const fragments = new FragmentsModels("worker.mjs");
  fragments.settings.autoCoordinate = false;
  const model = await fragments.load(new ArrayBuffer(8), { modelId: "twice", raw: true } as any);
  return { model, deletes };
};

describe("FragmentsModel.dispose twice", () => {
  test("a second dispose neither throws nor releases anything again", async () => {
    const { model, deletes } = await load();
    await model.dispose();
    const afterFirst = deletes.length;
    await expect(model.dispose()).resolves.toBeUndefined();
    expect(deletes.length).toBe(afterFirst);
  });

  test("two disposes at once share the same teardown", async () => {
    const { model, deletes } = await load();
    const first = model.dispose();
    const second = model.dispose();
    await expect(Promise.all([first, second])).resolves.toBeDefined();
    expect(deletes.filter((d) => d.startsWith("threads.delete")).length).toBe(1);
  });
});
