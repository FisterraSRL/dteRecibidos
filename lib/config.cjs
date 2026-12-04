function parseConfig(config) {
  let baseUrl;
  try { baseUrl = new URL(config.baseUrl); }
  catch { throw new Error('Indica una URL válida de GDExpress.'); }
  if (!['https:', 'http:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password ||
      baseUrl.search || baseUrl.hash || baseUrl.hostname.endsWith('.invalid')) {
    throw new Error('La URL base de GDExpress debe estar libre de parámetros y credenciales.');
  }

  const companies = new Map();
  if (Array.isArray(config.companies)) {
    for (const company of config.companies) {
      const rut = typeof company?.rut === 'string' ? company.rut.trim().toUpperCase() : '';
      const name = typeof company?.name === 'string' ? company.name.trim() : '';
      if (!/^\d{1,8}-[0-9K]$/.test(rut) || !name || companies.has(rut)) {
        throw new Error('Configura nombres y RUT únicos, con guion y sin puntos.');
      }
      companies.set(rut, name);
    }
  }
  if (!companies.size) throw new Error('Configura al menos una empresa.');
  return { baseUrl: baseUrl.href.replace(/\/+$/, ''), companies };
}

function renderPortal(template, companies) {
  const options = Array.from(companies, ([rut, name]) => {
    const [number, digit] = rut.split('-');
    const label = name.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);
    return `<option value="${rut}">${label} · ${Number(number).toLocaleString('es-CL')}-${digit}</option>`;
  });
  return template.replace('<!-- RUT disponibles -->', () => options.join('\n'));
}

module.exports = { parseConfig, renderPortal };
