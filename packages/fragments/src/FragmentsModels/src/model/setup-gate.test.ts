import { describe, expect, test, vi } from "vitest";
import * as THREE from "three";
import { FragmentsModel } from "./fragments-model";

// Issue #343: `models.list.onItemSet` fires before the worker knows the
// model, so calls into the model from it failed with "Model not found". A
// call made while the model is being set up now waits for the setup.

function fakeModel() {
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const setupDone = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const invoke = vi.fn(async () => "answer");
  const model = Object.create(FragmentsModel.prototype) as any;
  Object.assign(model, {
    // `modelId` is read from the model's object name.
    object: Object.assign(new THREE.Object3D(), { name: "m" }),
    threads: { invoke },
    _setupManager: { setup: () => setupDone },
    _bbox: new THREE.Box3(),
    _isSetup: false,
    _setupPromise: null,
  });
  return { model: model as FragmentsModel, invoke, finish, fail };
}

describe("FragmentsModel calls during setup (issue #343)", () => {
  test("wait until the model is set up", async () => {
    const { model, invoke, finish } = fakeModel();
    const loading = model._setup(new ArrayBuffer(0));
    const call = model._invoke("getCategories");
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();
    finish();
    await loading;
    await expect(call).resolves.toBe("answer");
    expect(invoke).toHaveBeenCalledWith("m", "getCategories", undefined);
  });

  test("go straight to the worker once the model is set up", async () => {
    const { model, invoke, finish } = fakeModel();
    finish();
    await model._setup(new ArrayBuffer(0));
    await model._invoke("getCategories");
    expect(invoke).toHaveBeenCalledOnce();
  });

  test("still reach the worker when the setup fails", async () => {
    const { model, invoke, fail } = fakeModel();
    const loading = model._setup(new ArrayBuffer(0)).catch(() => {});
    const call = model._invoke("getCategories");
    fail(new Error("broken file"));
    await loading;
    await call;
    expect(invoke).toHaveBeenCalledOnce();
  });
});
