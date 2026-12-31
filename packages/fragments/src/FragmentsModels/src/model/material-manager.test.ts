import * as THREE from "three";
import { expect, test } from "vitest";
import { MaterialManager } from "./material-manager";
import { MaterialDefinition } from "./model-types";

const definitionOf = (color: unknown) => ({ color }) as MaterialDefinition;

test("the deprecated resetColors() rebuilds colors in place", () => {
  const color = new THREE.Color(0.2, 0.4, 0.6);
  const kept = definitionOf(color);
  const copied = definitionOf(structuredClone(color));
  const plain = definitionOf({ r: 0.2, g: 0.4, b: 0.6 });
  const colorless = definitionOf(undefined);

  MaterialManager.resetColors([
    kept,
    copied,
    plain,
    colorless,
    undefined as unknown as MaterialDefinition,
  ]);

  expect(kept.color).toBe(color);
  // The copy of a THREE.Color is already linear.
  expect(copied.color).toBeInstanceOf(THREE.Color);
  expect(copied.color).toEqual(color);
  // Plain components are sRGB.
  expect(plain.color).toEqual(
    new THREE.Color().setRGB(0.2, 0.4, 0.6, THREE.SRGBColorSpace),
  );
  expect(colorless.color).toBeUndefined();
});
