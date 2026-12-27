package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	cfg, err := loadAppConfigFromEnv()
	if err != nil {
		log.Fatalf("apns-relay configuration error: %v", err)
	}
	handler, err := buildHandler(cfg)
	if err != nil {
		log.Fatalf("apns-relay initialization error: %v", err)
	}

	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	log.Printf("apns-relay listening on %s (apns_configured=%t oidc_configured=%t oidc_exchange_configured=%t)", cfg.Addr, cfg.APNS.Enabled, cfg.OIDC.IssuerURL != "", cfg.OIDC.IssuerURL != "" && cfg.OIDC.ClientID != "" && cfg.OIDC.ClientSecret != "")
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("apns-relay failed: %v", err)
	}
}
