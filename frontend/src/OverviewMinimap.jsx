import React, { useCallback, useEffect, useRef } from "react";
import { usePinchPanZoom } from "./hooks/usePinchPanZoom.js";
import { getHexForFlag } from "./sprites/index.js";
import {
  TILE_SIZE,
  MAX_LEVEL,
  MIN_ZOOM,
  MAX_ZOOM,
  detailRatio,
  levelsForScale,
  planTiles,
  visibleRegion,
} from "./overviewGeometry.js";

const UNEXPLORED = "#c0c0c0";
const TILE_FADE_MS = 160;
const ZOOM_EASE_MS = 70;
const PLAYER_EASE_MS = 600;
const MAX_CANVAS_PIXELS = 9 << 20;
const MIN_MARKER_PX = 8;
const exposeState =
  __DEV__ || new URLSearchParams(window.location.search).has("benchmark");

// Draws the map in device pixels. Returns whether tiles are still fading in.
function drawMap(ctx, tiles, view, width, height, ratio, detail, now) {
  const scale = view.zoom * ratio;
  const originX = Math.round(view.x * scale);
  const originY = Math.round(view.y * scale);
  const { fine, coarse, weight } = levelsForScale(view.zoom * detail);
  let fading = false;

  const fadeOf = (tile) => {
    if (!tile) return 0;
    const fade = Math.min(1, (now - tile.loadedAt) / TILE_FADE_MS);
    if (fade < 1) fading = true;
    return fade;
  };
  // Rounding absolute edges leaves no seams, and no jitter while panning.
  const rectOf = (level, x, y) => {
    const span = TILE_SIZE * 2 ** level * scale;
    const left = Math.round(x * span) - originX;
    const top = Math.round(y * span) - originY;
    return [
      left,
      top,
      Math.round((x + 1) * span) - originX - left,
      Math.round((y + 1) * span) - originY - top,
    ];
  };
  const draw = (tile, rect, alpha, sx = 0, sy = 0, size = TILE_SIZE) => {
    ctx.globalAlpha = Math.max(0, alpha);
    if (tile.image) ctx.drawImage(tile.image, sx, sy, size, size, ...rect);
    else ctx.fillRect(...rect);
  };
  const drawAncestor = (level, x, y, rect) => {
    for (let up = level + 1; up <= MAX_LEVEL; up++) {
      const n = 2 ** (up - level);
      const upX = Math.floor(x / n);
      const upY = Math.floor(y / n);
      const tile = tiles.get(up, upX, upY);
      if (!tile) continue;
      const fade = fadeOf(tile);
      if (fade < 1) drawAncestor(up, upX, upY, rect);
      const size = TILE_SIZE / n;
      draw(tile, rect, fade, (x - upX * n) * size, (y - upY * n) * size, size);
      return;
    }
  };
  const eachVisible = (level, visit) => {
    const region = visibleRegion(level, view, width / ratio, height / ratio);
    for (let y = region.y; y < region.y + region.height; y++)
      for (let x = region.x; x < region.x + region.width; x++) visit(x, y);
  };

  ctx.globalAlpha = 1;
  ctx.fillStyle = UNEXPLORED;
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  const hiddenByFine = (x, y) =>
    weight === 1 &&
    fine !== coarse &&
    [0, 1, 2, 3].every((i) => {
      const childX = x * 2 + (i & 1);
      const childY = y * 2 + (i >> 1);
      const [left, top, w, h] = rectOf(fine, childX, childY);
      const offscreen =
        left >= width || top >= height || left + w <= 0 || top + h <= 0;
      return offscreen || fadeOf(tiles.get(fine, childX, childY)) === 1;
    });
  eachVisible(coarse, (x, y) => {
    if (hiddenByFine(x, y)) return;
    const tile = tiles.get(coarse, x, y);
    const fade = fadeOf(tile);
    const rect = rectOf(coarse, x, y);
    if (fade < 1) drawAncestor(coarse, x, y, rect);
    if (tile) draw(tile, rect, fade);
  });
  if (fine !== coarse && weight > 0) {
    ctx.imageSmoothingEnabled = scale < 2;
    eachVisible(fine, (x, y) => {
      const tile = tiles.get(fine, x, y);
      if (tile) draw(tile, rectOf(fine, x, y), weight * fadeOf(tile));
    });
  }
  ctx.globalAlpha = 1;
  return fading;
}

export default function OverviewMinimap({
  CELL_SIZE,
  zoom,
  viewX,
  viewY,
  containerRef,
  overviewTiles,
  activePlayersRef,
  onNavigate,
}) {
  const canvasRef = useRef(null);
  const viewRef = useRef(null); // top-left cell, and CSS pixels per cell
  const zoomGoalRef = useRef(null); // zoom to ease to, around a fixed point
  const interactedRef = useRef(false);
  const sizeRef = useRef({ width: 0, height: 0 });
  const frameRef = useRef(null);
  const lastFrameRef = useRef(0);

  const game = containerRef?.current;
  const gameRef = useRef(null);
  gameRef.current = {
    x: viewX / CELL_SIZE,
    y: viewY / CELL_SIZE,
    width: (game?.clientWidth || 0) / zoom / CELL_SIZE,
    height: (game?.clientHeight || 0) / zoom / CELL_SIZE,
  };

  const paint = useCallback(
    (now) => {
      frameRef.current = null;
      const canvas = canvasRef.current;
      const width = canvas?.clientWidth;
      const height = canvas?.clientHeight;
      if (!width || !height) return;
      const elapsed = Math.min(100, now - lastFrameRef.current);
      lastFrameRef.current = now;

      const board = gameRef.current;
      const size = sizeRef.current;
      if (!viewRef.current || !interactedRef.current) {
        const viewZoom = viewRef.current?.zoom ?? 2;
        viewRef.current = {
          x: board.x + board.width / 2 - width / viewZoom / 2,
          y: board.y + board.height / 2 - height / viewZoom / 2,
          zoom: viewZoom,
        };
      }
      const view = viewRef.current;
      if (interactedRef.current && size.width) {
        view.x += (size.width - width) / view.zoom / 2;
        view.y += (size.height - height) / view.zoom / 2;
      }
      sizeRef.current = { width, height };

      let animating = false;
      const goal = zoomGoalRef.current;
      if (goal) {
        const remaining = Math.log(goal.zoom / view.zoom);
        if (Math.abs(remaining) < 0.001) {
          view.zoom = goal.zoom;
          zoomGoalRef.current = null;
        } else {
          view.zoom *= Math.exp(
            remaining * (1 - Math.exp(-elapsed / ZOOM_EASE_MS))
          );
          animating = true;
        }
        view.x = goal.worldX - goal.screenX / view.zoom;
        view.y = goal.worldY - goal.screenY / view.zoom;
      }

      const pixelRatio = window.devicePixelRatio || 1;
      const ratio = Math.min(
        pixelRatio,
        Math.sqrt(MAX_CANVAS_PIXELS / (width * height))
      );
      const detail = detailRatio(width, height, pixelRatio);
      const pixelWidth = Math.round(width * ratio);
      const pixelHeight = Math.round(height * ratio);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      overviewTiles.want(planTiles(view, width, height, pixelRatio));

      const ctx = canvas.getContext("2d", { alpha: false });
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (
        drawMap(
          ctx,
          overviewTiles,
          view,
          pixelWidth,
          pixelHeight,
          ratio,
          detail,
          now
        )
      )
        animating = true;

      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      const markerWidth = Math.max(MIN_MARKER_PX, board.width * view.zoom);
      const markerHeight = Math.max(MIN_MARKER_PX, board.height * view.zoom);
      ctx.strokeStyle = "rgba(0,0,0,0.9)";
      ctx.lineWidth = 2;
      ctx.strokeRect(
        (board.x + board.width / 2 - view.x) * view.zoom - markerWidth / 2,
        (board.y + board.height / 2 - view.y) * view.zoom - markerHeight / 2,
        markerWidth,
        markerHeight
      );

      const radius = Math.max(2, Math.min(8, 2 * view.zoom));
      const playerEase = 1 - Math.exp(-elapsed / PLAYER_EASE_MS);
      ctx.globalAlpha = 0.85;
      for (const player of activePlayersRef?.current?.values() ?? []) {
        const dx = player.targetX - player.x;
        const dy = player.targetY - player.y;
        player.x += dx * playerEase;
        player.y += dy * playerEase;
        const x = (player.x - view.x) * view.zoom;
        const y = (player.y - view.y) * view.zoom;
        if (x < -radius || y < -radius || x > width + radius) continue;
        if (y > height + radius) continue;
        if (Math.hypot(dx, dy) * view.zoom > 0.25) animating = true;
        ctx.fillStyle = getHexForFlag(player.flagId || 0);
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      if (exposeState)
        window.__minimap = { view: { ...view }, animating, overviewTiles };
      if (animating) frameRef.current = requestAnimationFrame(paint);
    },
    [activePlayersRef, overviewTiles]
  );

  const invalidate = useCallback(() => {
    if (frameRef.current != null) return;
    lastFrameRef.current = Math.max(
      lastFrameRef.current,
      performance.now() - 17
    );
    frameRef.current = requestAnimationFrame(paint);
  }, [paint]);

  useEffect(invalidate, [invalidate, viewX, viewY, zoom]);

  useEffect(() => {
    overviewTiles.onChange = invalidate;
    const observer = new ResizeObserver(invalidate);
    observer.observe(canvasRef.current);
    const playersTimer = setInterval(invalidate, 100);
    return () => {
      overviewTiles.onChange = null;
      overviewTiles.release();
      observer.disconnect();
      clearInterval(playersTimer);
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [invalidate, overviewTiles]);

  const { bind } = usePinchPanZoom({
    elementRef: canvasRef,
    getPointToWorld: () => {
      const { x, y, zoom } = viewRef.current;
      return { viewX: x, viewY: y, zoom };
    },
    minZoom: MIN_ZOOM,
    maxZoom: MAX_ZOOM,
    onPan: (deltaX, deltaY) => {
      const view = viewRef.current;
      view.x -= deltaX / view.zoom;
      view.y -= deltaY / view.zoom;
      const goal = zoomGoalRef.current;
      if (goal) {
        goal.screenX += deltaX;
        goal.screenY += deltaY;
      }
      invalidate();
    },
    onZoom: (factor, anchor, point) => {
      const view = viewRef.current;
      if (point.targetZoom) {
        zoomGoalRef.current = null;
        view.zoom = point.targetZoom;
        view.x = point.newViewX;
        view.y = point.newViewY;
      } else {
        // The map spans far more zoom levels than the board does.
        const from = zoomGoalRef.current?.zoom ?? view.zoom;
        const goal = from * factor ** (point.pinch ? 12 : 2.5);
        zoomGoalRef.current = {
          zoom: Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, goal)),
          screenX: point.x,
          screenY: point.y,
          worldX: view.x + point.x / view.zoom,
          worldY: view.y + point.y / view.zoom,
        };
      }
      invalidate();
    },
    onInteraction: () => {
      interactedRef.current = true;
    },
    enableRightClick: false,
    dragDelayMs: 0,
    useIncrementalPan: true,
  });

  const onDoubleClick = (event) => {
    if (!onNavigate) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const view = viewRef.current;
    onNavigate(
      Math.floor(view.x + (event.clientX - rect.left) / view.zoom),
      Math.floor(view.y + (event.clientY - rect.top) / view.zoom)
    );
  };

  return (
    <canvas
      ref={canvasRef}
      {...bind}
      data-testid="overview-minimap"
      title="Double-click to travel"
      onDoubleClick={onDoubleClick}
      style={{
        display: "block",
        width: "100%",
        height: "100%",
        cursor: "grab",
        touchAction: "none",
      }}
    />
  );
}
