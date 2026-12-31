// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import * as path from "node:path";
import * as THREE from "three";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FragmentsModels } from "../..";
import { Editor } from "../edit";
import { FragmentsModel } from "./fragments-model";
import { LoadAbortedError } from "./model-types";

/**
 * What apps written before models were keyed by uid rely on, against the
 * worker's own code: loading a modelId twice, and the deprecated signatures.
 */

const file = readFileSync(
  path.resolve(
    import.meta.dirname,
    "../../../../../..",
    "resources/frags/small_test.frag",
  ),
);

/** The worker `@vitest/web-worker` runs, see the file. */
const workerUrl = new URL("../../../../vitest.worker.ts", import.meta.url).href;

let fragments: FragmentsModels;

const load = (modelId: string) =>
  fragments.load(new Uint8Array(file), {
    modelId,
    camera: new THREE.PerspectiveCamera(),
  });

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // One worker for every model: `@vitest/web-worker` never answers the second
  // of two workers that start at the same time.
  fragments = new FragmentsModels(workerUrl, {
    maxWorkers: 2,
    threadGroups: { unused: 1 },
  });
});

afterEach(async () => {
  await fragments.dispose();
  vi.restoreAllMocks();
});

test("loading a loaded modelId replaces the model, also in the worker", async () => {
  const updated = vi.fn();
  const deleted = vi.fn();
  const first = await load("m");
  const parent = new THREE.Object3D().add(first.object);
  const { baseCoordinates } = fragments;
  fragments.models.list.onItemUpdated.add(updated);
  fragments.models.list.onItemDeleted.add(deleted);

  const second = await load("m");

  expect(fragments.models.list.get("m")).toBe(second);
  expect(fragments.models._get(first._uid)).toBeUndefined();
  expect(parent.children).toEqual([]);
  await expect(first.getLocalIds()).rejects.toThrow("disposed");
  expect(await second.getLocalIds()).not.toHaveLength(0);
  // The list entry changes hands, as it always did.
  expect(updated).toHaveBeenCalledTimes(1);
  expect(deleted).not.toHaveBeenCalled();
  expect(fragments.baseCoordinates).toBe(baseCoordinates);

  // Apps that dispose the old model themselves don't hit the new one.
  await first.dispose();
  expect(await second.getLocalIds()).not.toHaveLength(0);
});

test("loading a modelId that is still loading aborts that load", async () => {
  const first = load("m");
  const rejected = expect(first).rejects.toBeInstanceOf(LoadAbortedError);

  const second = await load("m");

  await rejected;
  expect(fragments.models.list.get("m")).toBe(second);
  expect(await second.getLocalIds()).not.toHaveLength(0);
});

test("the last of several loads of a modelId wins", async () => {
  const loads = await Promise.allSettled([load("m"), load("m"), load("m")]);

  expect(loads.map(({ status }) => status)).toEqual([
    "rejected",
    "rejected",
    "fulfilled",
  ]);
  const [model] = fragments.models.list.values();
  expect(loads[2]).toMatchObject({ value: model });
});

test("a forced update doesn't wait for a replaced model", async () => {
  const first = await load("m");
  // A refresh its worker never answers.
  fragments.models.viewDispatched(first._uid, Number.MAX_SAFE_INTEGER);
  const waiting = () => (fragments.models as any)._fenceWaiters.length;
  const settled = fragments.models.forceUpdateFinish();
  expect(waiting()).toBe(1);

  const second = load("m");

  // Right away, not on the next message of another model.
  expect(waiting()).toBe(0);
  await settled;
  await second;
});

test("a model made with the positional constructor works once it is in the list", async () => {
  const { threads } = await load("loaded");
  const model = new FragmentsModel(
    "positional",
    fragments.models,
    threads,
    fragments.editor,
  );
  await model._setup(new Uint8Array(file), false);
  fragments.models.list.set(model.modelId, model);

  expect(model.modelId).toBe("positional");
  expect(await model.getLocalIds()).not.toHaveLength(0);
  // Where the worker's messages look a model up.
  expect(fragments.models._get(model._uid)).toBe(model);
});

test("the positional constructor still rejects an undeclared thread group", async () => {
  const { threads } = await load("loaded");
  expect(
    () =>
      new FragmentsModel(
        "positional",
        fragments.models,
        threads,
        fragments.editor,
        "undeclared",
      ),
  ).toThrow('thread group "undeclared" was not declared');
});

test("Editor still accepts a connection", async () => {
  const { threads } = await load("m");
  expect(new Editor(fragments, threads)).toBeInstanceOf(Editor);
});

test("releaseModelSlot() leaves the materials of the loaded models alone", async () => {
  const model = await load("m");
  const { materials } = fragments.models;
  const definitions = (materials as any)._definitions;
  const before = definitions.get(model._uid);
  expect(before).toBeDefined();

  materials.releaseModelSlot("m");

  expect(definitions.get(model._uid)).toBe(before);
});
