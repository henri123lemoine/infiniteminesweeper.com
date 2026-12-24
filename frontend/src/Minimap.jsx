import React, { useRef, useEffect, useCallback } from "react";
import { easePlayers } from "./camera.js";
import { CELL_SIZE } from "./cellArt.js";
import { CHUNK } from "./useGameState.js";
import { usePinchPanZoom } from "./hooks/usePinchPanZoom.js";
import { getHexForFlag } from "./sprites/index.js";

const SUBSCRIBE_MS = 100;
const INITIAL_CELLS = CHUNK * 3;

export default function Minimap({
  disabled = false,
  MINIMAP_SIZE,
  camera,
  followRef, // receives a function to call when the camera has moved
  containerRef,
  onOpenOverlay,
  // Jump the main view to a world cell (double-click navigation)
  onNavigate,
  updateMinimapSubscriptions,
  clearMinimapSubscriptionsFor,
  minimapTilesRef,
  activePlayersRef,
}) {
  const canvasRef = useRef(null);

  const hudViewRef = useRef({ cx: 0, cy: 0, cells: INITIAL_CELLS });
  const rafRef = useRef(null);
  const subscribeRef = useRef({ timer: null, at: 0 });

  // Calculate appropriate minimap resolution based on zoom level
  const resolutionFor = useCallback(
    (cells) => {
      const tilePixels = MINIMAP_SIZE / Math.max(1, cells / CHUNK);
      if (tilePixels <= 16) return 16;
      return tilePixels <= 32 ? 32 : 64;
    },
    [MINIMAP_SIZE]
  );

  const subscribe = useCallback(() => {
    const pending = subscribeRef.current;
    if (pending.timer != null) return;
    pending.timer = setTimeout(
      () => {
        pending.timer = null;
        pending.at = performance.now();
        const { cx, cy, cells } = hudViewRef.current;
        const resolution = resolutionFor(cells);
        updateMinimapSubscriptions(cx, cy, cells, cells, 2, "hud", resolution);
      },
      Math.max(0, pending.at + SUBSCRIBE_MS - performance.now())
    );
  }, [resolutionFor, updateMinimapSubscriptions]);

  const paint = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;

    const cssSize = MINIMAP_SIZE;
    const pixelSize = Math.floor(cssSize * dpr);
    if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
      canvas.width = pixelSize;
      canvas.height = pixelSize;
    }
    canvas.style.width = `${cssSize}px`;
    canvas.style.height = `${cssSize}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, cssSize, cssSize);
    ctx.fillStyle = "#c0c0c0";
    ctx.fillRect(0, 0, cssSize, cssSize);

    const { cx: centerWorldX, cy: centerWorldY } = hudViewRef.current;
    const cellsPerSide = Math.max(
      CHUNK / 2,
      Math.min(CHUNK * 32, hudViewRef.current.cells)
    );
    const halfCells = cellsPerSide / 2;
    const startWorldX = Math.floor(centerWorldX - halfCells);
    const startWorldY = Math.floor(centerWorldY - halfCells);
    const scale = cssSize / cellsPerSide;

    // Compute tile range
    const startChunkX = Math.floor(startWorldX / CHUNK);
    const startChunkY = Math.floor(startWorldY / CHUNK);
    const endChunkX = Math.floor((startWorldX + cellsPerSide - 1) / CHUNK);
    const endChunkY = Math.floor((startWorldY + cellsPerSide - 1) / CHUNK);

    for (let cy = startChunkY; cy <= endChunkY; cy++) {
      for (let cx = startChunkX; cx <= endChunkX; cx++) {
        const key = `${cx},${cy}`;
        const rec = minimapTilesRef.current.get(key);
        if (!rec || !rec.canvas) continue;

        // Tile world bounds
        const tileWorldX = cx * CHUNK;
        const tileWorldY = cy * CHUNK;

        // Overlap region in world cell space
        const srcX = Math.max(0, startWorldX - tileWorldX);
        const srcY = Math.max(0, startWorldY - tileWorldY);
        const srcW = Math.min(
          CHUNK - srcX,
          startWorldX + cellsPerSide - tileWorldX - srcX
        );
        const srcH = Math.min(
          CHUNK - srcY,
          startWorldY + cellsPerSide - tileWorldY - srcY
        );
        if (srcW <= 0 || srcH <= 0) continue;

        // Convert world cell coordinates to canvas pixel coordinates
        // Canvas may be lower resolution (16x16, 32x32) but represents CHUNK x CHUNK cells
        const resolution = rec.resolution || CHUNK;
        const canvasScale = resolution / CHUNK; // how many pixels per world cell in the canvas
        const canvasSrcX = (rec.canvasX || 0) + srcX * canvasScale;
        const canvasSrcY = (rec.canvasY || 0) + srcY * canvasScale;
        const canvasSrcW = srcW * canvasScale;
        const canvasSrcH = srcH * canvasScale;

        const dstX = Math.floor((tileWorldX + srcX - startWorldX) * scale);
        const dstY = Math.floor((tileWorldY + srcY - startWorldY) * scale);
        const dstW = Math.ceil(srcW * scale);
        const dstH = Math.ceil(srcH * scale);

        ctx.drawImage(
          rec.canvas,
          canvasSrcX,
          canvasSrcY,
          canvasSrcW,
          canvasSrcH,
          dstX,
          dstY,
          dstW,
          dstH
        );
      }
    }

    // Draw main viewport rectangle
    const width = containerRef?.current?.clientWidth || 0;
    const height = containerRef?.current?.clientHeight || 0;
    if (width && height) {
      const { x: viewX, y: viewY, zoom } = camera;
      const viewWidthCells = Math.ceil(width / zoom / CELL_SIZE);
      const viewHeightCells = Math.ceil(height / zoom / CELL_SIZE);
      const boxLeft =
        (Math.floor((viewX + width / 2 / zoom) / CELL_SIZE) -
          viewWidthCells / 2 -
          startWorldX) *
        scale;
      const boxTop =
        (Math.floor((viewY + height / 2 / zoom) / CELL_SIZE) -
          viewHeightCells / 2 -
          startWorldY) *
        scale;
      ctx.strokeStyle = "rgba(0,0,0,0.9)";
      ctx.lineWidth = 1;
      ctx.strokeRect(
        boxLeft,
        boxTop,
        viewWidthCells * scale,
        viewHeightCells * scale
      );
    }

    // Draw colored dots for nearby players
    if (activePlayersRef?.current) {
      easePlayers(activePlayersRef.current, performance.now());
      const dotRadius = Math.max(2, Math.min(6, 2 * scale));
      for (const [, player] of activePlayersRef.current) {
        const dotX = (player.x - startWorldX) * scale;
        const dotY = (player.y - startWorldY) * scale;
        if (dotX >= 0 && dotX < cssSize && dotY >= 0 && dotY < cssSize) {
          const flagColor = getHexForFlag(player.flagId || 0);
          ctx.fillStyle = flagColor;
          ctx.globalAlpha = 0.85;
          ctx.beginPath();
          ctx.arc(dotX, dotY, dotRadius, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = 1.0;
        }
      }
    }
  }, [MINIMAP_SIZE, minimapTilesRef, containerRef, camera, activePlayersRef]);

  const schedulePaint = useCallback(() => {
    if (disabled) return;
    rafRef.current ??= requestAnimationFrame(() => {
      rafRef.current = null;
      paint();
    });
  }, [disabled, paint]);

  // Pan/zoom/drag handler using the unified hook
  const { bind, lastInteractionRef } = usePinchPanZoom({
    elementRef: canvasRef,
    getPointToWorld: () => ({
      x: hudViewRef.current.cx,
      y: hudViewRef.current.cy,
    }),
    onPan: (deltaX, deltaY, context) => {
      const cells = Math.max(
        CHUNK / 2,
        Math.min(CHUNK * 32, hudViewRef.current.cells)
      );
      const scale = MINIMAP_SIZE / cells;
      hudViewRef.current = {
        cx: hudViewRef.current.cx - deltaX / scale,
        cy: hudViewRef.current.cy - deltaY / scale,
        cells,
      };
      schedulePaint();
      subscribe();
    },
    onZoom: (zoomFactor, anchor, context) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const mx = context.x;
      const my = context.y;
      const cells = Math.max(
        CHUNK / 2,
        Math.min(CHUNK * 32, hudViewRef.current.cells)
      );
      const scale = MINIMAP_SIZE / cells;
      const worldX = hudViewRef.current.cx - (MINIMAP_SIZE / 2 - mx) / scale;
      const worldY = hudViewRef.current.cy - (MINIMAP_SIZE / 2 - my) / scale;
      const newCells = Math.max(
        CHUNK / 2,
        Math.min(CHUNK * 32, cells / zoomFactor)
      );
      const newScale = MINIMAP_SIZE / newCells;
      const newCx = worldX + (MINIMAP_SIZE / 2 - mx) / newScale;
      const newCy = worldY + (MINIMAP_SIZE / 2 - my) / newScale;
      hudViewRef.current = { cx: newCx, cy: newCy, cells: newCells };
      schedulePaint();
      subscribe();
    },
    enableRightClick: false,
    dragDelayMs: 0, // Immediate drag for minimap
    useIncrementalPan: true, // Use frame-to-frame deltas for minimap
  });

  const handleDoubleClick = useCallback(
    (e) => {
      if (!onNavigate) return;
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const cells = Math.max(
        CHUNK / 2,
        Math.min(CHUNK * 32, hudViewRef.current.cells)
      );
      const scale = MINIMAP_SIZE / cells;
      const worldX = Math.floor(hudViewRef.current.cx - cells / 2) + mx / scale;
      const worldY = Math.floor(hudViewRef.current.cy - cells / 2) + my / scale;
      onNavigate(Math.floor(worldX), Math.floor(worldY));
    },
    [onNavigate, MINIMAP_SIZE]
  );

  useEffect(() => {
    if (disabled) {
      clearMinimapSubscriptionsFor("hud");
      return;
    }
    const follow = () => {
      const { clientWidth, clientHeight } = containerRef.current;
      if (performance.now() - lastInteractionRef.current >= 300) {
        const { x, y, zoom } = camera;
        hudViewRef.current.cx = (x + clientWidth / 2 / zoom) / CELL_SIZE;
        hudViewRef.current.cy = (y + clientHeight / 2 / zoom) / CELL_SIZE;
        subscribe();
      }
      paint();
    };
    follow();
    followRef.current = follow;
    const pending = subscribeRef.current;
    return () => {
      followRef.current = null;
      clearTimeout(pending.timer);
      pending.timer = null;
    };
  }, [
    disabled,
    camera,
    containerRef,
    followRef,
    lastInteractionRef,
    paint,
    subscribe,
    clearMinimapSubscriptionsFor,
  ]);

  // Paint on interval
  useEffect(() => {
    schedulePaint();
    const id = setInterval(schedulePaint, 100);
    return () => {
      clearInterval(id);
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [schedulePaint]);

  return (
    <div
      className="minimap"
      style={{
        position: "fixed",
        bottom: 10,
        right: 10,
        width: MINIMAP_SIZE,
        height: MINIMAP_SIZE,
        touchAction: "none",
      }}
    >
      <canvas
        ref={canvasRef}
        style={{ width: "100%", height: "100%", cursor: "grab" }}
        onDoubleClick={handleDoubleClick}
        title="Double-click to travel"
        {...bind}
      />
      <button
        data-testid="expand-minimap"
        onClick={onOpenOverlay}
        title="Expand minimap"
        style={{
          position: "absolute",
          top: 4,
          right: 4,
          width: 20,
          height: 20,
          borderRadius: 4,
          border: "1px solid #888",
          background: "rgba(255,255,255,0.9)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 0,
          cursor: "pointer",
          lineHeight: 0,
          zIndex: 11,
        }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="#333"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="15 3 21 3 21 9" />
          <polyline points="9 21 3 21 3 15" />
          <line x1="21" y1="3" x2="14" y2="10" />
          <line x1="3" y1="21" x2="10" y2="14" />
        </svg>
      </button>
    </div>
  );
}
