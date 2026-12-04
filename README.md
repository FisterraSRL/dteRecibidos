# Buscador de DTE recibidos de GDExpress

Interfaz web local para consultar documentos por empresa y fecha de recepción.
La grilla muestra folio, proveedor, total e IVA. Cada fila permite descargar el
PDF y abrir el detalle del XML con ítems, cantidades, precios y los impuestos o
retenciones informados por GDExpress.

## Cómo usarlo en Windows

1. Copia `config.example.json` a `config.local.json`. Completa la URL base de
   GDExpress y los nombres y RUT habilitados para tu cuenta. Usa RUT con guion
   y sin puntos. La primera empresa queda seleccionada al abrir la página.
2. Haz doble clic en `Abrir buscador GDExpress.cmd` e ingresa tu `AuthKey`
   cuando la consola la solicite. Mantén abierta esa ventana mientras lo uses.
3. En el [buscador local](http://127.0.0.1:8765/), elige empresa y fechas,
   luego pulsa **Buscar folios**.

El iniciador usa Node.js y Windows PowerShell. Si ejecutas desde Codex Desktop
en Windows puede usar el Node.js incluido con Codex. La clave se mantiene en
memoria durante la sesión y se envía por la conexión configurada con GDExpress.
Usa HTTPS si tu instalación lo ofrece.

La conexión consulta `PaginatedSearch`, `RecoverXML_V2` y `RecoverPDF_V2`.
El SDK del proveedor es opcional para consultar la documentación de referencia.
[Asistente de integración de GDExpress](https://portal.gdexpress.cl/Integracion/AsistenteAPI/api-client)
