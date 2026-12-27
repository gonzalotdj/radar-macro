import fs from 'node:fs';

const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) {
  console.error('Falta la variable de entorno GEMINI_API_KEY.');
  process.exit(1);
}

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

async function obtenerDolares() {
  try {
    const res = await fetch('https://dolarapi.com/v1/dolares');
    if (!res.ok) throw new Error('Error consultando DolarAPI');
    const lista = await res.json();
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
  } catch (err) {
    console.warn('No se pudieron obtener los dólares desde DolarAPI:', err.message);
    return datosPrevios.dolares || null;
  }
}

const esManual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
const nombresPrevios = (datosPrevios.activos || []).map(a => a.nombre).sort().join('|');
const nombresActuales = empresas.map(e => e.nombre).sort().join('|');
const listaModificada = nombresPrevios !== nombresActuales;
const actualizarNoticias = esManual || listaModificada || horaArg === 8 || horaArg === 15;

console.log(`Hora Argentina: ${horaArg} hs | Modo: ${actualizarNoticias ? 'COMPLETO (Macro + Activos)' : 'SOLO MACRO'}`);

const seccionActivosPrompt = actualizarNoticias
  ? `
Además, actualizá el seguimiento de estos activos:
${JSON.stringify(empresas, null, 2)}

Para cada activo incluí:
- "momento_precio": buscá su cotización actual aproximada y su rango mínimo y máximo de las últimas 52 semanas (en USD para acciones/bonos USD/ADR; en ARS para bonos en pesos si aplica). Usá solo números puros en precio_actual, min_52s y max_52s (si no encontrás un dato exacto, poné null).
- "noticias": 2 a 3 noticias muy recientes y relevantes.
- "agenda_proxima": 1 a 3 eventos futuros concretos (balances, pagos de deuda, licitaciones, dividendos, fallos) con fecha YYYY-MM-DD (o estimada) e importancia "Alta" o "Media". Reservá "Alta" solo para eventos capaces de mover fuerte el precio (balances trimestrales, vencimientos clave, licitaciones grandes, fallos judiciales).
- "agenda_historial": 1 a 2 eventos importantes que ya ocurrieron recientemente, con un "resumen" estructurado de entre 5 y 12 líneas explicando qué ocurrió, cifras clave y conclusión.
- Mantené en el historial los eventos previos si seguían siendo relevantes: ${JSON.stringify(datosPrevios.activos?.map(a => ({ nombre: a.nombre, historial: a.agenda_historial })) || [])}
`
  : `
IMPORTANTE: En esta corrida NO busques noticias, precios ni eventos de empresas. Omití el campo "activos" en el JSON.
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
        "moneda": "USD",
        "referencia": "ADR en NYSE"
      },
      "situacion_propia": {
        "estado": "verde",
        "motivo": "Explicación clara de por qué se asigna este estado según balances y noticias recientes."
      },
      "noticias": [
        {
          "fecha": "YYYY-MM-DD",
          "titular": "Título claro",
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
          "resumen": "Resumen detallado de entre 5 y 12 líneas con lo ocurrido, cifras clave y conclusión."
        }
      ]
    }
  ]`
  : '';

const prompt = `
Hoy es ${hoy}. Actuá como un analista económico y financiero con tono profesional, claro y accesible (español neutro/argentino, sin jerga excesiva ni lenguaje informal).

Buscá en la web los datos más recientes y reales para construir un JSON exacto con el estado actual de la economía de Argentina y el contexto global.
${seccionActivosPrompt}

Reglas estrictas para el JSON:
1. Devolvé ÚNICAMENTE un bloque JSON válido, sin texto adicional antes ni después.
2. El campo "estado" solo puede ser: "verde" (favorable/estable), "amarillo" (precaución/mixto) o "rojo" (alerta/tensión).
3. En "variables" debés incluir EXACTAMENTE estos 28 IDs (19 de Argentina, 9 globales):
   AR: compras_bcra, reservas_netas, meta_fmi, vencimientos_usd, resultado_fiscal, base_monetaria, tasa_real, rollover_pesos, tcrm, brecha, balanza_comercial, balanza_energetica, ipc_nucleo, rem, actividad_emae, agro, pbi, salarios_reales, riesgo_pais.
   GLOBAL: tasa_fed, cpi_eeuu, empleo_eeuu, us10y, dxy, commodities, usd_brl, pmi_china, vix.
4. En "contexto_alertas", incluí un resumen de coyuntura (como una breve noticia de entre 3 y 5 líneas, máximo 380 caracteres) explicando qué está ocurriendo realmente hoy para los escenarios que estén activos o en vigilancia según los datos que encontraste (al menos 2 variables relacionadas en alerta/precaución, o en verde para las positivas). Usá tono periodístico-financiero claro y mencioná hechos o cifras recientes. Si una alerta está inactiva, omitila o dejala en null.
   IDs válidos: presion_cambiaria, estres_deuda, enfriamiento, rebote_inflacion, viento_frente, atraso_cambiario, fragilidad_reservas, tension_pesos, deterioro_consumo, frente_agro, fed_restrictiva, fuga_calidad, viento_cola, carry_favorable, impulso_exportador.
5. En "analisis_diario":
   - "puntaje": número entero del 1 al 100 que refleje el estado general de la economía argentina hoy (1-30 crisis o tensión severa, 31-50 fragilidad moderada/alta, 51-70 transición o estabilidad en consolidación, 71-85 buen desempeño con desafíos puntuales, 86-100 solidez plena).
   - "etiqueta": título breve de 2 a 4 palabras acorde al puntaje (ej. "Estabilidad en consolidación", "Tensión moderada").
   - "resumen": análisis diario de entre 10 y 20 renglones (aproximadamente 140 a 220 palabras, dividido en 2 o 3 párrafos separados por \\n\\n) explicando con claridad por qué se asignó esa calificación, qué factores empujan el puntaje hacia arriba y cuáles lo frenan hoy.

Estructura exacta esperada:
{
  "ultima_actualizacion": "${hoy}",
  "resumen_general": "Resumen ejecutivo de 2 o 3 oraciones sobre el escenario actual.",
  "analisis_diario": {
    "puntaje": 58,
    "etiqueta": "Estabilidad en consolidación",
    "resumen": "Primer párrafo...\\n\\nSegundo párrafo...\\n\\nTercer párrafo..."
  },
  "contexto_alertas": {
    "presion_cambiaria": "Resumen de 3 a 5 líneas con los hechos actuales que explican esta alerta."
  },
  "variables": [
    {
      "id": "compras_bcra",
      "nombre": "Compra de reservas (BCRA)",
      "region": "AR",
      "bloque": "Externo y Cambiario",
      "valor": "Dato numérico concreto y fecha/período",
      "estado": "verde",
      "fuente": "BCRA",
      "detalle": "Explicación breve en una oración de qué implica el dato actual."
    }
  ]${estructuraActivos}
}
`;

async function actualizar() {
  const dolares = await obtenerDolares();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${API_KEY}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      //tools: [{ google_search: {} }],
      generationConfig: { temperature: 0.2 }
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Error de API (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const rawText = data.candidates?.[0]?.content?.parts
    ?.map(p => p.text || '')
    .join('\n') || '';

  const match = rawText.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error('La respuesta no contiene un JSON válido.');
  }

  const parsed = JSON.parse(match[0]);
  parsed.ultima_actualizacion_iso = ahora.toISOString();
  parsed.dolares = dolares;

  // Actualizar historial diario del termómetro (1 punto por fecha, últimos 60 días)
  const historialPrevio = Array.isArray(datosPrevios.historial_termometro)
    ? datosPrevios.historial_termometro
    : [];
  const puntajeHoy = Number(parsed.analisis_diario?.puntaje);
  if (!Number.isNaN(puntajeHoy) && puntajeHoy >= 1 && puntajeHoy <= 100) {
    const sinHoy = historialPrevio.filter(h => h.fecha !== hoy);
    sinHoy.push({ fecha: hoy, puntaje: Math.round(puntajeHoy) });
    sinHoy.sort((a, b) => a.fecha.localeCompare(b.fecha));
    parsed.historial_termometro = sinHoy.slice(-60);
  } else {
    parsed.historial_termometro = historialPrevio;
  }

  if (actualizarNoticias) {
    parsed.ultima_actualizacion_noticias_iso = ahora.toISOString();
  } else {
    parsed.activos = datosPrevios.activos || [];
    parsed.ultima_actualizacion_noticias_iso = datosPrevios.ultima_actualizacion_noticias_iso || null;
  }

  fs.writeFileSync('datos.json', JSON.stringify(parsed, null, 2), 'utf8');
  console.log('datos.json actualizado correctamente.');
}

actualizar().catch(err => {
  console.error(err);
  process.exit(1);
});
