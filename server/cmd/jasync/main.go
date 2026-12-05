package main

import (
	"log"
	"net/http"
	"time"

	"jasync/server/internal/prototype"
)

func main() {
	s := &http.Server{Addr: "127.0.0.1:8787", Handler: prototype.New().Handler(), ReadHeaderTimeout: 5 * time.Second}
	log.Print("Experimental volatile server listening on 127.0.0.1:8787; do not use real data")
	log.Fatal(s.ListenAndServe())
}
