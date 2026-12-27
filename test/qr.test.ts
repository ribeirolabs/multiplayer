import jsQR from "jsqr";
import { expect, it } from "vitest";
import { qrCode } from "../src/client/qr";

const LINK = "https://example.com/some-game/?room=AB2C";
const SCALE = 4;

/** Paints the path's squares and reads them like a camera would. */
function scan({ size, path }: { size: number; path: string }) {
  const side = size * SCALE;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (const [, x, y] of path.matchAll(/M(\d+) (\d+)h1v1h-1z/g))
    for (let row = 0; row < SCALE; row++)
      for (let col = 0; col < SCALE; col++) {
        const at =
          ((Number(y) * SCALE + row) * side + Number(x) * SCALE + col) * 4;
        pixels.fill(0, at, at + 3);
      }
  return jsQR(pixels, side, side)?.data;
}

it("reads back as the same link", () => {
  expect(scan(qrCode(LINK))).toBe(LINK);
});

it("reads back text with accents", () => {
  expect(scan(qrCode("https://example.com/?sala=AÇÃO"))).toBe(
    "https://example.com/?sala=AÇÃO",
  );
});

it("keeps four clear squares on every side", () => {
  const { size, path } = qrCode(LINK);
  const spots = [...path.matchAll(/M(\d+) (\d+)/g)].flatMap(([, x, y]) => [
    Number(x),
    Number(y),
  ]);
  expect(Math.min(...spots)).toBe(4);
  expect(Math.max(...spots)).toBe(size - 5);
});
