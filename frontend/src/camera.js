const EASE_MS = 70;
const PLAYER_EASE_MS = 300;

// The top-left corner in world units, and screen pixels per unit. Zooming
// eases towards its goal while the point under the cursor stays put.
export class Camera {
  constructor({ x = 0, y = 0, zoom = 1, minZoom, maxZoom }) {
    this.x = x;
    this.y = y;
    this.zoom = zoom;
    this.minZoom = minZoom;
    this.maxZoom = maxZoom;
    this.zoomGoal = null;
    this.glide = null;
  }

  clampZoom(zoom) {
    return Math.min(this.maxZoom, Math.max(this.minZoom, zoom));
  }

  jumpTo(x, y, zoom = this.zoom) {
    this.x = x;
    this.y = y;
    this.zoom = zoom;
    this.zoomGoal = this.glide = null;
  }

  panBy(screenX, screenY) {
    this.x -= screenX / this.zoom;
    this.y -= screenY / this.zoom;
    this.glide = null;
    if (this.zoomGoal) {
      this.zoomGoal.screenX += screenX;
      this.zoomGoal.screenY += screenY;
    }
  }

  glideBy(x, y) {
    this.glide = { x: (this.glide?.x ?? 0) + x, y: (this.glide?.y ?? 0) + y };
  }

  zoomBy(factor, screenX, screenY) {
    this.zoomGoal = {
      zoom: this.clampZoom((this.zoomGoal?.zoom ?? this.zoom) * factor),
      screenX,
      screenY,
      worldX: this.x + screenX / this.zoom,
      worldY: this.y + screenY / this.zoom,
    };
  }

  // Returns whether there is more to animate.
  step(elapsedMs) {
    const share = 1 - Math.exp(-elapsedMs / EASE_MS);
    const { zoomGoal: goal, glide } = this;
    if (glide) {
      const done = Math.hypot(glide.x, glide.y) * this.zoom < 0.5;
      const x = done ? glide.x : glide.x * share;
      const y = done ? glide.y : glide.y * share;
      this.x += x;
      this.y += y;
      glide.x -= x;
      glide.y -= y;
      if (goal) {
        goal.worldX += x;
        goal.worldY += y;
      }
      if (done) this.glide = null;
    }
    if (goal) {
      const remaining = Math.log(goal.zoom / this.zoom);
      if (Math.abs(remaining) < 0.001) {
        this.zoom = goal.zoom;
        this.zoomGoal = null;
      } else {
        this.zoom *= Math.exp(remaining * share);
      }
      this.x = goal.worldX - goal.screenX / this.zoom;
      this.y = goal.worldY - goal.screenY / this.zoom;
    }
    return !!(this.zoomGoal || this.glide);
  }
}

// Moves players towards their targets. Every view may call this: only the time
// since the last call counts.
export function easePlayers(players, now) {
  for (const player of players.values()) {
    const elapsed = Math.max(0, now - (player.easedAt ?? now));
    const share = 1 - Math.exp(-elapsed / PLAYER_EASE_MS);
    player.x += (player.targetX - player.x) * share;
    player.y += (player.targetY - player.y) * share;
    player.easedAt = now;
  }
}
