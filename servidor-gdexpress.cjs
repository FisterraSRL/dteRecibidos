const { spawn } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { join } = require('node:path');
const readline = require('node:readline');
const { parseConfig, renderPortal } = require('./lib/config.cjs');

const port = Number(process.argv[2] || '8765');
const host = `127.0.0.1:${port}`;
const url = `http://${host}/`;
const documentPath = /^\/api\/(pdf|detalle)\/(\d{1,8}-[\dKk]\/\d{1,3}\/\d{1,12})$/;
const permittedDocuments = new Map();
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

function send(res, status, type, content, extra = {}) {
  res.writeHead(status, { ...headers, 'Content-Type': type, ...extra });
  res.end(content);
}

function sendJson(res, status, result, headers) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(result), headers);
}

function queryGDExpress(clave, baseUrl, operation) {
  return new Promise((resolve, reject) => {
    const worker = spawn('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
      '-File', join(__dirname, 'servidor-gdexpress.ps1'), '-Trabajador',
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const timeout = setTimeout(() => worker.kill(), 120000);
    const chunks = [];
    worker.stdout.on('data', chunk => chunks.push(chunk));
    worker.stdin.on('error', reject);
    worker.on('error', reject);
    worker.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error('El proceso de consulta se interrumpió o tardó demasiado.'));
        return;
      }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('La respuesta del conector de GDExpress no es válida.')); }
    });
    worker.stdin.end(JSON.stringify({ clave, baseUrl, ...operation }), 'utf8');
  });
}

async function readConfig() {
  let config;
  try {
    config = JSON.parse(await readFile(join(__dirname, 'config.local.json'), 'utf8'));
  } catch (error) {
    const message = error.code === 'ENOENT'
      ? 'Copia config.example.json a config.local.json y completa la URL y las empresas.'
      : 'Revisa el formato de config.local.json.';
    throw new Error(message);
  }

  return parseConfig(config);
}

async function start(clave) {
  const { baseUrl, companies } = await readConfig();
  const defaultRut = companies.keys().next().value;
  const template = await readFile(join(__dirname, 'index.html'), 'utf8');
  const html = renderPortal(template, companies);
  const server = createServer(async (req, res) => {
    if (req.headers.host !== host || req.headers['sec-fetch-site'] === 'cross-site') {
      return sendJson(res, 403, { error: 'Abre el buscador desde su dirección local.' });
    }
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'Método no permitido.' }, { Allow: 'GET' });
    }

    try {
      const route = new URL(req.url, url);
      if (route.pathname === '/') {
        return send(res, 200, 'text/html; charset=utf-8', html, {
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-src blob:; frame-ancestors 'none'; base-uri 'none'",
        });
      }

      if (route.pathname === '/api/folios') {
        const receptor = route.searchParams.get('rut') ?? defaultRut;
        if (!companies.has(receptor)) {
          return sendJson(res, 400, { error: 'Selecciona uno de los RUT disponibles.' });
        }
        const result = await queryGDExpress(clave, baseUrl, {
          operacion: 'buscar',
          receptor,
          desde: route.searchParams.get('desde'),
          hasta: route.searchParams.get('hasta'),
        });
        if (result.status !== 200) return sendJson(res, result.status, { error: result.error });
        for (const item of result.datos.documentos) {
          permittedDocuments.set(`${item.rutEmisor}/${item.tipo}/${item.folio}`, receptor);
        }
        return sendJson(res, 200, result.datos);
      }

      const match = documentPath.exec(route.pathname);
      if (match && permittedDocuments.has(match[2])) {
        const [, operacion, identificador] = match;
        const receptor = permittedDocuments.get(identificador);
        const result = await queryGDExpress(clave, baseUrl, { operacion, identificador, receptor });
        if (result.status !== 200) return sendJson(res, result.status, { error: result.error });
        if (operacion === 'detalle') return sendJson(res, 200, result.datos);
        const file = Buffer.from(result.datos.pdf, 'base64');
        if (file.subarray(0, 5).toString('ascii') !== '%PDF-') {
          return sendJson(res, 502, { error: 'GDExpress no devolvió un PDF válido.' });
        }
        return send(res, 200, 'application/pdf', file, {
          'Content-Disposition': `attachment; filename="DTE_${identificador.replaceAll('/', '_')}.pdf"`,
        });
      }

      return sendJson(res, 404, { error: 'Documento no encontrado. Busca primero el período correspondiente.' });
    } catch (error) {
      if (!res.headersSent) sendJson(res, 502, { error: error.message });
    }
  });

  server.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? `El puerto ${port} ya está en uso.` : 'No se pudo iniciar el servidor local.');
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`Buscador GDExpress listo en ${url}`);
    console.log('Mantén esta ventana abierta mientras usas el buscador.');
    if (process.argv.includes('--abrir')) {
      const browser = spawn('explorer.exe', [url], { detached: true, windowsHide: true, stdio: 'ignore' });
      browser.on('error', () => console.log(`Abre esta dirección en el navegador: ${url}`));
      browser.unref();
    }
  });
}

const input = readline.createInterface({ input: process.stdin, terminal: false });
input.once('line', line => {
  input.close();
  process.stdin.pause();
  const clave = line.trim();
  if (!clave) {
    console.error('Se requiere la AuthKey de GDExpress.');
    process.exitCode = 1;
    return;
  }
  start(clave).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
});
