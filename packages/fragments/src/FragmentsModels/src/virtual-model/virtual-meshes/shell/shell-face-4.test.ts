import { describe, expect, test } from "vitest";
// Loaded first: the mesh managers and the controllers import each other,
// and the cycle only resolves when entered from the controllers.
import "../../virtual-controllers";
import { ShellFace4 } from "./shell-face-4";
import { TileData } from "../types";

// Issue #385: a face with four points and one inward corner was split along
// the diagonal outside of it when that corner was the first or the third
// point, so one of its two triangles was drawn outside the outline.

// The x and y of the four points, counterclockwise, and the area they enclose.
const FACES: [shape: string, points: number[], area: number][] = [
  ["rectangle", [0, 0, 4, 0, 4, 3, 0, 3], 12],
  ["concave face", [0, 0, 4, 0, 1, 1, 0, 4], 4],
  ["face with three points in a line", [0, 0, 4, 0, 2, 2, 0, 4], 8],
];

const COUNTERCLOCKWISE = ["0123", "1230", "2301", "3012"];
const CLOCKWISE = ["3210", "2103", "1032", "0321"];

/** The area of each triangle drawn for the face, negative if clockwise. */
function drawnAreas(points: number[], order: string) {
  const position = new Float32Array(12);
  const index = new Uint16Array(6);
  const mesh = {
    positionBuffer: position,
    indexBuffer: index,
    normalBuffer: new Int16Array(12),
    faceIdBuffer: new Uint32Array(4),
  } as unknown as TileData;
  const sizes = {
    vertices: 0,
    indices: 0,
    verticesAmount: 0,
    normals: 0,
    normalsAmount: 0,
  };
  const data = new Float32Array(12);
  for (let i = 0; i < 4; i++) data.set(points.slice(i * 2, i * 2 + 2), i * 3);
  const indices = new Uint16Array(Array.from(order, Number));
  ShellFace4.create(indices, data, new Int16Array(12), 0, mesh, sizes, 1);

  const areas: number[] = [];
  for (let i = 0; i < sizes.indices; i += 3) {
    const [a, b, c] = [index[i] * 3, index[i + 1] * 3, index[i + 2] * 3];
    const abx = position[b] - position[a];
    const aby = position[b + 1] - position[a + 1];
    const acx = position[c] - position[a];
    const acy = position[c + 1] - position[a + 1];
    areas.push((abx * acy - acx * aby) / 2);
  }
  return areas;
}

describe("faces with four points (issue #385)", () => {
  describe.each(FACES)("%s", (_shape, points, area) => {
    test.each([...COUNTERCLOCKWISE, ...CLOCKWISE])(
      "is drawn inside its outline, points in order %s",
      (order) => {
        const facing = CLOCKWISE.includes(order) ? -1 : 1;
        const areas = drawnAreas(points, order).map((value) => value * facing);
        // No triangle is turned over, and together they are as big as the face.
        expect(Math.min(...areas)).toBeGreaterThanOrEqual(0);
        expect(areas.reduce((sum, value) => sum + value, 0)).toBe(area);
      },
    );
  });
});
