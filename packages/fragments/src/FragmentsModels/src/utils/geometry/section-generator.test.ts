import { describe, expect, test } from "vitest";
import * as THREE from "three";
import { SectionGenerator } from "./section-generator";

// Issue #371: computeFill triangulated every closed contour on its own, so the
// inner contour of a section with an opening was filled on top of the outer
// one instead of being cut out.

/** Segment buffer (two points per segment) of closed square loops at z = 0. */
function squares(sizes: number[]) {
  const values: number[] = [];
  for (const size of sizes) {
    const h = size / 2;
    const corners = [
      [-h, -h],
      [h, -h],
      [h, h],
      [-h, h],
    ];
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = corners[i];
      const [x2, y2] = corners[(i + 1) % 4];
      values.push(x1, y1, 0, x2, y2, 0);
    }
  }
  return new Float32Array(values);
}

function fillArea(sizes: number[]) {
  const generator = new SectionGenerator();
  generator.plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
  const buffer = squares(sizes);
  const pointCount = buffer.length / 3;
  const indices = generator.createFills(buffer, [pointCount]);
  const p = (i: number) =>
    new THREE.Vector3(buffer[i * 3], buffer[i * 3 + 1], buffer[i * 3 + 2]);
  let area = 0;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    area += new THREE.Triangle(
      p(indices[i]),
      p(indices[i + 1]),
      p(indices[i + 2]),
    ).getArea();
  }
  return area;
}

describe("SectionGenerator fills (issue #371)", () => {
  test("a single contour is filled", () => {
    expect(fillArea([10])).toBeCloseTo(100, 3);
  });

  test("an inner contour is a hole", () => {
    expect(fillArea([10, 6])).toBeCloseTo(64, 3);
  });

  test("a contour inside a hole is filled again", () => {
    expect(fillArea([10, 6, 2])).toBeCloseTo(68, 3);
  });

  test("nestContours pairs each hole with the contour around it", () => {
    const points: { [index: number]: [number, number] } = {};
    const loop = (first: number, h: number, cx = 0) => {
      const corners: [number, number][] = [
        [cx - h, -h],
        [cx + h, -h],
        [cx + h, h],
        [cx - h, h],
      ];
      corners.forEach((corner, i) => {
        points[first + i] = corner;
      });
      return [first, first + 1, first + 2, first + 3];
    };
    const outerA = loop(0, 5);
    const holeA = loop(4, 3);
    const outerB = loop(8, 2, 20);
    const nested = SectionGenerator.nestContours(
      [holeA, outerB, outerA],
      points,
    );
    expect(nested).toHaveLength(2);
    const a = nested.find(({ outer }) => outer === outerA)!;
    const b = nested.find(({ outer }) => outer === outerB)!;
    expect(a.holes).toEqual([holeA]);
    expect(b.holes).toEqual([]);
  });
});
