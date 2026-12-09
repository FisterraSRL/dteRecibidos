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

## Producción en Vercel

Conecta el repositorio a un proyecto de Vercel y configura estas variables
para el entorno **Production**.

| Variable | Contenido |
| --- | --- |
| `GDEXPRESS_BASE_URL` | URL base de la API del equipo GDExpress. |
| `GDEXPRESS_AUTH_KEY` | Clave de GDExpress. Guarda la variable como secreta. |
| `GDEXPRESS_COMPANIES` | Arreglo JSON con los objetos `rut` y `name` del ejemplo local. |
| `APP_ACCESS_CODE` | Contraseña de Configuración, de al menos 12 caracteres. Guarda la variable como secreta. |

Las variables se leen en las funciones de Vercel. Despliega una nueva versión
después de modificarlas. Cualquiera con la URL puede consultar los folios,
abrir su detalle y descargar los PDF. La contraseña protege la pantalla de
Configuración y su API. La AuthKey se usa en el servidor.

### Configuración de empresas

En **Configuración** se puede dar de alta un RUT receptor con su AuthKey de
GDExpress y el Client ID y Client Secret de Finnegans. La prueba consulta los
últimos 90 días en GDExpress y carga `empresaSucursal/list` en Finnegans.
Al guardar se valida el código de la sucursal contra ese catálogo. Para una
empresa existente, dejar las credenciales vacías conserva las ya configuradas.
El RUT guardado queda disponible en **Documentos**.

Para habilitar el guardado, conecta un almacén Vercel Blob **privado** al
proyecto. La función usa `BLOB_STORE_ID` con OIDC o `BLOB_READ_WRITE_TOKEN`.
Agrega también `DTE_CONFIG_KEY` como variable secreta de producción, con una
clave aleatoria de 32 bytes en hexadecimal. El registro se cifra con AES-256-GCM
antes de guardarse. Conserva esa clave para poder seguir leyendo la configuración.
Sin almacenamiento conectado se pueden probar las conexiones y se conservan
disponibles las empresas definidas originalmente en `GDEXPRESS_COMPANIES`.
