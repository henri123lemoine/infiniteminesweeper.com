import { CELL_SIZE, drawCell, drawNumber } from "./cellArt.js";
import { CanvasRenderer } from "./CanvasRenderer.js";
import { CELL_MINE, CELL_REVEALED, cellAdjacency } from "./cellStore.js";
import { TILE_SIZE, visibleRegion } from "./overviewGeometry.js";
import { getSpriteSheet, spriteIndex } from "./sprites/index.js";
import { CHUNK } from "./useGameState.js";

// The GPU keeps one texel per cell, in a texture that wraps around: chunk
// (x, y) lives at (x mod n, y mod n). Each screen pixel looks up the cells it
// covers, so the cost of a frame doesn't depend on the zoom, and the mipmaps of
// the cell faces shrink them without any switch between levels of detail.

const FACE_SIZE = 256;
const FACE_COUNT = 10; // unrevealed, blank, 1 to 8
const SPRITE_SIZE = 32;
const FIRST_SPRITE = FACE_COUNT;
const MINE = FIRST_SPRITE + spriteIndex("mine");

// Coarse map tiles stand in for chunks that haven't arrived.
const STAND_IN_LEVEL = 2;
const TILE_CELLS = TILE_SIZE << STAND_IN_LEVEL;
const TILE_CHUNKS = TILE_CELLS / CHUNK;

const FADE_MS = 200;
const UPLOAD_BUDGET_MS = 4;
const PLAYERS_MIN_PX = 12; // per cell; they fade in over the next few pixels

const VERTEX = `#version 300 es
layout(location = 0) in vec2 corner;
uniform vec4 rect; // left, bottom, right, top in clip space
out vec2 uv;
void main() {
  uv = corner;
  gl_Position = vec4(mix(rect.xy, rect.zw, corner), 0, 1);
}`;

const SAMPLE_SPRITE = `
uniform highp sampler2DArray sprites;
uniform float cellPx;
// Keeps magnified pixel art crisp, with its edges antialiased.
vec4 sampleSprite(vec2 uv, float index) {
  const float size = ${SPRITE_SIZE}.0;
  vec2 texel = uv * size;
  vec2 seam = floor(texel + 0.5);
  float zoom = cellPx / size;
  if (zoom > 1.0) texel = seam + clamp((texel - seam) * zoom, -0.5, 0.5);
  return textureLod(sprites, vec3(texel / size, index), max(0.0, -log2(zoom) - 0.4));
}`;

const BOARD_FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2D cells;
uniform highp sampler2DArray faces;
uniform highp sampler2D status; // per chunk: how much of it and its stand-in shows
uniform highp sampler2D standIns;
uniform ivec2 originCell;
uniform vec2 originOffset;
uniform float height;
uniform int mask;
uniform float faceLod;
out vec4 color;
${SAMPLE_SPRITE}

vec3 face(vec2 uv, int index) {
  return textureLod(faces, vec3(uv, index), faceLod).rgb;
}

vec3 cellColor(ivec2 cell, vec2 uv) {
  cell = (cell + originCell) & mask;
  vec2 shown = texelFetch(status, cell / ${CHUNK}, 0).rg;
  vec3 below = vec3(0);
  if (shown.r < 1.0) {
    below = face(uv, 0);
    vec3 standIn = texture(standIns, (vec2(cell) + uv) / float(mask + 1)).rgb;
    float explored = smoothstep(0.0, 0.03, distance(standIn, vec3(${0xc0 / 255})));
    below = mix(below, standIn, explored * shown.g);
    if (shown.r == 0.0) return below;
  }
  int code = int(texelFetch(cells, cell, 0).r);
  vec3 above;
  if (code < ${FIRST_SPRITE}) {
    above = face(uv, code);
  } else {
    vec4 sprite = sampleSprite(uv, float(code - ${FIRST_SPRITE}));
    above = face(uv, code == ${MINE} ? 1 : 0) * (1.0 - sprite.a) + sprite.rgb;
  }
  return mix(below, above, shown.r);
}

// A pixel is smaller than a cell, so it covers at most two along each axis.
void main() {
  vec2 pixel = vec2(gl_FragCoord.x, height - gl_FragCoord.y);
  vec2 low = originOffset + (pixel - 0.5) / cellPx;
  vec2 high = originOffset + (pixel + 0.5) / cellPx;
  vec2 first = floor(low);
  vec2 last = floor(high);
  vec2 lastShare = clamp((high - last) * cellPx, 0.0, 1.0) * vec2(notEqual(first, last));
  vec2 firstUv = (low + mix(high, last, notEqual(first, last))) * 0.5 - first;
  vec2 lastUv = (high - last) * 0.5;
  ivec2 a = ivec2(first);
  ivec2 b = ivec2(last);

  vec3 sum = cellColor(a, firstUv) * (1.0 - lastShare.x) * (1.0 - lastShare.y);
  if (lastShare.x > 0.0)
    sum += cellColor(ivec2(b.x, a.y), vec2(lastUv.x, firstUv.y)) * lastShare.x * (1.0 - lastShare.y);
  if (lastShare.y > 0.0)
    sum += cellColor(ivec2(a.x, b.y), vec2(firstUv.x, lastUv.y)) * (1.0 - lastShare.x) * lastShare.y;
  if (lastShare.x > 0.0 && lastShare.y > 0.0)
    sum += cellColor(b, lastUv) * lastShare.x * lastShare.y;
  color = vec4(sum, 1);
}`;

const SPRITE_FRAGMENT = `#version 300 es
precision highp float;
uniform float index;
uniform float alpha;
in vec2 uv;
out vec4 color;
${SAMPLE_SPRITE}
void main() {
  color = sampleSprite(vec2(uv.x, 1.0 - uv.y), index) * alpha;
}`;

const modulo = (value, n) => ((value % n) + n) % n;

function compile(gl, fragment) {
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, fragment],
  ]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost())
    throw new Error(
      gl.getAttachedShaders(program).map(gl.getShaderInfoLog, gl).join("\n")
    );
  const uniforms = {};
  const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) ?? 0;
  for (let i = 0; i < count; i++) {
    const { name } = gl.getActiveUniform(program, i);
    uniforms[name] = gl.getUniformLocation(program, name);
  }
  return { program, uniforms };
}

function createTexture(gl, unit, target, filter, wrap) {
  const texture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(target, texture);
  gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(
    target,
    gl.TEXTURE_MAG_FILTER,
    filter === gl.NEAREST ? gl.NEAREST : gl.LINEAR
  );
  gl.texParameteri(target, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(target, gl.TEXTURE_WRAP_T, wrap);
  return texture;
}

const UNIT = { cells: 0, faces: 1, sprites: 2, status: 3, standIns: 4 };

export class BoardRenderer {
  constructor(canvas, gl, minZoom, requestFrame) {
    this.canvas = canvas;
    this.gl = gl;
    this.minZoom = minZoom;
    this.codes = new Uint16Array(CHUNK * CHUNK);
    canvas.addEventListener("webglcontextlost", (event) =>
      event.preventDefault()
    );
    canvas.addEventListener("webglcontextrestored", () => {
      this.setUp();
      requestFrame();
    });
    this.setUp();
  }

  setUp() {
    const { gl } = this;
    this.side = 0; // of the wrapping texture, in chunks
    this.hasSprites = false;
    this.lastZoom = null;
    this.board = compile(gl, BOARD_FRAGMENT);
    this.sprite = compile(gl, SPRITE_FRAGMENT);
    for (const { program, uniforms } of [this.board, this.sprite]) {
      gl.useProgram(program);
      for (const [name, unit] of Object.entries(UNIT))
        if (uniforms[name]) gl.uniform1i(uniforms[name], unit);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Uint8Array([0, 0, 1, 0, 0, 1, 1, 1]),
      gl.STATIC_DRAW
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.UNSIGNED_BYTE, false, 0, 0);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.paintFaces();
    createTexture(
      gl,
      UNIT.sprites,
      gl.TEXTURE_2D_ARRAY,
      gl.LINEAR_MIPMAP_LINEAR,
      gl.CLAMP_TO_EDGE
    );
  }

  uploadLayers(unit, size, count, draw) {
    const { gl } = this;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.texStorage3D(
      gl.TEXTURE_2D_ARRAY,
      Math.log2(size) + 1,
      gl.RGBA8,
      size,
      size,
      count
    );
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    for (let i = 0; i < count; i++) {
      ctx.clearRect(0, 0, size, size);
      draw(ctx, i);
      gl.texSubImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        0,
        0,
        i,
        size,
        size,
        1,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        canvas
      );
    }
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  }

  paintFaces() {
    const { gl } = this;
    createTexture(
      gl,
      UNIT.faces,
      gl.TEXTURE_2D_ARRAY,
      gl.LINEAR_MIPMAP_LINEAR,
      gl.CLAMP_TO_EDGE
    );
    const scale = FACE_SIZE / CELL_SIZE;
    this.uploadLayers(UNIT.faces, FACE_SIZE, FACE_COUNT, (ctx, i) => {
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      drawCell(ctx, 0, 0, CELL_SIZE, i > 0);
      if (i > 1) drawNumber(ctx, 0, 0, CELL_SIZE, i - 1, scale);
    });
  }

  loadSprites() {
    const sheet = getSpriteSheet();
    if (this.hasSprites || !sheet) return;
    this.hasSprites = true;
    this.uploadLayers(
      UNIT.sprites,
      SPRITE_SIZE,
      sheet.frames.length,
      (ctx, i) => {
        const { x, y, w, h } = sheet.frames[i];
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(sheet.image, x, y, w, h, 0, 0, SPRITE_SIZE, SPRITE_SIZE);
      }
    );
  }

  // The texture has to hold every map tile that a view can touch.
  fit(width, height) {
    const { gl } = this;
    const cells = Math.max(width, height) / this.minZoom / CELL_SIZE;
    const tiles = 2 ** Math.ceil(Math.log2(Math.ceil(cells / TILE_CELLS) + 1));
    const side = tiles * TILE_CHUNKS;
    if (side <= this.side) return;
    for (const name of ["cells", "status", "standIns"])
      if (this.side) gl.deleteTexture(this[name]);
    this.side = side;
    const store = (name, filter, format, texels) => {
      this[name] = createTexture(
        gl,
        UNIT[name],
        gl.TEXTURE_2D,
        filter,
        gl.REPEAT
      );
      gl.texStorage2D(gl.TEXTURE_2D, 1, format, texels, texels);
    };
    store("cells", gl.NEAREST, gl.R16UI, side * CHUNK);
    store("status", gl.NEAREST, gl.RG8, side);
    store("standIns", gl.LINEAR, gl.RGBA8, tiles * TILE_SIZE);
    this.slots = Array.from({ length: side * side }, () => ({}));
    this.tileSlots = Array.from({ length: tiles * tiles }, () => ({}));
    this.shown = new Uint8Array(side * side * 2);
  }

  uploadChunk(slotX, slotY, packed, flags) {
    const { gl, codes } = this;
    for (let i = 0; i < codes.length; i++) {
      const cell = packed ? packed[i] : 0;
      codes[i] = !(cell & CELL_REVEALED)
        ? 0
        : cell & CELL_MINE
          ? MINE
          : 1 + Math.max(0, cellAdjacency(cell));
    }
    if (flags)
      for (const [cell, flagID] of flags)
        codes[cell] = FIRST_SPRITE + spriteIndex(flagID);
    gl.activeTexture(gl.TEXTURE0 + UNIT.cells);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      slotX * CHUNK,
      slotY * CHUNK,
      CHUNK,
      CHUNK,
      gl.RED_INTEGER,
      gl.UNSIGNED_SHORT,
      codes
    );
  }

  uploadStandIns(tiles, view, width, height) {
    const { gl } = this;
    const n = this.side / TILE_CHUNKS;
    const region = visibleRegion(STAND_IN_LEVEL, view, width, height);
    gl.activeTexture(gl.TEXTURE0 + UNIT.standIns);
    for (let y = region.y; y < region.y + region.height; y++) {
      for (let x = region.x; x < region.x + region.width; x++) {
        const slotX = modulo(x, n);
        const slotY = modulo(y, n);
        const slot = this.tileSlots[slotY * n + slotX];
        const tile = tiles.get(STAND_IN_LEVEL, x, y);
        if (slot.x !== x || slot.y !== y || !tile) {
          Object.assign(slot, { x, y, source: null, loadedAt: null });
          if (!tile) continue;
        }
        const source = tile.etag ?? "unexplored";
        if (slot.source === source) continue;
        slot.source = source;
        slot.loadedAt = tile.loadedAt;
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          slotX * TILE_SIZE,
          slotY * TILE_SIZE,
          TILE_SIZE,
          TILE_SIZE,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          tile.image ?? new Uint8Array(TILE_SIZE * TILE_SIZE * 4).fill(0xc0)
        );
      }
    }
  }

  // Brings the chunks in view up to date. Returns whether some are still
  // waiting for their upload or fading in.
  updateChunks(board, view, width, height, now) {
    const { gl, side, shown } = this;
    const { revealedCells, flaggedCells, chunkVersions } = board;
    const tilesPerSide = side / TILE_CHUNKS;
    const span = view.zoom * CHUNK;
    const left = Math.floor(view.x / CHUNK);
    const top = Math.floor(view.y / CHUNK);
    const right = Math.floor((view.x + width / view.zoom) / CHUNK);
    const bottom = Math.floor((view.y + height / view.zoom) / CHUNK);
    const start = performance.now();
    let busy = false;
    let statusChanged = false;
    const fade = (since) => {
      const value = Math.min(1, (now - since) / FADE_MS);
      if (value < 1) busy = true;
      return Math.max(0, Math.round(value * 255));
    };

    for (let cy = top; cy <= bottom; cy++) {
      for (let cx = left; cx <= right; cx++) {
        const slotX = modulo(cx, side);
        const slotY = modulo(cy, side);
        const index = slotY * side + slotX;
        const slot = this.slots[index];
        if (slot.x !== cx || slot.y !== cy)
          Object.assign(slot, {
            x: cx,
            y: cy,
            version: 0,
            since: null,
            missing: false,
          });
        const key = `${cx},${cy}`;
        const version = chunkVersions.get(key) || 0;
        if (version !== slot.version) {
          const packed = revealedCells.chunk(key);
          const flags = flaggedCells.chunk(key);
          if (packed || flags) {
            if (performance.now() - start < UPLOAD_BUDGET_MS) {
              this.uploadChunk(slotX, slotY, packed, flags);
              if (!slot.version) slot.since = slot.missing ? now : -Infinity;
              slot.version = version;
            } else {
              busy = true;
            }
          }
        }
        slot.missing = !slot.version;
        const tile =
          this.tileSlots[
            Math.floor(slotY / TILE_CHUNKS) * tilesPerSide +
              Math.floor(slotX / TILE_CHUNKS)
          ];
        const chunkShown = slot.version ? fade(slot.since) : 0;
        const tileShown =
          chunkShown < 255 && tile.loadedAt != null ? fade(tile.loadedAt) : 0;
        if (
          shown[index * 2] !== chunkShown ||
          shown[index * 2 + 1] !== tileShown
        ) {
          shown[index * 2] = chunkShown;
          shown[index * 2 + 1] = tileShown;
          statusChanged = true;
        }
      }
    }
    if (statusChanged) {
      gl.activeTexture(gl.TEXTURE0 + UNIT.status);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        side,
        side,
        gl.RG,
        gl.UNSIGNED_BYTE,
        shown
      );
    }
    return busy;
  }

  // Returns whether another frame is needed.
  render({
    camera,
    width,
    height,
    pixelRatio,
    players,
    standIns,
    now,
    ...board
  }) {
    const { gl, canvas } = this;
    if (gl.isContextLost()) return false;
    const pixelWidth = Math.round(width * pixelRatio);
    const pixelHeight = Math.round(height * pixelRatio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    gl.viewport(0, 0, pixelWidth, pixelHeight);
    this.fit(width, height);
    this.loadSprites();

    // Whole device pixels keep a resting or panned board sharp; during a zoom
    // they would make it tremble.
    const zooming = camera.zoom !== this.lastZoom;
    this.lastZoom = camera.zoom;
    const pixelsPerUnit = camera.zoom * pixelRatio;
    const align = (offset) =>
      zooming ? offset : Math.round(offset * pixelsPerUnit) / pixelsPerUnit;
    const view = {
      x: align(camera.x) / CELL_SIZE,
      y: align(camera.y) / CELL_SIZE,
      zoom: camera.zoom * CELL_SIZE,
    };
    const cellPx = view.zoom * pixelRatio;

    this.uploadStandIns(standIns, view, width, height);
    const busy = this.updateChunks(board, view, width, height, now);

    const cells = this.side * CHUNK;
    const cellX = Math.floor(view.x);
    const cellY = Math.floor(view.y);
    const { program, uniforms } = this.board;
    gl.useProgram(program);
    gl.disable(gl.BLEND);
    gl.uniform4f(uniforms.rect, -1, -1, 1, 1);
    gl.uniform2i(
      uniforms.originCell,
      modulo(cellX, cells),
      modulo(cellY, cells)
    );
    gl.uniform2f(uniforms.originOffset, view.x - cellX, view.y - cellY);
    gl.uniform1f(uniforms.height, pixelHeight);
    gl.uniform1i(uniforms.mask, cells - 1);
    gl.uniform1f(uniforms.cellPx, cellPx);
    gl.uniform1f(
      uniforms.faceLod,
      Math.max(0, Math.log2(FACE_SIZE / cellPx) - 0.4)
    );
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    if (cellPx > PLAYERS_MIN_PX && this.hasSprites)
      this.drawPlayers(players, view, cellPx, pixelWidth, pixelHeight);
    return busy || zooming;
  }

  drawPlayers(players, view, cellPx, pixelWidth, pixelHeight) {
    const { gl } = this;
    const { program, uniforms } = this.sprite;
    gl.useProgram(program);
    gl.enable(gl.BLEND);
    gl.uniform1f(uniforms.cellPx, cellPx);
    gl.uniform1f(
      uniforms.alpha,
      0.5 * Math.min(1, (cellPx - PLAYERS_MIN_PX) / 8)
    );
    for (const player of players.values()) {
      const x = (player.x - view.x) * cellPx;
      const y = (player.y - view.y) * cellPx;
      if (x < -cellPx || y < -cellPx || x > pixelWidth || y > pixelHeight)
        continue;
      gl.uniform1f(uniforms.index, spriteIndex(player.flagId || 0));
      gl.uniform4f(
        uniforms.rect,
        (x / pixelWidth) * 2 - 1,
        1 - ((y + cellPx) / pixelHeight) * 2,
        ((x + cellPx) / pixelWidth) * 2 - 1,
        1 - (y / pixelHeight) * 2
      );
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }
}

// The map tiles that a renderer falls back on, for any zoom around here.
export function standInPlan(camera, width, height, minZoom) {
  const zoom = minZoom * CELL_SIZE;
  const view = {
    x: (camera.x + width / camera.zoom / 2) / CELL_SIZE - width / zoom / 2,
    y: (camera.y + height / camera.zoom / 2) / CELL_SIZE - height / zoom / 2,
    zoom,
  };
  return {
    live: [],
    backdrop: [visibleRegion(STAND_IN_LEVEL, view, width, height)],
  };
}

export function createBoardRenderer(canvas, minZoom, requestFrame) {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    failIfMajorPerformanceCaveat: true,
  });
  return gl
    ? new BoardRenderer(canvas, gl, minZoom, requestFrame)
    : new CanvasRenderer(canvas);
}
