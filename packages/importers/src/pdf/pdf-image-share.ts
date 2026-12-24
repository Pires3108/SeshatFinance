import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';

/** Affine matrix [a, b, c, d, e, f], as PDF writes it. */
type Matrix = readonly [number, number, number, number, number, number];
type Box = readonly [number, number, number, number];

const identity: Matrix = [1, 0, 0, 1, 0, 0];

function matrixOf(value: unknown): Matrix | null {
  if (value === null || value === undefined) return null;
  const numbers = Array.from(value as ArrayLike<unknown>);
  return numbers.length === 6 &&
    numbers.every((entry) => typeof entry === 'number')
    ? (numbers as unknown as Matrix)
    : null;
}

function multiply(outer: Matrix, inner: Matrix): Matrix {
  return [
    outer[0] * inner[0] + outer[2] * inner[1],
    outer[1] * inner[0] + outer[3] * inner[1],
    outer[0] * inner[2] + outer[2] * inner[3],
    outer[1] * inner[2] + outer[3] * inner[3],
    outer[0] * inner[4] + outer[2] * inner[5] + outer[4],
    outer[1] * inner[4] + outer[3] * inner[5] + outer[5],
  ];
}

/** Area of an image (the unit square) under the matrix, inside the page. */
function areaInside(matrix: Matrix, page: Box): number {
  const [a, b, c, d, e, f] = matrix;
  const xs = [e, e + a, e + c, e + a + c];
  const ys = [f, f + b, f + d, f + b + d];
  const width =
    Math.min(Math.max(...xs), page[2]) - Math.max(Math.min(...xs), page[0]);
  const height =
    Math.min(Math.max(...ys), page[3]) - Math.max(Math.min(...ys), page[1]);
  return width > 0 && height > 0 ? width * height : 0;
}

/** Matrices of images the library grouped into one operation. */
function groupedMatrices(value: unknown): Matrix[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const matrix = matrixOf(
      (entry as Readonly<{ transform?: unknown }> | null)?.transform,
    );
    return matrix === null ? [] : [matrix];
  });
}

function repeatedMatrices(
  scale: readonly [number, number, number, number],
  positions: unknown,
): Matrix[] {
  const values = Array.from(positions as ArrayLike<number>);
  const matrices: Matrix[] = [];
  for (let index = 0; index + 1 < values.length; index += 2) {
    matrices.push([...scale, values[index] ?? 0, values[index + 1] ?? 0]);
  }
  return matrices;
}

/**
 * Share of the page covered by images (ADR-052). Overlapping images count
 * twice, so the share is never understated for a scan cut into strips.
 */
export function imageShareOf(
  operators: Readonly<{
    fnArray: readonly number[];
    argsArray: readonly unknown[];
  }>,
  page: Box,
): number {
  const pageArea = (page[2] - page[0]) * (page[3] - page[1]);
  if (!(pageArea > 0)) return 0;
  let current = identity;
  const stack: Matrix[] = [];
  let covered = 0;
  const cover = (matrices: readonly Matrix[]): void => {
    for (const matrix of matrices) {
      covered += areaInside(multiply(current, matrix), page);
    }
  };
  operators.fnArray.forEach((operator, index) => {
    const args = (operators.argsArray[index] ?? []) as readonly unknown[];
    switch (operator) {
      case OPS.save:
        stack.push(current);
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        current = stack.pop() ?? identity;
        break;
      case OPS.transform:
        current = multiply(current, matrixOf(args) ?? identity);
        break;
      case OPS.paintFormXObjectBegin:
        stack.push(current);
        current = multiply(current, matrixOf(args[0]) ?? identity);
        break;
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
      case OPS.paintSolidColorImageMask:
        cover([identity]);
        break;
      case OPS.paintImageXObjectRepeat:
        cover(
          repeatedMatrices([Number(args[1]), 0, 0, Number(args[2])], args[3]),
        );
        break;
      case OPS.paintImageMaskXObjectRepeat:
        cover(
          repeatedMatrices(
            [
              Number(args[1]),
              Number(args[2]),
              Number(args[3]),
              Number(args[4]),
            ],
            args[5],
          ),
        );
        break;
      case OPS.paintInlineImageXObjectGroup:
        cover(groupedMatrices(args[1]));
        break;
      case OPS.paintImageMaskXObjectGroup:
        cover(groupedMatrices(args[0]));
        break;
      default:
        break;
    }
  });
  return Math.min(covered / pageArea, 1);
}
