// Pure geometry/fill helpers for the drawing tools. No DOM, no shared state.
// Shape functions return coordinate lists in an abstract integer grid so the
// caller can apply them either at character resolution (y = row) or half-block
// resolution (y = row*2) — exactly as Moebius does.

export interface Pt {
  x: number;
  y: number;
}
export interface Dims {
  columns: number;
  rows: number;
}

/** Cells along a line from (x0,y0) to (x1,y1) inclusive (Moebius's Bresenham). */
export function lineCoords(x0: number, y0: number, x1: number, y1: number): Pt[] {
  const dx = Math.abs(x1 - x0);
  const sx = x0 < x1 ? 1 : -1;
  const dy = Math.abs(y1 - y0);
  const sy = y0 < y1 ? 1 : -1;
  let err = (dx > dy ? dx : -dy) / 2;
  const out: Pt[] = [];
  const limit = dx + dy + 2;
  for (let n = 0; n <= limit; n++) {
    out.push({ x: x0, y: y0 });
    if (x0 === x1 && y0 === y1) {
      break;
    }
    const e2 = err;
    if (e2 > -dx) {
      err -= dy;
      x0 += sx;
    }
    if (e2 < dy) {
      err += dx;
      y0 += sy;
    }
  }
  return out;
}

function bounds(x0: number, y0: number, x1: number, y1: number) {
  return {
    minX: Math.min(x0, x1),
    maxX: Math.max(x0, x1),
    minY: Math.min(y0, y1),
    maxY: Math.max(y0, y1),
  };
}

export function rectFilledCoords(x0: number, y0: number, x1: number, y1: number): Pt[] {
  const { minX, maxX, minY, maxY } = bounds(x0, y0, x1, y1);
  const out: Pt[] = [];
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      out.push({ x, y });
    }
  }
  return out;
}

export function rectOutlineCoords(x0: number, y0: number, x1: number, y1: number): Pt[] {
  const { minX, maxX, minY, maxY } = bounds(x0, y0, x1, y1);
  const out: Pt[] = [];
  for (let x = minX; x <= maxX; x++) {
    out.push({ x, y: minY });
    if (maxY !== minY) {
      out.push({ x, y: maxY });
    }
  }
  for (let y = minY + 1; y < maxY; y++) {
    out.push({ x: minX, y });
    if (maxX !== minX) {
      out.push({ x: maxX, y });
    }
  }
  return out;
}

function ellipseTest(x0: number, y0: number, x1: number, y1: number) {
  const { minX, maxX, minY, maxY } = bounds(x0, y0, x1, y1);
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const cx = minX + (w - 1) / 2;
  const cy = minY + (h - 1) / 2;
  const rx = w / 2;
  const ry = h / 2;
  const inside = (x: number, y: number) =>
    ((x - cx) * (x - cx)) / (rx * rx) + ((y - cy) * (y - cy)) / (ry * ry) <= 1;
  return { minX, maxX, minY, maxY, inside };
}

export function ellipseFilledCoords(x0: number, y0: number, x1: number, y1: number): Pt[] {
  const { minX, maxX, minY, maxY, inside } = ellipseTest(x0, y0, x1, y1);
  const out: Pt[] = [];
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (inside(x, y)) {
        out.push({ x, y });
      }
    }
  }
  return out;
}

export function ellipseOutlineCoords(x0: number, y0: number, x1: number, y1: number): Pt[] {
  const { minX, maxX, minY, maxY, inside } = ellipseTest(x0, y0, x1, y1);
  const out: Pt[] = [];
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!inside(x, y)) {
        continue;
      }
      // Border cell: inside but with at least one 4-neighbour outside.
      if (
        !inside(x - 1, y) ||
        !inside(x + 1, y) ||
        !inside(x, y - 1) ||
        !inside(x, y + 1)
      ) {
        out.push({ x, y });
      }
    }
  }
  return out;
}

export interface CellData {
  code: number;
  fg: number;
  bg: number;
}
export interface BlockGrid {
  columns: number;
  rows: number;
  data: CellData[];
}

/**
 * Copy a rectangular region (inclusive, clamped to the grid) into a standalone
 * block grid. Cells are deep-copied so later edits to the source don't mutate
 * the copy (e.g. the clipboard).
 */
export function extractBlocks(
  data: CellData[],
  columns: number,
  rows: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): BlockGrid {
  const sx = Math.max(0, Math.min(x0, x1));
  const sy = Math.max(0, Math.min(y0, y1));
  const dx = Math.min(columns - 1, Math.max(x0, x1));
  const dy = Math.min(rows - 1, Math.max(y0, y1));
  const cols = dx - sx + 1;
  const rws = dy - sy + 1;
  const out: CellData[] = new Array(cols * rws);
  for (let y = sy, i = 0; y <= dy; y++) {
    for (let x = sx; x <= dx; x++, i++) {
      const b = data[y * columns + x];
      out[i] = { code: b.code, fg: b.fg, bg: b.bg };
    }
  }
  return { columns: cols, rows: rws, data: out };
}

/** Whether two cells match for flood-fill purposes (glyph + colour). */
export function cellsMatch(
  a: { code: number; fg: number; bg: number },
  b: { code: number; fg: number; bg: number }
): boolean {
  return a.code === b.code && a.fg === b.fg && a.bg === b.bg;
}

/**
 * 4-connected flood fill from `start`, returning every contiguous cell that
 * matches the start cell's glyph+colour. `get(i)` reads a cell.
 */
export function floodFill(
  d: Dims,
  start: number,
  get: (i: number) => { code: number; fg: number; bg: number }
): number[] {
  const target = get(start);
  const seen = new Set<number>();
  const stack = [start];
  const out: number[] = [];
  while (stack.length) {
    const i = stack.pop()!;
    if (seen.has(i)) {
      continue;
    }
    seen.add(i);
    if (!cellsMatch(get(i), target)) {
      continue;
    }
    out.push(i);
    const x = i % d.columns;
    const y = Math.floor(i / d.columns);
    if (x > 0) stack.push(i - 1);
    if (x < d.columns - 1) stack.push(i + 1);
    if (y > 0) stack.push(i - d.columns);
    if (y < d.rows - 1) stack.push(i + d.columns);
  }
  return out;
}
