param(
    [ValidateRange(1024,65535)][int]$Puerto = 8765,
    [switch]$AbrirNavegador,
    [switch]$Trabajador
)

$ErrorActionPreference = 'Stop'
if (-not $Trabajador) {
    $exe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $exe) {
        $exe = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending |
            ForEach-Object { Join-Path $_.InstallLocation 'dependencies\node\bin\node.exe' } |
            Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
    if (-not $exe) { throw 'No se encontro Node.js. Abre el buscador desde la terminal de Codex o instala Node.js.' }
    $secreta = Read-Host 'AuthKey de GDExpress' -AsSecureString
    try {
        $claveApi = [Net.NetworkCredential]::new('', $secreta).Password.Trim()
        if (-not $claveApi) { throw 'Se requiere la AuthKey de GDExpress para iniciar el buscador.' }
        $argumentos = @((Join-Path $PSScriptRoot 'servidor-gdexpress.cjs'), [string]$Puerto)
        if ($AbrirNavegador) { $argumentos += '--abrir' }
        $claveApi | & $exe @argumentos
        exit $LASTEXITCODE
    } finally { $secreta.Dispose() }
}

[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Net.Http

$utf8 = [Text.Encoding]::UTF8
$cultura = [Globalization.CultureInfo]::InvariantCulture

function Read-XmlSeguro($Contenido) {
    $ajustes = [Xml.XmlReaderSettings]::new()
    $ajustes.DtdProcessing = [Xml.DtdProcessing]::Prohibit
    $ajustes.XmlResolver = $null
    $fuente = if ($Contenido -is [byte[]]) { [IO.MemoryStream]::new($Contenido) } else { [IO.StringReader]::new($Contenido) }
    $reader = [Xml.XmlReader]::Create($fuente, $ajustes)
    try {
        $doc = [Xml.XmlDocument]::new()
        $doc.XmlResolver = $null
        $doc.Load($reader)
        return ,$doc
    } finally { $reader.Dispose(); $fuente.Dispose() }
}

function Get-Campo($Nodo, [string]$Nombre) {
    if ($null -eq $Nodo) { return '' }
    $campo = $Nodo.SelectSingleNode("./*[local-name()='$Nombre']")
    if ($null -ne $campo) { return $campo.InnerText.Trim() }
    return ''
}

function Get-Importe($Nodo, [string]$Nombre, [string]$Alternativo) {
    $texto = Get-Campo $Nodo $Nombre
    if (-not $texto -and $Alternativo) { $texto = Get-Campo $Nodo $Alternativo }
    $valor = [decimal]0
    $formato = [Globalization.NumberStyles]::AllowLeadingSign -bor [Globalization.NumberStyles]::AllowDecimalPoint
    if ([decimal]::TryParse($texto, $formato, $cultura, [ref]$valor)) {
        return $valor
    }
    return $null
}

function Invoke-GDExpress([string]$Ruta, $Cuerpo = $null) {
    $metodo = [Net.Http.HttpMethod]::Get
    if ($null -ne $Cuerpo) { $metodo = [Net.Http.HttpMethod]::Post }
    $peticion = [Net.Http.HttpRequestMessage]::new($metodo, "$baseUrl/$Ruta")
    try {
        if ($null -ne $Cuerpo) {
            $peticion.Content = [Net.Http.StringContent]::new(($Cuerpo | ConvertTo-Json -Compress), $utf8, 'application/json')
        }
        $respuesta = $http.SendAsync($peticion).GetAwaiter().GetResult()
        try {
            $estado = [int]$respuesta.StatusCode
            if ($estado -in 401, 403) { throw 'GDExpress rechazo la clave o sus permisos. Comprueba el acceso de consulta.' }
            if (-not $respuesta.IsSuccessStatusCode) { throw "GDExpress devolvio HTTP $estado." }
            $xml = Read-XmlSeguro ($respuesta.Content.ReadAsStringAsync().GetAwaiter().GetResult())
            if ((Get-Campo $xml.DocumentElement 'Result') -ne '0') { throw 'GDExpress no pudo completar la operacion solicitada.' }
            return $xml.DocumentElement
        } finally { $respuesta.Dispose() }
    } finally { $peticion.Dispose() }
}

function Find-Recibidos([string]$Receptor, [string]$Desde, [string]$Hasta) {
    if ($Receptor -cnotmatch '^\d{1,8}-[0-9K]$') {
        throw [ArgumentException]::new('El RUT receptor no es valido.')
    }
    $inicio = [datetime]::MinValue
    $fin = [datetime]::MinValue
    if (-not [datetime]::TryParseExact($Desde, 'yyyy-MM-dd', $cultura, 0, [ref]$inicio) -or
        -not [datetime]::TryParseExact($Hasta, 'yyyy-MM-dd', $cultura, 0, [ref]$fin) -or $inicio -gt $fin) {
        throw [ArgumentException]::new('Indica un periodo valido: la fecha inicial debe ser anterior o igual a la final.')
    }
    $filtro = "(RUTRecep:$receptor AND TimeStamp:[$Desde TO $Hasta])"
    $consulta = [Convert]::ToBase64String($utf8.GetBytes($filtro))
    $documentos = [Collections.Generic.List[object]]::new()
    $vistos = [Collections.Generic.HashSet[string]]::new()
    $pagina = 1
    do {
        $resultado = Invoke-GDExpress 'PaginatedSearch' @{
            environment = 'P'; group = 'R'; query = $consulta; page = $pagina; pageSize = 10
        }
        $total = 0
        if (-not [int]::TryParse((Get-Campo $resultado 'TotalDocuments'), [ref]$total) -or $total -lt 0) {
            throw 'GDExpress devolvio un total de documentos invalido.'
        }
        if ($pagina -eq 1) { $totalInicial = $total }
        if ($total -ne $totalInicial) { throw 'Los resultados cambiaron durante la consulta. Vuelve a buscar el periodo.' }
        if ($total -eq 0) { break }

        $datos = [Convert]::FromBase64String((Get-Campo $resultado 'Data'))
        $xml = Read-XmlSeguro ($utf8.GetString($datos).TrimStart([char]0xfeff))
        $lote = $xml.SelectNodes("/*[local-name()='documents']/*[local-name()='document']")
        if ($lote.Count -eq 0) { throw 'GDExpress devolvio una pagina sin documentos antes de completar el total.' }
        foreach ($doc in $lote) {
            $rut = Get-Campo $doc 'RUTEmisor'
            $tipo = Get-Campo $doc 'TipoDTE'
            $folio = Get-Campo $doc 'Folio'
            $recibido = Get-Campo $doc 'TimeStamp'
            if ((Get-Campo $doc 'RUTRecep') -ne $receptor -or $rut -notmatch '^\d{1,8}-[0-9Kk]$' -or
                $tipo -notmatch '^\d{1,3}$' -or $folio -notmatch '^\d{1,12}$' -or
                $recibido -notmatch '^\d{4}-\d{2}-\d{2}') {
                throw 'GDExpress devolvio un documento fuera del alcance o con datos incompletos.'
            }
            $fecha = $recibido.Substring(0,10)
            if ($fecha -lt $Desde -or $fecha -gt $Hasta) { throw 'GDExpress devolvio un documento fuera del periodo solicitado.' }
            $clave = "$rut/$tipo/$folio"
            if (-not $vistos.Add($clave)) { throw 'GDExpress repitio un documento al paginar. Vuelve a buscar el periodo.' }
            $documentos.Add([pscustomobject]@{
                folio = $folio; tipo = $tipo; proveedor = (Get-Campo $doc 'IssuerName'); rutEmisor = $rut; recepcion = $fecha
                total = (Get-Importe $doc 'MntTotal' 'TotalAmount'); iva = (Get-Importe $doc 'Iva' 'IVA')
                moneda = (Get-Campo $doc 'TpoMoneda')
                pdf = "/api/pdf/$clave"
                detalle = "/api/detalle/$clave"
            })
        }
        $pagina++
    } while ($documentos.Count -lt $total)

    if ($documentos.Count -ne $total) { throw 'El total informado por GDExpress no coincide con los documentos recibidos.' }
    return @{ total = $total; documentos = @($documentos | Sort-Object -Property @{Expression='recepcion';Descending=$true}, @{Expression={[long]$_.folio};Descending=$true}) }
}

function Get-DetalleDte([string]$Identificador, [string]$Receptor) {
    $rut, $tipo, $folio = $Identificador.Split('/')
    $recuperado = Invoke-GDExpress 'RecoverXML_V2' @{
        environment = 'P'; group = 'R'; rut = $rut; docType = $tipo; folio = $folio; isForDistribution = 'false'
    }
    $contenido = Get-Campo $recuperado 'Data'
    if (-not $contenido) { throw 'GDExpress no tiene el XML de este folio disponible.' }
    $xml = Read-XmlSeguro ([Convert]::FromBase64String($contenido))
    $doc = $xml.SelectSingleNode("//*[local-name()='Documento' or local-name()='Liquidacion' or local-name()='Exportaciones'][*[local-name()='Encabezado']/*[local-name()='IdDoc'][*[local-name()='Folio' and text()='$folio'] and *[local-name()='TipoDTE' and text()='$tipo']]]")
    if ($null -eq $doc) { throw 'GDExpress no devolvio el detalle XML para el tipo y folio seleccionados.' }
    $encabezado = $doc.SelectSingleNode("./*[local-name()='Encabezado']")
    $emisorXml = $encabezado.SelectSingleNode("./*[local-name()='Emisor']")
    $receptorXml = $encabezado.SelectSingleNode("./*[local-name()='Receptor']")
    if ((Get-Campo $emisorXml 'RUTEmisor') -ne $rut -or (Get-Campo $receptorXml 'RUTRecep') -ne $Receptor) {
        throw 'GDExpress devolvio un XML que no corresponde al documento seleccionado.'
    }
    $totales = $encabezado.SelectSingleNode("./*[local-name()='Totales']")
    if ($null -eq $totales) { throw 'GDExpress devolvio un XML sin la seccion de totales.' }
    $idDoc = $encabezado.SelectSingleNode("./*[local-name()='IdDoc']")
    $items = @(foreach ($item in $doc.SelectNodes("./*[local-name()='Detalle']")) {
        [pscustomobject]@{
            linea = Get-Campo $item 'NroLinDet'
            nombre = Get-Campo $item 'NmbItem'
            descripcion = Get-Campo $item 'DscItem'
            unidad = Get-Campo $item 'UnmdItem'
            cantidad = Get-Importe $item 'QtyItem'
            precio = Get-Importe $item 'PrcItem'
            descuento = Get-Importe $item 'DescuentoMonto'
            recargo = Get-Importe $item 'RecargoMonto'
            subtotal = Get-Importe $item 'MontoItem'
        }
    })
    $impuestos = @(foreach ($impuesto in $totales.SelectNodes("./*[local-name()='ImptoReten']")) {
        [pscustomobject]@{
            codigo = Get-Campo $impuesto 'TipoImp'
            tasa = Get-Importe $impuesto 'TasaImp'
            importe = Get-Importe $impuesto 'MontoImp'
        }
    })
    $ajustes = @(foreach ($ajuste in $doc.SelectNodes("./*[local-name()='DscRcgGlobal']")) {
        [pscustomobject]@{
            tipo = Get-Campo $ajuste 'TpoMov'
            descripcion = Get-Campo $ajuste 'GlosaDR'
            unidad = Get-Campo $ajuste 'TpoValor'
            valor = Get-Importe $ajuste 'ValorDR'
        }
    })
    return @{
        emision = Get-Campo $idDoc 'FchEmis'
        moneda = Get-Campo $totales 'TpoMoneda'
        neto = Get-Importe $totales 'MntNeto'
        exento = Get-Importe $totales 'MntExe'
        iva = Get-Importe $totales 'IVA'
        tasaIva = Get-Importe $totales 'TasaIVA'
        ivaNoRetenido = Get-Importe $totales 'IVANoRet'
        total = Get-Importe $totales 'MntTotal'
        impuestos = $impuestos
        ajustes = $ajustes
        items = $items
    }
}

$entrada = ([Console]::In).ReadToEnd() | ConvertFrom-Json
$baseUrl = [string]$entrada.baseUrl
$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$handler.UseProxy = $false
$http = [Net.Http.HttpClient]::new($handler)
$http.Timeout = [TimeSpan]::FromSeconds(20)
$http.DefaultRequestHeaders.Add('AuthKey', $entrada.clave)
$http.DefaultRequestHeaders.Add('Accept', 'application/xml')
try {
    if ($entrada.operacion -eq 'buscar') {
        $datos = Find-Recibidos $entrada.receptor $entrada.desde $entrada.hasta
    } elseif ($entrada.operacion -eq 'detalle' -and $entrada.identificador -match '^\d{1,8}-[0-9Kk]/\d{1,3}/\d{1,12}$') {
        $datos = Get-DetalleDte $entrada.identificador $entrada.receptor
    } elseif ($entrada.operacion -eq 'pdf' -and $entrada.identificador -match '^\d{1,8}-[0-9Kk]/\d{1,3}/\d{1,12}$') {
        $resultado = Invoke-GDExpress "RecoverPDF_V2/P/R/$($entrada.identificador)"
        $datos = @{ pdf = (Get-Campo $resultado 'Data') }
    } else { throw [ArgumentException]::new('Operacion invalida.') }
    @{status = 200; datos = $datos} | ConvertTo-Json -Depth 6 -Compress
} catch [ArgumentException] {
    @{status = 400; error = $_.Exception.Message} | ConvertTo-Json -Compress
} catch {
    $mensaje = $_.Exception.Message
    if ($mensaje -notmatch '^GDExpress|^El total informado|^Los resultados cambiaron') {
        $mensaje = 'No se pudo procesar la respuesta de GDExpress. Comprueba la conexion y vuelve a intentar.'
    }
    @{status = 502; error = $mensaje} | ConvertTo-Json -Compress
} finally { $http.Dispose() }
