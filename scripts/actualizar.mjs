import fs from 'node:fs';

const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) {
  console.error('Falta la variable de entorno GEMINI_API_KEY.');
  process.exit(1);
}

const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; RadarMacro/1.0)' };
const empresas = JSON.parse(fs.readFileSync('empresas.json', 'utf8'));
const ahora = new Date();
const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(ahora);
const horaArg = Number(
  new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Argentina/Buenos_Aires',
    hour: 'numeric',
    hour12: false
  }).format(ahora)
);

let datosPrevios = {};
if (fs.existsSync('datos.json')) {
  try {
    datosPrevios = JSON.parse(fs.readFileSync('datos.json', 'utf8'));
  } catch {
    datosPrevios = {};
  }
}

async function fetchJsonSeguro(url) {
  try {
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function obtenerDolares() {
  const lista = await fetchJsonSeguro('https://dolarapi.com/v1/dolares');
  if (!Array.isArray(lista)) return datosPrevios.dolares || null;
  const buscar = casa => {
    const item = lista.find(d => d.casa === casa);
    return item ? { compra: item.compra, venta: item.venta } : null;
  };
  return {
    oficial: buscar('oficial'),
    blue: buscar('blue'),
    mep: buscar('bolsa'),
    cripto: buscar('cripto')
  };
}

async function obtenerMacroArgentina() {
  const [riesgo, inflacion, inflacionIa] = await Promise.all([
    fetchJsonSeguro('https://api.argentinadatos.com/v1/finanzas/indices/riesgo-pais/ultimo'),
    fetchJsonSeguro('https://api.argentinadatos.com/v1/finanzas/indices/inflacion'),
    fetchJsonSeguro('https://api.argentinadatos.com/v1/finanzas/indices/inflacionInteranual')
  ]);
  return {
    riesgo_pais: riesgo || null,
    inflacion_mensual_reciente: Array.isArray(inflacion) ? inflacion.slice(-3) : null,
    inflacion_interanual_reciente: Array.isArray(inflacionIa) ? inflacionIa.slice(-2) : null
  };
}

async function obtenerYahoo(simbolo) {
  const data = await fetchJsonSeguro(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(simbolo)}?range=1y&interval=1d`
  );
  const meta = data?.chart?.result?.[0]?.meta;
  if (!meta) return null;
  return {
    simbolo,
    precio: meta.regularMarketPrice ?? null,
    min_52s: meta.fiftyTwoWeekLow ?? null,
    max_52s: meta.fiftyTwoWeekHigh ?? null,
    moneda: meta.currency ?? 'USD'
  };
}

async function obtenerNoticiasRSS(consulta, limite = 5) {
  try {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(consulta)}&hl=es-419&gl=AR&ceid=AR:es-419`;
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) return [];
    const xml = await res.text();
    const items = [];
    const regex = /<item>([\s\S]*?)<\/item>/g;
    let match;
    while ((match = regex.exec(xml)) !== null && items.length < limite) {
      const bloque = match[1];
      const titulo = (bloque.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>/)?.[1] ||
        bloque.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '').trim();
      const fecha = (bloque.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '').trim();
      if (titulo) items.push({ titulo, fecha });
    }
    return items;
  } catch {
    return [];
  }
}

const esManual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
const nombresPrevios = (datosPrevios.activos || []).map(a => a.nombre).sort().join('|');
const nombresActuales = empresas.map(e => e.nombre).sort().join('|');
const listaModificada = nombresPrevios !== nombresActuales;
const actualizarNoticias = esManual || listaModificada || horaArg === 8 || horaArg === 15;

console.log(`Hora Argentina: ${horaArg} hs | Modo: ${actualizarNoticias ? 'COMPLETO (Macro + Activos)' : 'SOLO MACRO + PRECIOS'}`);

async function actualizar() {
  console.log('Descargando datos desde APIs públicas y RSS...');
  const [dolares, macroAr, vix, dxy, us10y, usdBrl, soja, brent, newsAr, newsBcra, newsFed, newsCal] = await Promise.all([
    obtenerDolares(),
    obtenerMacroArgentina(),
    obtenerYahoo('^VIX'),
    obtenerYahoo('DX-Y.NYB'),
    obtenerYahoo('^TNX'),
    obtenerYahoo('BRL=X'),
    obtenerYahoo('ZS=F'),
    obtenerYahoo('BZ=F'),
    obtenerNoticiasRSS('economia argentina inflacion reservas FMI', 8),
    obtenerNoticiasRSS('BCRA compras reservas base monetaria licitacion tesoro', 6),
    obtenerNoticiasRSS('Reserva Federal FED tasa interes EEUU inflacion', 5),
    obtenerNoticiasRSS('calendario economico INDEC FED FMI BCE licitacion vencimientos deuda', 6)
  ]);

  const preciosActualesMapa = {};
  await Promise.all(
    empresas.map(async e => {
      if (e.tipo === 'empresa') {
        const primerTicker = e.ticker.split('/')[0].trim();
        preciosActualesMapa[e.nombre] = await obtenerYahoo(primerTicker);
      }
    })
  );

  const contextoDatos = {
    fecha_hoy: hoy,
    dolares_ars: dolares,
    macro_argentina_api: macroAr,
    mercados_globales_yahoo: { vix, dxy, us10y, usdBrl, soja, brent },
    titulares_recientes: { argentina: newsAr, bcra_finanzas: newsBcra, global_fed: newsFed, calendario: newsCal },
    variables_previas_como_respaldo: datosPrevios.variables || [],
    calendario_macro_previo: (datosPrevios.calendario_macro || []).filter(c => c.fecha >= hoy)
  };

  let datosActivosExtra = null;
  if (actualizarNoticias) {
    datosActivosExtra = await Promise.all(
      empresas.map(async e => {
        const primerTicker = e.ticker.split('/')[0].trim();
        const consulta = e.tipo === 'cripto'
          ? `${e.nombre} ${primerTicker} cripto mercado`
          : `${e.nombre} ${primerTicker} balance patrimonio neto deuda valor libros`;
        const titulares = await obtenerNoticiasRSS(consulta, 6);
        const previo = (datosPrevios.activos || []).find(a => a.nombre === e.nombre);
        return {
          ...e,
          precio_yahoo: preciosActualesMapa[e.nombre] || null,
          fundamentales_previos: previo?.fundamentales || null,
          titulares
        };
      })
    );
  }

  const seccionActivosPrompt = actualizarNoticias
    ? `
Además, actualizá el seguimiento de estos activos usando EXCLUSIVAMENTE los precios, datos previos y titulares entregados:
${JSON.stringify(datosActivosExtra, null, 2)}

Para cada activo incluí:
- "momento_precio": usá los valores de precio_yahoo si existen; si es null, poné null.
- "fundamentales": solo para empresas (para estado/cripto poné null). Incluí:
  - "valor_libros": Valor Libros por Acción ((Activo - Pasivo) / acciones en circulación) en la misma moneda que precio_actual. Si no surge de los titulares, conservá el valor de fundamentales_previos o poné null (NO inventes).
  - "ratio_endeudamiento": Ratio de endeudamiento (Pasivo / (Activo - Pasivo), ej. 1.25 para 125%). Si no surge de los titulares, conservá el previo o poné null (NO inventes).
  - "interpretacion": Texto claro y objetivo de MÁXIMO 3 líneas (hasta 260 caracteres) explicando cómo leer estos dos indicadores según el sector y negocio de esta empresa, y si hoy la favorecen o perjudican.
- "noticias": 2 a 3 noticias reales tomadas de los titulares entregados.
- "agenda_proxima": 1 a 3 eventos futuros mencionados en los titulares (o de la agenda previa si siguen vigentes) con fecha YYYY-MM-DD e importancia "Alta" o "Media".
- "agenda_historial": 1 a 2 eventos pasados recientes con un "resumen" de 5 a 12 líneas. Conservá el historial previo si sigue siendo relevante: ${JSON.stringify(datosPrevios.activos?.map(a => ({ nombre: a.nombre, historial: a.agenda_historial })) || [])}
`
    : `
IMPORTANTE: En esta corrida NO incluyas el campo "activos" en el JSON.
`;

  const estructuraActivos = actualizarNoticias
    ? `,
  "activos": [
    {
      "nombre": "YPF",
      "ticker": "YPF",
      "tipo": "empresa",
      "perfil": "energia",
      "momento_precio": {
        "precio_actual": 38.5,
        "min_52s": 16.2,
        "max_52s": 42.0,
        "moneda": "USD"
      },
      "fundamentales": {
        "valor_libros": 28.4,
        "ratio_endeudamiento": 1.35,
        "interpretacion": "En el sector energético es habitual un endeudamiento moderado por las fuertes inversiones en infraestructura. Cotizar cerca de su valor libros ofrece respaldo frente a la volatilidad del precio del crudo."
      },
      "situacion_propia": {
        "estado": "verde",
        "motivo": "Explicación clara de por qué se asigna este estado."
      },
      "noticias": [
        {
          "fecha": "YYYY-MM-DD",
          "titular": "Título claro de la noticia",
          "tipo": "Inversiones | Balance | Regulatorio | Deuda",
          "resumen": "2 o 3 líneas explicando el hecho y su relevancia.",
          "impacto": "Positivo | Neutral | Negativo"
        }
      ],
      "agenda_proxima": [
        {
          "fecha": "YYYY-MM-DD",
          "titulo": "Nombre del evento",
          "importancia": "Alta",
          "motivo": "Por qué conviene seguir esta fecha."
        }
      ],
      "agenda_historial": [
        {
          "fecha": "YYYY-MM-DD",
          "titulo": "Nombre del evento pasado",
          "resumen": "Resumen detallado de entre 5 y 12 líneas."
        }
      ]
    }
  ]`
    : '';

  const prompt = `
Hoy es ${hoy}. Actuá como un analista económico y financiero con tono profesional, claro y accesible (español neutro/argentino, sin jerga excesiva ni lenguaje informal).

REGLA CRÍTICA DE VERACIDAD: No tenés acceso a internet. Basate ÚNICAMENTE en los datos y titulares reales que te paso abajo. Si no hay dato nuevo para alguna variable o fundamental, conservá el valor previo o poné "Sin dato nuevo en el corte" (o null en números) en lugar de inventar.

DATOS REALES RECOLECTADOS:
${JSON.stringify(contextoDatos, null, 2)}
${seccionActivosPrompt}

Reglas estrictas para el JSON:
1. Devolvé ÚNICAMENTE un objeto JSON válido, sin texto adicional. Respetá EXACTAMENTE los nombres de las claves en español.
2. El campo "estado" solo puede ser: "verde", "amarillo" o "rojo".
3. En "variables" incluí EXACTAMENTE estos 28 IDs (19 de Argentina, 9 globales):
   AR: compras_bcra, reservas_netas, meta_fmi, vencimientos_usd, resultado_fiscal, base_monetaria, tasa_real, rollover_pesos, tcrm, brecha, balanza_comercial, balanza_energetica, ipc_nucleo, rem, actividad_emae, agro, pbi, salarios_reales, riesgo_pais.
   GLOBAL: tasa_fed, cpi_eeuu, empleo_eeuu, us10y, dxy, commodities, usd_brl, pmi_china, vix.
4. En "contexto_alertas", incluí un resumen de coyuntura (3 a 5 líneas, máximo 380 caracteres) solo para alertas activas o en vigilancia (al menos 2 variables relacionadas). Si está inactiva, omitila.
   IDs válidos: presion_cambiaria, estres_deuda, enfriamiento, rebote_inflacion, viento_frente, atraso_cambiario, fragilidad_reservas, tension_pesos, deterioro_consumo, frente_agro, fed_restrictiva, fuga_calidad, viento_cola, carry_favorable, impulso_exportador.
5. En "analisis_diario":
   - "puntaje": entero del 1 al 100.
   - "etiqueta": título breve de 2 a 4 palabras.
   - "resumen_corto": síntesis de MÁXIMO 2 líneas (hasta 180 caracteres) con el hecho central que explica el puntaje de hoy, pensada para mostrarse al hacer clic en el gráfico histórico.
   - "resumen": análisis de 10 a 20 renglones (140 a 220 palabras, 2 o 3 párrafos separados por \\n\\n).
6. En "calendario_macro", incluí entre 3 y 8 eventos económicos futuros concretos (fecha >= ${hoy}, formato YYYY-MM-DD) vinculados a Argentina (INDEC, BCRA, Tesoro), EE. UU. (FED, IPC, empleo), FMI, Banco Mundial, UE/BCE u otros Estados relevantes que surjan de los titulares o de calendario_macro_previo. No inventes fechas.

Estructura exacta esperada:
{
  "ultima_actualizacion": "${hoy}",
  "resumen_general": "Resumen ejecutivo de 2 o 3 oraciones.",
  "analisis_diario": {
    "puntaje": 58,
    "etiqueta": "Estabilidad en consolidación",
    "resumen_corto": "Síntesis breve de 1 o 2 líneas sobre lo ocurrido hoy.",
    "resumen": "..."
  },
  "contexto_alertas": { "presion_cambiaria": "..." },
  "calendario_macro": [
    { "fecha": "YYYY-MM-DD", "titulo": "Dato de inflación (IPC)", "entidad": "Argentina", "importancia": "Alta", "motivo": "Define expectativas de tasas y bonos CER." }
  ],
  "variables": [
    { "id": "compras_bcra", "nombre": "Compra de reservas (BCRA)", "region": "AR", "bloque": "Externo y Cambiario", "valor": "...", "estado": "verde", "fuente": "...", "detalle": "..." }
  ]${estructuraActivos}
}
`;

const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${API_KEY}`;
  let response;
  for (let intento = 1; intento <= 3; intento++) {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
      })
    });
    if (response.ok) break;
    if ((response.status === 503 || response.status === 429) && intento < 3) {
      console.warn(`API ocupada (${response.status}). Reintentando en 15s (intento ${intento}/3)...`);
      await new Promise(r => setTimeout(r, 15000));
      continue;
    }
    const errText = await response.text();
    throw new Error(`Error de API (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const rawText = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('\n') || '';
  const match = rawText.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('La respuesta no contiene un JSON válido.');

  let parsed;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    const limpio = match[0].replace(/"(?:\\.|[^"\\])*"/g, str =>
      str
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\t/g, '\\t')
        .replace(/[\u0000-\u001F]/g, '')
    );
    parsed = JSON.parse(limpio);
  }

  parsed.ultima_actualizacion_iso = ahora.toISOString();
  parsed.dolares = dolares;

  // Historial diario del termómetro (con resumen_corto para retrospectiva)
  const historialPrevio = Array.isArray(datosPrevios.historial_termometro) ? datosPrevios.historial_termometro : [];
  const puntajeHoy = Number(parsed.analisis_diario?.puntaje);
  if (!Number.isNaN(puntajeHoy) && puntajeHoy >= 1 && puntajeHoy <= 100) {
    const sinHoy = historialPrevio.filter(h => h.fecha !== hoy);
    sinHoy.push({
      fecha: hoy,
      puntaje: Math.round(puntajeHoy),
      resumen_corto: parsed.analisis_diario?.resumen_corto || ''
    });
    sinHoy.sort((a, b) => a.fecha.localeCompare(b.fecha));
    parsed.historial_termometro = sinHoy.slice(-60);
  } else {
    parsed.historial_termometro = historialPrevio;
  }

  // Conservar calendario macro vigente si Gemini devolvió vacío
  if (!Array.isArray(parsed.calendario_macro) || parsed.calendario_macro.length === 0) {
    parsed.calendario_macro = (datosPrevios.calendario_macro || []).filter(c => c.fecha >= hoy);
  } else {
    parsed.calendario_macro = parsed.calendario_macro
      .filter(c => c && c.fecha && c.fecha >= hoy)
      .sort((a, b) => a.fecha.localeCompare(b.fecha));
  }

  if (actualizarNoticias) {
    parsed.ultima_actualizacion_noticias_iso = ahora.toISOString();
    parsed.activos = (parsed.activos || []).map(a => {
      const orig = empresas.find(e => e.nombre === a.nombre);
      if (orig?.categoria) a.categoria = orig.categoria;
      const py = preciosActualesMapa[a.nombre];
      if (py && py.precio != null) {
        a.momento_precio = {
          ...(a.momento_precio || {}),
          precio_actual: py.precio,
          min_52s: py.min_52s ?? a.momento_precio?.min_52s ?? null,
          max_52s: py.max_52s ?? a.momento_precio?.max_52s ?? null,
          moneda: py.moneda || a.momento_precio?.moneda || 'USD'
        };
      }
      return a;
    });
  } else {
    parsed.activos = (datosPrevios.activos || []).map(a => {
      const py = preciosActualesMapa[a.nombre];
      if (py && py.precio != null) {
        return {
          ...a,
          momento_precio: {
            ...(a.momento_precio || {}),
            precio_actual: py.precio,
            min_52s: py.min_52s ?? a.momento_precio?.min_52s ?? null,
            max_52s: py.max_52s ?? a.momento_precio?.max_52s ?? null,
            moneda: py.moneda || a.momento_precio?.moneda || 'USD'
          }
        };
      }
      return a;
    });
    parsed.ultima_actualizacion_noticias_iso = datosPrevios.ultima_actualizacion_noticias_iso || null;
  }

  fs.writeFileSync('datos.json', JSON.stringify(parsed, null, 2), 'utf8');
  console.log('datos.json actualizado correctamente.');
}

actualizar().catch(err => {
  console.error(err);
  process.exit(1);
});
