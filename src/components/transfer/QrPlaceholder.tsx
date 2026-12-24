const MATRIX_SIZE = 25;

function isFinderCell(
  row: number,
  col: number,
  originRow: number,
  originCol: number,
): boolean | null {
  const r = row - originRow;
  const c = col - originCol;
  if (r < 0 || c < 0 || r >= 7 || c >= 7) {
    return null;
  }
  const onOuterBorder = r === 0 || r === 6 || c === 0 || c === 6;
  const inInnerSquare = r >= 2 && r <= 4 && c >= 2 && c <= 4;
  return onOuterBorder || inInnerSquare;
}

function isQuietSeparator(row: number, col: number): boolean {
  const topLeft = row <= 7 && col <= 7 && (row === 7 || col === 7);
  const topRight = row <= 7 && col >= MATRIX_SIZE - 8 && (row === 7 || col === MATRIX_SIZE - 8);
  const bottomLeft = row >= MATRIX_SIZE - 8 && col <= 7 && (row === MATRIX_SIZE - 8 || col === 7);
  return topLeft || topRight || bottomLeft;
}

function isFilledCell(row: number, col: number): boolean {
  const tl = isFinderCell(row, col, 0, 0);
  if (tl !== null) return tl;

  const tr = isFinderCell(row, col, 0, MATRIX_SIZE - 7);
  if (tr !== null) return tr;

  const bl = isFinderCell(row, col, MATRIX_SIZE - 7, 0);
  if (bl !== null) return bl;

  if (isQuietSeparator(row, col)) return false;

  if (row === 6 || col === 6) {
    return (row + col) % 2 === 0;
  }

  // Deterministic alignment pattern in the lower-right corner
  if (row >= 16 && row <= 20 && col >= 16 && col <= 20) {
    const ar = row - 16;
    const ac = col - 16;
    return ar === 0 || ar === 4 || ac === 0 || ac === 4 || (ar === 2 && ac === 2);
  }

  // Deterministic preview-only module pattern
  const hash = (row * 31 + col * 17 + row * col * 7) % 13;
  return hash < 6;
}

const PREVIEW_CELLS: ReadonlyArray<{ row: number; col: number }> = (() => {
  const cells: Array<{ row: number; col: number }> = [];
  for (let row = 0; row < MATRIX_SIZE; row += 1) {
    for (let col = 0; col < MATRIX_SIZE; col += 1) {
      if (isFilledCell(row, col)) {
        cells.push({ row, col });
      }
    }
  }
  return cells;
})();

export interface QrPlaceholderProps {
  className?: string;
}

export function QrPlaceholder({ className = '' }: QrPlaceholderProps) {
  return (
    <figure className={`flex flex-col items-center gap-3 ${className}`}>
      <div className="w-full max-w-[280px] rounded-[10px] border border-line bg-surface p-5 sm:max-w-[304px] sm:p-6">
        <svg
          viewBox={`0 0 ${MATRIX_SIZE} ${MATRIX_SIZE}`}
          role="img"
          aria-label="QR code preview placeholder. Live QR codes are generated after backend integration."
          className="block h-auto w-full"
          shapeRendering="crispEdges"
        >
          <rect width={MATRIX_SIZE} height={MATRIX_SIZE} fill="#FFFFFF" />
          {PREVIEW_CELLS.map(({ row, col }) => (
            <rect key={`${row}-${col}`} x={col} y={row} width={1} height={1} fill="#17181A" />
          ))}
        </svg>
      </div>
      <figcaption className="text-center text-sm text-ink-muted">
        Placeholder QR code for visual preview (not scannable yet)
      </figcaption>
    </figure>
  );
}
