import { openAsBlob } from "node:fs";
import { IfcAPI, type LineResolver, LogLevel } from "web-ifc";
import type { IfcSplitterIO } from ".";

// Helpers of the splitter tests. Not part of the package.

let api: Promise<IfcAPI> | undefined;

const initApi = async () => {
  const ifcApi = new IfcAPI();
  await ifcApi.Init();
  ifcApi.SetLogLevel(LogLevel.LOG_LEVEL_OFF);
  return ifcApi;
};

type Source = Parameters<IfcAPI["CreateLineIndex"]>[0];

/** Indexes an IFC text, or any source web-ifc can read. */
export async function openLines(
  source: string | Source,
  references = true,
): Promise<LineResolver> {
  api ??= initApi();
  const ifcApi = await api;
  const index = await ifcApi.CreateLineIndex(
    typeof source === "string" ? new Blob([source]) : source,
    { references },
  );
  return ifcApi.CreateLineResolver(index);
}

export const openFile = async (path: string) =>
  openLines(await openAsBlob(path));

export interface SinkState {
  text: string;
  closed: boolean;
  aborted: boolean;
}

/** Captures what each output file received. */
export class MemoryIO implements IfcSplitterIO {
  readonly sinks = new Map<string, SinkState>();

  async writableStream(filePath: string): Promise<WritableStream<Uint8Array>> {
    const state: SinkState = { text: "", closed: false, aborted: false };
    this.sinks.set(filePath, state);
    return new WritableStream<Uint8Array>({
      write(chunk) {
        // One character per byte: lines keep the encoding of the source.
        state.text += Buffer.from(chunk).toString("latin1");
      },
      close() {
        state.closed = true;
      },
      abort() {
        state.aborted = true;
      },
    });
  }
}
