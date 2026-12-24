# Frontend CLAUDE.md

Frontend-specific guidance for Claude Code when working with the React-based infinite minesweeper client.

## Setup & Build

- Run frontend as described in main `CLAUDE.md` file only
- Test build: `make frontend-build` (outputs to `../backend/dist`)
- Go binary embeds frontend via `//go:embed dist/*`
- Production builds are minified; use `__DEV__` flag for dev-specific code

## Architecture Overview

React SPA with WebSocket game client, canvas rendering, and optimistic state updates.

### Core Modules

**App.jsx** - Main component orchestrating game UI

- Manages tabs (play/leaderboard/advancements) and user authentication
- Coordinates between game state, renderer, and UI components

**useGameState.js** - WebSocket client and state management

- Binary protobuf protocol over WebSocket with auto-reconnect
- Optimistic updates tracked by request ID, reconciled with server events
- Dynamic chunk subscriptions based on viewport
- Commands: Reveal, Flag, Join | Events: ChunkUpdate, ScoreUpdate

**BoardRenderer.js** - WebGL rendering of the board

- One texel per cell in a texture that wraps around; a shader looks up the cells under each pixel
- `CanvasRenderer.js` has the same `render` interface and stands in without WebGL
- `cellArt.js`: how cells and numbers look; sprites come from the generated spritesheet (see `assets/sprites.yaml`)
- See `docs/PERFORMANCE.md` for the design

**camera.js** - Position and zoom of the board, eased per frame. `App.jsx` draws from it directly; React state follows about every 100 ms, so never render the board from state

**mines.js** - Mine maps and adjacency for whole chunks

**Minimap.jsx** - Corner minimap during gameplay

**OverviewMinimap.jsx** - Full-screen map

- `overviewGeometry.js`: tile pyramid, which levels and tiles a view needs
- `overviewTiles.js`: fetches tiles over HTTP, applies patches from the WebSocket
- See `docs/PERFORMANCE.md` for the design

**FlagSelector.jsx** - Flag customization UI

### State Strategy

- **React Refs**: Performance-critical game data (revealedCellsRef, flaggedCellsRef, playerFlagsRef)
- **React State**: UI state (tabs, overlays, user input)
- **Server Authority**: All game state authoritative on server, client predicts and reconciles

## Generated Assets

Not in git, created during build:

- `src/gen/messages_pb.js` - Protobuf stubs from `../proto/messages.proto`
- `src/assets/spritesheet.png|json` - From `assets/raw/*` + `sprites.yaml` config
