import { describe, expect, test } from "vitest";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";
import { isThreeWebGPUBuild, threeWebGPUExport } from "./three-runtime";

// Issue #350: Turbopack and webpack (Next.js) reject `THREE.MRTNode` and the
// other WebGPU-only names as missing static exports of the WebGL build of
// three. Library code must read them through `threeWebGPUExport`.

const here = path.dirname(fileURLToPath(import.meta.url));
const libraryRoot = path.resolve(here, "../../..");

const webgpuOnly = [
  "TSL",
  "MRTNode",
  "OutputStructNode",
  "WebGPURenderer",
  "NodeMaterial",
];

/** A source file's code without its comments (comments may mention the names). */
function code(file: string) {
  return fs
    .readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
}

/**
 * Every other way of reaching the WebGPU-only build: a cast or copy of the
 * three namespace read by name, or a static or dynamic import of three/webgpu
 * or three/tsl (which WebGL pages would load too). Only three-runtime.ts
 * reads the namespace by name.
 */
const otherWay =
  /\bTHREE\s+as\s+(any|unknown|Record)\b|\bObject\(\s*THREE\s*\)|\bTHREE\s*\[|\bin\s+THREE\b|Reflect\.get\(\s*THREE\b|\.\.\.THREE\b|from\s+["']three\/(webgpu|tsl)["']|import\(\s*["']three\/(webgpu|tsl)["']/;

function sourceFiles(dir: string, out: string[] = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "examples" || entry.name === "node_modules") continue;
      sourceFiles(full, out);
    } else if (
      /\.(ts|mts|js|mjs)$/.test(entry.name) &&
      !/\.(test|wgputest)\.ts$/.test(entry.name) &&
      entry.name !== "three-runtime.ts"
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("WebGPU-only three symbols (issue #350)", () => {
  test("are undefined under the WebGL build of three", () => {
    for (const name of webgpuOnly) {
      expect(threeWebGPUExport(name as any)).toBeUndefined();
    }
    expect(isThreeWebGPUBuild()).toBe(false);
  });

  test("are never read as static members of the three namespace", () => {
    const names = webgpuOnly.join("|");
    const staticRead = new RegExp(
      `THREE(\\s+as\\s+any\\))?\\.(${names})\\b|\\{[^}]*\\b(${names})\\b[^}]*\\}\\s*=\\s*\\(?THREE\\b`,
    );
    const offenders: string[] = [];
    for (const file of sourceFiles(libraryRoot)) {
      if (staticRead.test(code(file))) offenders.push(path.relative(libraryRoot, file));
    }
    expect(offenders).toEqual([]);
  });

  test("are reached only through three-runtime.ts", () => {
    // The check itself catches every other way.
    for (const sample of [
      "const ns = THREE as any;",
      "const ns: Record<string, any> = THREE as unknown as Record<string, any>;",
      "const ns = Object(THREE);",
      'const T = THREE["TSL"];',
      'if ("MRTNode" in THREE) {}',
      'Reflect.get(THREE, "TSL");',
      "const all = { ...THREE };",
      'import { MRTNode } from "three/webgpu";',
      'import * as TSL from "three/tsl";',
      'const m = await import("three/webgpu");',
    ]) {
      expect(otherWay.test(sample), sample).toBe(true);
    }
    expect(otherWay.test("const box = new THREE.Box3();")).toBe(false);

    const offenders = sourceFiles(libraryRoot)
      .filter((file) => otherWay.test(code(file)))
      .map((file) => path.relative(libraryRoot, file));
    expect(offenders).toEqual([]);
  });
});
