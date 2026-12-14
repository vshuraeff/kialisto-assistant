/** Grid units: the grid has 24 columns, and y counts down. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const COLUMNS = 24;

export interface Placement {
  box: Box;
  /** Every box that starts here or below moves down by the height of the new one. Absent when nothing has to move. */
  pushFrom?: number;
}

export const bottom = ({ y, height }: Box) => y + height;

function overlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < bottom(b) && b.y < bottom(a);
}

function fits(box: Box, boxes: readonly Box[]): boolean {
  return box.x >= 0 && box.x + box.width <= COLUMNS && !boxes.some((other) => overlap(box, other));
}

/** The first line from `y` on that no box crosses. */
function freeLine(y: number, boxes: readonly Box[]): number {
  const crossing = boxes.filter((box) => box.y < y && bottom(box) > y);
  return crossing.length > 0 ? freeLine(Math.max(...crossing.map(bottom)), boxes) : y;
}

function onNewLine(y: number, boxes: readonly Box[], size: { width: number; height: number }): Placement {
  const line = freeLine(y, boxes);
  const mustMove = boxes.some((box) => box.y >= line);
  return { box: { x: 0, y: line, ...size }, ...(mustMove && { pushFrom: line }) };
}

/** The place right of `anchor` when it is free, else a new line below it. Without an anchor the last box is taken. */
export function placeAfter(
  boxes: readonly Box[],
  anchor: Box | undefined,
  size: { width: number; height: number }
): Placement {
  const last =
    anchor ?? boxes.reduce<Box | undefined>((a, b) => (a && (a.y - b.y || a.x - b.x) > 0 ? a : b), undefined);
  if (!last) {
    return { box: { x: 0, y: 0, ...size } };
  }
  const beside = { x: last.x + last.width, y: last.y, ...size };
  return fits(beside, boxes) ? { box: beside } : onNewLine(bottom(last), boxes, size);
}

/** `others` are the boxes without this one. A box that grows over its neighbor gets a line of its own. */
export function resize(box: Box, others: readonly Box[], width: number): Placement {
  const size = { width, height: box.height };
  const same = { ...box, width };
  if (width <= box.width || fits(same, others)) {
    return { box: same };
  }
  return onNewLine(box.x === 0 ? box.y : bottom(box), others, size);
}

/** Puts boxes in rows in reading order. A row is filled up by the boxes without a fixed width and is equally high. */
export function packRows(items: ReadonlyArray<{ width: number; height: number; isFixed: boolean }>): Box[] {
  const rows: Array<Array<(typeof items)[number]>> = [];
  let used = COLUMNS;
  for (const item of items) {
    if (used + item.width > COLUMNS) {
      rows.push([]);
      used = 0;
    }
    rows[rows.length - 1].push(item);
    used += item.width;
  }
  let y = 0;
  return rows.flatMap((row) => {
    const height = Math.max(...row.map((item) => item.height));
    const widths = fillRow(row);
    const boxes = row.map((_, index) => ({
      x: widths.slice(0, index).reduce((sum, width) => sum + width, 0),
      y,
      width: widths[index],
      height,
    }));
    y += height;
    return boxes;
  });
}

function fillRow(row: ReadonlyArray<{ width: number; isFixed: boolean }>): number[] {
  const sum = (items: typeof row) => items.reduce((total, { width }) => total + width, 0);
  const flexible = row.filter(({ isFixed }) => !isFixed);
  let free = COLUMNS - sum(row);
  const factor = flexible.length > 0 ? 1 + free / sum(flexible) : 1;
  const widths = row.map(({ width, isFixed }) => (isFixed ? width : Math.floor(width * factor)));
  free = COLUMNS - widths.reduce((total, width) => total + width, 0);
  return widths.map((width, index) => (!row[index].isFixed && free-- > 0 ? width + 1 : width));
}
