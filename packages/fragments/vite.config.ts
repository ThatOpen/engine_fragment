/// <reference types="vitest/config" />
/* eslint-disable import/no-extraneous-dependencies */
import dts from "vite-plugin-dts";
import { defineConfig } from "vite";
import * as path from "path";
import * as fs from "fs";
import pluginTerser from "@rollup/plugin-terser";
import * as packageJson from "./package.json";

// const generateTSNamespace = (dts: Map<string, string>) => {
//   if (!fs.existsSync("./dist")) return;
//   console.log("Generating namespace!");
//   let types = "";
//   dts.forEach((declaration) => {
//     const cleanedType = declaration
//       .replace(/export\s+\*?\s+from\s+"[^"]+";/g, "")
//       .replace(/^\s*[\r\n]/gm, "")
//       .replace(/`/g, "'");
//     types += cleanedType;
//   });
//   fs.writeFileSync(
//     "./dist/namespace.d.ts",
//     `declare namespace OBC {\n${types}\n}`,
//   );
// };

// Members tagged `@internal` are left out of the docs, but stay in the
// published types because other packages call some of them (#312). The
// declaration rollup always drops them, so the tag is hidden from it.
const INTERNAL_TAG = "@internal";
const HIDDEN_INTERNAL_TAG = "@keptinternal";

const hideInternalTag = (filePath: string, content: string) => ({
  filePath,
  content: content.replaceAll(INTERNAL_TAG, HIDDEN_INTERNAL_TAG),
});

const restoreInternalTag = () => {
  const types = path.resolve(__dirname, "dist/index.d.ts");
  const content = fs.readFileSync(types, "utf-8");
  fs.writeFileSync(
    types,
    content.replaceAll(HIDDEN_INTERNAL_TAG, INTERNAL_TAG),
  );
};

export default defineConfig({
  define: {
    __FRAGMENTS_VERSION__: JSON.stringify(packageJson.version),
  },
  build: {
    outDir: "./dist",
    minify: false,
    sourcemap: true,
    lib: {
      entry: path.resolve(__dirname, "./src/index.ts"),
    },
    rollupOptions: {
      external: (id) => {
        const peers = Object.keys(packageJson.peerDependencies);
        return peers.some((p) => id === p || id.startsWith(`${p}/`));
      },
      output: [
        {
          // One file per source module instead of a single bundle, so that
          // with the `sideEffects` field in package.json a consumer's bundler
          // can drop whole modules the app does not use. In a single file,
          // the top-level `import ... from "web-ifc"` is kept by esbuild and
          // webpack as long as the file is, so every app bundled web-ifc
          // even if it only displays models (#298). `dist/index.mjs` stays
          // the entry and exports exactly the same names.
          format: "es",
          sourcemap: true,
          preserveModules: true,
          preserveModulesRoot: "src",
          // Bundled dependencies would otherwise land under
          // `dist/node_modules`, which npm never publishes.
          entryFileNames: (chunk) =>
            `${chunk.name.replace(/(^|\/)node_modules\//g, "$1vendor/")}.mjs`,
          globals: {
            three: "THREE",
          },
        },
        {
          entryFileNames: `index.cjs`,
          format: "cjs",
          sourcemap: true,
          globals: {
            three: "THREE",
          },
        },
        {
          entryFileNames: `index.min.mjs`,
          plugins: [pluginTerser()],
          format: "es",
          globals: {
            three: "THREE",
          },
        },
        {
          entryFileNames: `index.min.cjs`,
          plugins: [pluginTerser()],
          format: "cjs",
          globals: {
            three: "THREE",
          },
        },
      ],
    },
  },
  plugins: [
    dts({
      include: ["./src"],
      rollupTypes: true,
      beforeWriteFile: hideInternalTag,
      afterBuild: restoreInternalTag,
      exclude: [
        "./src/**/example.ts",
        "./src/**/node-example.ts",
        "./src/**/test-indexes.ts",
        "./src/**/*.test.ts",
        "./src/**/*.spec.ts",
        "./src/**/*.wgputest.ts",
      ],
      // afterBuild: generateTSNamespace,
    }),
  ],
  test: {
    // A file that needs a DOM declares `// @vitest-environment happy-dom`,
    // which also brings in the canvas mock and the web-worker shim (see ./vitest.setup.ts).
    environment: "node",
    environmentOptions: { happyDOM: { url: "https://localhost" } },
    setupFiles: ["./vitest.setup.ts"],
    snapshotFormat: {
      maxDepth: Infinity,
      maxWidth: Infinity,
      maxOutputLength: Infinity,
    },
    passWithNoTests: false,
  },
});
