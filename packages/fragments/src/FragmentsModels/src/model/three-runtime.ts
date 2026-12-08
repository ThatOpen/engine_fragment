import * as THREE from "three";

// WEBGPU-ONLY SYMBOLS ARE READ BY NAME AT RUNTIME, NEVER AS STATIC MEMBERS OF THE NAMESPACE (#350).
//
// `TSL`, `MRTNode`, `OutputStructNode`, `WebGPURenderer` and `NodeMaterial` only exist when the app aliases
// `three` to `three/webgpu`. Written as `THREE.MRTNode`, the access is a static named-export read, and
// bundlers that validate those at link time (Turbopack, webpack in Next.js) reject the WebGL build of three
// before any runtime guard can run. Reading them through a key held in a variable leaves nothing for the
// bundler to validate, and the result is exactly what the guards expect: `undefined` under WebGL.

const namespace: Record<string, any> = THREE as any;

/** Names of the three exports that only the three.webgpu build has. */
export type ThreeWebGPUExport =
  | "TSL"
  | "MRTNode"
  | "OutputStructNode"
  | "WebGPURenderer"
  | "NodeMaterial";

/**
 * Returns a three export that only exists in three.webgpu, or `undefined`
 * when `three` resolves to the classic WebGL build.
 */
export function threeWebGPUExport(name: ThreeWebGPUExport): any {
  return namespace[name];
}

/**
 * Whether `three` resolves to three.webgpu on this page (the app aliases
 * `three` to `three/webgpu`).
 */
export function isThreeWebGPUBuild() {
  return typeof threeWebGPUExport("WebGPURenderer") === "function";
}
