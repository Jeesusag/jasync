# Docker experimental

No utilizar con notas reales ni exponer a Internet. La sincronización del complemento, la recuperación de claves y controles de seguridad todavía están incompletos. La API no proporciona TLS; incorpora límites experimentales de vinculación, autenticación y concurrencia, pero necesita controles adicionales en el proxy. El puerto se publica solo en `127.0.0.1`; no cambiar el enlace a una interfaz pública.

`compose.yaml` contiene PostgreSQL, una migración, un paso de concesión de permisos y la API. PostgreSQL no publica puertos y su volumen es exclusivo del proyecto; la API usa un usuario sin privilegios root y sistema de archivos de solo lectura. `JASYNC_CONTAINER=1` hace que la API escuche dentro del contenedor; la publicación Compose limita el acceso desde el host a loopback. Un proxy o cambio manual de puertos puede exponerla, por lo que no se debe hacer en esta etapa.

`JASYNC_ALLOWED_ORIGIN` acepta uno o varios orígenes exactos separados por comas, por ejemplo `app://obsidian.md,http://localhost`. Configura únicamente los orígenes verificados para los clientes de prueba: el origen real puede variar según plataforma y versión. Se rechazan comodines, rutas, credenciales y configuraciones inválidas; vacío bloquea solicitudes con origen. Las solicitudes sin encabezado Origin siguen admitidas y los dispositivos siguen necesitando autenticación. CORS y WebSocket aplican la misma lista. La compatibilidad real con Android e iOS y la actualización del servidor de prueba siguen pendientes; permitir un origen no sustituye TLS ni la autenticación.

La API utiliza un rol PostgreSQL separado del administrador. El paso `grant-api` concede los permisos necesarios a un rol de inicio de sesión ya creado; no crea el rol ni cambia su contraseña. La API comprueba al arrancar y en `/readyz` que la sesión sea directa, corresponda al rol configurado y tenga los permisos esperados sin ciertos privilegios administrativos. Estas comprobaciones no sustituyen una auditoría de todos los permisos del servidor. La migración y la concesión usan la credencial administrativa, que no se monta en la API.

La migración 008 instala una protección contra la reactivación de invitaciones consumidas. Antes de actualizar una instalación existente, conservar un respaldo comprobado y detener todas las instancias antiguas; el binario anterior no acepta el nuevo historial de migraciones. No se ha ensayado un cambio de servicio ni una reversión operativa en el servidor elegido.

Para una instalación de prueba nueva, preparar primero los tres archivos y variables descritos abajo, iniciar únicamente la base con `docker compose up -d --wait db` y crear desde una sesión administrativa interactiva el rol `jasync_api` con `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`. Establecer su contraseña mediante `\password jasync_api` en `psql`, sin ponerla en argumentos ni registros. Después ejecutar `docker compose up -d --build --wait`: la migración precede a la concesión, y esta al arranque de la API. Para un nombre distinto, configurar `JASYNC_API_DB_ROLE` con el nombre del rol y utilizarlo en la URL de la API. El rol debe existir sin pertenencia a otros roles ni propiedad de la base o los objetos; revisar permisos anteriores antes de usar una base existente. No aplicar estos pasos a una instalación real sin un respaldo y un plan de actualización verificados.

La imagen prevista usa PostgreSQL 17.12. Las imágenes de PostgreSQL y del compilador se fijan por digest multi-arquitectura; para recibir correcciones nuevas hay que revisar y actualizar explícitamente esas referencias. Si ya existe una base creada con una versión anterior, no actualizarla a ciegas: preparar y comprobar primero un respaldo y revisar las [notas oficiales de 17.12](https://www.postgresql.org/docs/17/release-17-12.html), incluidas las indicaciones de `REINDEX` y las notas de versiones intermedias. El proyecto aún no ha ensayado una actualización sobre el servidor elegido.

La variable `JASYNC_VAULT_QUOTA_BYTES` fija la cuota de ciphertext de revisiones por bóveda para la API; su valor predeterminado es 2147483648 bytes. Incluye historial, no espacio físico ni respaldos. Antes de reducirla hay que comprobar el uso y el espacio disponible: no hay purga automática y una bóveda que ya supera la cuota no podrá añadir revisiones hasta que se amplíe.

El operador debe preparar por separado tres archivos privados: la contraseña administrativa de PostgreSQL, una URL administrativa con esa contraseña y el host `db`, y una URL distinta con el rol y contraseña de la API y el mismo host. Sus rutas se indican mediante `JASYNC_PG_PASSWORD_FILE`, `JASYNC_DB_URL_FILE` y `JASYNC_API_DB_URL_FILE`; `.env.example` solo contiene rutas de ejemplo. No colocar secretos en `.env` ni en el repositorio. Docker Compose con secretos respaldados por archivos puede heredar permisos del host; verificar manualmente que los archivos sean privados y que el usuario no root del contenedor pueda leerlos. En Windows, las ACL requieren especial atención. `JASYNC_DATABASE_URL_FILE` y `JASYNC_DATABASE_URL` son mutuamente excluyentes.

La verificación automatizada en Windows usa `./scripts/test-compose.ps1`: proyectos aleatorios, secretos sintéticos temporales, PostgreSQL en memoria, puerto dinámico de loopback y limpieza del proyecto. El script no prueba la persistencia del volumen de Compose, un reinicio de la base, una actualización ni recuperación ante fallos. `./scripts/test-backup-restore.ps1` comprueba un dump de datos sintéticos en dos proyectos separados, no un procedimiento operativo de producción. No ejecutar `down -v` sobre instalaciones con datos.

En Linux o macOS, `sh ./scripts/test-compose.sh` crea un proyecto aleatorio y un volumen dedicados a la prueba, verifica la migración, reinicia la base y la API y comprueba que un identificador sintético persiste. También verifica el usuario de la API y que la base no publique un puerto. Al finalizar elimina exclusivamente los contenedores, red y volumen de ese proyecto temporal; deja la imagen de compilación local. El script usa credenciales sintéticas desechables, no verifica una actualización ni sustituye un ensayo con respaldos. No utilizar sus archivos temporales como secretos de una instalación.

## Respaldo y restauración aislada

Los scripts requieren PowerShell 7, Docker Compose y las mismas variables de rutas de secretos usadas para iniciar el proyecto. Aún son experimentales. Elegir una carpeta existente con permisos privados y una ruta que no exista; el script se niega a sobrescribir un archivo. Por ejemplo:

```powershell
./scripts/backup.ps1 -Project jasync -OutputPath 'C:\respaldos-privados\jasync-2026-12-05.dump'
```

El archivo es un archivo PostgreSQL de formato personalizado. Incluye metadatos y datos de autenticación del servidor además de revisiones cifradas: protegerlo y conservar una copia externa. La clave o código de recuperación del complemento debe guardarse por separado; el respaldo de PostgreSQL no sustituye esa clave. El script comprueba la cabecera y el índice mediante `pg_restore --list`, pero eso no demuestra por sí solo que el respaldo completo sea recuperable.

Para ensayar una restauración sin sustituir la base activa, elegir un nombre nuevo que comience por `jasync_restore_` y contenga solo letras minúsculas, números o guiones bajos:

```powershell
./scripts/restore-new-database.ps1 -Project jasync -BackupPath 'C:\respaldos-privados\jasync-2026-12-05.dump' -TargetDatabase jasync_restore_prueba
```

Los scripts operativos restauran con `--no-privileges`: las concesiones del rol de la API no se trasladan a la base nueva. Para una prueba aislada hay que crear o seleccionar un rol seguro en ese servidor y ejecutar `jasync-admin grant-api -role jasync_api` con una URL administrativa que apunte expresamente a la base restaurada; después verificar con una conexión separada de ese rol. No cambiar las URL de la instalación activa como parte de esta prueba. La recuperación de roles y credenciales, la selección de la base y el cambio de servicio siguen necesitando un procedimiento operativo revisado.

La restauración inspecciona el índice antes de crear una base separada y se niega a reemplazar una existente. Mantiene abierto el archivo y compara SHA-256 antes y después de la inspección y de la restauración; un cambio detectado interrumpe el proceso y deja cualquier base creada para inspección. El hash compara los bytes leídos y no acredita la procedencia del respaldo. El script no cambia la configuración de la API ni activa la base restaurada. Para usar una restauración real se necesita un procedimiento de cambio controlado y una comprobación con el complemento y la clave de recuperación; todavía no se ha validado ese procedimiento en producción. `./scripts/test-backup-restore.ps1` prueba ambos scripts con datos sintéticos y confirma que se rechazan destinos existentes y archivos con índice corrupto.

### Linux y macOS

Con Python 3 y Docker Compose, y con las variables de rutas de secretos de la instalación disponibles, los equivalentes son:

```sh
python3 scripts/backup.py --project jasync --output /ruta/privada/jasync.dump
python3 scripts/restore-new-database.py --project jasync --backup /ruta/privada/jasync.dump --target-database jasync_restore_prueba
```

El respaldo se crea con permisos `0600`, se verifica su cabecera y el índice mediante `pg_restore --list`, y se publica sin sobrescribir una ruta existente, incluso si aparece durante la operación. La restauración comprueba el índice antes de crear una base nueva cuyo nombre empiece por `jasync_restore_`; si falla después de crearla, la deja para inspección. La inspección del índice no verifica todos los datos ni sustituye una restauración y descifrado de prueba. El script no cambia la base activa ni garantiza por sí solo la recuperación completa. Se probaron ambos comandos en PostgreSQL temporal con una revisión sintética, incluido su descifrado tras restauración y el rechazo de destinos existentes. Tras añadir la inspección se restauró una tabla sintética y se rechazó un archivo con cabecera válida e índice corrupto sin crear la base. Falta probar permisos, cifrado/protección, copia externa, programación y recuperación en el servidor elegido.

Los respaldos Python y PowerShell comparan SHA-256 del archivo temporal antes y después de inspeccionar su índice; si difiere, no lo publican. Esto detecta el cambio probado durante la inspección, pero no autentica el origen ni impide modificaciones posteriores: la carpeta y el archivo deben permanecer protegidos.

En macOS/Linux, `sh scripts/test-backup-restore.sh` usa un proyecto PostgreSQL desechable y los scripts Python para crear un respaldo y restaurarlo en una base nueva. Comprueba que no se sobrescriban el archivo ni una base existente, recupera una clave y descifra una revisión versión 1 sintéticas. Para una operación de carpeta versión 2, el cliente TypeScript recupera el sobre por HTTP, desbloquea la raíz con un código de prueba, deriva la clave del escritor y descifra la revisión restaurada; rechaza un código incorrecto y metadatos alterados. La prueba se repite con un rol de API restringido. El material fijo es únicamente sintético: no ensaya distribución entre dispositivos, rotación ni claves históricas. El proyecto y el respaldo de prueba se eliminan al terminar. No se prueba aquí el cambio de servicio, una copia externa ni el servidor real. La ejecución local se realizó en macOS con Node 26; la ejecución del flujo CI con Node 24 aún no se ha verificado remotamente.

La restauración también contrasta los metadatos del archivo abierto antes y después de la inspección y de la restauración. Si detecta un cambio, informa del error y deja para inspección cualquier base ya creada. Esta comprobación no es una firma ni garantiza detectar toda modificación; el respaldo debe almacenarse de forma protegida y verificarse mediante restauración.
