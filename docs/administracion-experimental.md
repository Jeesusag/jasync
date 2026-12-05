# Administración experimental

Estos comandos son solo para bases de prueba aisladas. No completan la vinculación en Obsidian ni protegen el acceso a un servidor de producción. Requieren una conexión administrativa en `JASYNC_DATABASE_URL`. No aplicarlos a datos reales.

En una base de prueba vacía, ejecutar `go run ./cmd/jasync-admin migrate` desde `server/`. La migración se aplica en una transacción, conserva una suma de comprobación de la versión y serializa ejecuciones simultáneas. Se puede repetir con el mismo historial. Si existen tablas de Jasync sin registro o una suma de migración distinta, se detiene sin adoptarlas. No detecta todas las modificaciones manuales del esquema y no implementa recuperación o migración de bases antiguas sin registro.

Desde `server/`, `go run ./cmd/jasync-admin init -out <archivo.jasync-secret.json>` crea una bóveda y un dispositivo en una transacción y escribe su credencial en un archivo nuevo. No sobrescribe un archivo existente. El archivo se escribe antes del commit para no perder la credencial si el resultado de la transacción es incierto; ante un error de base puede quedar un archivo que requiere inspección. No registrar ni compartir su token.

`go run ./cmd/jasync-admin invite -out <archivo.jasync-secret.json> -vault <UUID> -issuer <UUID>` crea una invitación para una bóveda y un emisor activos. Este comando usa acceso administrativo directo a PostgreSQL; no expone la emisión a través de HTTP. La invitación caduca en diez minutos y se canjea una sola vez. Si el archivo no se puede escribir tras emitir el código, este caduca sin utilizarse. El código no contiene la clave de cifrado.

Los archivos deben guardarse en una ubicación privada fuera del repositorio y nunca incluirse en un respaldo compartido. El nombre obligatorio termina en `.jasync-secret.json`, también incluido en `.gitignore`, pero eso no protege otras copias. En sistemas Unix se solicita modo `0600`; en Windows el archivo hereda las ACL de la carpeta y este programa **no verifica ni ajusta** sus permisos. Usa solo un directorio cuya ACL ya sea privada. Aún no se ha auditado la seguridad del programa.
