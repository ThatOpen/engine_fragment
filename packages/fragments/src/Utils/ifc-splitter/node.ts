#!/usr/bin/env node
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { Writable } from "node:stream";
import { IfcSplitter, IfcSplitterConfig } from "./index";

/** An {@link IfcSplitter} that writes files, and creates their folders. */
export class IfcSplitterNode extends IfcSplitter {
  constructor(config?: IfcSplitterConfig) {
    super(
      {
        writableStream: async (path) => {
          await mkdir(dirname(path), { recursive: true });
          const fileHandle = await open(path, "w");
          const nodeWritable = fileHandle.createWriteStream();
          return Writable.toWeb(nodeWritable) as WritableStream<Uint8Array>;
        },
      },
      config,
    );
  }
}
