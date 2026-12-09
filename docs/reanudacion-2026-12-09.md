# Reanudación del objetivo integral

El objetivo sigue activo y Jasync permanece experimental; no se ha demostrado que sea apto para producción ni para bóvedas reales. La matriz de requisitos y las pruebas físicas pendientes siguen vigentes.

## Entorno de prueba anterior

La inspección de solo lectura encontró detenidos el proxy, la API y PostgreSQL del proyecto `jasync-device-a38256381436`. La base terminó el 9 de diciembre a las 07:44:28 UTC y su directorio de datos estaba montado en `tmpfs`. Su contenido debe considerarse perdido, salvo que aparezca y se verifique una copia independiente. El directorio `/private/tmp/jasync-device-active` ya no existe. No se reinició ni recreó ningún contenedor y no se modificó el estado pendiente ni el almacén de secretos de Android. La imagen local candidata todavía existe. La invitación ya no puede consultarse en esa base detenida; no inferir que se canceló ni borrar el estado del cliente.

Antes de otra vinculación, inventariar los materiales y copias sintéticas disponibles y diseñar una recuperación que no confunda el servidor anterior con uno nuevo. El dominio y proveedor DNS no están disponibles por ahora; el usuario prefiere aportarlos cuando sean necesarios. La evaluación de DNS-01, TLS en Android, CORS y WSS físicos, y la retirada de los certificados temporales siguen pendientes. No pedir secretos por chat ni desactivar TLS.

El usuario clonó `d9289c6` en un servidor Ubuntu 24.04 con Docker y Compose. Existe un proyecto Compose ajeno, Nginx y un túnel de Cloudflare usado por otro proyecto; deben preservarse. El usuario indicó que el puerto 443 está ocupado. El subdominio de Jasync aún no está creado. Un túnel puede enviar tráfico al servicio local sin usar ese puerto, pero una ruta pública publica la API en Internet y el cliente aún no admite credenciales de servicio de Cloudflare Access; no crearla hasta resolver la protección y validar la compatibilidad. Una VPN privada es una alternativa para limitar el acceso durante las pruebas, pero no sustituye HTTPS confiable. No se ha instalado ni configurado Jasync en ese servidor.

El usuario prefiere comenzar por la red local, sin VPN, si los dispositivos tienen conectividad entre sí. Se propone evaluar un certificado público para un subdominio mediante DNS-01 y resolución local hacia la IP privada, sin modificar el túnel ni usar el puerto 443 existente. El dominio, el acceso DNS, la resolución local, la renovación y la conectividad entre redes o dispositivos siguen sin verificarse. Un nombre incluido en un certificado público puede aparecer en registros de transparencia; una CA privada requeriría configurar confianza y puede no ser aceptada por aplicaciones Android. Mantener la API en loopback hasta preparar un proxy local y verificar sus límites de acceso.

## Verificaciones locales

- El complemento pasó 455 pruebas, comprobación de tipos y empaquetado; las tres sumas SHA-256 del paquete generado coincidieron. Las pruebas usaron Node 26.13.0, no sustituyen la validación de Node 24 ni la prueba en Obsidian.
- `go test ./...`, `go vet ./...` y `go test -race ./...` pasaron con Go 1.26.11. Las pruebas que requieren una base configurada por separado necesitan su propia ejecución de integración.
- `npm audit` y `govulncheck` no informaron vulnerabilidades conocidas en las dependencias consultadas. Esto no constituye una auditoría de seguridad independiente.
- Las ocho pruebas unitarias Python de respaldo y restauración pasaron; no demuestran recuperación criptográfica completa.
- `scripts/test-compose.sh` pasó en un proyecto aislado: comprobó persistencia de datos sintéticos tras reiniciar, base sin puerto publicado y API en loopback sin root. Eliminó su propio proyecto y volumen; no verificó el servidor Linux ni el respaldo criptográfico.
- El nuevo `scripts/test-postgres.sh` pasó en macOS con una base PostgreSQL sintética y efímera: migraciones, almacenamiento, API y administración. Eliminó su proyecto al terminar; no sustituye las pruebas físicas ni el ensayo del servidor Linux.

El paquete local actualizado está en `plugin/dist/jasync/`, ignorado por Git; aún no está instalado ni probado en los dispositivos. Los hashes detectan cambios respecto al archivo de sumas, pero no autentican el paquete.
