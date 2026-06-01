// Half-block drawing — a faithful port of Moebius's doc.js get_half_block /
// set_half_block / optimize_block. Pure: callers pass an `at(x,y)` reader and a
// `change(x,y,code,fg,bg)` mutator (which records undo on our side), so this is
// unit-testable headlessly.
//
// In half-block mode the canvas is treated as columns × (rows*2) "pixels":
// each text cell holds two stacked half-pixels, encoded with the glyphs
// 219 (█ both), 223 (▀ upper), 220 (▄ lower), 32 (space, neither).

export interface Cell {
  code: number;
  fg: number;
  bg: number;
}
export type At = (x: number, y: number) => Cell | undefined;
export type Change = (x: number, y: number, code: number, fg: number, bg: number) => void;

export interface HalfBlock {
  x: number;
  y: number;
  text_y: number;
  is_top: boolean;
  is_blocky: boolean;
  is_vertically_blocky: boolean;
  upper_block_color: number;
  lower_block_color: number;
  fg: number;
  bg: number;
}

export function getHalfBlock(at: At, x: number, y: number): HalfBlock {
  const text_y = Math.floor(y / 2);
  const is_top = y % 2 === 0;
  const block = at(x, text_y)!;
  let upper_block_color = 0;
  let lower_block_color = 0;
  let is_blocky = false;
  let is_vertically_blocky = false;
  switch (block.code) {
    case 0:
    case 32:
    case 255:
      upper_block_color = block.bg;
      lower_block_color = block.bg;
      is_blocky = true;
      break;
    case 220:
      upper_block_color = block.bg;
      lower_block_color = block.fg;
      is_blocky = true;
      break;
    case 223:
      upper_block_color = block.fg;
      lower_block_color = block.bg;
      is_blocky = true;
      break;
    case 219:
      upper_block_color = block.fg;
      lower_block_color = block.fg;
      is_blocky = true;
      break;
    case 221:
    case 222:
      is_vertically_blocky = true;
      break;
    default:
      if (block.fg === block.bg) {
        is_blocky = true;
        upper_block_color = block.fg;
        lower_block_color = block.fg;
      }
  }
  return {
    x,
    y,
    text_y,
    is_blocky,
    is_vertically_blocky,
    upper_block_color,
    lower_block_color,
    is_top,
    fg: block.fg,
    bg: block.bg,
  };
}

export function optimizeBlock(at: At, change: Change, x: number, y: number): void {
  const block = at(x, y)!;
  if (block.fg === 0) {
    if (block.bg === 0 || block.code === 219) {
      change(x, y, 32, 7, 0);
    } else {
      switch (block.code) {
        case 220:
          change(x, y, 223, block.bg, block.fg);
          break;
        case 223:
          change(x, y, 220, block.bg, block.fg);
          break;
      }
    }
  }
}

export function setHalfBlock(
  at: At,
  change: Change,
  columns: number,
  rows: number,
  x: number,
  y: number,
  col: number
): void {
  if (x < 0 || x >= columns || y < 0 || y >= rows * 2) {
    return;
  }
  const block = getHalfBlock(at, x, y);
  if (block.is_blocky) {
    if (
      (block.is_top && block.lower_block_color === col) ||
      (!block.is_top && block.upper_block_color === col)
    ) {
      change(x, block.text_y, 219, col, 0);
    } else if (block.is_top) {
      change(x, block.text_y, 223, col, block.lower_block_color);
    } else {
      change(x, block.text_y, 220, col, block.upper_block_color);
    }
  } else if (block.is_top) {
    change(x, block.text_y, 223, col, block.bg);
  } else {
    change(x, block.text_y, 220, col, block.bg);
  }
  optimizeBlock(at, change, x, block.text_y);
}
