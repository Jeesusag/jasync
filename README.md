# Jasync

Servicio de sincronización autoalojado para Obsidian, en desarrollo. La especificación está en `Jasync_Requerimientos.md`.

**Estado: prototipo experimental, no usar con bóvedas reales ni exponer a una red pública.** Existe una API con PostgreSQL, vinculación y recuperación experimentales, además de componentes cifrados de sincronización. Se ha probado un intercambio sintético en Obsidian; la sincronización general todavía no está habilitada. Véase `docs/estado.md` para el alcance y las limitaciones.

## Prueba vertical sintética

Requiere Go 1.26. En `server/` ejecutar `go test ./...` y `go test -race ./...`. Los tests simulan dos clientes que comparten una clave AES-256-GCM, envían al servidor un sobre cifrado y recuperan su contenido; prueban además idempotencia, conflicto y concurrencia. El servidor no recibe la clave ni el texto de prueba. Esto no prueba Obsidian, iOS, PostgreSQL, red real ni recuperación tras reinicio.

Para ejecutar el servidor de prueba local: `go run ./cmd/jasync` desde `server/`. Escucha exclusivamente en `127.0.0.1:8787`; finalizar con Ctrl+C. Los datos se pierden al detenerlo. Los endpoints no constituyen el protocolo definitivo.

## Pendiente antes de uso

La capa experimental de PostgreSQL y la API se han probado en una base efímera con clientes sintéticos. `go run ./cmd/jasync-api` habilita la API experimental solo en loopback con `JASYNC_DATABASE_URL` y una base previamente inicializada; su contrato está en `docs/api/experimental.md`. El Compose experimental también está limitado al host local. Falta completar la sincronización automática, resolución de conflictos, borrados y adjuntos, durabilidad, seguridad de red y copias de seguridad operativas. Se requieren pruebas con dispositivos reales y revisión de seguridad.

## Complemento experimental

Con Node 24, en `plugin/`, ejecutar `npm ci`, `npm test`, `npm run typecheck` y `npm run build`. Para instalar el complemento en una bóveda de prueba, copiar `main.js`, `manifest.json` y `THIRD_PARTY_LICENSES.txt` en `.obsidian/plugins/jasync/`. El ciclo experimental de Markdown requiere dispositivo vinculado y clave desbloqueada; admite ejecución manual y una opción automática que se activa expresamente. Existen comandos experimentales para conservar una edición local en conflicto y restaurar una revisión antigua con una copia previa. La subida automática de notas sintéticas se probó en Obsidian Windows; los flujos de conflicto y restauración se probaron con clientes Node, no en la interfaz real. No maneja borrados, movimientos ni adjuntos. La API de almacenamiento no garantiza fsync ni atomicidad ante apagón; un archivo perdido puede ocultar un retroceso. No se ha probado en iOS.

## Integración PostgreSQL aislada

`compose.test.yaml` es solo para una base efímera de pruebas, sin datos reales ni volúmenes persistentes. En Windows con PowerShell y Docker en ejecución, ejecutar `./scripts/test-postgres.ps1` desde la raíz. El script genera credenciales temporales y un nombre de proyecto único, levanta la base, ejecuta las pruebas y retira el proyecto de prueba. Para ejecución manual, definir `JASYNC_TEST_PASSWORD`, levantar `docker compose -f compose.test.yaml up -d --wait`, consultar el puerto con `docker compose -f compose.test.yaml port db 5432` y apuntar `JASYNC_TEST_DATABASE_URL` a esa base; desde `server/`, ejecutar `go test -count=1 -v ./internal/store`. La prueba necesita una base vacía y usa identificadores fijos. No usar el archivo para producción.

La prueba integrada también ejecuta un cliente TypeScript en Node 24 que envía una revisión cifrada por HTTP a PostgreSQL, simula una confirmación perdida y verifica que el reintento no la duplica. Usa almacenamiento simulado y no ejecuta Obsidian.

`./scripts/test-backup-restore.ps1` crea dos proyectos Docker efímeros, escribe una revisión sintética, ejecuta `pg_dump` y `pg_restore` y comprueba el descifrado en la segunda base. Es una prueba aislada, no un procedimiento de respaldo de producción.

`./scripts/test-compose.ps1` construye y comprueba el Compose experimental con credenciales sintéticas y almacenamiento efímero. Prueba migración, disponibilidad, publicación en loopback, API sin privilegios root y reinicio de la API; no verifica reinicio de PostgreSQL ni persistencia del volumen de producción. Elimina los contenedores y la red de su proyecto temporal, pero deja las imágenes de compilación locales. Para configuración y advertencias, consultar `docs/docker-experimental.md`.

El remoto configurado es `https://github.com/Jeesusag/jasync.git`; la licencia está pendiente.
