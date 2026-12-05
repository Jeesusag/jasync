# Pruebas pendientes fuera del entorno local

Estas pruebas no se consideran aprobadas hasta registrar fecha, versiones, condiciones y resultado. Usar exclusivamente bóvedas separadas y archivos ficticios; no registrar secretos ni códigos de recuperación. No probar funciones todavía no integradas como si estuvieran disponibles.

## Mac e iPad

- Registrar versiones de macOS, iPadOS y Obsidian, ubicación de las bóvedas y método de instalación del complemento. Confirmar que no haya otro sincronizador activo.
- Vincular dispositivos independientes y comprobar HTTPS, recuperación y desbloqueo de clave; guardar el código fuera de la bóveda. Probar código incorrecto y recuperación tras reinstalar.
- Para Markdown: primera descarga, edición en ambos sentidos, cambios simultáneos, copia de conflicto, historial y restauración. Repetir con desconexión, reinicio, confirmación perdida y edición posterior.
- Probar apertura, suspensión, primer plano, cambio de red y cierre forzado en iPad; no asumir ejecución permanente en segundo plano. Registrar latencia y consumo con datos sintéticos.
- En los flujos experimentales ya disponibles de adjuntos, movimientos y borrados, verificar bytes, límites y memoria, renombrados y destinos en conflicto, borrado frente a edición, recuperación de versiones y cierre forzado durante cada fase. Incluir Unicode, mayúsculas, permisos y falta de espacio. Confirmar que ninguna variante desaparezca silenciosamente; registrar por separado los flujos que todavía requieren intervención manual.

## Servidor Linux

- Antes de cualquier cambio, inventariar servicios, proyectos Docker, puertos y volúmenes; seleccionar un proyecto y almacenamiento exclusivos sin afectar los servicios existentes.
- Probar secretos nuevos fuera del repositorio, migración, salud, permisos, reinicio de API y PostgreSQL, persistencia y actualización desde un checkout limpio. PostgreSQL debe quedar sin puerto público.
- Probar respaldo protegido, copia externa y restauración en un proyecto aislado; comprobar revisiones y descifrado con una clave de prueba. Ensayar recuperación y reversión sin eliminar volúmenes existentes.
- Antes de publicar cualquier ruta, verificar la conectividad elegida, TLS, autenticación y límites. El cliente no implementa actualmente credenciales de servicio de Cloudflare Access. Confirmar origen y CORS reales por plataforma.
- Verificar listado y revocación de dispositivos, rechazo inmediato, credenciales perdidas y los controles de seguridad disponibles. La revisión independiente de seguridad sigue pendiente.
