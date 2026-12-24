import React, { useRef, useState, useEffect, useCallback } from "react";
import { CHUNK } from "./useGameState.js";
import { usePinchPanZoom } from "./hooks/usePinchPanZoom.js";
import { getHexForFlag } from "./sprites/index.js";

export default function Minimap({
  disabled = false,
  CELL_SIZE,
  MINIMAP_SIZE,
  zoom,
  viewX,
  viewY,
  containerRef,
  onOpenOverlay,
  mainViewMoveToken,
  // Jump the main view to a world cell (double-click navigation)
  onNavigate,
  updateMinimapSubscriptions,
  clearMinimapSubscriptionsFor,
  minimapTilesRef,
  activePlayersRef,
}) {
  const canvasRef = useRef(null);

  const [hudView, setHudView] = useState({ cx: 0, cy: 0, cells: CHUNK * 3 });

  const hudViewRef = useRef(hudView);
  const mainViewRef = useRef({
    viewX: viewX || 0,
    viewY: viewY || 0,
    zoom: zoom || 1,
  });

  const rafRef = useRef(null);

  // Calculate appropriate minimap resolution based on zoom level
  const resolutionFor = useCallback(
    (cells) => {
      const tilePixels = MINIMAP_SIZE / Math.max(1, cells / CHUNK);
      if (tilePixels <= 16) return 16;
      return tilePixels <= 32 ? 32 : 64;
    },
    [MINIMAP_SIZE]
  );

  const schedulePaint = useCallback(() => {
    if (disabled) return;
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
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
        const smoothing = 0.15;
        const dotRadius = Math.max(2, Math.min(6, 2 * scale));
        for (const [, player] of activePlayersRef.current) {
          player.x += (player.targetX - player.x) * smoothing;
          player.y += (player.targetY - player.y) * smoothing;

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
    });
  }, [
    MINIMAP_SIZE,
    CELL_SIZE,
    minimapTilesRef,
    containerRef,
    zoom,
    viewX,
    viewY,
    disabled,
  ]);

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
      setHudView(hudViewRef.current);
      schedulePaint();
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
      setHudView(hudViewRef.current);
      schedulePaint();
      const resolution = resolutionFor(newCells);
      requestAnimationFrame(() =>
        updateMinimapSubscriptions(
          newCx,
          newCy,
          newCells,
          newCells,
          2,
          "hud",
          resolution
        )
      );
    },
    enableRightClick: false,
    dragDelayMs: 0, // Immediate drag for minimap
    useIncrementalPan: true, // Use frame-to-frame deltas for minimap
  });

  const lastMmInteractionAtRef = lastInteractionRef;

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

  // Initialize HUD minimap center to main view center (spectator-friendly)
  useEffect(() => {
    if (disabled) return;
    const container = containerRef?.current;
    if (!container || !CELL_SIZE || !zoom) return;
    const width = container.clientWidth || 0;
    const height = container.clientHeight || 0;
    const cwx = Math.floor((viewX + width / 2 / zoom) / CELL_SIZE);
    const cwy = Math.floor((viewY + height / 2 / zoom) / CELL_SIZE);
    // Only update if far from current to avoid fighting user interactions
    const dx = Math.abs((hudViewRef.current?.cx ?? 0) - cwx);
    const dy = Math.abs((hudViewRef.current?.cy ?? 0) - cwy);
    if (dx > 1 || dy > 1) {
      const next = {
        cx: cwx,
        cy: cwy,
        cells: hudViewRef.current?.cells || CHUNK * 3,
      };
      hudViewRef.current = next;
      setHudView(next);
      schedulePaint();
      updateMinimapSubscriptions(cwx, cwy, next.cells, next.cells, 2, "hud");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled, containerRef, viewX, viewY, zoom, CELL_SIZE]);

  // Keep streaming subscriptions in sync
  useEffect(() => {
    if (disabled) {
      clearMinimapSubscriptionsFor?.("hud");
      return;
    }
    const { cx, cy, cells } = hudViewRef.current;
    updateMinimapSubscriptions(
      cx,
      cy,
      cells,
      cells,
      2,
      "hud",
      resolutionFor(cells)
    );
  }, [
    disabled,
    hudView,
    updateMinimapSubscriptions,
    resolutionFor,
    clearMinimapSubscriptionsFor,
  ]);

  // Auto-follow main view
  useEffect(() => {
    if (disabled || !mainViewMoveToken) return;
    if (performance.now() - (lastMmInteractionAtRef.current || 0) < 300) return;

    const container = containerRef?.current;
    if (!container) return;

    const width = container.clientWidth || 0;
    const height = container.clientHeight || 0;
    const { viewX: vx, viewY: vy, zoom: z } = mainViewRef.current;
    const cwx = Math.floor((vx + width / 2 / z) / CELL_SIZE);
    const cwy = Math.floor((vy + height / 2 / z) / CELL_SIZE);

    hudViewRef.current = {
      cx: cwx,
      cy: cwy,
      cells: hudViewRef.current.cells,
    };
    setHudView(hudViewRef.current);
    schedulePaint();
    const { cells } = hudViewRef.current;
    const resolution = resolutionFor(cells);
    updateMinimapSubscriptions(cwx, cwy, cells, cells, 2, "hud", resolution);
  }, [
    mainViewMoveToken,
    disabled,
    CELL_SIZE,
    containerRef,
    updateMinimapSubscriptions,
    schedulePaint,
    resolutionFor,
  ]);

  // Track latest main view values
  useEffect(() => {
    if (viewX !== undefined && viewY !== undefined && zoom !== undefined) {
      mainViewRef.current = { viewX, viewY, zoom };
    }
  }, [viewX, viewY, zoom]);

  // Paint on interval
  useEffect(() => {
    schedulePaint();
    const id = setInterval(schedulePaint, 100);
    return () => clearInterval(id);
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
