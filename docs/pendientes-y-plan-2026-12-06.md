# Jasync: pendientes y siguientes pasos

Actualizado el 5 de diciembre de 2026 al preparar el cierre de esta sesión. Los requisitos completos están en [Jasync_Requerimientos.md](../Jasync_Requerimientos.md); la evidencia y sus límites están en [estado.md](estado.md) y la matriz en [auditoria-requisitos.md](auditoria-requisitos.md).

**Estado: experimental. No usar con bóvedas reales ni exponer la API públicamente.** Los flujos nuevos se probaron con datos sintéticos; no se han validado de extremo a extremo en los dispositivos reales. No se ha accedido al servidor Linux del usuario ni modificado sus servicios.

## Lo que ya existe

- Sincronización experimental de Markdown y adjuntos, con cifrado, cola local, reconexión, historial y recuperación de varias clases de conflicto. Los adjuntos se activan expresamente; las sustituciones binarias remotas se detienen para revisión porque la API pública de Obsidian no ofrece comparación y reemplazo binario indivisibles.
- Descarga inicial mediante snapshot paginado y diario recuperable para clientes nuevos; conserva lápidas y consulta los cambios posteriores al corte. Las colisiones permiten preparar copias autenticadas sin sobrescribir archivos.
- Movimientos y borrados de archivos y de descendientes de carpetas, registro a partir de eventos observados y comandos manuales. El receptor revisa los cambios de ruta. Se probaron desconexiones, colas, conflictos, eventos solapados y fallos sintéticos. Los eventos todavía permanecen brevemente en memoria y las carpetas vacías no se sincronizan.
- API Go y PostgreSQL con autenticación, cuota, límites experimentales, WebSocket con respaldo REST, migraciones y herramientas administrativas. Compose, respaldo y restauración se han probado con proyectos temporales; no en el servidor real.
- Paquete experimental del complemento con checksums, CI y análisis de dependencias y secretos. Go 1.26.11, pgx 5.9.2, x/text 0.41.0 y PostgreSQL 17.12 sustituyeron versiones con vulnerabilidades conocidas. El análisis no sustituye una revisión de seguridad independiente.

## Prioridad al retomar: trabajo local

1. Completar la resolución de la colisión entre una creación encolada sin conexión y una ruta ya existente en el servidor. El cliente detecta la colisión antes de subir y conserva la cola, pero **todavía no ofrece una resolución integrada**. El servidor ya tiene una primitiva experimental de cancelación transaccional: una cancelación confirmada impide una escritura tardía y una operación ya confirmada no se cancela. El transporte exige una respuesta 204 y la cola puede registrar una intención persistente que bloquea envíos y confirmaciones. Al reanudar, se reintenta la cancelación hasta registrar su confirmación y se conserva la operación cifrada; un 409 detiene el proceso. Aún no hay flujo que inicie o cierre esta intención: falta conservar todas las variantes, conciliar el catálogo y tratar una operación ya confirmada, además de probar las interrupciones y carreras completas. No descartar la cola manualmente. La cola se escribe ahora en formato 2: versiones anteriores no pueden leerla; no volver a una versión anterior sin un procedimiento de recuperación verificado.
   Los comandos experimentales permiten exportar y verificar la versión encolada y preparar también la revisión remota autenticada, incluida la base de un archivo borrado. No cambian el archivo actual, que puede contener ediciones posteriores, ni cancelan la operación. La revisión remota corresponde al corte consultado y puede cambiar después. Se probaron con clientes sintéticos; falta verificar la interfaz en Obsidian real e integrar la conservación en la resolución completa.
2. Completar la sincronización de carpetas vacías y el tratamiento de más de 100 descendientes o lotes cifrados grandes. La operación actual de carpeta tiene límites de 100 archivos y 40 millones de caracteres de ciphertext y el receptor revisa cada archivo.
3. Investigar y completar una experiencia segura de actualizaciones binarias remotas sin prometer atomicidad que Obsidian no proporciona. Mantener la revisión manual mientras no haya una solución que preserve cambios concurrentes y se pruebe en dispositivos reales. Medir memoria en móvil: la prueba sintética de 16 MiB consumió mucha memoria en Mac.
4. Implementar rotación real de claves, distribución solo a dispositivos autorizados y acceso al historial con claves anteriores. La revocación de token ya existe, pero no impide que un dispositivo conserve claves antiguas; cambiar solo el código de recuperación no equivale a rotar la clave de cifrado.
5. Completar negociación de capacidades y compatibilidad entre versiones, gestión local de dispositivos, estados y diagnóstico, límites de red y revisión de todas las combinaciones de conflictos y recuperación. No mezclar servidores antiguos con la nueva cancelación de operaciones.
6. Repetir la matriz de requisitos, pruebas y seguridad después de cada cambio. Ejecutar el análisis de dependencias y secretos y revisar los resultados; un análisis limpio no es una auditoría independiente.

## Verificaciones externas necesarias

La lista detallada está en [pruebas-externas-pendientes.md](pruebas-externas-pendientes.md). Faltan, entre otras, instalación y sincronización cruzada en Mac, Windows e iPhone/iPad; eventos y suspensión reales; WSS, origen y certificados; memoria, falta de espacio y cierres forzados; y una revisión independiente de seguridad.

En el servidor Linux: primero inventariar servicios, puertos, redes y volúmenes existentes; usar un proyecto aislado y secretos nuevos. Ensayar migración, reinicio, actualización, respaldo externo y restauración sin afectar otros servicios. PostgreSQL 17.12 tiene indicaciones de actualización y posible `REINDEX`: consultar las [notas oficiales](https://www.postgresql.org/docs/17/release-17-12.html) y verificar un respaldo antes de actualizar cualquier base existente. No abrir puertos, publicar DNS ni desplegar en producción sin la autorización correspondiente.

## Cómo retomar localmente

1. Revisar `git status`, las instrucciones del repositorio, [estado.md](estado.md) y la [auditoría](auditoria-requisitos.md). No usar datos personales ni secretos en las pruebas.
2. En `plugin/`, con Node 24: `npm ci`, `npm test`, `npm run typecheck` y `npm run package`. Verificar `dist/jasync/SHA256SUMS` desde ese directorio con `shasum -a 256 -c SHA256SUMS` en macOS o `sha256sum -c SHA256SUMS` en Linux.
3. En `server/`, con Go 1.26.11 o posterior compatible: `go test ./...`, `go vet ./...`, `go test -race ./...` y `go run golang.org/x/vuln/cmd/govulncheck@v1.10.0 ./...`. Las pruebas HTTP necesitan poder abrir puertos locales temporales.
4. Con Docker, ejecutar `sh scripts/test-compose.sh` y las pruebas de integración con una base efímera; en Windows también están `scripts/test-postgres.ps1` y `scripts/test-backup-restore.ps1`. Usar exclusivamente proyectos y credenciales sintéticos. Los scripts de respaldo/restore operativos se describen en [docker-experimental.md](docker-experimental.md).
5. Continuar desde la prioridad 1 y no declarar terminado el proyecto hasta contrastar todos los criterios originales con evidencia real. Si una prueba requiere otro dispositivo, intervención humana o auditor independiente, registrarlo y continuar el resto del trabajo local.
