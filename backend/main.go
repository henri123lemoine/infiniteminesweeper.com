package main

import (
	"embed"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/http/pprof"
	"os"
	"os/signal"
	"runtime"
	"syscall"
)

//go:embed dist/*
var content embed.FS

const (
	ChunkSize   = 64
	SendBufSize = 256 // outbound msgs kept per player before back‑pressure
)

// findAvailablePort scans ports 8080-8099 and returns the first available one.
func findAvailablePort() string {
	for p := 8080; p <= 8099; p++ {
		addr := fmt.Sprintf(":%d", p)
		ln, err := net.Listen("tcp", addr)
		if err == nil {
			ln.Close()
			return fmt.Sprintf("%d", p)
		}
	}
	log.Fatal("No available port in range 8080-8099")
	return ""
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "purge" {
		os.Exit(runPurge(os.Args[2:], os.Stdout, os.Stderr))
	}

	mustLoadEnv()

	runtime.GOMAXPROCS(1)

	var port string
	if os.Getenv("MODE") == "development" {
		port = findAvailablePort()
	} else {
		// honour $PORT for Heroku/Fly style deploys
		port = os.Getenv("PORT")
		if port == "" {
			port = "8080"
		}
	}
	addr := "0.0.0.0:" + port

	server := NewServer()
	server.initPersistence()
	if err := server.loadBans(); err != nil {
		log.Printf("[bans] initial load failed: %v", err)
	}
	go server.runBanReloader()

	if os.Getenv("MODE") == "development" {
		server.devRevealOriginArea(30)
		server.devAddTestUsers(100)

		cfgs := []BotConfig{
			{
				Name:             "CalmBot",
				FlagID:           56,
				ActionsPerSecond: 2,
				FocusRadius:      4,
			},
			{
				Name:                "SpeedBot",
				FlagID:              38,
				ActionsPerSecond:    3,
				FailFlagProbability: 0.08,
				FocusRadius:         6,
			},
			{
				Name:                "BBot",
				FlagID:              69,
				ActionsPerSecond:    2,
				FailFlagProbability: 0.14,
				FocusRadius:         5,
			},
			{
				Name:             "OPBot",
				FlagID:           80,
				ActionsPerSecond: 3,
				FocusRadius:      6,
			},
		}
		server.devStartCountingBots(cfgs)
	}

	http.HandleFunc("/ws", server.handleWebSocket)
	http.HandleFunc("/hotspot", server.handleHotspot)
	http.HandleFunc("/leaderboard", server.handleLeaderboardHTTP)
	http.HandleFunc("/stats/", server.handleStatsPage)
	http.HandleFunc("GET /overview/{level}/{x}/{y}", server.handleOverviewTile)
	http.HandleFunc("/profile/update", server.handleProfileUpdate)
	distFS, _ := fs.Sub(content, "dist")
	staticFiles, err := loadStaticFiles(distFS)
	if err != nil {
		log.Fatalf("failed to load embedded frontend: %v", err)
	}
	http.Handle("/", newStaticHandler(staticFiles, http.FileServer(http.FS(distFS))))

	go server.runLeaderboardBroadcaster()
	go server.runMinimapBroadcaster()
	go server.runOverviewBroadcaster()
	go server.runPlayerPositionBroadcaster()

	// Optional Prometheus metrics endpoint on a separate port — kept off the
	// public mux so it's reachable from fly's internal scraper but not the
	// public internet. See fly.toml's [[metrics]] block.
	if metricsPort := os.Getenv("METRICS_PORT"); metricsPort != "" {
		go func() {
			mux := http.NewServeMux()
			mux.HandleFunc("/metrics", server.handleMetrics)
			metricsAddr := "0.0.0.0:" + metricsPort
			log.Printf("Metrics server on http://%s/metrics", metricsAddr)
			if err := http.ListenAndServe(metricsAddr, mux); err != nil {
				log.Printf("metrics server exited: %v", err)
			}
		}()
	}

	// Fly sends SIGINT on auto-stop and deploys; flush on the way out or
	// every stop loses up to a flush interval of play.
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		sig := <-sigCh
		log.Printf("[shutdown] received %v, flushing WAL + snapshot", sig)
		server.persistOnShutdown()
		os.Exit(0)
	}()

	// Optional pprof endpoint — set PPROF_PORT=6060 in dev to enable
	// `go tool pprof http://localhost:6060/debug/pprof/profile` etc.
	// Localhost-only with a dedicated mux so it doesn't leak the game
	// handlers on a second port.
	if pprofPort := os.Getenv("PPROF_PORT"); pprofPort != "" {
		runtime.SetBlockProfileRate(1)
		runtime.SetMutexProfileFraction(1)
		go func() {
			mux := http.NewServeMux()
			mux.HandleFunc("/debug/pprof/", pprof.Index)
			mux.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
			mux.HandleFunc("/debug/pprof/profile", pprof.Profile)
			mux.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
			mux.HandleFunc("/debug/pprof/trace", pprof.Trace)
			log.Printf("pprof on http://localhost:%s/debug/pprof/", pprofPort)
			if err := http.ListenAndServe("localhost:"+pprofPort, mux); err != nil {
				log.Printf("pprof server exited: %v", err)
			}
		}()
	}

	fmt.Printf("Server running at: http://%s/\n", addr)
	log.Fatal(http.ListenAndServe(addr, canonicalHost(server.banGate(http.DefaultServeMux))))
}
