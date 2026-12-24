// World units per cell; also its size in CSS pixels at zoom 1.
export const CELL_SIZE = 32;

const NUMBER_COLORS = [
  "#0000FF",
  "#008000",
  "#FF0000",
  "#000080",
  "#800000",
  "#008080",
  "#000000",
  "#808080",
];

export function drawCell(ctx, x, y, size, isRevealed) {
  const borderWidth = Math.max(1, size * 0.08);
  const innerBorderWidth = Math.max(0.5, size * 0.04);

  if (isRevealed) {
    // Revealed cell - flat appearance
    ctx.fillStyle = "#e0e0e0";
    ctx.fillRect(x, y, size, size);

    // Subtle inset border
    ctx.fillStyle = "rgba(0, 0, 0, 0.15)";
    ctx.fillRect(x, y, size, borderWidth);
    ctx.fillRect(x, y, borderWidth, size);

    ctx.fillStyle = "rgba(255, 255, 255, 0.3)";
    ctx.fillRect(
      x + size - borderWidth,
      y + borderWidth,
      borderWidth,
      size - borderWidth
    );
    ctx.fillRect(
      x + borderWidth,
      y + size - borderWidth,
      size - borderWidth,
      borderWidth
    );
  } else {
    // Unrevealed cell - raised 3D appearance
    ctx.fillStyle = "#c0c0c0";
    ctx.fillRect(
      x + borderWidth,
      y + borderWidth,
      size - 2 * borderWidth,
      size - 2 * borderWidth
    );

    // Top and left highlights
    ctx.fillStyle = "#d4d4d4";
    ctx.fillRect(x, y, size, borderWidth);
    ctx.fillRect(x, y, borderWidth, size);

    ctx.fillStyle = "rgba(212, 212, 212, 0.6)";
    ctx.fillRect(
      x + borderWidth,
      y + borderWidth,
      size - 2 * borderWidth,
      innerBorderWidth
    );
    ctx.fillRect(
      x + borderWidth,
      y + borderWidth,
      innerBorderWidth,
      size - 2 * borderWidth
    );

    // Bottom and right shadows
    ctx.fillStyle = "#808080";
    ctx.fillRect(
      x + borderWidth,
      y + size - borderWidth,
      size - borderWidth,
      borderWidth
    );
    ctx.fillRect(
      x + size - borderWidth,
      y + borderWidth,
      borderWidth,
      size - borderWidth
    );

    ctx.fillStyle = "rgba(128, 128, 128, 0.6)";
    const innerShadowOffset = borderWidth + innerBorderWidth;
    ctx.fillRect(
      x + innerShadowOffset,
      y + size - innerShadowOffset,
      size - 2 * innerShadowOffset,
      innerBorderWidth
    );
    ctx.fillRect(
      x + size - innerShadowOffset,
      y + innerShadowOffset,
      innerBorderWidth,
      size - 2 * innerShadowOffset
    );

    // Corner highlights/shadows
    ctx.fillStyle = "#d4d4d4";
    ctx.fillRect(x, y, borderWidth, borderWidth);

    ctx.fillStyle = "#606060";
    ctx.fillRect(
      x + size - borderWidth,
      y + size - borderWidth,
      borderWidth,
      borderWidth
    );
  }
}

export function drawNumber(ctx, x, y, size, number, shadowScale = 1) {
  const fontSize = Math.max(8, size * 0.5);
  ctx.font = `bold ${fontSize}px monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = NUMBER_COLORS[number - 1];

  // Add subtle shadow
  ctx.shadowColor = "rgba(0, 0, 0, 0.2)";
  ctx.shadowBlur = shadowScale;
  ctx.shadowOffsetX = shadowScale / 2;
  ctx.shadowOffsetY = shadowScale / 2;

  ctx.fillText(number.toString(), x + size / 2, y + size / 2 + 1.5);
  ctx.shadowColor = "transparent";
}
