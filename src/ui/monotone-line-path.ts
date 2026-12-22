/**
 * The monotone cubic every line chart in this repository draws through its stored
 * points.
 *
 * It lived inside `src/ui/chart-geometry.ts` until the Psychoscript window needed
 * the usage step geometry: that module imports `src/ui/format.ts` for its token
 * palette, and `format.ts` reaches `Intl` through `toLocaleString`, which the
 * window VM lacks. A pure path writer has no business in a module that knows a
 * palette, so it has a module of its own and `chart-geometry.ts` re-exports it
 * under the same name. The web dashboard's behaviour is unchanged: this is the
 * same code, moved — and `tests/gui.import-graph.test.ts:132-136` keeps it here,
 * because the browser layer may import only `src/ui`, `src/contracts` and the
 * public library, never `src/shared`.
 */

/** A coordinate as SVG writes it: two decimals, never `NaN`. */
function coordinate(value: number): string {
  return (Number.isFinite(value) ? value : 0).toFixed(2);
}

/**
 * Fritsch–Carlson monotone cubic: smooth where the data allows it and flat at
 * local extrema, so a curve never overshoots or invents a negative value.
 */
function monotoneTangents(xs: number[], ys: number[]): number[] {
  const count = xs.length;
  const dx: number[] = [];
  const slope: number[] = [];
  const tangent = new Array<number>(count).fill(0);
  for (let index = 0; index < count - 1; index += 1) {
    const width = (xs[index + 1] as number) - (xs[index] as number);
    dx.push(width);
    slope.push(width > 0 ? ((ys[index + 1] as number) - (ys[index] as number)) / width : 0);
  }
  if (count === 2) {
    tangent[0] = slope[0] as number;
    tangent[1] = slope[0] as number;
    return tangent;
  }
  tangent[0] = slope[0] as number;
  tangent[count - 1] = slope[count - 2] as number;
  for (let index = 1; index < count - 1; index += 1) {
    const previous = slope[index - 1] as number;
    const current = slope[index] as number;
    if (previous === 0 || current === 0 || previous * current < 0) {
      tangent[index] = 0;
      continue;
    }
    const w1 = 2 * (dx[index] as number) + (dx[index - 1] as number);
    const w2 = (dx[index] as number) + 2 * (dx[index - 1] as number);
    tangent[index] = (w1 + w2) / (w1 / previous + w2 / current);
  }
  // Clamp tangents to the Fritsch–Carlson circle of monotonicity.
  for (let index = 0; index < count - 1; index += 1) {
    const current = slope[index] as number;
    if (current === 0) {
      tangent[index] = 0;
      tangent[index + 1] = 0;
      continue;
    }
    const alpha = (tangent[index] as number) / current;
    const beta = (tangent[index + 1] as number) / current;
    const magnitude = alpha * alpha + beta * beta;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangent[index] = scale * alpha * current;
      tangent[index + 1] = scale * beta * current;
    }
  }
  return tangent;
}

/**
 * Fritsch–Carlson monotone cubic path shared by the usage rate and cost
 * overlays; it never overshoots between measured points.
 */
export function toMonotoneLinePath(points: readonly { x: number; y: number }[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) return toLinePath([...points]);
  for (let index = 1; index < points.length; index += 1) {
    if (!((points[index] as { x: number }).x > (points[index - 1] as { x: number }).x)) {
      return toLinePath([...points]);
    }
  }
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const tangents = monotoneTangents(xs, ys);
  let path = `M ${coordinate(xs[0] as number)} ${coordinate(ys[0] as number)}`;
  for (let index = 0; index < points.length - 1; index += 1) {
    const x0 = xs[index] as number;
    const x1 = xs[index + 1] as number;
    const y0 = ys[index] as number;
    const y1 = ys[index + 1] as number;
    const third = (x1 - x0) / 3;
    path += ` C ${coordinate(x0 + third)} ${coordinate(y0 + (tangents[index] as number) * third)} ${coordinate(x1 - third)} ${coordinate(y1 - (tangents[index + 1] as number) * third)} ${coordinate(x1)} ${coordinate(y1)}`;
  }
  return path;
}

/** SVG path for a polyline run. */
export function toLinePath(points: { x: number; y: number }[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    const only = points[0] as { x: number; y: number };
    return `M ${only.x.toFixed(2)} ${only.y.toFixed(2)}`;
  }
  return points
    .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
    .join(" ");
}
