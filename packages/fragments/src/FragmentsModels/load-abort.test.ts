import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FragmentsModels } from ".";
import {
  FragmentsModel,
  LoadAbortedError,
  MultiThreadingRequestClass,
  TileRequestClass,
} from "./src/model";

// Main-thread contract of `load({ signal })` and `abort()` (issue #173), of
// disposing a model, and of loading a model ID that is already taken.
// The worker is replaced by a stubbed `_setup`: it settles when the test says
// so, and rejects the way a real worker-side abort reaches the main thread —
// as the serialized error string, not as a LoadAbortedError instance.

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const buffer = () => new Uint8Array([1, 2, 3, 4]);

let fragments: FragmentsModels;
let setup: Deferred<void>;
let coordinates: Deferred<number[]>;
let sent: any[];

const abortRequests = () =>
  sent.filter((m) => m.class === MultiThreadingRequestClass.ABORT_MODEL);

// Lets the load reach its next await.
const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

// Delivers a message from a worker, the way the connection does.
const receive = (message: any) => (fragments as any).manageRequest(message);

beforeEach(() => {
  fragments = new FragmentsModels("worker.mjs");
  setup = deferred();
  coordinates = deferred();
  sent = [];

  vi.spyOn(FragmentsModel.prototype, "_setup").mockImplementation(
    () => setup.promise,
  );
  vi.spyOn(FragmentsModel.prototype, "getCoordinates").mockImplementation(
    () => coordinates.promise,
  );
  // Unfreezing a loaded model refreshes its view, which reads `window`.
  vi.spyOn(FragmentsModel.prototype, "_refreshView").mockResolvedValue();
  vi.spyOn(FragmentsModel.prototype, "dispose");
  vi.spyOn((fragments as any)._connection, "fetch").mockImplementation(
    async (message: any) => {
      sent.push(message);
      // Like the real worker, an abort only lands while CREATE_MODEL runs.
      if (message.class === MultiThreadingRequestClass.ABORT_MODEL) {
        setup.reject(
          `LoadAbortedError: Fragments: Load of model "${message.uid}" was aborted.`,
        );
      }
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("an already-aborted signal rejects before any work is done", async () => {
  const controller = new AbortController();
  controller.abort();

  await expect(
    fragments.load(buffer(), { modelId: "m", signal: controller.signal }),
  ).rejects.toBeInstanceOf(LoadAbortedError);

  expect(FragmentsModel.prototype._setup).not.toHaveBeenCalled();
  expect(fragments.models.list.size).toBe(0);
  expect(sent).toEqual([]);
});

test("aborting the signal mid-load aborts the worker and rejects with LoadAbortedError", async () => {
  const controller = new AbortController();
  const loaded = vi.fn();
  fragments.onModelLoaded.add(loaded);

  const load = fragments.load(buffer(), {
    modelId: "m",
    signal: controller.signal,
  });
  await flush();
  const model = fragments.models.list.get("m")!;
  controller.abort();
  // A second abort for the same load is not sent again.
  fragments.abort("m");

  await expect(load).rejects.toBeInstanceOf(LoadAbortedError);
  expect(abortRequests()).toEqual([
    expect.objectContaining({ uid: model._uid }),
  ]);
  expect(FragmentsModel.prototype.dispose).toHaveBeenCalledTimes(1);
  expect(fragments.models.list.size).toBe(0);
  expect(loaded).not.toHaveBeenCalled();
});

test("abort(modelId) mid-load also rejects with a LoadAbortedError instance", async () => {
  const load = fragments.load(buffer(), { modelId: "m" });
  await flush();
  fragments.abort("m");

  await expect(load).rejects.toBeInstanceOf(LoadAbortedError);
  expect(abortRequests()).toHaveLength(1);
  expect(fragments.models.list.size).toBe(0);
});

test("abort() for an ID that is not loading sends no request", () => {
  fragments.abort("unknown");
  expect(sent).toEqual([]);
});

test("abort(modelId) after the load resolved does nothing", async () => {
  const load = fragments.load(buffer(), { modelId: "m" });
  setup.resolve();
  coordinates.resolve([0, 0, 0]);
  const model = await load;

  fragments.abort("m");

  expect(sent).toEqual([]);
  expect(model.dispose).not.toHaveBeenCalled();
  expect(fragments.models.list.get("m")).toBe(model);
});

test("abort(modelId) doesn't outlive the load it aborted", async () => {
  const first = fragments.load(buffer(), { modelId: "m" });
  await flush();
  fragments.abort("m");
  await expect(first).rejects.toBeInstanceOf(LoadAbortedError);

  setup = deferred();
  coordinates = deferred();
  const second = fragments.load(buffer(), { modelId: "m" });
  await flush();
  setup.resolve();
  coordinates.resolve([0, 0, 0]);

  await expect(second).resolves.toBeInstanceOf(FragmentsModel);
  expect(abortRequests()).toHaveLength(1);
});

test("an abort doesn't wait for the worker to answer the load", async () => {
  // A worker that ignores the abort: its load keeps running.
  vi.mocked((fragments as any)._connection.fetch).mockImplementation(
    async (message: any) => {
      sent.push(message);
    },
  );
  const controller = new AbortController();
  const load = fragments.load(buffer(), {
    modelId: "m",
    signal: controller.signal,
  });
  await flush();
  controller.abort();

  await expect(load).rejects.toBeInstanceOf(LoadAbortedError);
  expect(fragments.models.list.size).toBe(0);
  // The worker finishing later changes nothing.
  setup.resolve();
  await flush();
  expect(fragments.models.list.size).toBe(0);
});

test("an abort that lands after the worker finished still rejects and disposes", async () => {
  const controller = new AbortController();
  const load = fragments.load(buffer(), {
    modelId: "m",
    signal: controller.signal,
  });

  setup.resolve();
  await flush();
  // The load is now waiting on getCoordinates; the worker is done.
  controller.abort();
  coordinates.resolve([0, 0, 0]);

  await expect(load).rejects.toBeInstanceOf(LoadAbortedError);
  expect(FragmentsModel.prototype.dispose).toHaveBeenCalledTimes(1);
  expect(fragments.models.list.size).toBe(0);
  expect(fragments.baseCoordinates).toBeNull();
});

test("a signal that fires after the load resolved does nothing", async () => {
  const controller = new AbortController();
  const load = fragments.load(buffer(), {
    modelId: "m",
    signal: controller.signal,
  });
  setup.resolve();
  coordinates.resolve([0, 0, 0]);
  const model = await load;

  controller.abort();

  expect(sent).toEqual([]);
  expect(model.dispose).not.toHaveBeenCalled();
  expect(fragments.models.list.get("m")).toBe(model);
});

test("a worker error without an abort is rethrown unchanged", async () => {
  const load = fragments.load(buffer(), { modelId: "m" });
  setup.reject("Error: boom");

  await expect(load).rejects.toBe("Error: boom");
  expect(fragments.models.list.size).toBe(0);
});

test("the same model ID loads normally after an aborted load", async () => {
  const controller = new AbortController();
  const first = fragments.load(buffer(), {
    modelId: "m",
    signal: controller.signal,
  });
  await flush();
  controller.abort();
  await expect(first).rejects.toBeInstanceOf(LoadAbortedError);

  setup = deferred();
  coordinates = deferred();
  const second = fragments.load(buffer(), { modelId: "m" });
  setup.resolve();
  coordinates.resolve([0, 0, 0]);

  await expect(second).resolves.toBeInstanceOf(FragmentsModel);
  expect(abortRequests()).toHaveLength(1);
});

test("loading an ID that is already loaded warns and replaces the loaded model", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  setup.resolve();
  coordinates.resolve([1, 2, 3]);
  const first = await fragments.load(buffer(), { modelId: "m" });
  const parent = first.object.clone().add(first.object);
  expect(warn).not.toHaveBeenCalled();

  coordinates = deferred();
  coordinates.resolve([4, 2, 3]);
  const second = await fragments.load(buffer(), { modelId: "m" });

  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('"m" is already loaded or loading'),
  );
  expect(first._disposedSignal.aborted).toBe(true);
  expect(parent.children).toEqual([]);
  expect(second._disposedSignal.aborted).toBe(false);
  expect(fragments.models.list.get("m")).toBe(second);
  // Placed relative to the same base, though the only model was replaced.
  expect(fragments.baseCoordinates).toEqual([1, 2, 3]);
  expect(second.object.position.toArray()).toEqual([-3, 0, 0]);
});

test("loading an ID that is still loading aborts the load in flight", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fragments.settings.autoCoordinate = false;
  const first = fragments.load(buffer(), { modelId: "m" });
  const rejected = expect(first).rejects.toBeInstanceOf(LoadAbortedError);
  await flush();
  setup = deferred();
  setup.resolve();

  const second = await fragments.load(buffer(), { modelId: "m" });

  await rejected;
  expect(second._disposedSignal.aborted).toBe(false);
  expect(fragments.models.list.get("m")).toBe(second);
});

test("a replacing load stays abortable after the load it replaced ends", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const first = fragments.load(buffer(), { modelId: "m" });
  const rejected = expect(first).rejects.toBeInstanceOf(LoadAbortedError);
  await flush();
  setup = deferred();
  const second = fragments.load(buffer(), { modelId: "m" });
  await rejected;
  await flush();

  fragments.abort("m");

  await expect(second).rejects.toBeInstanceOf(LoadAbortedError);
  expect(fragments.models.list.size).toBe(0);
});

test("the last of several loads of an ID wins", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fragments.settings.autoCoordinate = false;
  const loads = [fragments.load(buffer(), { modelId: "m" })];
  setup = deferred();
  setup.resolve();
  loads.push(fragments.load(buffer(), { modelId: "m" }));
  loads.push(fragments.load(buffer(), { modelId: "m" }));

  const [first, second, third] = await Promise.allSettled(loads);

  expect(first).toMatchObject({ reason: expect.any(LoadAbortedError) });
  expect(second).toMatchObject({ reason: expect.any(LoadAbortedError) });
  const [model] = fragments.models.list.values();
  expect(third).toMatchObject({ value: model });
});

test("abort(modelId) also aborts a load right after it replaces a model", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fragments.settings.autoCoordinate = false;
  setup.resolve();
  await fragments.load(buffer(), { modelId: "m" });

  const load = fragments.load(buffer(), { modelId: "m" });
  fragments.abort("m");

  await expect(load).rejects.toBeInstanceOf(LoadAbortedError);
  expect(fragments.models.list.size).toBe(0);
});

test("an ID can be loaded again as soon as its model is disposed, while the worker still deletes it", async () => {
  const workerDeleted = deferred<void>();
  vi.spyOn((fragments as any)._connection, "delete").mockReturnValue(
    workerDeleted.promise,
  );
  const first = fragments.load(buffer(), { modelId: "m" });
  setup.resolve();
  coordinates.resolve([0, 0, 0]);
  const old = await first;

  let deleted = false;
  const disposal = fragments.disposeModel("m").then(() => {
    deleted = true;
  });
  expect(fragments.models.list.has("m")).toBe(false);
  expect(old.object.parent).toBeNull();

  setup = deferred();
  coordinates = deferred();
  const second = fragments.load(buffer(), { modelId: "m" });
  setup.resolve();
  coordinates.resolve([0, 0, 0]);
  const model = await second;
  expect(fragments.models.list.get("m")).toBe(model);
  expect(model._uid).not.toBe(old._uid);
  expect(deleted).toBe(false);

  workerDeleted.resolve();
  await disposal;
});

test("disposing a model mid-load rejects its load, even if the worker then finishes", async () => {
  fragments.settings.autoCoordinate = false;
  const loaded = vi.fn();
  fragments.onModelLoaded.add(loaded);
  const load = fragments.load(buffer(), { modelId: "m" });
  await flush();

  fragments.disposeModel("m");
  expect(fragments.models.list.size).toBe(0);
  setup.resolve();

  await expect(load).rejects.toBeInstanceOf(LoadAbortedError);
  expect(loaded).not.toHaveBeenCalled();
  expect(fragments.models.list.size).toBe(0);
});

test("the signal of a disposed load doesn't reach a later load of the same ID", async () => {
  const controller = new AbortController();
  const first = fragments.load(buffer(), {
    modelId: "m",
    signal: controller.signal,
  });
  await flush();
  fragments.disposeModel("m");
  await expect(first).rejects.toBeInstanceOf(LoadAbortedError);

  setup = deferred();
  coordinates = deferred();
  const second = fragments.load(buffer(), { modelId: "m" });
  await flush();
  controller.abort();
  setup.resolve();
  coordinates.resolve([0, 0, 0]);

  await expect(second).resolves.toBeInstanceOf(FragmentsModel);
  expect(abortRequests()).toEqual([]);
});

test("late messages of a disposed model don't reach a model loaded under the same ID", async () => {
  const firstProgress = vi.fn();
  const first = fragments.load(buffer(), {
    modelId: "m",
    onProgress: firstProgress,
  });
  await flush();
  const old = fragments.models.list.get("m")!;
  fragments.disposeModel("m");
  await expect(first).rejects.toBeInstanceOf(LoadAbortedError);

  setup = deferred();
  const progress = vi.fn();
  fragments.load(buffer(), { modelId: "m", onProgress: progress });
  await flush();
  const model = fragments.models.list.get("m")!;

  await receive({
    class: MultiThreadingRequestClass.LOAD_PROGRESS,
    uid: old._uid,
    stage: "parsing",
    progress: 1,
  });
  await receive({
    class: MultiThreadingRequestClass.CREATE_MATERIAL,
    uid: old._uid,
    materialDefinitions: [{ color: { r: 1, g: 0, b: 0 } }],
    firstId: 0,
  });
  await receive({
    class: MultiThreadingRequestClass.RECOMPUTE_MESHES,
    uid: old._uid,
    list: [
      {
        tileRequestClass: TileRequestClass.CREATE,
        uid: old._uid,
        tileId: 1,
      },
    ],
  });

  expect(firstProgress).not.toHaveBeenCalled();
  expect(progress).not.toHaveBeenCalled();
  const materials = fragments.models.materials as any;
  expect(materials._definitions.size).toBe(0);
  expect(fragments.models.requests.list).toEqual([]);

  // The same messages for the live model do arrive.
  await receive({
    class: MultiThreadingRequestClass.LOAD_PROGRESS,
    uid: model._uid,
    stage: "parsing",
    progress: 1,
  });
  expect(progress).toHaveBeenCalledWith({
    modelId: "m",
    stage: "parsing",
    progress: 1,
  });
});

test("tiles for a disposed model aren't copied back to the worker", async () => {
  const load = fragments.load(buffer(), { modelId: "m" });
  setup.resolve();
  coordinates.resolve([0, 0, 0]);
  const model = await load;
  model.dispose();

  // The connection answers with the request it received.
  const request = {
    class: MultiThreadingRequestClass.RECOMPUTE_MESHES,
    uid: model._uid,
    list: [
      {
        tileRequestClass: TileRequestClass.CREATE,
        uid: model._uid,
        tileId: 1,
        positions: new Float32Array(9),
      },
    ],
  };
  await receive(request);

  expect(request.list).toEqual([]);
});

test("a call on a disposed model rejects naming its modelId", async () => {
  const load = fragments.load(buffer(), { modelId: "arq" });
  setup.resolve();
  coordinates.resolve([0, 0, 0]);
  const model = await load;
  const item = model.getItem(1);
  model.dispose();

  await expect(item.getAttributes()).rejects.toThrow(
    'Fragments: model "arq" is disposed.',
  );
});

test("disposing twice deletes the model once and returns the same promise", async () => {
  const deleteModel = vi.spyOn((fragments as any)._connection, "delete");
  const load = fragments.load(buffer(), { modelId: "m" });
  setup.resolve();
  coordinates.resolve([0, 0, 0]);
  const model = await load;

  const disposal = model.dispose();
  expect(model.dispose()).toBe(disposal);
  await disposal;
  expect(deleteModel).toHaveBeenCalledTimes(1);
});
