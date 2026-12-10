# Jasync

Servicio de sincronización autoalojado para Obsidian, en desarrollo. La especificación está en `Jasync_Requerimientos.md`.

**Estado: prototipo experimental, no usar con bóvedas reales ni exponer a una red pública.** Existe una API con PostgreSQL, vinculación y recuperación experimentales y sincronización limitada de Markdown, manual o automática con activación explícita. Se ha probado con datos sintéticos en Obsidian; aún no se ha validado la sincronización general entre dispositivos reales. Véase `docs/estado.md` para el alcance y las limitaciones.

## Prueba vertical sintética

Requiere Go 1.26.11 o posterior compatible. En `server/` ejecutar `go test ./...` y `go test -race ./...`. Los tests simulan dos clientes que comparten una clave AES-256-GCM, envían al servidor un sobre cifrado y recuperan su contenido; prueban además idempotencia, conflicto y concurrencia. El servidor no recibe la clave ni el texto de prueba. Esto no prueba Obsidian, iOS, PostgreSQL, red real ni recuperación tras reinicio.

Para ejecutar el servidor de prueba local: `go run ./cmd/jasync` desde `server/`. Escucha exclusivamente en `127.0.0.1:8787`; finalizar con Ctrl+C. Los datos se pierden al detenerlo. Los endpoints no constituyen el protocolo definitivo.

## Pendiente antes de uso

La capa experimental de PostgreSQL y la API se han probado en una base efímera con clientes sintéticos. `go run ./cmd/jasync-api` habilita la API experimental solo en loopback con `JASYNC_DATABASE_URL`, una base previamente inicializada y un rol PostgreSQL restringido como se describe en `docs/docker-experimental.md`; su contrato está en `docs/api/experimental.md`. El Compose experimental también está limitado al host local. Falta completar la sincronización automática, resolución de conflictos, borrados y adjuntos, durabilidad, seguridad de red y copias de seguridad operativas. Se requieren pruebas con dispositivos reales y revisión de seguridad.

### Despliegue local de prueba en Ubuntu

Con Docker Compose, Python 3, Git, `sudo` y Nginx ya instalados, desde un clon limpio en la rama `main`:

```sh
git pull --ff-only origin main
sh scripts/deploy-lan.sh
```

El script actualiza solo por avance rápido, crea el proyecto aislado `jasync-lan` y sus archivos privados en `~/.jasync-lan`, levanta PostgreSQL y la API, crea una identidad inicial si no existe y configura una ruta Nginx **solo en loopback**, con puertos libres distintos de 443. Selecciona por defecto `obsidiansync.hospitalmoscati.com`; otro nombre puede indicarse con `--host`. No reemplaza una configuración Nginx distinta ni adopta un proyecto o volumen ajeno. Antes de cada migración detiene solo su API y guarda un respaldo privado; PostgreSQL no se recrea automáticamente. Comprueba la API y la ruta local. Si algo falla, conserva datos y credenciales para revisión: la API puede quedar detenida; no borrar la carpeta ni el volumen para reintentar.

El despliegue inicial no habilita HTTPS ni acceso desde otros dispositivos. Una vez obtenido un certificado de confianza pública para el nombre configurado, activar por separado la ruta TLS en una dirección privada y puerto libres:

```sh
python3 scripts/enable-lan-tls.py \
  --address <IP_PRIVADA_DEL_SERVIDOR> --port <PUERTO_LIBRE> \
  --certificate <RUTA_FULLCHAIN_PEM> --key <RUTA_CLAVE_PRIVADA_PEM>
```

Sustituir los marcadores por valores reales; el puerto debe ser de 2000 a 65535 y distinto de 8443. El script valida la cadena, el nombre y la correspondencia de la clave, configura Nginx y comprueba la ruta local HTTPS. También hay que configurar el DNS interno, comprobar el firewall y validar desde cada cliente el certificado, el origen CORS y WSS. La lista de orígenes se configura explícitamente con `deploy-lan.py --origin <ORIGEN>`; repetir `--origin` para incluir varios, pues el argumento reemplaza la lista completa. No asumir el origen efectivo a partir del sistema operativo. No habilitar HTTP en la LAN ni usar bóvedas reales. Los respaldos locales incluyen datos sensibles y no sustituyen una copia externa ni una restauración comprobada; detalles y límites en [Docker experimental](docs/docker-experimental.md).

Para comprobar el estado local sin mostrar credenciales, ejecutar `python3 scripts/status-lan.py` con el mismo usuario del despliegue. Comprueba los servicios, la autenticación y la ruta local de Nginx; no verifica acceso desde otros dispositivos. Un fallo no reinicia servicios ni elimina archivos.

### Primera vinculación de prueba

El servidor no necesita pantalla ni Obsidian: el complemento se instala en cada equipo cliente. Una vez desplegado el servicio, habilitado HTTPS y comprobados DNS, certificado, puerto y acceso desde el dispositivo, se puede vincular una bóveda **ficticia**:

1. En el servidor, ejecutar `python3 scripts/invite-lan.py`. El comando muestra el UUID esperado de la bóveda y la ruta de un archivo privado, no el código. Leer el campo `code` de ese archivo únicamente en una terminal privada; no copiarlo en comandos, registros ni mensajes. Caduca en diez minutos.
2. En Obsidian del equipo, instalar y activar el complemento en la bóveda de prueba. En los ajustes de Jasync, indicar la URL HTTPS completa, incluido el puerto elegido, el UUID esperado verificado por un canal confiable y el código. Revisar el servidor y la bóveda mostrados y finalizar la vinculación pendiente. Las rutas nuevas requieren actualizar primero el servidor; los intentos pendientes antiguos conservan su mecanismo anterior.
3. En el primer equipo, preparar una clave de prueba y guardar el código de recuperación fuera de la bóveda antes de confirmarlo. Este código es distinto de la invitación y es necesario para recuperar la clave; el respaldo de PostgreSQL no lo sustituye.
4. Para cada equipo adicional, revisar primero cualquier vínculo pendiente y generar una invitación nueva con `python3 scripts/invite-lan.py --new`. Vincularlo a la misma bóveda del servidor y desbloquear con el código de recuperación existente, sin crear otra clave. Comprobar la sincronización con contenido ficticio antes de cualquier otro uso.

Si falla o se interrumpe la vinculación, conservar el archivo privado y el estado pendiente del cliente para revisarlos antes de crear otra invitación o cancelar. La herramienta no altera un vínculo pendiente de otro servidor. Los orígenes CORS/WSS, el flujo en Ubuntu y la vinculación entre dispositivos físicos aún requieren validación; véanse [administración experimental](docs/administracion-experimental.md) y [estado](docs/estado.md).

Para ensayar otra bóveda independiente, el operador puede crearla con `python3 scripts/create-vault-lan.py --name etiqueta` y añadir `--vault-name etiqueta` a los comandos de invitación y dispositivos. La etiqueta es solo una referencia local; el primer dispositivo debe generar una clave de recuperación propia. Este flujo aún no implementa cuentas de personas ni su baja completa y solo se ha probado con datos ficticios.

## Complemento experimental

Con Node 24, en `plugin/`, ejecutar `npm ci`, `npm test`, `npm run typecheck` y `npm run package`. El paquete local se prepara en `dist/jasync/`, con versiones de manifiesto y paquete coincidentes y `SHA256SUMS`. Desde ese directorio, verificarlo con `shasum -a 256 -c SHA256SUMS` en macOS o `sha256sum -c SHA256SUMS` en Linux. Estos hashes detectan cambios respecto al archivo de sumas, pero no autentican su procedencia. Para instalarlo en una bóveda de prueba, copiar `main.js`, `manifest.json` y `THIRD_PARTY_LICENSES.txt` en `.obsidian/plugins/jasync/`. El ciclo experimental requiere dispositivo vinculado y clave desbloqueada; admite ejecución manual y una opción automática que se activa expresamente. Existen comandos experimentales para conflictos, historial y restauración. Los adjuntos tienen una opción desactivada por defecto: reciben archivos nuevos y detienen los reemplazos remotos para revisión manual. En las actualizaciones incrementales admitidas, el complemento prepara una copia remota y, si existe una edición en cola con la misma base, otra copia de esa edición; conserva el original, la cola y el cursor hasta la revisión. Otros conflictos mantienen sus comandos de revisión. Los eventos de renombrado y borrado de archivos y carpetas intentan registrar cambios mientras la bóveda está lista y la clave desbloqueada; también existe registro manual. Los cambios de ruta remotos requieren revisión manual. Un comando registra movimientos y borrados explícitos de archivos rastreados de una carpeta; se aplican los límites generales de 10 000 entradas y 40 millones de caracteres cifrados por lote. Se probaron 101 archivos sintéticos, pero no los límites máximos ni el rendimiento móvil; las carpetas vacías no se sincronizan. Se requiere actualizar todos los dispositivos y probar solo con datos sintéticos. Algunos flujos se probaron únicamente con clientes sintéticos. En Obsidian real se observaron sincronización automática de notas entre Mac, Windows y iPhone, y escenarios limitados de reconexión y reanudación; faltan pruebas de conflictos, recuperación integral y otras plataformas. La API de almacenamiento no garantiza fsync ni atomicidad ante apagón; un archivo perdido puede ocultar un retroceso.

El empaquetador prepara primero un directorio temporal y conserva cualquier candidato anterior completo bajo `dist/jasync-previous-*/jasync/`; no elimina sus archivos. Ejecuta una sola compilación a la vez. Si se interrumpe el proceso, inspecciona el bloqueo `.jasync-package-lock`, los candidatos `.jasync-stage-*` y las copias anteriores antes de retirarlos o volver a empaquetar. El reintento se detiene mientras quede una preparación sin revisar o falte `dist/jasync/` y existan candidatos anteriores. Si el destino falta y se ha identificado la copia anterior, desde `plugin/` ejecuta `node recover-artifact.mjs jasync-previous-XXXXXX`, sustituyendo el nombre por el directorio exacto. La recuperación comprueba sumas y manifiesto, exige los cuatro archivos esperados y no elimina la copia ni sobrescribe un destino existente. Si se interrumpe, conserva y revisa cualquier destino incompleto antes de reintentar; los archivos adicionales requieren revisión manual. Las sumas no autentican el origen. La sustitución de directorios no garantiza durabilidad ante apagón y este procedimiento no actualiza instalaciones ni respalda diarios de una bóveda.

## Integración PostgreSQL aislada

`compose.test.yaml` es solo para una base efímera de pruebas, sin datos reales ni volúmenes persistentes. Con Docker en ejecución, ejecutar desde la raíz `sh ./scripts/test-postgres.sh` en macOS/Linux o `./scripts/test-postgres.ps1` en Windows con PowerShell. El script genera credenciales temporales y un nombre de proyecto único, levanta la base, ejecuta las pruebas y retira el proyecto de prueba. Para ejecución manual, definir `JASYNC_TEST_PASSWORD`, levantar `docker compose -f compose.test.yaml up -d --wait`, consultar el puerto con `docker compose -f compose.test.yaml port db 5432` y apuntar `JASYNC_TEST_DATABASE_URL` a esa base; desde `server/`, ejecutar `go test -count=1 -v ./internal/store`. La prueba necesita una base vacía y usa identificadores fijos. No usar el archivo para producción.

La prueba integrada también ejecuta un cliente TypeScript en Node 24 que envía una revisión cifrada por HTTP a PostgreSQL, simula una confirmación perdida y verifica que el reintento no la duplica. Usa almacenamiento simulado y no ejecuta Obsidian.

`./scripts/test-backup-restore.ps1` crea dos proyectos Docker efímeros, escribe una revisión sintética, ejecuta `pg_dump` y `pg_restore` y comprueba el descifrado en la segunda base. Es una prueba aislada, no un procedimiento de respaldo de producción.

`./scripts/test-compose.ps1` construye y comprueba el Compose experimental con credenciales sintéticas y almacenamiento efímero. Prueba migración, disponibilidad, publicación en loopback, API sin privilegios root y reinicio de la API; no verifica reinicio de PostgreSQL ni persistencia del volumen de producción. Elimina los contenedores y la red de su proyecto temporal, pero deja las imágenes de compilación locales. Para configuración y advertencias, consultar `docs/docker-experimental.md`.

El remoto configurado es `https://github.com/Jeesusag/jasync.git`; la licencia está pendiente.
