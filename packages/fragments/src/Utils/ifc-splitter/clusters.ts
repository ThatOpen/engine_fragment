import type { LineResolver, LineSet } from "web-ifc";
import { forEachLineOfType, referenceIn, referencesIn } from "./lines";

/**
 * The elements of the file, ascending by id, with the number of their cluster
 * and later on of their group (-1 for none). Each element has exactly one, so
 * it ends up in exactly one part.
 */
export type Elements = Map<number, number>;

/** A relationship that keeps two lines in the same group */
export interface Coupling {
  /** The relationship itself, which goes with `member` */
  relation: number;
  member: number;
  other: number;
}

/**
 * Finds the relationships that keep elements together: openings and what fills
 * them with their wall (`"void-fill"`), and parts with their whole
 * (`"aggregate"`). A nested element, e.g. a port of a flow segment or an IFC2X3
 * port connected to its element, stays with its host like an aggregated one
 * (#374).
 */
export async function couplingRelations(
  lines: LineResolver,
  kind: "void-fill" | "aggregate",
  elements?: Elements,
): Promise<Coupling[]> {
  const found: Coupling[] = [];
  if (kind === "void-fill") {
    for (const type of ["IFCRELVOIDSELEMENT", "IFCRELFILLSELEMENT"]) {
      await forEachLineOfType(lines, type, (line) => {
        const host = referenceIn(line.arguments[4]);
        const guest = referenceIn(line.arguments[5]);
        if (!host || !guest) return;
        // Both ways: one of them may not be an element.
        found.push({ relation: line.ID, member: host, other: guest });
        found.push({ relation: line.ID, member: guest, other: host });
      });
    }
    return found;
  }
  for (const [type, whole, part] of [
    ["IFCRELAGGREGATES", 4, 5],
    ["IFCRELNESTS", 4, 5],
    ["IFCRELCONNECTSPORTTOELEMENT", 5, 4],
  ] as const) {
    await forEachLineOfType(lines, type, (line) => {
      const host = referenceIn(line.arguments[whole]);
      if (!host || !elements!.has(host)) return;
      for (const guest of referencesIn(line.arguments[part])) {
        if (!elements!.has(guest)) continue;
        found.push({ relation: line.ID, member: host, other: guest });
      }
    });
  }
  return found;
}

/**
 * Numbers the clusters of elements that must stay together, in the order of
 * their first element, and sets the number of each element.
 * @returns the number of elements of each cluster
 */
export function buildClusters(
  elements: Elements,
  coupling: Coupling[],
): number[] {
  /** Points from a coupled line to another one of its cluster, or to itself */
  const parents = new Map<number, number>();
  const rootOf = (id: number) => {
    let root = id;
    for (;;) {
      const parent = parents.get(root) ?? root;
      if (parent === root) break;
      root = parent;
    }
    // Shortens the way for the next time.
    for (let next = id; next !== root; ) {
      const parent = parents.get(next)!;
      parents.set(next, root);
      next = parent;
    }
    return root;
  };
  for (const { member, other } of coupling) {
    const root = rootOf(member);
    parents.set(root, root);
    parents.set(rootOf(other), root);
  }

  const sizes: number[] = [];
  const clusterOf = new Map<number, number>();
  for (const id of elements.keys()) {
    let cluster = sizes.length;
    if (parents.has(id)) {
      const root = rootOf(id);
      cluster = clusterOf.get(root) ?? cluster;
      clusterOf.set(root, cluster);
    }
    elements.set(id, cluster);
    sizes[cluster] = (sizes[cluster] ?? 0) + 1;
  }
  return sizes;
}

/**
 * Number of lines each cluster needs: its elements and everything they
 * reference, stopping at other elements and leaving out the shared lines (#379).
 */
export function clusterWeights(
  lines: LineResolver,
  elements: Elements,
  clusterSizes: number[],
  shared: LineSet,
): number[] {
  // The elements of a cluster are those from starts[i] up to starts[i + 1].
  const starts = new Uint32Array(clusterSizes.length + 1);
  clusterSizes.forEach((size, i) => (starts[i + 1] = starts[i] + size));
  const members = new Uint32Array(elements.size);
  const ends = starts.slice();
  for (const [id, cluster] of elements) members[ends[cluster]++] = id;

  return clusterSizes.map((_, cluster) => {
    // Has the lines of one cluster only: a LineSet would take a bit for every
    // line of the file, for each cluster.
    const visited = new Set<number>();
    const next = Array.from(members.subarray(starts[cluster], ends[cluster]));
    while (next.length > 0) {
      const id = next.pop()!;
      if (visited.has(id) || shared.has(id)) continue;
      if (lines.index.getLineType(id) === 0) continue;
      visited.add(id);
      for (const reference of lines.index.getReferences(id)) {
        if (visited.has(reference)) continue;
        if ((elements.get(reference) ?? cluster) !== cluster) continue;
        next.push(reference);
      }
    }
    return visited.size;
  });
}
