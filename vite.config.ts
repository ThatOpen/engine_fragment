/* eslint-disable import/no-extraneous-dependencies */
import * as fs from "fs";
import { globSync } from "glob";
import * as path from "path";
import { defineConfig } from "vite";
import * as fragmentsPackageJson from "./packages/fragments/package.json";

const writeIndexHTML = () => {
  let links: string = "";
  const examplePaths = globSync("packages/**/src/**/example*.html");
  for (const examplePath of examplePaths) {
    const directorySegments = path.dirname(examplePath).split(path.sep);
    const packageName = directorySegments
      .slice(1, directorySegments.indexOf("src"))
      .join("/");
    const exampleName = directorySegments[directorySegments.length - 1];
    const href = examplePath.split(path.sep).join("/");
    links += `<a style="width: fit-content;" href="./${href}">${packageName}/${exampleName}</a>\n`;
  }
  const index = `
  <!DOCTYPE html>
  <html lang="en">
  
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Examples Index</title>
    <style>
      * {
        margin: 0;
      }
  
      html {
        font-family: sans-serif;
      }
  
      body {
        padding: 1rem;
      }
    </style> 
  </head>
  
  <body>
    <div style="display: flex; flex-direction: column; gap: 1rem;">
      <h3>Choose an example</h3>
      ${links}
    </div>
  </body>
  
  </html>
      `;
  fs.writeFileSync("./index.html", index);
};

const createIndex = () => ({
  name: "create-index",
  configureServer() {
    // fs.watch("./packages", { recursive: true }, writeIndexHTML);
    writeIndexHTML();
  },
});

// WebGPU mode for the examples: `yarn dev-webgpu` (vite --mode webgpu).
// The examples are written once; in this mode the dev server
// 1. resolves `three` to its WebGPU build, and the WebGL-only line and
//    postprocessing addons to the shims components-front ships, and
// 2. passes `mode: "webgpu"` to every renderer an example creates.
// Without `--mode webgpu` nothing here applies.
const rendererCall =
  /new (OBC\.SimpleRenderer|OBF\.PostproductionRenderer|OBF\.RendererWith2D)\(\s*components,\s*container\s*(\)|,\s*\{)/g;

const webgpuExamples = () => ({
  name: "examples-webgpu-mode",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    const file = id.split("?")[0].replace(/\\/g, "/");
    if (!/\/packages\/[^/]+\/src\/.*\/example\.ts$/.test(file)) return null;
    const out = code.replace(rendererCall, (_, renderer, end) =>
      end === ")"
        ? `new ${renderer}(components, container, { mode: "webgpu" })`
        : `new ${renderer}(components, container, { mode: "webgpu", `,
    );
    return out === code ? null : { code: out, map: null };
  },
});

const webgpuAlias = () => {
  const shims = "@thatopen/components-front/webgpu";
  return [
    { find: /^three$/, replacement: "three/webgpu" },
    {
      find: /^three\/(examples\/jsm|addons)\/lines\/(Line2|LineSegments2|LineMaterial|Wireframe)(\.js)?$/,
      replacement: `${shims}/lines.mjs`,
    },
    {
      find: /^three\/(examples\/jsm|addons)\/postprocessing\/.*$/,
      replacement: `${shims}/webgl-addons-stub.mjs`,
    },
  ];
};

export default defineConfig(({ mode }) => {
  const webgpu = mode === "webgpu";
  return {
    define: {
      __FRAGMENTS_VERSION__: JSON.stringify(fragmentsPackageJson.version),
    },
    plugins: webgpu ? [createIndex(), webgpuExamples()] : [createIndex()],
    ...(webgpu ? { resolve: { alias: webgpuAlias() } } : {}),
  };
});
