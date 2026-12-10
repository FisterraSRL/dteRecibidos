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

Para habilitar el guardado, conecta una base PostgreSQL de Neon al proyecto
de Vercel en **Production**, con el prefijo `DTE_DATABASE`. La integración
debe proporcionar `DTE_DATABASE_DATABASE_URL`.
Agrega `DTE_CONFIG_KEY` como variable secreta de producción, con una clave
aleatoria de 32 bytes en hexadecimal. Despliega una nueva versión después de
agregar ambas variables.

En la primera consulta, el portal crea la tabla `public.dte_companies` con un
registro por RUT. La conexión debe tener permiso para crear esa tabla. La
configuración de cada empresa se cifra con AES-256-GCM antes de guardarse.
Conserva `DTE_CONFIG_KEY` para poder descifrar los registros guardados.

Sin la base conectada se pueden probar las conexiones y siguen disponibles
las empresas definidas en `GDEXPRESS_COMPANIES`.

### Catálogo de productos de Finnegans

**Probar conexiones** consulta `producto/list` y guarda el catálogo en
PostgreSQL, separado por RUT y cuenta de Finnegans. Guardar la asociación
de empresa habilita el catálogo para esa empresa en **Documentos**.
**Sincronizar productos con Finnegans** incorpora productos nuevos y aplica
cambios a los existentes sin iniciar sesión si la empresa tiene credenciales
guardadas. Si se repite una sincronización sin sesión durante el minuto
siguiente, el portal muestra el resultado reciente.
Los inactivos salen del selector y conservan sus asociaciones anteriores.

Si la empresa tiene credenciales guardadas, cada ítem del detalle permite
buscar por código, nombre o descripción desde Documentos, incluso dentro de
Finnegans.
La selección se guarda por RUT receptor, emisor, tipo de DTE, folio y línea.
El código de Finnegans se guarda para usarlo como `ProductoCodigo`.

### Envío de facturas de compra

En **Documentos**, elige una empresa con credenciales guardadas, selecciona
los folios y pulsa **Enviar a Finnegans** en la barra debajo de los filtros.
La revisión se abre en la misma vista, también dentro de Finnegans.
La contraseña se solicita al entrar en **Configuración**. Asocia un producto
activo a cada ítem y revisa los campos
restantes. La sucursal se toma de la configuración del RUT receptor y
el proveedor del RUT emisor. El flujo usa `30D`, `OPER`, `FCCLP-GIRO` y `VENTAS`,
con moneda `CLP` y cotización 1.
Si ingresas un centro de costo, se distribuye al 100 % en cada ítem.
**Preparar JSON** permite revisar el comprobante.
**Confirmar envío** crea la factura en Finnegans.

El portal registra la solicitud y el resultado por folio. Cuando Finnegans
confirma un envío, el portal impide enviarlo otra vez. Si la respuesta es
ambigua, **Verificar en Finnegans** consulta la identificación externa.
La creación está habilitada para DTE 33 y 34 en pesos chilenos cuyos montos
cuadran con el XML. Ajustes globales, impuestos adicionales y retenciones
requieren una asignación contable específica.
