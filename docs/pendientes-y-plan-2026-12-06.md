# Jasync: pendientes y plan para el 6 de diciembre de 2026

Este documento es una fotografía del proyecto al 5 de diciembre de 2026. Su propósito es dejar claro qué falta para darlo por terminado y qué haremos mañana con la Mac, el iPhone, el servidor y Cloudflare. Los requisitos completos y la matriz de aceptación están en [Jasync_Requerimientos.md](../Jasync_Requerimientos.md); las pruebas ya realizadas se detallan en [estado.md](estado.md).

**Situación actual: Jasync es experimental.** Usar únicamente notas y bóvedas de prueba, sin información personal o sensible. No se ha validado para una bóveda real ni para un despliegue público. Tener un servidor y Cloudflare disponibles no cambia por sí solo ese estado.

## Qué existe y qué se ha comprobado

- Hay una API en Go, PostgreSQL, Docker Compose y un complemento de Obsidian. La API conserva revisiones cifradas, admite vinculación y recuperación de claves experimentales, y tiene historial y controles de autorización.
- El complemento puede sincronizar **Markdown de prueba**, manualmente o con la opción automática experimental. Tiene cola cifrada, recuperación de algunos conflictos de edición y restauración de revisiones con copia previa. Los adjuntos, borrados y movimientos todavía no están completos.
- En Windows se probó una bóveda sintética con Obsidian: alta y edición de notas, caída de la API, persistencia de una operación en cola y envío al recuperar la conexión. En esa prueba se usó un servidor temporal local; no equivale a una prueba entre dos dispositivos reales.
- Hay pruebas de integración con clientes sintéticos, HTTP y PostgreSQL, así como pruebas de respaldo y restauración en bases aisladas. CI compila el complemento y ejecuta pruebas de Go, integración y respaldo. Los detalles y límites están en [estado.md](estado.md).
- La instalación que quedó en la bóveda `test` apunta a un servidor temporal ya retirado. No es un servidor de uso permanente; para las pruebas nuevas habrá que volver a vincular los dispositivos a la instancia de prueba que creemos.

## Todo lo que falta para terminar

### 1. Completar la sincronización de archivos

- [ ] Sincronizar imágenes, PDF y otros adjuntos byte por byte, con límites visibles y sin truncar archivos; medir memoria y rendimiento en móvil. La API y la cola actuales tienen límites de tamaño que deben considerarse al codificar y cifrar el contenido.
- [ ] Implementar renombrados y movimientos conservando la identidad del archivo, también después de desconexión o reinicio. Resolver colisiones de destino y renombrados incompatibles.
- [ ] Implementar borrados y su propagación sin convertir una lectura incompleta, exclusión, error de permisos o archivo temporalmente ausente en una eliminación. Resolver explícitamente el conflicto entre borrar y editar, y permitir restaurar archivos borrados.
- [ ] Decidir y documentar el tratamiento de carpetas vacías, tipos no compatibles, archivos ocultos, configuración de Obsidian y archivos temporales. Mantener las exclusiones previstas en los requisitos.
- [ ] Completar los conflictos restantes: adjuntos, borrado frente a edición, movimientos incompatibles, colisiones de rutas y alta inicial de archivos con el mismo nombre. Preservar las variantes y ofrecer una resolución comprensible; no sobrescribir silenciosamente.
- [ ] Completar la interfaz de historial y restauración para esos casos, y probarla en Obsidian real. La restauración actual de Markdown y algunas copias de conflicto se han comprobado con clientes sintéticos, no con todos los dispositivos.

### 2. Cerrar la seguridad y la recuperación de datos

- [ ] Revisar el diseño de cifrado, autenticación y dependencias, y realizar una revisión de seguridad independiente antes del uso real. Comprobar ausencia de secretos, rutas y contenidos sensibles en tráfico aplicable, logs, estado y respaldos; documentar qué metadatos sí conoce el servidor.
- [ ] Completar el ciclo de vida de dispositivos: listado, revocación operativa, interfaz o procedimiento administrativo, prueba del rechazo inmediato de un dispositivo revocado y manejo de credenciales perdidas.
- [ ] Implementar y probar rotación de claves, distribución a dispositivos autorizados y conservación de las claves necesarias para el historial. Documentar que un dispositivo que ya conoció una clave puede conservar acceso a datos antiguos.
- [ ] Validar recuperación después de reinstalar: guardar el código de recuperación fuera de la bóveda, recrear un dispositivo, recuperar la clave y descifrar contenido. Probar código incorrecto y ausencia del código. No compartir códigos, tokens ni archivos de secretos en el chat o el repositorio.
- [ ] Reforzar y probar la durabilidad ante cierre forzado, fallo durante aplicación, falta de espacio, permisos, corrupción y pérdida de archivos de estado. El adaptador detecta algunos fallos, pero no garantiza `fsync`, reemplazo atómico ni recuperación ante pérdida de ambos archivos.
- [ ] Probar recuperación después de pérdida de conexión, respuesta de confirmación perdida y reinicio, incluyendo ediciones posteriores en el mismo archivo. Hay cobertura sintética y una prueba Windows de desconexión; falta la matriz completa en dispositivos reales.
- [ ] Completar límites de tasa, cuota, tamaño, concurrencia y controles de red para todos los endpoints. El límite actual protege de forma acotada el canje de invitaciones; no sustituye los controles de un proxy ni una revisión de seguridad.
- [ ] Revisar rutas y colisiones en sistemas de archivos Windows, macOS e iOS: mayúsculas, Unicode, nombres reservados, traversal, enlaces simbólicos y destinos existentes. Debe fallar de forma visible sin perder archivos.

### 3. Terminar red, funcionamiento automático y experiencia

- [ ] Confirmar que al abrir, volver a primer plano y recuperar conectividad se reanuda la sincronización, o que se solicita el desbloqueo de la clave cuando corresponde. No prometer ejecución de fondo permanente en iOS.
- [ ] Completar la notificación casi en tiempo real prevista: actualmente se consulta el cursor REST periódicamente; no hay WebSocket. Implementar WSS si se mantiene ese requisito, o acordar formalmente un cambio de alcance y verificar el objetivo de latencia. REST debe seguir recuperando eventos perdidos.
- [ ] Verificar que cambios aplicados desde el servidor no producen bucles de reenvío, y que una edición humana simultánea sí se conserva. Probar concurrencia, cursores, paginación y recuperación tras fallo.
- [ ] Completar estados y mensajes: desconectado, clave bloqueada, en curso, cambios pendientes, conflicto, error y confirmación. No indicar que toda la bóveda está sincronizada cuando hay adjuntos o cambios no explorados.
- [ ] Medir los objetivos de tiempo y recursos de los requisitos con datos sintéticos y condiciones registradas; no presentar las metas como resultados ya obtenidos.

### 4. Servidor, Cloudflare y operación

- [ ] Preparar un despliegue aislado y reproducible en el servidor: Docker Compose, volúmenes dedicados, migraciones, secretos nuevos fuera del repositorio, permisos y actualizaciones. Verificar reinicio de API y PostgreSQL, persistencia y actualización desde un checkout limpio.
- [ ] Mantener PostgreSQL sin puerto público y comprobar que la API y los puertos publicados coincidan con lo previsto. Revisar firewall, permisos del sistema, acceso administrativo, logs, límites, monitoreo y recuperación sin afectar otros servicios Docker.
- [ ] Elegir y probar el acceso remoto seguro. Una opción es Cloudflare Tunnel: `cloudflared` inicia la conexión desde el servidor y una ruta puede asociar un nombre HTTPS a un servicio local. **Una ruta publicada hace accesible la aplicación por Internet; el túnel por sí solo no equivale a una política de acceso.** Configurar y verificar controles antes de publicar una instancia. [Documentación de Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/); [publicación de una aplicación](https://developers.cloudflare.com/tunnel/get-started/).
- [ ] Resolver la compatibilidad de Cloudflare Access con el cliente antes de usarlo como barrera. El transporte actual de Jasync usa su propio token, rechaza redirecciones y no incorpora los encabezados de credenciales de servicio de Access; el CORS actual también admite solo un conjunto limitado de encabezados. Una pantalla de inicio de sesión de Access o una política de servicio no funcionarán automáticamente con el complemento. Evaluar una red privada compatible o implementar y probar una integración explícita. [Credenciales de servicio de Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/).
- [ ] Confirmar el origen CORS real de Obsidian en cada plataforma y configurar únicamente los orígenes y encabezados necesarios. Comprobar HTTPS válido y no desactivar la verificación de certificados. Si `cloudflared` corre en el host, `localhost` se refiere al host; si corre en un contenedor, se refiere a ese contenedor y debe alcanzarse la API mediante la red adecuada.
- [ ] Probar respaldos en el servidor elegido: programación, permisos, cifrado/protección, copia fuera del servidor, retención y alertas. Restaurar en una base o proyecto separado y comprobar revisiones y descifrado. Los scripts existentes son experimentales y no cambian automáticamente la base activa. El respaldo de PostgreSQL no reemplaza el código de recuperación del complemento. Véase [docker-experimental.md](docker-experimental.md).
- [ ] Documentar y ensayar el procedimiento de actualización, reversión, recuperación tras pérdida del servidor y recuperación de la clave. No ejecutar `docker compose down -v` sobre datos que deban conservarse.

### 5. Dispositivos, entrega y documentación

- [ ] Probar en **Mac y Windows** la instalación desde artefactos, vinculación, primera descarga, edición bidireccional, reconexión y actualización del complemento.
- [ ] Probar en el **iPhone físico** instalación manual en una bóveda local de prueba, HTTPS, cifrado, desbloqueo, apertura/reanudación, suspensión, cambio de red, cierre forzado y recuperación. Registrar versiones de iOS y Obsidian y cada resultado; no asumir compatibilidad por el manifiesto.
- [ ] Ejecutar la matriz de pruebas cruzadas con Mac, Windows e iPhone: alta inicial, cambios en ambos sentidos, desconexión, edición simultánea, conflicto, adjunto, movimiento, borrado, restauración, clave incorrecta y revocación. Usar bóvedas separadas con archivos ficticios.
- [ ] Preparar un paquete privado instalable con `main.js`, `manifest.json`, licencias de terceros y comprobaciones de integridad; documentar instalación, actualización, desinstalación y limitaciones en cada plataforma. Definir la licencia del proyecto.
- [ ] Mantener CI e integración pasando, revisar dependencias y secretos antes de cada entrega, y documentar resultados reproducibles. El artefacto experimental de CI no constituye por sí solo una versión lista para uso real.
- [ ] Poner al día README, contrato de la API, documentación operativa y registro de decisiones. Señalar claramente qué se ha probado y qué no; no sustituir una prueba física por una simulación.

## Plan de trabajo para mañana

La secuencia siguiente es una propuesta de trabajo, no una promesa de que todos los pendientes quedarán resueltos en un día. Si una etapa falla, registrar el fallo y corregirlo antes de usar la siguiente para datos reales.

### Antes de empezar: lo que necesitamos de ti

1. **Mac y iPhone:** acceso a ambos con Obsidian instalado o posibilidad de instalarlo; versiones de macOS, iOS y Obsidian. Mantener también disponible la PC Windows y su bóveda `test` si se quiere probar entre tres dispositivos.
2. **Servidor:** sistema operativo y arquitectura, forma de acceso administrativo, disponibilidad de Docker y Compose, espacio en disco, política de respaldos y si aloja otros servicios. Usaremos un proyecto y volumen de prueba separados para no interferir con lo existente.
3. **Cloudflare:** acceso a la cuenta y confirmar si hay un dominio o subdominio gestionado por Cloudflare disponible para la prueba. Si no hay dominio, primero tendremos que decidir otra vía segura de conectividad; no se debe improvisar desactivando TLS.
4. **Datos de prueba:** crear una bóveda vacía y distinta en cada dispositivo, sin otro sincronizador trabajando sobre ella. Añadir solo notas y adjuntos sintéticos. No entregar contraseñas, tokens ni códigos de recuperación en esta conversación.
5. **Autorización cuando corresponda:** confirmar qué servidor y nombre de proyecto podemos modificar y aprobar expresamente cualquier publicación de ruta, apertura de puerto o cambio de DNS antes de hacerlo. La disponibilidad del servidor no implica exponerlo públicamente.

### Orden propuesto

1. **Revisar el entorno y el estado actual.** Comprobar el último commit y CI; inventariar servidor, Docker, redes, puertos, volúmenes y servicios existentes sin modificarlos. Confirmar dominio, acceso Cloudflare y restricciones de red. Registrar versiones y resultados.
2. **Corregir bloqueos de código antes de las pruebas de producto.** Priorizar los casos pendientes de archivos, conflictos, reconexión y protección de la API. Ejecutar las pruebas automatizadas y la integración aislada; no marcar como implementado un caso que aún esté pendiente.
3. **Levantar Jasync solo como prueba aislada en el servidor.** Crear credenciales nuevas en archivos privados fuera del repositorio, preparar almacenamiento exclusivo, aplicar migraciones y comprobar `healthz`/`readyz` desde el propio servidor. Verificar que PostgreSQL no sea accesible públicamente y que el proyecto no afecte otros contenedores. No usar la configuración sintética anterior como credencial permanente.
4. **Probar persistencia y respaldo.** Reiniciar API y base sin borrar volúmenes; comprobar que los datos sintéticos permanecen. Crear un respaldo, restaurarlo en una base o proyecto separado y verificar que una revisión pueda descifrarse con la clave de prueba. Ensayar fallo de respaldo y documentar la recuperación.
5. **Diseñar la conectividad del teléfono y la Mac.** Si hay dominio, preparar una ruta HTTPS mediante Cloudflare Tunnel o la alternativa privada que se acuerde. Antes de publicar, revisar autenticación, acceso, TLS, CORS y límites. Para una ruta protegida por Access, implementar y verificar la compatibilidad del cliente o elegir otro mecanismo: no asumir que el inicio de sesión web protegerá y a la vez permitirá funcionar al complemento.
6. **Instalar y vincular dispositivos de prueba.** Construir el complemento desde el commit verificado, instalarlo en las bóvedas de prueba y generar una invitación individual por dispositivo. Configurar y guardar por separado el código de recuperación. En iPhone, comprobar el método real de instalación y registrar cualquier limitación.
7. **Ejecutar pruebas cruzadas.** Empezar por Markdown: crear en Mac y recibir en Windows/iPhone; editar en sentido inverso; cerrar un dispositivo y recuperar al abrir; desconectar, editar, reiniciar y reconectar; editar simultáneamente y resolver el conflicto. Registrar evidencia y errores sin registrar contenidos privados. Solo probar adjuntos, movimientos y borrados cuando su implementación esté lista.
8. **Cerrar lo encontrado y repetir.** Corregir fallos, volver a ejecutar la matriz afectada, revisar CI y actualizar documentación. Repetir respaldo y restauración tras cambios relevantes en formato o base de datos.
9. **Decidir el estado de entrega.** Mantener la etiqueta experimental hasta cumplir todos los criterios de abajo. Si falta servidor seguro, acceso a algún dispositivo o revisión de seguridad, dejarlo registrado como pendiente y no presentar la instalación como terminada.

## Criterios para decir «terminado»

- [ ] Los requisitos funcionales acordados están implementados: Markdown, adjuntos, movimientos, borrados, conflictos, historial y restauración, sin pérdida silenciosa.
- [ ] Las pruebas automatizadas y de integración pasan, incluyendo PostgreSQL real, interrupciones, concurrencia, seguridad, recuperación y respaldos; CI genera artefactos verificables.
- [ ] Se ha completado la matriz en Mac, Windows e iPhone físicos con bóvedas sintéticas y resultados registrados.
- [ ] El despliegue, la seguridad de red, los secretos, la revocación/rotación y la recuperación de claves están documentados, probados y revisados independientemente.
- [ ] El servidor puede reiniciarse, actualizarse y recuperarse de un respaldo probado sin afectar servicios ajenos; existe una copia externa y se conserva el código de recuperación por separado.
- [ ] La documentación y el estado visibles reflejan las capacidades y limitaciones reales. Solo entonces evaluar el paso de experimental a una versión apta para datos reales.

## Fuentes de referencia

- [Requisitos y criterios de aceptación de Jasync](../Jasync_Requerimientos.md).
- [Estado de verificación del proyecto](estado.md) y [guía Docker experimental](docker-experimental.md).
- [Cloudflare Tunnel: funcionamiento y rutas](https://developers.cloudflare.com/tunnel/concepts/) y [configuración de una aplicación publicada](https://developers.cloudflare.com/tunnel/get-started/).
- [Cloudflare Access: tokens para clientes de servicio](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/).
