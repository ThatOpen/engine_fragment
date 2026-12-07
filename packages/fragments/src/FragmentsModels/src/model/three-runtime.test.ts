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

function sourceFiles(dir: string, out: string[] = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "examples" || entry.name === "node_modules") continue;
      sourceFiles(full, out);
    } else if (
      entry.name.endsWith(".ts") &&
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
      const text = fs
        .readFileSync(file, "utf8")
        // Comments may mention the names.
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      if (staticRead.test(text)) offenders.push(path.relative(libraryRoot, file));
    }
    expect(offenders).toEqual([]);
  });
});
