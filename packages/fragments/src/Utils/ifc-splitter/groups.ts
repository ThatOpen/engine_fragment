import type { LineResolver, LineSet } from "web-ifc";
import type { Elements } from "./clusters";
import type { GroupData } from "./index";
import { forEachLine, referenceIn, referencesIn } from "./lines";

/** An argument that refers to other lines than in the input */
export interface ReferenceChange {
  /** Index of the argument in the line, from 0 */
  position: number;
  /** The ids that the list refers to instead, or null for no value (`$`) */
  references: number[] | null;
}

/** What the splitter does with the lines of a type */
export interface RelationType {
  /** Upper-case name, or undefined if web-ifc does not know the type */
  name: string | undefined;
  /** Whether it is an `IFCREL*` type */
  isRelation: boolean;
  /** Whether its lines may change per group */
  isRewritten: boolean;
  /** Index of the argument with the list of related objects, or -1 */
  list: number;
}

/** An argument that is a single reference to another relationship */
interface RelationLink {
  position: number;
  reference: number;
  /** Which one of the references of the line it is */
  index: number;
}

/**
 * What is needed of the relationships (and layer assignments) to place them.
 * What they refer to is in the index, so this only has where in there the
 * references of the list are.
 */
export interface Relations {
  /** Ascending */
  ids: number[];
  /** Which one of the references of the line is the first of the list, -1 if there is no list */
  listStarts: number[];
  listLengths: number[];
  /** Index of the argument with the list */
  positions: number[];
  /** Whether the line refers to elements */
  hasElements: boolean[];
  /**
   * References to other relationships (e.g. a space boundary's
   * CorrespondingBoundary), by the id of the line. Those are not copied as
   * dependencies; the reference is written as `$` in a part that lacks its
   * target. Few lines have one.
   */
  links: Map<number, { links: RelationLink[]; groups: number[] }>;
}

/** Adds the lines of a set to another one. */
export function addAll(target: LineSet, source: Iterable<number>) {
  for (const id of source) target.add(id);
}

/**
 * Adds a line and all that it needs. Stops at elements, to not pull in those of
 * other groups, which is why this is not `lines.collect`. That would also need
 * a set of its own for each call.
 */
export function collectDependencies(
  lines: LineResolver,
  id: number,
  found: LineSet,
  elements: Elements,
) {
  if (!found.add(id)) return;
  const next = [id];
  while (next.length > 0) {
    for (const reference of lines.index.getReferences(next.pop()!)) {
      if (!elements.has(reference) && found.add(reference)) {
        next.push(reference);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

/** Lines that point at what they are about, by the position of that argument */
const STYLE_TYPES = [
  ["IFCSTYLEDITEM", 0],
  ["IFCMATERIALDEFINITIONREPRESENTATION", 3],
] as const;

/** Reads what styles are for. The resolver keeps it. */
export async function warmUpStyles(lines: LineResolver) {
  for (const [type, position] of STYLE_TYPES) {
    await lines.getReferrers([], lines.getTypeCode(type), position);
  }
}

/** Adds the styles of the geometry and materials in a set. */
export async function resolveStyles(
  lines: LineResolver,
  fileIds: LineSet,
  elements: Elements,
) {
  for (const [type, position] of STYLE_TYPES) {
    const code = lines.getTypeCode(type);
    for (const id of await lines.getReferrers(fileIds, code, position)) {
      collectDependencies(lines, id, fileIds, elements);
    }
  }
}

// ---------------------------------------------------------------------------
// Relationships per group
// ---------------------------------------------------------------------------

/** Reads the lines that may change per group. */
export async function readRelations(
  lines: LineResolver,
  typeOf: (id: number) => RelationType,
  elements: Elements,
): Promise<Relations> {
  const relations: Relations = {
    ids: [],
    listStarts: [],
    listLengths: [],
    positions: [],
    hasElements: [],
    links: new Map(),
  };
  const ids: number[] = [];
  for (const id of lines.index.getAllLines()) {
    if (typeOf(id).list >= 0) ids.push(id);
  }
  await forEachLine(lines, ids, ({ ID: id, arguments: args }) => {
    const position = typeOf(id).list;
    if (args.length <= position) return;
    const isList = Array.isArray(args[position]);
    let start = -1;
    let count = 0;
    let hasElements = false;
    const links: RelationLink[] = [];
    args.forEach((argument, i) => {
      if (i === position && isList) start = count;
      const single = referenceIn(argument);
      if (
        single !== undefined &&
        single !== id &&
        !elements.has(single) &&
        typeOf(single).isRelation
      ) {
        links.push({ position: i, reference: single, index: count });
      }
      const references = referencesIn(argument);
      count += references.length;
      hasElements ||= references.some((reference) => elements.has(reference));
    });
    relations.ids.push(id);
    relations.positions.push(position);
    relations.listStarts.push(start);
    relations.listLengths.push(
      isList ? referencesIn(args[position]).length : 0,
    );
    relations.hasElements.push(hasElements);
    if (links.length > 0) relations.links.set(id, { links, groups: [] });
  });
  return relations;
}

/**
 * Adds each relationship that refers to elements to the groups that hold them,
 * with its list reduced to the elements of the group. A group only gets it if
 * it holds all the elements outside of the list, so no part points at an
 * element of another part (#374).
 * @param groups by the number that `elements` has
 */
export function placeRelations(
  lines: LineResolver,
  relations: Relations,
  groups: (GroupData | undefined)[],
  elements: Elements,
) {
  relations.ids.forEach((id, relation) => {
    if (!relations.hasElements[relation]) return;
    const references = lines.index.getReferences(id);
    const start = relations.listStarts[relation];
    const end = start + relations.listLengths[relation];
    const isInList = (i: number) => start >= 0 && i >= start && i < end;

    /** The elements of the list, by group */
    const listed = new Map<number, number[]>();
    /** The groups of the elements outside of the list */
    const required = new Set<number>();
    references.forEach((reference, i) => {
      const group = elements.get(reference);
      if (group === undefined) return;
      if (!isInList(i)) {
        required.add(group);
        return;
      }
      const kept = listed.get(group);
      if (kept) kept.push(reference);
      else listed.set(group, [reference]);
    });
    if (required.size > 1) return;

    const link = relations.links.get(id);
    for (const g of listed.size > 0 ? listed.keys() : required) {
      const group = groups[g];
      if (!group || (required.size > 0 && !required.has(g))) continue;
      const kept = listed.get(g);
      if (kept && kept.length < end - start) {
        const position = relations.positions[relation];
        group.rewrittenLines.set(id, [{ position, references: kept }]);
      }
      group.fileIds.add(id);
      link?.groups.push(g);
      // Only what this group's copy references: list members of other groups
      // are not pulled in (#372, #374). A list without elements stays as it is.
      references.forEach((reference, i) => {
        if (elements.has(reference) || (kept && isInList(i))) return;
        if (link?.links.some(({ index }) => index === i)) return;
        collectDependencies(lines, reference, group.fileIds, elements);
      });
    }
  });
}

/**
 * Writes `$` for a ref to another relationship that a group does not hold
 * (e.g. the CorrespondingBoundary of a space boundary whose partner went to
 * another part), so no part points at a missing line (#374).
 */
export function dropMissingRelations(
  relations: Relations,
  groups: (GroupData | undefined)[],
) {
  for (const [id, { links, groups: placed }] of relations.links) {
    for (const g of placed) {
      const { fileIds, rewrittenLines } = groups[g]!;
      const missing = links
        .filter(({ reference }) => !fileIds.has(reference))
        .map(({ position }) => ({ position, references: null }));
      if (missing.length === 0) continue;
      rewrittenLines.set(id, [...(rewrittenLines.get(id) ?? []), ...missing]);
    }
  }
}

// ---------------------------------------------------------------------------
// Lines that no part received (#375)
// ---------------------------------------------------------------------------

/**
 * Writes every line that no group received into the groups it fits, with its
 * dependencies: project level data (georeferencing, declarations, property
 * sets of spatial elements, groups of groups, currency relationships...) goes
 * to every group, like the spatial structure. A line that points at lines of
 * some groups only (e.g. material properties, or a layer assignment of
 * representations) goes to the groups that hold them, with its list filtered
 * to what each group holds. Relationships between elements of different
 * groups cannot be written anywhere without a dangling reference; they are
 * reported through `warn`.
 */
export function includeUnassigned(
  lines: LineResolver,
  relations: Relations,
  typeOf: (id: number) => RelationType,
  groups: GroupData[],
  elements: Elements,
  warn: (message: string, id: number, type?: string) => void,
) {
  if (groups.length === 0) return;

  const covered = lines.collect([]);
  for (const { fileIds } of groups) addAll(covered, fileIds);
  const groupCount = (id: number) =>
    groups.reduce((count, { fileIds }) => count + (fileIds.has(id) ? 1 : 0), 0);

  // Both are ascending, so the relationships are found on the way.
  let relation = 0;
  for (const id of lines.index.getAllLines()) {
    while (relations.ids[relation] < id) relation++;
    if (covered.has(id) || elements.has(id)) continue;
    // Pulled in as a dependency of an earlier unassigned line.
    if (groupCount(id) > 0) continue;
    const { name, isRewritten, list } = typeOf(id);
    const isRead = relations.ids[relation] === id;

    if (isRead && relations.hasElements[relation]) {
      warn(
        `#${id} (${name}) relates elements that are in different parts, so it is in none of them`,
        id,
        name,
      );
      continue;
    }
    // A config that returns no list index for a relationship type drops it.
    if (isRewritten && list < 0) continue;

    const references = Array.from(lines.index.getReferences(id));
    // A ref is local when only some groups hold it.
    const local = new Set(
      references.filter((reference) => {
        const count = groupCount(reference);
        return count > 0 && count < groups.length;
      }),
    );
    const start = isRead ? relations.listStarts[relation] : -1;
    const end = start < 0 ? -1 : start + relations.listLengths[relation];
    const listed = start < 0 ? [] : references.slice(start, end);
    const members = new Set(listed);
    const hasLocalMembers = listed.some((reference) => local.has(reference));

    let placed = false;
    for (const { fileIds, rewrittenLines } of groups) {
      // A list member of another group is left out of this group's copy.
      const fits = references.every(
        (reference) =>
          !local.has(reference) ||
          fileIds.has(reference) ||
          members.has(reference),
      );
      if (!fits) continue;

      if (hasLocalMembers) {
        const kept = listed.filter(
          (reference) => !local.has(reference) || fileIds.has(reference),
        );
        if (!kept.some((reference) => local.has(reference))) continue;
        if (kept.length < listed.length) {
          const position = relations.positions[relation];
          rewrittenLines.set(id, [{ position, references: kept }]);
        }
        fileIds.add(id);
        references.forEach((reference, i) => {
          if (i >= start && i < end) return;
          collectDependencies(lines, reference, fileIds, elements);
        });
      } else {
        collectDependencies(lines, id, fileIds, elements);
      }
      placed = true;
    }

    if (!placed) {
      warn(
        `#${id} (${name}) references lines that are in different parts, so it is in none of them`,
        id,
        name,
      );
    }
  }
}
