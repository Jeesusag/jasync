// jasync-api is an experimental API for synthetic data. Container mode binds
// all container interfaces and must be published only on loopback by Compose.
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/internal/api"
	"jasync/server/internal/config"
	"jasync/server/internal/dbrole"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

func quotaBytes(raw string) (int64, error) {
	if raw == "" {
		return store.DefaultQuotaBytes, nil
	}
	value, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || value < 1 || strconv.FormatInt(value, 10) != raw {
		return 0, errors.New("invalid ciphertext quota")
	}
	return value, nil
}

func readiness(verify func(context.Context) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		probe, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if verify(probe) != nil {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

func main() {
	if err := run(); err != nil {
		log.Print("experimental API failed: ", err)
		os.Exit(1)
	}
}

func run() error {
	if _, err := api.ParseAllowedOrigins(os.Getenv("JASYNC_ALLOWED_ORIGIN")); err != nil {
		return err
	}
	url, err := config.Secret("JASYNC_DATABASE_URL")
	if err != nil {
		return err
	}
	quota, err := quotaBytes(os.Getenv("JASYNC_VAULT_QUOTA_BYTES"))
	if err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return errors.New("invalid database configuration")
	}
	defer pool.Close()
	pingCtx, done := context.WithTimeout(ctx, 5*time.Second)
	err = pool.Ping(pingCtx)
	done()
	if err != nil {
		return errors.New("database unavailable")
	}
	schemaCtx, schemaDone := context.WithTimeout(ctx, 5*time.Second)
	err = migrations.Verify(schemaCtx, pool)
	schemaDone()
	if err != nil {
		return errors.New("database schema is not current or cannot be verified")
	}
	apiRole := os.Getenv("JASYNC_API_DB_ROLE")
	if os.Getenv("JASYNC_CONTAINER") == "1" && apiRole == "" {
		return errors.New("database API role must be configured")
	}
	roleCtx, roleDone := context.WithTimeout(ctx, 5*time.Second)
	err = dbrole.VerifyCurrent(roleCtx, pool, apiRole)
	roleDone()
	if err != nil {
		return errors.New("database API role is unsafe or incomplete")
	}
	address := "127.0.0.1:8787"
	if os.Getenv("JASYNC_CONTAINER") == "1" {
		address = "0.0.0.0:8787"
	}
	mux := http.NewServeMux()
	origin := os.Getenv("JASYNC_ALLOWED_ORIGIN")
	mux.Handle("/", (api.API{Backend: store.Store{DB: pool, QuotaBytes: quota}, Context: ctx, AllowedOrigin: origin}).Handler())
	mux.HandleFunc("GET /readyz", readiness(func(ctx context.Context) error {
		if err := migrations.Verify(ctx, pool); err != nil {
			return err
		}
		return dbrole.VerifyCurrent(ctx, pool, apiRole)
	}))
	server := &http.Server{Addr: address, Handler: api.CORS(mux, origin), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 60 * time.Second, WriteTimeout: 60 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
	errs := make(chan error, 1)
	go func() { errs <- server.ListenAndServe() }()
	log.Print("Experimental API started; synthetic data only")
	select {
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return server.Shutdown(shutdown)
	case err := <-errs:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}
