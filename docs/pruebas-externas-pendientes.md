# Pruebas pendientes fuera del entorno local

Estas pruebas no se consideran aprobadas hasta registrar fecha, versiones, condiciones y resultado. Usar exclusivamente bóvedas separadas y archivos ficticios; no registrar secretos ni códigos de recuperación. No probar funciones todavía no integradas como si estuvieran disponibles.

## Mac, Windows, iPhone e iPad

Hay disponibilidad comunicada de Mac, Windows y iPhone; el iPad estará disponible después. El 9 de diciembre de 2026 se identificaron macOS 27.2.1 y Obsidian 1.13.7 en la Mac. Esto es inventario, no una prueba aprobada. Registrar las versiones de los demás equipos cuando se ejecuten los ensayos; no es necesario solicitarlas por adelantado.

| Equipo | Preparación | Ejecución |
| --- | --- | --- |
| Mac | Bóveda ficticia temporal y paquete preparados | Intercambio sintético y ciclo principal completados tras resolver una colisión; reinicio y sincronización cruzada pendientes |
| Windows | Disponible; preparar bóveda ficticia independiente | Pendiente |
| iPhone | Disponible; preparar bóveda ficticia independiente | Pendiente |
| iPad | Disponible más adelante | Pendiente |
| Android | Disponible en la misma red; bóveda ZIP de prueba preparada | Instalación, confianza TLS y sincronización pendientes |

Se preparó una bóveda exclusivamente ficticia en `/private/tmp/jasync-obsidian-jIARk6`, con el complemento empaquetado y una nota de prueba. Es almacenamiento temporal y puede desaparecer. Para volver a prepararla, ejecutar `npm run package` en `plugin/`, crear una bóveda vacía independiente y copiar los archivos indicados en el README. Las sumas del paquete local se verificaron, pero no autentican su procedencia.

El paquete copiado corresponde al código del commit `89bc8f5`; solo sirve para la comprobación inicial de apertura. Antes de probar sincronización, preparar y verificar un paquete actualizado en bóvedas ficticias separadas de todos los dispositivos.

Primera comprobación manual en Mac: el usuario confirmó que abrió la carpeta como bóveda, ve la nota ficticia y activó Jasync. El archivo `community-plugins.json` de esa bóveda contiene `jasync`. También ejecutó el comando de estado y comunicó que mostró «dispositivo sin vincular». La herramienta de control no pudo acceder a la ventana, por lo que la observación de la interfaz procede del usuario. Sigue pendiente comprobar que el reinicio conserve el estado; no vincular todavía una cuenta ni sincronizar una bóveda personal.

El usuario confirmó que la Mac, Windows y el iPhone comparten red Wi‑Fi y autorizó usar la Mac para las pruebas. Se inició el proyecto temporal `jasync-device-a38256381436`: PostgreSQL usa almacenamiento temporal y no publica puerto; la API escucha en `127.0.0.1:57801`. Se creó una bóveda sintética con credenciales privadas fuera del repositorio. Los datos de la base se perderán si se recrea o reinicia el contenedor de PostgreSQL; no introducir datos reales. Verificar que el proyecto siga activo antes de retomarlo.

Un proxy temporal HTTPS se probó en la dirección privada `192.168.100.54`. Se detuvo al posponer la prueba de iPad y se reactivó después para el Android disponible, con el puerto dinámico `58152`; el acceso está limitado a direcciones privadas. La API de loopback y la base temporal permanecen activas. Se verificó la cadena TLS desde la Mac usando la CA de prueba, sin modificar el almacén de confianza del sistema. El certificado raíz está limitado mediante restricciones de nombre a esa IP, vence el 11 de diciembre de 2026 y su clave privada permanece fuera del repositorio; la compatibilidad y aplicación de la restricción por cada dispositivo aún no se han probado. No se ha instalado ni activado la confianza de esta CA en los dispositivos. El usuario aceptó probarla en Android; explicar la instalación y retirada antes de actuar. No activar la barrera experimental de carpetas.

Para una eventual transferencia se preparó únicamente el certificado público en `/private/tmp/jasync-test-certificate/Jasync-prueba-CA.cer`, separado de las claves privadas. Confiar en una CA puede afectar la confianza TLS del dispositivo; la restricción de IP no debe darse por validada en iOS o Windows. La [documentación de Apple](https://support.apple.com/en-us/102390) indica que la confianza TLS de certificados instalados manualmente debe activarse por separado en iPhone/iPad. Se requiere una decisión informada del usuario y un procedimiento de retirada al terminar; no se ha pedido ni aplicado ese cambio.

Desde la Mac, una consulta HTTPS al cursor sin credenciales devolvió 401 y la API HTTP no respondió al consultar la dirección LAN. Estas dos comprobaciones no prueban todas las rutas ni el aislamiento de la red desde otros equipos.

Desde Node en la Mac se verificó también una conexión WSS autenticada a través del proxy con la CA de prueba; no se modificó la confianza global del sistema. El usuario confirmó la vinculación de la bóveda ficticia de Obsidian mediante la dirección HTTP de loopback, que no es accesible desde la LAN, y que la clave de prueba quedó desbloqueada. Ejecutó el intercambio sintético y confirmó el mensaje de nota recuperada; se verificó que existe una nota con el contenido esperado y una revisión en la base de prueba. Esto prueba un único archivo sintético, no el ciclo general ni la sincronización entre dispositivos. No registrar códigos ni credenciales.

Al ejecutar después el ciclo principal, el usuario informó que la sincronización se detuvo para revisar cambios pendientes. El diario conserva una revisión de instantánea sin aplicar; su identidad corresponde a la nota que el intercambio sintético ya creó localmente. El contenido local coincide con el texto ficticio esperado. El mensaje detallado de la interfaz no se capturó; según el código, esta situación provoca una colisión inicial para evitar sobrescribir el archivo. La resolución y el ciclo posterior aún están pendientes.

Con autorización del usuario, se desactivó Jasync en esa bóveda; se comprobó la desactivación antes de mover únicamente la nota sintética conocida a `/private/tmp/jasync-device-active/synthetic-probe-backup`. El plan de movimiento conserva las rutas para poder devolverla. La revisión cifrada permaneció en el servidor y la instantánea quedó pendiente hasta reanudar el ciclo.

El usuario reactivó el complemento, desbloqueó la clave y confirmó el mensaje «ciclo de prueba completado». Se observó la instantánea terminada, sin revisión ni operaciones pendientes, cursor de descarga 2, dos revisiones en la base y la nota sintética recuperada con el contenido esperado. La copia apartada permanece en el respaldo privado. Esto es una prueba del ciclo en una sola Mac, no demuestra convergencia cruzada ni cubre interrupciones físicas.

El código posterior incorpora reconocimiento restringido de una nota sintética propia para evitar esa colisión, con pruebas automatizadas de contenido editado y evidencia ausente o diferente. No se ha instalado ni probado ese cambio en la bóveda de la Mac; el paquete allí sigue siendo el del commit `89bc8f5`.

Se preparó `/private/tmp/jasync-iphone-prueba.zip` con una nota ficticia y solo los tres archivos del complemento instalado en la Mac; no contiene configuración ni credenciales. La extracción de su carpeta oculta e instalación en iOS aún no se han probado. El usuario debe decidir si confía temporalmente en la CA de prueba antes de conectar el teléfono por HTTPS.

También se preparó `/private/tmp/jasync-android-prueba.zip` con la misma versión, una nota ficticia y sin credenciales. El usuario transfirió y descomprimió el paquete en Android, abrió la bóveda de prueba y confirmó que Jasync aparece, está activo y muestra el dispositivo sin vincular. Inicialmente no aparecía en la lista; el usuario instaló Calendar sin activarlo para intentar recargarla y después informó que Jasync apareció. No se ha determinado la causa ni confirmado qué paso lo resolvió. El usuario también indicó que instaló el certificado mediante una opción de red; no se ha confirmado el tipo de confianza ni la conectividad HTTPS desde Obsidian. La invitación de Android se creó para un solo uso y caduca; la vinculación y sincronización cruzada aún no están verificadas. En Android, las aplicaciones pueden no confiar en CA añadidas por el usuario, según la [documentación de Android](https://developer.android.com/privacy-and-security/security-config); no desactivar la validación TLS si ocurre. Retirar el certificado de prueba y el complemento auxiliar al terminar, según corresponda.

El primer intento de vinculación y de cancelación informó un resultado incierto. Al consultar la base, la última invitación aún no estaba consumida ni cancelada; el estado pendiente del cliente debe conservarse. El navegador Chrome del Android mostró que no confía en el certificado del servidor. La API activa también permitía solo el origen de escritorio; no se conoce todavía el origen efectivo de Obsidian en ese Android. Hay soporte para varios orígenes en el código nuevo, probado localmente, pero no instalado en la API de prueba. No eludir la advertencia TLS ni descartar el registro pendiente.

Los archivos privados y la identificación del proyecto están en `/private/tmp/jasync-device-active`. No copiar ni registrar sus credenciales o claves. Para detenerlo, identificar primero ese proyecto y usar solo sus recursos; no detener ni borrar otros contenedores o volúmenes. Las pruebas cruzadas aún requieren bóvedas ficticias independientes y verificar la conectividad desde cada equipo.

En iOS/iPadOS la aplicación Archivos no ofrece de forma predeterminada acceso a `.obsidian`, según la [ayuda de Obsidian](https://obsidian.md/help/configuration-folder). Falta elegir y probar una instalación privada del complemento que no introduzca un segundo sincronizador durante los ensayos; no asumir que copiar un ZIP instala el complemento ni que la configuración de escritorio ya está en el teléfono.

- Registrar versiones de Windows, macOS, iOS, iPadOS y Obsidian, ubicación de las bóvedas de prueba y método de instalación del complemento. Confirmar que no haya otro sincronizador activo.
- Vincular dispositivos independientes y comprobar HTTPS, recuperación y desbloqueo de clave; guardar el código fuera de la bóveda. Probar código incorrecto y recuperación tras reinstalar.
- Para Markdown: primera descarga, edición en ambos sentidos, cambios simultáneos, copia de conflicto, historial y restauración. Repetir con desconexión, reinicio, confirmación perdida y edición posterior.
- Probar apertura, suspensión, primer plano, cambio de red y cierre forzado en iPhone e iPad; no asumir ejecución permanente en segundo plano. Registrar latencia y consumo con datos sintéticos.
- Evaluar Android como objetivo secundario en un dispositivo físico: instalación privada, vinculación, almacenamiento de secretos, conectividad, bloqueo, suspensión, reinicio y recuperación. No afirmar compatibilidad hasta registrar resultados; las [limitaciones móviles de Obsidian](https://docs.obsidian.md/Plugins/Getting%20started/Mobile%20development) también aplican.
- En los flujos experimentales ya disponibles de adjuntos, movimientos y borrados, verificar bytes, límites y memoria, renombrados y destinos en conflicto, borrado frente a edición, recuperación de versiones y cierre forzado durante cada fase. Incluir Unicode, mayúsculas, permisos y falta de espacio. Confirmar que ninguna variante desaparezca silenciosamente; registrar por separado los flujos que todavía requieren intervención manual.

## Servidor Linux

- Antes de cualquier cambio, inventariar servicios, proyectos Docker, puertos y volúmenes; seleccionar un proyecto y almacenamiento exclusivos sin afectar los servicios existentes.
- Probar secretos nuevos fuera del repositorio, migración, salud, permisos, reinicio de API y PostgreSQL, persistencia y actualización desde un checkout limpio. PostgreSQL debe quedar sin puerto público.
- Probar respaldo protegido, copia externa y restauración en un proyecto aislado; comprobar revisiones y descifrado con una clave de prueba. Ensayar recuperación y reversión sin eliminar volúmenes existentes.
- Antes de publicar cualquier ruta, verificar la conectividad elegida, TLS, autenticación y límites. El cliente no implementa actualmente credenciales de servicio de Cloudflare Access. Confirmar origen y CORS reales por plataforma.
- Verificar listado y revocación de dispositivos, rechazo inmediato, credenciales perdidas y los controles de seguridad disponibles. La revisión independiente de seguridad sigue pendiente.
