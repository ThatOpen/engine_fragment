import { describe, expect, test, vi } from "vitest";
import * as THREE from "three";
import { FragmentsModel } from "./fragments-model";
import { FragmentsConnection } from "../multithreading/fragments-connection";
import { ModelUid } from "./model-types";

// Issue #343: `models.list.onItemSet` fires before the worker knows the
// model, so calls into the model from it failed with "Model not found". Any
// call to the model's worker made while the model is being set up now waits
// for the setup. The wait is in the connection, so every way of asking the
// worker is covered, not only `FragmentsModel._invoke`.

const uid = 1 as ModelUid;

function fakeModel() {
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const setupDone = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const threads = new FragmentsConnection(() => {}, "worker.mjs", {
    maxWorkers: 2,
  });
  // The worker round-trip: what was asked, answered at once.
  const fetch = vi.fn(async (input: any) => ({ result: input.function }));
  (threads as any).fetch = fetch;
  const asked = () =>
    fetch.mock.calls.map(([input]: any[]) => input.function);
  const model = Object.create(FragmentsModel.prototype) as any;
  Object.assign(model, {
    _uid: uid,
    _lifetime: new AbortController(),
    threads,
    _setupManager: { setup: () => setupDone },
    _bbox: new THREE.Box3(),
    _isSetup: false,
  });
  return { model: model as FragmentsModel, threads, asked, finish, fail };
}

describe("FragmentsModel calls during setup (issue #343)", () => {
  test("wait until the model is set up", async () => {
    const { model, asked, finish } = fakeModel();
    const loading = model._setup(new ArrayBuffer(0));
    const call = model._invoke("getCategories");
    await Promise.resolve();
    await Promise.resolve();
    expect(asked()).toEqual([]);
    finish();
    await loading;
    await expect(call).resolves.toBe("getCategories");
    expect(asked()).toEqual(["getCategories"]);
  });

  test("a direct worker call (getItemIdsByLocalIds) waits too", async () => {
    const { model, asked, finish } = fakeModel();
    const loading = model._setup(new ArrayBuffer(0));
    const call = model.getItemIdsByLocalIds([1, 2]);
    await Promise.resolve();
    await Promise.resolve();
    expect(asked()).toEqual([]);
    finish();
    await loading;
    await call;
    expect(asked()).toEqual(["getItemIdsByLocalIds"]);
  });

  test("go straight to the worker once the model is set up", async () => {
    const { model, threads, asked, finish } = fakeModel();
    finish();
    await model._setup(new ArrayBuffer(0));
    expect(threads.settingUp(uid)).toBeUndefined();
    await model._invoke("getCategories");
    expect(asked()).toEqual(["getCategories"]);
  });

  test("still reach the worker when the setup fails", async () => {
    const { model, threads, asked, fail } = fakeModel();
    const loading = model._setup(new ArrayBuffer(0)).catch(() => {});
    const call = model._invoke("getCategories");
    fail(new Error("broken file"));
    await loading;
    await call;
    expect(asked()).toEqual(["getCategories"]);
    expect(threads.settingUp(uid)).toBeUndefined();
  });

  test("calls for other models do not wait", async () => {
    const { model, threads, asked } = fakeModel();
    model._setup(new ArrayBuffer(0));
    await threads.invoke(2 as ModelUid, "getCategories");
    expect(asked()).toEqual(["getCategories"]);
  });
});
