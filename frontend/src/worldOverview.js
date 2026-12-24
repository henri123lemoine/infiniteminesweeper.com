export async function fetchWorldOverview(signal) {
  const response = await fetch("/overview/world.png", { signal });
  if (!response.ok) throw new Error("World overview unavailable");
  const header = (name) => {
    const value = response.headers.get(name);
    if (value == null || !Number.isSafeInteger(Number(value))) {
      throw new Error("Invalid world overview metadata");
    }
    return Number(value);
  };
  const originX = header("X-Overview-Origin-X");
  const originY = header("X-Overview-Origin-Y");
  const scale = header("X-Overview-Chunks-Per-Pixel");
  if (scale <= 0) throw new Error("Invalid world overview scale");

  const url = URL.createObjectURL(await response.blob());
  const canvas = new Image();
  try {
    canvas.src = url;
    await canvas.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
  if (
    !canvas.naturalWidth ||
    !canvas.naturalHeight ||
    canvas.naturalWidth > 2048 ||
    canvas.naturalHeight > 2048 ||
    canvas.naturalWidth * canvas.naturalHeight > 1 << 20
  )
    throw new Error("Invalid world overview dimensions");
  return {
    canvas,
    originX,
    originY,
    widthChunks: canvas.naturalWidth * scale,
    heightChunks: canvas.naturalHeight * scale,
    lod: 1 / scale,
  };
}
