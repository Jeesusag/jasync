# Jasync

Servicio de sincronización autoalojado para Obsidian, en desarrollo. La especificación está en `Jasync_Requerimientos_Codex.md`.

**Estado: prototipo experimental, no usar con bóvedas reales.** El servidor de prueba conserva datos solo en memoria y no implementa autenticación, persistencia, vinculación ni recuperación. No se debe exponer a una red. No existe todavía un complemento instalable ni una implementación de sincronización completa.

## Prueba vertical sintética

Requiere Go 1.26. En `server/` ejecutar `go test ./...` y `go test -race ./...`. Los tests simulan dos clientes que comparten una clave AES-256-GCM, envían al servidor un sobre cifrado y recuperan su contenido; prueban además idempotencia, conflicto y concurrencia. El servidor no recibe la clave ni el texto de prueba. Esto no prueba Obsidian, iOS, PostgreSQL, red real ni recuperación tras reinicio.

Para ejecutar el servidor de prueba local: `go run ./cmd/jasync` desde `server/`. Escucha exclusivamente en `127.0.0.1:8787`; finalizar con Ctrl+C. Los datos se pierden al detenerlo. Los endpoints no constituyen el protocolo definitivo.

## Pendiente antes de uso

Implementar PostgreSQL y transacciones, autenticación y vinculación, gestión y recuperación de claves, cifrado de rutas, sincronización durable y resolución de conflictos, complemento móvil, HTTPS/WSS, historial, copias de seguridad, Docker Compose y CI. Verificar con hardware real y una revisión de seguridad. No desplegar ni subir bóvedas mientras falten estas condiciones.

Git es local; el propietario y la licencia del repositorio remoto aún no están definidos.
