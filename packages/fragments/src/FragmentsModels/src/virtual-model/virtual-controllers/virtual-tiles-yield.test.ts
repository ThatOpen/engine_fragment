import { afterEach, describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Pako from "pako";
import { VirtualFragmentsModel } from "../virtual-fragments-model";
import { ModelUid } from "../../model/model-types";

// Tile generation used to yield the worker with setTimeout(0) about twenty
// times per model. Browsers clamp nested timers to 4 ms, so every load waited
// 60-80 ms even when generating took a millisecond, as for the delta model
// the editor loads after every edit. It still yields at every step, so an
// abort can arrive at any of them, but without a timer: setImmediate in node
// (as in these tests), a message to itself in a browser or a worker.

const frag = (name: string) =>
  fileURLToPath(
    new URL(`../../../../../../../resources/frags/${name}`, import.meta.url),
  );

const model = (name: string) => {
  const connection: any = { fetch: async () => {}, fetchMeshCompute: () => {} };
  const inflated = Pako.inflate(readFileSync(frag(name)));
  const data = inflated.buffer.slice(
    inflated.byteOffset,
    inflated.byteOffset + inflated.byteLength,
  );
  return new VirtualFragmentsModel(1 as ModelUid, data, connection, {
    multithreading: { meshConnectionThreshold: 0, meshConnectionRate: 0 },
  });
};

/** Timer yields made while generating tiles. */
const countTimerYields = () => {
  const original = globalThis.setTimeout;
  let yields = 0;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: (...args: any[]) => void,
    timeout?: number,
    ...args: any[]
  ) => {
    if (!timeout) yields++;
    return original(handler, timeout, ...args);
  }) as typeof setTimeout);
  return () => yields;
};

/** Channels opened while generating tiles, and how many ports were closed. */
const countChannels = () => {
  const Original = globalThis.MessageChannel;
  const counts = { opened: 0, closed: 0, posted: 0 };
  class Counted extends Original {
    constructor() {
      super();
      counts.opened++;
      for (const port of [this.port1, this.port2]) {
        const close = port.close.bind(port);
        port.close = () => {
          counts.closed++;
          close();
        };
      }
      const post = this.port2.postMessage.bind(this.port2);
      this.port2.postMessage = (message: any) => {
        counts.posted++;
        post(message);
      };
    }
  }
  vi.stubGlobal("MessageChannel", Counted);
  return counts;
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("tile generation yields", () => {
  test("yields at every step without waiting on a timer", async () => {
    const virtual = model("school_arq.frag");
    const timerYields = countTimerYields();
    const progress: number[] = [];
    let abortChecks = 0;
    await virtual.setupData(
      (value) => progress.push(value),
      () => abortChecks++,
    );
    expect(progress.length).toBeGreaterThan(1);
    expect(abortChecks).toBe(progress.length);
    expect(timerYields()).toBe(0);
  });

  test("an abort that arrives during a short load is honoured", async () => {
    // A few milliseconds of generation: shorter than a frame.
    const virtual = model("small_test.frag");
    const progress: number[] = [];
    let aborted = false;
    let checks = 0;
    // The abort is a message from another thread: it can only be delivered
    // when generation gives the event loop a turn. It is sent once the
    // first yield is over, so only a later yield can let it in.
    const fromMainThread = new MessageChannel();
    fromMainThread.port1.onmessage = () => {
      aborted = true;
    };
    try {
      await expect(
        virtual.setupData(
          (value) => progress.push(value),
          () => {
            if (++checks === 1) fromMainThread.port2.postMessage("abort");
            if (aborted) throw new Error("aborted");
          },
        ),
      ).rejects.toThrow("aborted");
    } finally {
      fromMainThread.port1.close();
    }
    // It stopped part of the way, not at the last step.
    const whole: number[] = [];
    await model("small_test.frag").setupData((value) => whole.push(value));
    expect(whole.length).toBeGreaterThan(2);
    expect(progress.length).toBeLessThan(whole.length);
  });

  test("yields with a message to itself where there is no setImmediate", async () => {
    const virtual = model("small_test.frag");
    vi.stubGlobal("setImmediate", undefined);
    const timerYields = countTimerYields();
    const channels = countChannels();
    const progress: number[] = [];
    await virtual.setupData((value) => progress.push(value));
    expect(progress.length).toBeGreaterThan(1);
    expect(channels.posted).toBe(progress.length);
    expect(timerYields()).toBe(0);
    // The channel is closed at the end: an open port keeps node alive.
    expect(channels.opened).toBe(1);
    expect(channels.closed).toBe(2);
  });

  test("the channel is closed when the load is aborted", async () => {
    const virtual = model("small_test.frag");
    vi.stubGlobal("setImmediate", undefined);
    const channels = countChannels();
    await expect(
      virtual.setupData(undefined, () => {
        throw new Error("aborted");
      }),
    ).rejects.toThrow("aborted");
    expect(channels.opened).toBe(1);
    expect(channels.closed).toBe(2);
  });

  test("falls back to a timer where there is neither", async () => {
    const virtual = model("small_test.frag");
    vi.stubGlobal("setImmediate", undefined);
    vi.stubGlobal("MessageChannel", undefined);
    const timerYields = countTimerYields();
    const progress: number[] = [];
    let checks = 0;
    await expect(
      virtual.setupData(
        (value) => progress.push(value),
        () => {
          if (++checks === 3) throw new Error("aborted");
        },
      ),
    ).rejects.toThrow("aborted");
    expect(timerYields()).toBe(3);
    expect(progress.length).toBe(3);
  });

  test("an update that arrives while the tiles are still being built does not touch them (#352)", async () => {
    // Their visibilities and highlights only exist once generation ends; an update in one of its yields
    // (a timed redraw, or the app's update()) read them and threw «Malformed tile!».
    const virtual = model("school_arq.frag");
    const tiles = (virtual as any).tiles;
    const walked = vi.spyOn(tiles, "updateTiles");
    const updates: Promise<void>[] = [];
    let first = true;
    await virtual.setupData(() => {
      if (first) {
        first = false;
        updates.push(Promise.resolve().then(() => tiles.update(performance.now())));
      }
    });
    await Promise.all(updates);
    expect(updates.length).toBe(1);
    expect(walked).not.toHaveBeenCalled();
    // Once built, an update walks the tiles again.
    await tiles.update(performance.now());
    expect(walked).toHaveBeenCalledTimes(1);
  });

  test("a reclaimed highlight id handed out again is not taken as unchanged (#344)", async () => {
    const virtual = model("small_test.frag");
    await virtual.setupData();
    const tiles = (virtual as any).tiles;
    tiles._samples.setHighlight(0, 24);
    expect(tiles.hasHighlightChanged(0, 24)).toBe(false);
    // Nothing highlighted any more: the ids are reclaimed, and 24 will mean another definition.
    tiles.forgetHighlights();
    expect(tiles.hasHighlightChanged(0, 24)).toBe(true);
    // Written again by the tile pass, it compares as usual.
    tiles.setSample(0, true, 24, tiles._sampleLodState[0]);
    expect(tiles.hasHighlightChanged(0, 24)).toBe(false);
    // A sample that held no highlight is not touched by a reclaim.
    tiles._samples.setHighlight(1, 0);
    tiles.forgetHighlights();
    expect(tiles.hasHighlightChanged(1, 0)).toBe(false);
  });

  test("forgetting the highlight ids does not walk every sample (#344)", async () => {
    const virtual = model("small_test.frag");
    await virtual.setupData();
    const tiles = (virtual as any).tiles;
    const read = vi.spyOn(tiles._samples, "getHighlight");
    tiles.forgetHighlights();
    expect(read).not.toHaveBeenCalled();
  });

  test("a sample left untouched across many reclaims still compares as changed (#344)", async () => {
    const virtual = model("small_test.frag");
    await virtual.setupData();
    const tiles = (virtual as any).tiles;
    tiles.setSample(0, true, 24, tiles._sampleLodState[0]);
    for (let i = 0; i < 700; i++) {
      tiles.forgetHighlights();
      expect(tiles.hasHighlightChanged(0, 24)).toBe(true);
    }
    tiles.setSample(0, true, 24, tiles._sampleLodState[0]);
    expect(tiles.hasHighlightChanged(0, 24)).toBe(false);
  });
});
