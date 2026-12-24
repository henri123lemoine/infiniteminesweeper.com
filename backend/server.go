package main

import (
	"container/list"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aws/aws-sdk-go/service/s3"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

const (
	seedCacheMaxEntries    = 200000
	densityCacheMaxEntries = 200000
	// ~2KB/entry avg, ~8KB on heavily-flagged chunks — 8000 entries is
	// ~16MB typical, ~64MB worst case, well within the 256MB fly machine.
	chunkSyncCacheMaxEntries  = 8000
	mineBitmapCacheMaxEntries = 20000 // 512B each -> ~10MB cap
)

type Server struct {
	secret []byte

	// Single mutex for all world state
	stateMu sync.RWMutex

	// World state - just what cells are revealed and by whom
	chunks              map[ChunkID]*ChunkBits // Which cells are revealed (bitset)
	flags               map[ChunkID]*chunkFlags
	snapshotSharedFlags map[ChunkID]struct{}
	// Dominant revealer per 8x8 block, for territory attribution
	territory map[ChunkID]*chunkTerritory
	// Who revealed each mine, for the "who stepped on it" tooltip
	explosions map[ChunkID]chunkExplosions
	scores     map[uint32]int32 // playerID -> score
	// Consecutive mistake-free actions; feeds the flawless-streak bonus and
	// resets on any wrong flag or mine hit.
	streaks map[uint32]uint32
	subs    map[ChunkID]map[uint32]struct{} // who wants reveals for each chunk
	// Reverse index of per-player subscriptions for fast diffing of view updates
	playerSubs map[uint32]map[ChunkID]struct{}
	// Recency tracking for per-player subscriptions (for LRU eviction)
	playerSubLastSeen map[uint32]map[ChunkID]uint64
	// Monotonic counter for last-seen timestamps
	subTick uint64
	// Max number of chunks to keep subscribed per player (soft cap via LRU)
	maxPlayerSubs int
	totalRevealed uint64

	// leaderboard cache
	lbVersion   uint64
	lbProto     []byte
	lbDirty     bool
	playerFlags map[uint32]uint32     // playerID -> flagID
	playerViews map[uint32]PlayerView // last known view position (chunk, cell)
	// Incremented whenever a position packet could change, allowing the
	// broadcaster to stay idle when no client state changed.
	playerViewsVersion uint64

	// Advancements
	playerStats          map[uint32]*PlayerStats    // playerID -> lifetime stat counters
	unlockedAdvancements map[uint32]map[string]bool // playerID -> set of unlocked achievement IDs
	unlockedFlags        map[uint32]map[uint32]bool // playerID -> set of unlocked paid flag IDs
	// Last AdvancementSync push per player; throttles live progress updates.
	advSyncLast map[uint32]time.Time

	// Players
	playersMu   sync.RWMutex
	players     map[uint32]map[*Player]struct{}
	playerNames map[uint32]string
	// Fast lookup to reuse identity by name if token is missing/invalid
	nameToPlayerID map[string]uint32
	nextPlayerID   uint32
	// Ephemeral spectator IDs (separate space, no identity/state persisted)
	nextSpectatorID uint32
	sessionTokens   map[string]uint32 // session_token -> playerID
	botIDs          map[uint32]bool   // track which player IDs are bots

	// Seed cache for performance
	seedCache   map[ChunkID]uint64
	seedCacheMu sync.RWMutex

	// Density cache for per-chunk bomb densities
	densityCache   map[ChunkID]float64
	densityCacheMu sync.RWMutex

	// Cached serialized ChunkSync, invalidated on reveal/flag. Many players
	// panning over the same region re-serialize the same chunk; the cache
	// collapses that duplicate work. Accessed under chunkSyncCacheMu only —
	// stateMu is already held by callers, but that doesn't protect the map
	// from concurrent populate-on-miss by parallel RLock readers.
	chunkSyncCache   map[ChunkID]*chunkSyncEntry
	chunkSyncCacheMu sync.Mutex

	// mineBitmaps[cid][i] = bit i set iff cell i is a mine. Deterministic from
	// (seed, density), so never invalidated.
	mineBitmaps   map[ChunkID]*[512]byte
	mineBitmapsMu sync.Mutex

	// Persistence configuration
	useS3   bool
	dataDir string

	// AWS S3 client and WAL
	s3Client   *s3.S3
	bucketName string
	walBuffer  []WALEntry
	walMutex   sync.Mutex
	walSeq     uint64
	// Signal used to wake the WAL flush worker when walBuffer grows past a
	// threshold. Buffered size 1 + non-blocking send = signals are coalesced
	// and writers never block.
	walFlushSignal chan struct{}
	snapshotSignal chan struct{}
	// Consecutive failed WAL flushes; reveals are refused past
	// walFailuresBeforeReadOnly so play that can't be saved isn't accepted.
	walFlushFailures atomic.Int32
	// Serializes appends and trims of the disk WAL file.
	walFileMu        sync.Mutex
	snapshotMu       sync.Mutex
	lastSnapshotUnix atomic.Int64

	// Gameplay rules
	// Chebyshev distance for proximity-limited actions (reveal/flag).
	// Negative value disables the restriction (used in tests).
	proximityRadius int

	upgrader websocket.Upgrader

	// Minimap streaming state. One tile per chunk (palette computed on demand
	// from authoritative world state rather than cached per-resolution).
	minimapTiles       map[ChunkID]*MinimapTile        // per-chunk dirty bitset + version
	minimapSubs        map[ChunkID]map[uint32]struct{} // per-tile subscriber sets
	minimapPlayerRes   map[uint32]uint32               // player resolution preferences (player ID -> resolution)
	minimapSubCount    map[uint32]int                  // per-player minimap subscription count (for cap enforcement)
	minimapDirtyTiles  map[ChunkID]struct{}            // tiles with pending dirties
	minimapCache16     map[ChunkID][]byte              // precomputed 16×16 overview tiles
	overviewSlots      chan struct{}
	overviewTiles      map[ChunkID]*overviewTile
	overviewDetails    map[ChunkID]*list.Element
	overviewDetailLRU  list.List
	overviewImages     map[uint32]*overviewImage
	overviewDirty      map[ChunkID]struct{}
	overviewSubs       map[*Player]map[uint32]overviewSubscription
	overviewRevision   uint64
	overviewRequests   uint64
	overviewSnapBytes  uint64
	overviewPatchBytes uint64
	overviewWireBytes  uint64

	statsPage     statsPageCache
	worldOverview worldOverviewCache

	banned    atomic.Pointer[banList]
	banFileMu sync.Mutex
	autoBans  atomic.Uint64

	botMu    sync.Mutex
	botWatch map[uint32]*botWatch
}

func NewServer() *Server {
	return &Server{
		secret:              []byte("minesweeper-secret-key"),
		chunks:              make(map[ChunkID]*ChunkBits),
		flags:               make(map[ChunkID]*chunkFlags),
		snapshotSharedFlags: make(map[ChunkID]struct{}),
		territory:           make(map[ChunkID]*chunkTerritory),
		explosions:          make(map[ChunkID]chunkExplosions),
		scores:              make(map[uint32]int32),
		streaks:             make(map[uint32]uint32),
		subs:                make(map[ChunkID]map[uint32]struct{}),
		playerSubs:          make(map[uint32]map[ChunkID]struct{}),
		playerSubLastSeen:   make(map[uint32]map[ChunkID]uint64),
		subTick:             0,
		// largest view rect + prefetch margin plus retention slack.
		maxPlayerSubs:        4096,
		players:              make(map[uint32]map[*Player]struct{}),
		playerNames:          make(map[uint32]string),
		nameToPlayerID:       make(map[string]uint32),
		playerFlags:          make(map[uint32]uint32),
		playerViews:          make(map[uint32]PlayerView),
		playerStats:          make(map[uint32]*PlayerStats),
		unlockedAdvancements: make(map[uint32]map[string]bool),
		unlockedFlags:        make(map[uint32]map[uint32]bool),
		advSyncLast:          make(map[uint32]time.Time),
		sessionTokens:        make(map[string]uint32), // Initialize the new map
		botIDs:               make(map[uint32]bool),
		seedCache:            make(map[ChunkID]uint64),
		densityCache:         make(map[ChunkID]float64),
		chunkSyncCache:       make(map[ChunkID]*chunkSyncEntry),
		mineBitmaps:          make(map[ChunkID]*[512]byte),
		walFlushSignal:       make(chan struct{}, 1),
		snapshotSignal:       make(chan struct{}, 1),
		nextPlayerID:         1,
		nextSpectatorID:      1,
		dataDir:              "data",
		proximityRadius:      2, // default behavior: must be within distance <= 2 of any revealed cell
		upgrader: websocket.Upgrader{
			// Reject cross-site WebSocket requests (prevents CSRF via <iframe>).
			CheckOrigin: func(r *http.Request) bool {
				origin := r.Header.Get("Origin")
				if origin == "" {
					return true
				}
				u, err := url.Parse(origin)
				if err != nil {
					return false
				}
				clean := func(h string) string {
					h = strings.TrimSuffix(h, ":80")
					h = strings.TrimSuffix(h, ":443")
					return h
				}
				return clean(u.Host) == clean(r.Host)
			},
		},

		// Minimap
		minimapTiles:      make(map[ChunkID]*MinimapTile),
		minimapSubs:       make(map[ChunkID]map[uint32]struct{}),
		minimapPlayerRes:  make(map[uint32]uint32),
		minimapSubCount:   make(map[uint32]int),
		minimapDirtyTiles: make(map[ChunkID]struct{}),
		minimapCache16:    make(map[ChunkID][]byte),
		overviewSlots:     make(chan struct{}, 2),
		overviewTiles:     make(map[ChunkID]*overviewTile),
		overviewDetails:   make(map[ChunkID]*list.Element),
		overviewImages:    make(map[uint32]*overviewImage),
		overviewDirty:     make(map[ChunkID]struct{}),
		overviewSubs:      make(map[*Player]map[uint32]overviewSubscription),
	}
}

// generateSessionToken creates a new, cryptographically secure session token.
func generateSessionToken() string {
	return uuid.New().String()
}

func (s *Server) generateChunkSeed(chunkID ChunkID) uint64 {
	// Cache seeds to avoid repeated HMAC calculations.
	s.seedCacheMu.RLock()
	if seed, exists := s.seedCache[chunkID]; exists {
		s.seedCacheMu.RUnlock()
		return seed
	}
	s.seedCacheMu.RUnlock()

	h := hmac.New(sha256.New, s.secret)
	binary.Write(h, binary.LittleEndian, chunkID.X)
	binary.Write(h, binary.LittleEndian, chunkID.Y)
	hash := h.Sum(nil)
	seed := binary.LittleEndian.Uint64(hash[:8])

	s.seedCacheMu.Lock()
	// Random eviction when full: Go's `for k := range m; break` yields a
	// randomly-chosen key (map iteration starts at a random bucket on each
	// call), which is approximately competitive with LRU for our access
	// pattern — hot chunks get re-inserted faster than they get evicted,
	// cold chunks drop out naturally, and we pay zero per-entry overhead.
	if len(s.seedCache) >= seedCacheMaxEntries {
		for k := range s.seedCache {
			delete(s.seedCache, k)
			break
		}
	}
	s.seedCache[chunkID] = seed
	s.seedCacheMu.Unlock()

	return seed
}

// handleHotspot returns the chunk with the highest number of active subscribers (players nearby).
// Falls back to {X:0, Y:0} when there is no activity yet.
func (s *Server) handleHotspot(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	s.stateMu.RLock()
	var (
		bestChunk ChunkID
		bestCount int
	)
	for cid, set := range s.subs {
		c := len(set)
		if c > bestCount {
			bestCount = c
			bestChunk = cid
		}
	}
	s.stateMu.RUnlock()

	// Conservative default when no one is around
	resp := struct {
		X     int64 `json:"X"`
		Y     int64 `json:"Y"`
		Count int   `json:"count"`
	}{X: bestChunk.X, Y: bestChunk.Y, Count: bestCount}

	// Encode JSON (ignore write errors deliberately)
	_ = json.NewEncoder(w).Encode(resp)
}

type leaderboardEntry struct {
	Name   string `json:"name"`
	Score  int32  `json:"score"`
	FlagID uint32 `json:"flagID"`
}

// collectLeaderboardLocked returns the best score per name, unsorted so the
// caller can sort after releasing the lock. Caller must hold s.stateMu.
func (s *Server) collectLeaderboardLocked() []leaderboardEntry {
	bestByName := make(map[string]leaderboardEntry)
	bans := s.bans()
	for pid, sc := range s.scores {
		if bans.bannedPlayer(pid) {
			continue
		}
		name := s.playerNames[pid]
		e := leaderboardEntry{Name: name, Score: sc, FlagID: s.playerFlags[pid]}
		if prev, ok := bestByName[name]; !ok || e.Score > prev.Score {
			bestByName[name] = e
		}
	}
	out := make([]leaderboardEntry, 0, len(bestByName))
	for _, e := range bestByName {
		out = append(out, e)
	}
	return out
}

func sortLeaderboard(entries []leaderboardEntry) {
	sort.Slice(entries, func(i, j int) bool { return entries[i].Score > entries[j].Score })
}

// handleLeaderboardHTTP serves a deduplicated, full leaderboard (best score per name), sorted desc.
func (s *Server) handleLeaderboardHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	s.stateMu.RLock()
	out := s.collectLeaderboardLocked()
	s.stateMu.RUnlock()

	sortLeaderboard(out)
	_ = json.NewEncoder(w).Encode(out)
}

type profileUpdateReq struct {
	Name   *string `json:"name"`
	FlagID *uint32 `json:"flagID"`
}

type profileUpdateResp struct {
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
	Name     string `json:"name"`
	FlagID   uint32 `json:"flagID"`
	Score    int32  `json:"score"`
	PlayerID uint32 `json:"playerID"`
}

// handleProfileUpdate updates the current player's display name and/or flag without
// changing their identity or resetting the score. Identifies the player via session token.
func (s *Server) handleProfileUpdate(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		_ = json.NewEncoder(w).Encode(profileUpdateResp{OK: false, Error: "method not allowed"})
		return
	}

	// Extract token from headers (X-Session-Token or Authorization: Bearer ...)
	token := r.Header.Get("X-Session-Token")
	if token == "" {
		const prefix = "Bearer "
		auth := r.Header.Get("Authorization")
		if strings.HasPrefix(auth, prefix) {
			token = strings.TrimPrefix(auth, prefix)
		}
	}
	if token == "" {
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(profileUpdateResp{OK: false, Error: "missing session token"})
		return
	}

	var req profileUpdateReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(profileUpdateResp{OK: false, Error: "invalid json"})
		return
	}

	s.stateMu.Lock()
	defer s.stateMu.Unlock()

	pid, ok := s.sessionTokens[token]
	if !ok || s.isPlayerBanned(pid) {
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(profileUpdateResp{OK: false, Error: "invalid session token"})
		return
	}

	// Update name if provided
	if req.Name != nil {
		newName := strings.TrimSpace(*req.Name)
		current := s.playerNames[pid]
		if newName != current {
			if errorMsg := s.validateUsername(newName, pid); errorMsg != "" {
				if errorMsg == "Invalid username" {
					w.WriteHeader(http.StatusBadRequest)
				} else {
					w.WriteHeader(http.StatusConflict)
				}
				_ = json.NewEncoder(w).Encode(profileUpdateResp{OK: false, Error: errorMsg})
				return
			}
			if current != "" {
				delete(s.nameToPlayerID, current)
			}
			s.nameToPlayerID[newName] = pid
			s.playerNames[pid] = newName
			s.lbDirty = true
		}
	}

	// Update flag if provided and unlocked for this player
	if req.FlagID != nil && s.isFlagUnlockedLocked(pid, *req.FlagID) {
		if s.playerFlags[pid] != *req.FlagID {
			s.playerFlags[pid] = *req.FlagID
			s.playerViewsVersion++
			s.lbDirty = true
		}
	}

	s.walLogPlayerLocked(pid, "")

	resp := profileUpdateResp{
		OK:       true,
		Name:     s.playerNames[pid],
		FlagID:   s.playerFlags[pid],
		Score:    s.scores[pid],
		PlayerID: pid,
	}
	_ = json.NewEncoder(w).Encode(resp)
}
