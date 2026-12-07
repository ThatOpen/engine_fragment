// Line decoding for IFC streams. No web-ifc import here on purpose (#378):
// the IfcSplitter uses this module, and importing the splitter must not bundle
// web-ifc. ifc-stream re-exports everything, so existing imports keep working.

const crCharCode = 13; // "\r";
const nl = "\n";

/**
 * Decodes the bytes of an IFC file into its lines, one string per line, with
 * CR/LF line breaks removed. This is the shape an `IfcSplitterIO`
 * `readableStream` returns.
 *
 * @param encoding - A `TextDecoder` label, `"utf-8"` by default. It only
 * matters for raw bytes above 0x7F inside strings. A conformant IFC encodes
 * those as `\S\`, `\X\` or `\X2\...\X0\` escapes, which are plain ASCII and
 * pass through any encoding unchanged. Under the default, a raw ISO-8859-1
 * byte (e.g. `E4` for "ä") becomes U+FFFD. Pass `"latin1"` (and write the
 * output with the same encoding) to keep such bytes as they are through a
 * split. Note that `IfcImporter` (web-ifc) does not read raw Latin-1 bytes as
 * Latin-1 either, whatever is passed here. Also note that `"latin1"` is
 * windows-1252 for `TextDecoder`, so bytes 0x80 to 0x9F do not round-trip
 * through a Latin-1 writer.
 *
 * @example
 * ```ts
 * let blob: Blob;
 * 
 * // node
 * blob = await fs.openAsBlob(path, { type: "text/plain" });
 * 
 * const ifcStream = blob
 *   .stream()
 *   .pipeThrough(new IfcDecoderStream());
 * 
 * for await (const line of ifcStream) {
 *   // parse line
 * }
 * ```
 */
export class IfcDecoderStream extends TransformStream<Uint8Array, string> {
  constructor(encoding = "utf-8") {
    let tail = "";
    const decoder = new TextDecoder(encoding);

    super({
      transform(chunk, controller) {
        const text = decoder.decode(chunk, { stream: true });
        if (!text) return;
        let start = 0;
        let idx = text.indexOf(nl);

        if (idx !== -1) {
          let end = idx;
          if (end > 0 && text.charCodeAt(end - 1) === crCharCode) end--;
          else if (end === 0 && tail.charCodeAt(tail.length - 1) === crCharCode)
            tail = tail.slice(0, -1); // CRLF pair split across two chunks
          controller.enqueue(
            tail
              ? tail + text.substring(start, end)
              : text.substring(start, end),
          );
          tail = "";
          start = idx + 1;
          idx = text.indexOf(nl, start);
        } else {
          tail += text;
          return;
        }

        while (idx !== -1) {
          let end = idx;
          if (end > start && text.charCodeAt(end - 1) === crCharCode) end--;
          controller.enqueue(text.substring(start, end));
          start = idx + 1;
          idx = text.indexOf(nl, start);
        }

        if (start < text.length) tail = text.substring(start);
      },

      flush(controller) {
        const remaining = decoder.decode();
        const full = tail + remaining;
        if (full) controller.enqueue(full);
      },
    });
  }
}

/**
 * Backward compatible stream async iterator
 * ```typescript
 * for await (const line of streamAsyncIterator(readableStream)) {
 *   await callback(line);
 * }
 * ```
 *
 * Modern environments support stream async iterator out of the box:
 * ```typescript
 * for await (const line of readableStream) {
 *   await callback(line);
 * }
 * ```
 */
export async function* streamAsyncIterator<T>(stream: ReadableStream<T>) {
  const reader = stream.getReader();
  let drained = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        drained = true;
        return;
      }
      yield value;
    }
  } finally {
    // On the abnormal path (`break`, `throw`, or an early `return` from the
    // consumer) the source is still open — cancel it so the underlying file
    // handle / socket is released instead of waiting for GC.
    if (!drained) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
