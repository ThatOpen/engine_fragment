import type { LineResolver, LineSet, RawLineData } from "web-ifc";

/** `type` of a reference in raw data */
const REF = 5;
/** Number of lines that are read and parsed together */
const BATCH_SIZE = 1000;

/** Parses lines, only holding some of them at a time. */
export async function forEachLine(
  lines: LineResolver,
  expressIDs: ArrayLike<number>,
  visit: (line: RawLineData) => void,
) {
  for (let i = 0; i < expressIDs.length; i += BATCH_SIZE) {
    const batch = Array.prototype.slice.call(expressIDs, i, i + BATCH_SIZE);
    for (const line of await lines.getRawLinesData(batch)) visit(line!);
  }
}

/** Parses the lines of a type, ascending by id. */
export function forEachLineOfType(
  lines: LineResolver,
  type: string,
  visit: (line: RawLineData) => void,
) {
  const ids = lines.index.getLineIDsWithType(lines.getTypeCode(type));
  return forEachLine(lines, ids, visit);
}

/** The id that an argument refers to, or undefined if it is not a reference. */
export function referenceIn(argument: any): number | undefined {
  return argument?.type === REF ? argument.value : undefined;
}

/** The ids that an argument refers to, in order, also in nested lists. */
export function referencesIn(argument: any): number[] {
  if (Array.isArray(argument)) return argument.flatMap(referencesIn);
  const id = referenceIn(argument);
  return id === undefined ? [] : [id];
}

/**
 * The spatial structure with everything it refers to, and the relationships
 * that hold it together. Every output file gets these lines.
 */
export async function sharedLines(
  lines: LineResolver,
  spatialTypes: Iterable<string>,
): Promise<LineSet> {
  const spatial = new Set<number>();
  for (const type of spatialTypes) {
    const ids = lines.index.getLineIDsWithType(lines.getTypeCode(type));
    for (const id of ids) spatial.add(id);
  }
  const relations: number[] = [];
  await forEachLineOfType(lines, "IFCRELAGGREGATES", (line) => {
    const whole = referenceIn(line.arguments[4]);
    if (whole === undefined || !spatial.has(whole)) return;
    const parts = referencesIn(line.arguments[5]);
    if (parts.every((id) => spatial.has(id))) relations.push(line.ID);
  });
  return lines.collect([...spatial, ...relations]);
}
