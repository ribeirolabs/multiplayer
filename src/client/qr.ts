import { encode } from "uqr";

/** Clear squares around the code, as many as cameras are promised. */
const BORDER = 4;

/**
 * A text as a QR code: `path` goes in an SVG whose `viewBox` is
 * `0 0 ${size} ${size}`. Draw it dark on light, or some cameras miss it.
 */
export function qrCode(text: string): { size: number; path: string } {
  const { size, data } = encode(text, { ecc: "M", border: BORDER });
  const path = data
    .flatMap((row, y) =>
      row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")),
    )
    .join("");
  return { size, path };
}
