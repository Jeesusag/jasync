# ADR-001: Go para el servidor y TypeScript para Obsidian

Estado: aceptado como dirección inicial. Go ofrece tipado, concurrencia y un binario operativo sencillo; TypeScript permite utilizar la API pública de Obsidian. No se ha realizado un benchmark comparativo con Python. La prueba actual usa la biblioteca estándar y almacenamiento volátil exclusivamente para validar el intercambio sintético; PostgreSQL será la fuente de verdad del producto.
