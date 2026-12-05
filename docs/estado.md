# Estado de verificación

- La prueba vertical en memoria no es una implementación del protocolo final ni admite datos reales.
- En Windows con Go 1.26.1: `go test ./...` y `go vet ./...` pasaron. `go test -race ./...` no se ejecutó: CGO está desactivado y el detector lo requiere.
- Falta conectar PostgreSQL, implementar seguridad y durabilidad, y construir el complemento.
- Docker: CLI instalada; el motor no estaba disponible durante el desarrollo. No se ha verificado Compose.
- iOS, macOS y Windows con Obsidian: no probados. La simulación no es E2E real.
- Propietario del repositorio remoto y licencia pendientes; no se ha creado ni publicado ningún remoto.
