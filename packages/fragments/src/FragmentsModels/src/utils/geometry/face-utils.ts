import * as THREE from "three";

export class FaceUtils {
  /**
   * The unit normal of a planar polygon by Newell's method, using all its
   * points, so collinear runs (e.g. its first three points) do not matter.
   * @param points - x, y, z of each point, one after the other.
   * @param count - How many points of `points` form the polygon.
   * @param result - Where to write the normal.
   */
  static getPolygonNormal(
    points: ArrayLike<number>,
    count: number,
    result: THREE.Vector3,
  ) {
    let nx = 0;
    let ny = 0;
    let nz = 0;
    for (let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      const x1 = points[i * 3];
      const y1 = points[i * 3 + 1];
      const z1 = points[i * 3 + 2];
      const x2 = points[j * 3];
      const y2 = points[j * 3 + 1];
      const z2 = points[j * 3 + 2];
      nx += (y1 - y2) * (z1 + z2);
      ny += (z1 - z2) * (x1 + x2);
      nz += (x1 - x2) * (y1 + y2);
    }
    return result.set(nx, ny, nz).normalize();
  }

  static getEarcutDimensions(normal: THREE.Vector3) {
    // Project points in 2D for earcut algorithm, which only works in 2D

    const absX = Math.abs(normal.x);
    const absY = Math.abs(normal.y);
    const absZ = Math.abs(normal.z);

    const xDim = 0;
    const yDim = 1;
    const zDim = 2;

    // Use `>=` so that faces whose normal has two equal components
    // (e.g. a 45° slope with normal (0, ±√2/2, ±√2/2)) still pick a
    // dominant axis instead of falling through to the X-axis branch,
    // which would project onto a plane parallel to the face and collapse
    // it to a 1D line — earcut would then emit zero triangles.
    const isMostlyHorizontal = absZ >= absX && absZ >= absY;
    if (isMostlyHorizontal) {
      const lookingUp = normal.z > 0;
      if (lookingUp) {
        return [xDim, yDim];
      }
      return [yDim, xDim];
    }

    const isMostlyLookingToY = absY >= absX && absY >= absZ;
    if (isMostlyLookingToY) {
      const isLookingYPositive = normal.y > 0;
      if (isLookingYPositive) {
        return [zDim, xDim];
      }
      return [xDim, zDim];
    }

    // At this point, we know that the normal is mostly looking to the X axis

    const isLookingXPositive = normal.x > 0;
    if (isLookingXPositive) {
      return [yDim, zDim];
    }

    return [zDim, yDim];
  }
}
