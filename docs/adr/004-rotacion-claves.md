# ADR-004: requisitos para rotación de claves

Estado: **diseño pendiente de revisión; no implementado**. No activar ni prometer rotación hasta resolver los puntos siguientes y probar el protocolo completo. El formato actual usa una sola raíz y el sobre de revisión versión 1 no identifica una época: reemplazar la raíz o cambiar solo el código de recuperación no implementa rotación y puede impedir descifrar el historial.

## Invariantes

- Cada revisión nueva debe identificar una época y autenticarla junto con su contexto. El cliente debe elegir explícitamente la clave de esa época y rechazar versiones desconocidas, retrocesos y sustituciones de contexto; las revisiones existentes deben conservar una interpretación inequívoca de versión 1.
- La transición debe crear material aleatorio nuevo y distribuirlo exclusivamente a los dispositivos autorizados. Una clave nueva cifrada únicamente con la raíz anterior no excluye a un dispositivo revocado que ya la conoce. La revocación no borra copias ni claves previamente obtenidas.
- El historial debe seguir siendo recuperable mediante las claves anteriores protegidas. Los mecanismos de distribución y recuperación deben conservarlas sin revelar épocas futuras a dispositivos revocados. Ninguna clave histórica se destruye automáticamente.
- La recuperación debe incluir las épocas necesarias, tanto tras reinstalar como tras perder todos los dispositivos; la copia del código de recuperación se administra por separado. Perder los materiales de recuperación puede hacer inaccesible el contenido.
- La activación de una época, la revocación, operaciones en vuelo y la transición de dispositivos offline necesitan semántica transaccional explícita. Reintentos y respuestas perdidas no deben descartar datos ni permitir escrituras silenciosas con una época antigua después del corte.
- La cola cifrada, los índices, el catálogo, los diarios y los respaldos existentes necesitan migración o lectura con sus claves anteriores. Los clientes antiguos deben detenerse de forma segura; mezclar binarios incompatibles no constituye una migración.

## Decisiones por resolver

1. Seleccionar y revisar un protocolo de distribución autenticada con implementación mantenida y compatible con las plataformas objetivo. Validar cómo se autentican las claves de dispositivo, se gestiona una sustitución y se evita entregar una época nueva a un dispositivo revocado. No desarrollar primitivas criptográficas propias.
2. Definir el contrato de época, migraciones de PostgreSQL, formato cifrado, límites, negociación de capacidades y una secuencia de transición recuperable antes de escribirlos en producción. La fuente de verdad del servidor debe serializar los cambios de membresía y escritura.
3. Diseñar la protección y respaldo de claves históricas, la recuperación inicial de un dispositivo y la separación de la clave de recuperación respecto de tokens y datos del servidor. Revisar el coste de memoria y tiempo en iPhone/iPad reales.
4. Ensayar interrupciones en cada fase, acuses perdidos, dispositivos offline, revocación concurrente, incompatibilidad de versión, alteración de época, acceso al historial y recuperación desde respaldo aislado. Añadir revisión independiente de seguridad.

## Evaluación inicial de distribución y recuperación

HPKE es un candidato para envolver una clave de época por destinatario, no un protocolo completo de membresía. El [RFC 9180](https://www.rfc-editor.org/rfc/rfc9180.html) indica que autenticar una clave emisora no autentica por sí solo una identidad, que no proporciona protección general contra repetición o reordenamiento y que comprometer la clave privada de un destinatario puede comprometer mensajes anteriores dirigidos a ella. Por ello, el diseño debe vincular explícitamente la clave pública verificada al dispositivo y a la bóveda, autenticar la época y el destinatario, y registrar una transición con protección contra repetición. El servidor no debe poder sustituir silenciosamente una clave pública ni volver a habilitar un dispositivo revocado.

Una posibilidad a evaluar es el modo autenticado de HPKE para entregar la raíz nueva a cada dispositivo autorizado, usando una implementación mantenida y claves de dispositivo autenticadas fuera del canal controlado únicamente por el servidor. Esto requiere definir cómo se verifica la primera clave, quién puede autorizar y revocar, cómo se protege la clave privada en cada plataforma y cómo se recupera un dispositivo sin convertir la pérdida del dispositivo en pérdida de toda la bóveda. Los sobres de época anterior deben permanecer disponibles para el historial; los pendientes de dispositivos offline no deben dar acceso a épocas activadas después de su revocación. El borrado de copias o claves que ya recibió un dispositivo queda fuera de la garantía.

El código de recuperación actual también debe formar parte del modelo de revocación: si una persona revocada conoce ese código, envolver automáticamente todas las raíces futuras con el mismo código mantendría su capacidad de recuperarlas si obtiene los sobres. Una transición que pretenda excluirla necesita credenciales de recuperación nuevas, distribución segura a quienes sigan autorizados y un procedimiento probado para conservar las épocas históricas. Debe explicarse qué materiales antiguos siguen siendo válidos para datos anteriores y conservarlos hasta comprobar la recuperación; no reemplazar el sobre actual de manera irreversible sin un protocolo de transición y respaldo.

Se identificó [hpke-js](https://github.com/dajiaji/hpke-js) como una implementación TypeScript candidata que declara usar Web Crypto y vectores de prueba, pero su propio proyecto indica que no ha sido auditada formalmente. Eso no demuestra compatibilidad con los WebView de Obsidian ni idoneidad para esta aplicación. Antes de seleccionar una biblioteca o suite se requieren revisión independiente, licencias, evaluación de dependencias y pruebas en macOS, Windows, Android, iPhone e iPad; no se añade ninguna dependencia ni se activa rotación con esta evaluación.

## Referencias

- [OWASP Cryptographic Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html): identificación de claves y conservación para descifrar datos antiguos.
- [RFC 9180: Hybrid Public Key Encryption](https://www.rfc-editor.org/rfc/rfc9180.html): construcción estandarizada que puede evaluarse para distribución; no resuelve por sí sola autenticidad de claves, membresía ni recuperación.
- [RFC 9420: Messaging Layer Security](https://www.rfc-editor.org/rfc/rfc9420.html): referencia para cambios de membresía y épocas; su aplicabilidad y coste para este producto aún no se han evaluado.
