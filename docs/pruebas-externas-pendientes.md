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

Las pruebas cruzadas posteriores requieren un servidor de prueba aislado accesible desde los equipos, credenciales nuevas y bóvedas ficticias independientes. La preparación del servidor y los canales de red y TLS deben validarse antes de pedir que se conecten los dispositivos. No activar la barrera experimental de carpetas.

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
