# Pruebas pendientes fuera del entorno local

Estas pruebas no se consideran aprobadas hasta registrar fecha, versiones, condiciones y resultado. Usar exclusivamente bóvedas separadas y archivos ficticios; no registrar secretos ni códigos de recuperación. No probar funciones todavía no integradas como si estuvieran disponibles.

## Mac, Windows, iPhone e iPad

Hay disponibilidad comunicada de Mac, Windows y iPhone; el iPad estará disponible después. El 9 de diciembre de 2026 se identificaron macOS 27.2.1 y Obsidian 1.13.7 en la Mac. Esto es inventario, no una prueba aprobada. Registrar las versiones de los demás equipos cuando se ejecuten los ensayos; no es necesario solicitarlas por adelantado.

| Equipo | Preparación | Ejecución |
| --- | --- | --- |
| Mac | Bóveda ficticia temporal y paquete preparados | El usuario confirmó apertura, activación y ejecución del comando de estado; reinicio y sincronización pendientes |
| Windows | Disponible; preparar bóveda ficticia independiente | Pendiente |
| iPhone | Disponible; preparar bóveda ficticia independiente | Pendiente |
| iPad | Disponible más adelante | Pendiente |

Se preparó una bóveda exclusivamente ficticia en `/private/tmp/jasync-obsidian-jIARk6`, con el complemento empaquetado y una nota de prueba. Es almacenamiento temporal y puede desaparecer. Para volver a prepararla, ejecutar `npm run package` en `plugin/`, crear una bóveda vacía independiente y copiar los archivos indicados en el README. Las sumas del paquete local se verificaron, pero no autentican su procedencia.

El paquete copiado corresponde al código del commit `89bc8f5`; solo sirve para la comprobación inicial de apertura. Antes de probar sincronización, preparar y verificar un paquete actualizado en bóvedas ficticias separadas de todos los dispositivos.

Primera comprobación manual en Mac: el usuario confirmó que abrió la carpeta como bóveda, ve la nota ficticia y activó Jasync. El archivo `community-plugins.json` de esa bóveda contiene `jasync`. También ejecutó el comando de estado y comunicó que mostró «dispositivo sin vincular». La herramienta de control no pudo acceder a la ventana, por lo que la observación de la interfaz procede del usuario. Sigue pendiente comprobar que el reinicio conserve el estado; no vincular todavía una cuenta ni sincronizar una bóveda personal.

El usuario confirmó que la Mac, Windows y el iPhone comparten red Wi‑Fi y autorizó usar la Mac para las pruebas. Se inició el proyecto temporal `jasync-device-a38256381436`: PostgreSQL usa almacenamiento temporal y no publica puerto; la API escucha en `127.0.0.1:57801`. Se creó una bóveda sintética con credenciales privadas fuera del repositorio. Los datos de la base se perderán si se recrea o reinicia el contenedor de PostgreSQL; no introducir datos reales. Verificar que el proyecto siga activo antes de retomarlo.

Un proxy temporal HTTPS escucha únicamente en la dirección privada `192.168.100.54:57830`; el acceso está limitado a direcciones privadas. Se verificó la cadena TLS desde la Mac usando la CA de prueba, sin modificar el almacén de confianza del sistema. El certificado raíz está limitado mediante restricciones de nombre a esa IP, vence el 11 de diciembre de 2026 y su clave privada permanece fuera del repositorio; la compatibilidad y aplicación de la restricción por cada dispositivo aún no se han probado. No se ha instalado ni activado la confianza de esta CA en los dispositivos. Antes de hacerlo, explicar al usuario el alcance y la retirada del certificado, y obtener su decisión. No activar la barrera experimental de carpetas.

Desde la Mac, una consulta HTTPS al cursor sin credenciales devolvió 401 y la API HTTP no respondió al consultar la dirección LAN. Estas dos comprobaciones no prueban todas las rutas ni el aislamiento de la red desde otros equipos.

Los archivos privados y la identificación del proyecto están en `/private/tmp/jasync-device-active`. No copiar ni registrar sus credenciales o claves. Para detenerlo, identificar primero ese proyecto y usar solo sus recursos; no detener ni borrar otros contenedores o volúmenes. Las pruebas cruzadas aún requieren bóvedas ficticias independientes y verificar la conectividad desde cada equipo.

- Registrar versiones de Windows, macOS, iOS, iPadOS y Obsidian, ubicación de las bóvedas de prueba y método de instalación del complemento. Confirmar que no haya otro sincronizador activo.
- Vincular dispositivos independientes y comprobar HTTPS, recuperación y desbloqueo de clave; guardar el código fuera de la bóveda. Probar código incorrecto y recuperación tras reinstalar.
- Para Markdown: primera descarga, edición en ambos sentidos, cambios simultáneos, copia de conflicto, historial y restauración. Repetir con desconexión, reinicio, confirmación perdida y edición posterior.
- Probar apertura, suspensión, primer plano, cambio de red y cierre forzado en iPhone e iPad; no asumir ejecución permanente en segundo plano. Registrar latencia y consumo con datos sintéticos.
- En los flujos experimentales ya disponibles de adjuntos, movimientos y borrados, verificar bytes, límites y memoria, renombrados y destinos en conflicto, borrado frente a edición, recuperación de versiones y cierre forzado durante cada fase. Incluir Unicode, mayúsculas, permisos y falta de espacio. Confirmar que ninguna variante desaparezca silenciosamente; registrar por separado los flujos que todavía requieren intervención manual.

## Servidor Linux

- Antes de cualquier cambio, inventariar servicios, proyectos Docker, puertos y volúmenes; seleccionar un proyecto y almacenamiento exclusivos sin afectar los servicios existentes.
- Probar secretos nuevos fuera del repositorio, migración, salud, permisos, reinicio de API y PostgreSQL, persistencia y actualización desde un checkout limpio. PostgreSQL debe quedar sin puerto público.
- Probar respaldo protegido, copia externa y restauración en un proyecto aislado; comprobar revisiones y descifrado con una clave de prueba. Ensayar recuperación y reversión sin eliminar volúmenes existentes.
- Antes de publicar cualquier ruta, verificar la conectividad elegida, TLS, autenticación y límites. El cliente no implementa actualmente credenciales de servicio de Cloudflare Access. Confirmar origen y CORS reales por plataforma.
- Verificar listado y revocación de dispositivos, rechazo inmediato, credenciales perdidas y los controles de seguridad disponibles. La revisión independiente de seguridad sigue pendiente.
