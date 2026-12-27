package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jkaflik/triage/watchdog/internal/watchdog"
)

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	cfg, err := watchdog.LoadRuntimeConfig(os.Getenv)
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		os.Exit(1)
	}
	if cfg.AuthToken == "" {
		logger.Warn("WATCHDOG_AUTH_TOKEN is not set; POST /v1/heartbeat will reject all requests")
	}

	notifiers, err := watchdog.BuildNotifiers(cfg, logger)
	if err != nil {
		logger.Error("invalid notifier configuration", "error", err)
		os.Exit(1)
	}
	dispatcher := watchdog.NewDispatcher(notifiers, watchdog.WithRetry(cfg.NotifyRetries, cfg.NotifyRetryBackoff))
	monitor := watchdog.NewMonitor(cfg.Monitor, watchdog.RealClock{}, dispatcher, logger)
	handler := watchdog.NewMux(monitor, cfg.AuthToken, logger, watchdog.ServerOptions{StatusToken: cfg.StatusToken})
	srv := watchdog.NewHTTPServer(cfg.Addr, handler)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go monitor.Run(ctx)

	serveErr := make(chan error, 1)
	go func() {
		serveErr <- srv.ListenAndServe()
	}()

	logger.Info("triage-watchdog listening",
		"addr", cfg.Addr,
		"notifiers", dispatcher.Notifiers(),
		"timeout", cfg.Monitor.Timeout.String(),
		"check_interval", cfg.Monitor.CheckInterval.String(),
		"startup_grace", cfg.Monitor.StartupGrace.String(),
		"repeat_interval", cfg.Monitor.RepeatInterval.String(),
	)

	var runErr error
	select {
	case err := <-serveErr:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			runErr = err
		}
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := srv.Shutdown(shutdownCtx); err != nil {
			logger.Warn("HTTP server shutdown incomplete", "error", err)
		}
		cancel()
		if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
			runErr = err
		}
	}

	// Drain queued and in-flight notifications before exiting.
	drainTimeout := cfg.Monitor.NotifyTimeout * 2
	if drainTimeout < 15*time.Second {
		drainTimeout = 15 * time.Second
	}
	drainCtx, cancelDrain := context.WithTimeout(context.Background(), drainTimeout)
	if err := monitor.Shutdown(drainCtx); err != nil {
		logger.Warn("notification drain incomplete", "error", err)
	}
	cancelDrain()

	if runErr != nil {
		logger.Error("triage-watchdog failed", "error", runErr)
		os.Exit(1)
	}
}
