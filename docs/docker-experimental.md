# Docker experimental

No utilizar con notas reales ni exponer a Internet. La sincronización del complemento, la recuperación de claves y controles de seguridad todavía están incompletos. La API no proporciona TLS; solo limita intentos de vinculación en memoria, por dirección de conexión, y necesita límites adicionales en el proxy. El puerto se publica solo en `127.0.0.1`; no cambiar el enlace a una interfaz pública.

`compose.yaml` contiene PostgreSQL, una migración y la API. PostgreSQL no publica puertos y su volumen es exclusivo del proyecto; la API usa un usuario sin privilegios root y sistema de archivos de solo lectura. `JASYNC_CONTAINER=1` hace que la API escuche dentro del contenedor; la publicación Compose limita el acceso desde el host a loopback. Un proxy o cambio manual de puertos puede exponerla, por lo que no se debe hacer en esta etapa.

El operador debe preparar por separado dos archivos privados: una contraseña aleatoria de PostgreSQL y una URL de conexión que incluya la misma contraseña y el host `db`. Sus rutas se indican mediante `JASYNC_PG_PASSWORD_FILE` y `JASYNC_DB_URL_FILE`; `.env.example` solo contiene rutas de ejemplo. No colocar secretos en `.env` ni en el repositorio. Docker Compose con secretos respaldados por archivos puede heredar permisos del host; verificar manualmente que los archivos sean privados y que el usuario no root del contenedor pueda leerlos. En Windows, las ACL requieren especial atención. `JASYNC_DATABASE_URL_FILE` y `JASYNC_DATABASE_URL` son mutuamente excluyentes.

La verificación automatizada en Windows usa `./scripts/test-compose.ps1`: proyectos aleatorios, secretos sintéticos temporales, PostgreSQL en memoria, puerto dinámico de loopback y limpieza del proyecto. El script no prueba la persistencia del volumen de Compose, un reinicio de la base, una actualización ni recuperación ante fallos. `./scripts/test-backup-restore.ps1` comprueba un dump de datos sintéticos en dos proyectos separados, no un procedimiento operativo de producción. No ejecutar `down -v` sobre instalaciones con datos.

## Respaldo y restauración aislada

Los scripts requieren PowerShell 7, Docker Compose y las mismas variables de rutas de secretos usadas para iniciar el proyecto. Aún son experimentales. Elegir una carpeta existente con permisos privados y una ruta que no exista; el script se niega a sobrescribir un archivo. Por ejemplo:

```powershell
./scripts/backup.ps1 -Project jasync -OutputPath 'C:\respaldos-privados\jasync-2026-12-05.dump'
```

El archivo es un archivo PostgreSQL de formato personalizado. Incluye metadatos y datos de autenticación del servidor además de revisiones cifradas: protegerlo y conservar una copia externa. La clave o código de recuperación del complemento debe guardarse por separado; el respaldo de PostgreSQL no sustituye esa clave. El script comprueba la cabecera del archivo, pero eso no demuestra por sí solo que el respaldo completo sea recuperable.

Para ensayar una restauración sin sustituir la base activa, elegir un nombre nuevo que comience por `jasync_restore_` y contenga solo letras minúsculas, números o guiones bajos:

```powershell
./scripts/restore-new-database.ps1 -Project jasync -BackupPath 'C:\respaldos-privados\jasync-2026-12-05.dump' -TargetDatabase jasync_restore_prueba
```

La restauración crea una base separada y se niega a reemplazar una existente. Si falla, deja la nueva base para inspección. No cambia la configuración de la API ni activa la base restaurada. Para usar una restauración real se necesita un procedimiento de cambio controlado y una comprobación con el complemento y la clave de recuperación; todavía no se ha validado ese procedimiento en producción. `./scripts/test-backup-restore.ps1` prueba ambos scripts con datos sintéticos y confirma que se rechazan destinos existentes.
