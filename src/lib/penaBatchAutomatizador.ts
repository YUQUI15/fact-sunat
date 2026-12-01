import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { ComprobanteItem, ComprobanteRecord } from '../types/sunat';
import type { ConfigSeePena } from '../types/penaShow';
import { formatFixed, roundSunat } from './sunatMath';
import { getHoyPeruISO } from './sunatValidators';
import { triggerDownload } from './exporters';

export type TipoComensalLote = 'PASAJERO' | 'GUIA';

export interface RegistroCenaLote {
  id: string;
  indice: number;
  recibo: string;
  fechaRaw: string;
  fechaISO: string; // YYYY-MM-DD (o vacía si tiene error ej. 1900)
  fechaDisplay: string; // DD/MM/YYYY
  alertaFecha?: string; // ej. "Fecha 24/01/1900 inválida en Excel (verificar año real)"
  tipo: TipoComensalLote;
  prefijoGuia: 'G/C' | 'CONDUCTOR';
  cantidad: number;
  nombresPasajeros: string;
  descripcionSunat: string; // Lista para SUNAT: "4 CENAS G/C VICTOR RIVERO...(SERVICIO 3 DE ENERO DEL 2026)"
  tarifaUnitariaConIgv: number; // ej. 25.00 Pasajero, 15.00 Guía
  valorUnitarioSunat: string; // ej. "22.6244" o "13.5747" (sin IGV exacto)
  subtotalBase: number;
  igvMonto: number;
  total: number;
  emitido: boolean;
  serieNumeroEmitido?: string;
}

export interface BatchCenasConfig {
  rucEmisor: string;
  razonSocialEmisor: string;
  nombreComercialEmisor: string;
  direccionEmisor: string;
  rucCliente: string;
  razonSocialCliente: string;
  direccionCliente: string;
  serieFactura: string;
  correlativoInicial: number;
  tasaIgv: number; // 10.5 o 18
  decimalesValorUnitario: number; // 3, 4 o 6 (ej. 4 -> 13.5747 / 22.6244)
  tarifaPasajero: number; // ej. 25.00
  tarifaGuia: number; // ej. 15.00
  tarifaGuiaAnterior?: number; // ej. 12.00 (opcional para mostrar cuadro comparativo de ajuste)
  estiloPrefijoGuia: 'G/C' | 'CONDUCTOR';
  regenerarDescripcionAuto: boolean;
}

export const DEFAULT_BATCH_CENAS_CONFIG: BatchCenasConfig = {
  rucEmisor: '10459037336',
  razonSocialEmisor: 'ROCA SANCA ESTHER ROSARIO',
  nombreComercialEmisor: 'QUENAS PEÑA SHOW RESTAURANT',
  direccionEmisor: 'CAL. FRANCISCO BOLOGNESI 1026 - CHIVAY - CAYLLOMA - AREQUIPA',
  rucCliente: '20272990086',
  razonSocialCliente: 'COLONIAL TOURS SRL',
  direccionCliente: 'AREQUIPA / CUSCO',
  serieFactura: 'E001',
  correlativoInicial: 1510,
  tasaIgv: 10.5,
  decimalesValorUnitario: 4,
  tarifaPasajero: 25,
  tarifaGuia: 15,
  tarifaGuiaAnterior: 12,
  estiloPrefijoGuia: 'G/C',
  regenerarDescripcionAuto: true,
};

const MESES_MAYUS = [
  'ENERO',
  'FEBRERO',
  'MARZO',
  'ABRIL',
  'MAYO',
  'JUNIO',
  'JULIO',
  'AGOSTO',
  'SEPTIEMBRE',
  'OCTUBRE',
  'NOVIEMBRE',
  'DICIEMBRE',
];

/**
 * Convierte fechas de Excel (números seriales como 45610, strings DD/MM/YYYY o YYYY-MM-DD)
 * y detecta automáticamente errores típicos como el año 1900.
 */
export function parseFechaCenaRobusta(rawInput: unknown): {
  fechaISO: string;
  fechaDisplay: string;
  diaNum: number;
  mesNombre: string;
  anioNum: number;
  alertaFecha?: string;
} {
  const rawStr = String(rawInput ?? '').trim().replace(/\*+$/, '');

  // Caso número serial de Excel (ej. 45294 -> 03/01/2024, pero serial 25 -> 25/01/1900!)
  if (/^\d{1,5}(?:\.\d+)?$/.test(rawStr)) {
    const serial = Math.floor(Number(rawStr));
    const utcDays = serial - 25569;
    const date = new Date(utcDays * 86_400_000);
    const y = date.getUTCFullYear();
    const m = date.getUTCMonth() + 1;
    const d = date.getUTCDate();
    const disp = `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
    const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return {
      fechaISO: iso,
      fechaDisplay: disp,
      diaNum: d,
      mesNombre: MESES_MAYUS[m - 1] || 'ENERO',
      anioNum: y,
      alertaFecha:
        y < 2020 || y > 2035
          ? `Fecha sospechosa (${disp}) detectada en el Excel. Confirma el año correcto antes de emitir.`
          : undefined,
    };
  }

  // DD/MM/YYYY o DD-MM-YYYY
  const dmy = rawStr.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmy) {
    const d = parseInt(dmy[1], 10);
    const m = parseInt(dmy[2], 10);
    let y = parseInt(dmy[3], 10);
    if (dmy[3].length === 2) y += 2000;
    const disp = `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
    const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const alerta =
      y < 2020 || y > 2035 || m < 1 || m > 12 || d < 1 || d > 31
        ? `Fecha con posible error de tipeo (${rawStr}). Verifica día/mes/año antes de emitir en SUNAT.`
        : undefined;
    return {
      fechaISO: iso,
      fechaDisplay: disp,
      diaNum: d,
      mesNombre: MESES_MAYUS[Math.max(0, Math.min(11, m - 1))] || 'ENERO',
      anioNum: y,
      alertaFecha: alerta,
    };
  }

  // YYYY-MM-DD
  const ymd = rawStr.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (ymd) {
    const y = parseInt(ymd[1], 10);
    const m = parseInt(ymd[2], 10);
    const d = parseInt(ymd[3], 10);
    return {
      fechaISO: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      fechaDisplay: `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`,
      diaNum: d,
      mesNombre: MESES_MAYUS[Math.max(0, Math.min(11, m - 1))] || 'ENERO',
      anioNum: y,
      alertaFecha: y < 2020 ? `Año inusual (${y}). Verifica la fecha real.` : undefined,
    };
  }

  const hoy = getHoyPeruISO();
  const [hy, hm, hd] = hoy.split('-').map(Number);
  return {
    fechaISO: hoy,
    fechaDisplay: rawStr || `${String(hd).padStart(2, '0')}/${String(hm).padStart(2, '0')}/${hy}`,
    diaNum: hd,
    mesNombre: MESES_MAYUS[(hm || 1) - 1],
    anioNum: hy,
    alertaFecha: rawStr ? `Formato de fecha no reconocido ("${rawStr}").` : undefined,
  };
}

/**
 * Construye la descripción exacta para SUNAT siguiendo el formato oficial de la Peña:
 * - Pasajero (1):   "1 CENA SOPHIA IZGENFELD(SERVICIO 6 DE ENERO DEL 2026)"
 * - Pasajeros (>1): "2 CENAS ANGELA ZIMMER, DENNIFER HILTER(SERVICIO 3 DE ENERO DEL 2026)"
 * - Guía (G/C):     "4 CENAS G/C VICTOR RIVERO, HENRRY VALENCIA(SERVICIO 3 DE ENERO DEL 2026)"
 * - Conductor:      "1 CENA CONDUCTOR FRANCISCO CASANI(SERVICIO 24 DE OCTUBRE DEL 2026)"
 */
export function buildDescripcionCenaSunat(params: {
  cantidad: number;
  tipo: TipoComensalLote;
  prefijoGuia: 'G/C' | 'CONDUCTOR';
  nombresRaw: string;
  fechaStr: string;
}): string {
  const cant = Math.max(1, Math.round(params.cantidad || 1));
  const f = parseFechaCenaRobusta(params.fechaStr);
  const palabraCena = cant === 1 ? 'CENA' : 'CENAS';

  // Limpiar si el texto de entrada ya traía "2 CENAS G/C ..." o "(SERVICIO ...)" para no duplicarlo
  let nombres = (params.nombresRaw || '')
    .toUpperCase()
    .replace(/\(\s*SERVICIO[^)]*\)\s*$/i, '')
    .replace(/^\d+\s+CENAS?\s+(?:G\/C\s+|CONDUCTOR\s+|GU[IÍ]A\s+)?/i, '')
    .replace(/^(?:G\/C\s+|CONDUCTOR\s+)/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!nombres) {
    nombres = params.tipo === 'GUIA' ? 'PERSONAL GUIA / CONDUCTOR' : `${cant} PAX`;
  }

  const prefijo = params.tipo === 'GUIA' ? `${params.prefijoGuia} ` : '';
  return `${cant} ${palabraCena} ${prefijo}${nombres}(SERVICIO ${f.diaNum} DE ${f.mesNombre} DEL ${f.anioNum})`;
}

/**
 * Recalcula todos los importes y el Valor Unitario sin IGV de una fila según la configuración activa.
 */
export function recalcularFilaCena(
  partial: Omit<
    RegistroCenaLote,
    'tarifaUnitariaConIgv' | 'valorUnitarioSunat' | 'subtotalBase' | 'igvMonto' | 'total'
  >,
  cfg: BatchCenasConfig
): RegistroCenaLote {
  const cant = Math.max(1, partial.cantidad || 1);
  const tarifa = partial.tipo === 'GUIA' ? cfg.tarifaGuia : cfg.tarifaPasajero;
  const total = roundSunat(cant * tarifa, 2);
  const tasaDec = Math.max(0, cfg.tasaIgv) / 100;
  const vuExact = tasaDec > 0 ? tarifa / (1 + tasaDec) : tarifa;
  const dec = Math.max(3, cfg.decimalesValorUnitario || 4);

  // Verificar que round(round(vu, dec) * cant, 2) + round(round(vu, dec) * cant * tasa, 2) == total
  let chosenDec = dec;
  let vuRounded = roundSunat(vuExact, chosenDec);
  const simSub = roundSunat(vuRounded * cant, 2);
  const simIgv = roundSunat(vuRounded * cant * tasaDec, 2);
  if (Math.abs(roundSunat(simSub + simIgv, 2) - total) > 0.001) {
    chosenDec = 6;
    vuRounded = roundSunat(vuExact, 6);
  }

  const subtotalBase = roundSunat(total / (1 + tasaDec), 2);
  const igvMonto = roundSunat(total - subtotalBase, 2);

  const descripcionSunat = cfg.regenerarDescripcionAuto
    ? buildDescripcionCenaSunat({
        cantidad: cant,
        tipo: partial.tipo,
        prefijoGuia: partial.prefijoGuia || cfg.estiloPrefijoGuia,
        nombresRaw: partial.nombresPasajeros || partial.descripcionSunat,
        fechaStr: partial.fechaDisplay || partial.fechaRaw,
      })
    : partial.descripcionSunat;

  return {
    ...partial,
    cantidad: cant,
    descripcionSunat,
    tarifaUnitariaConIgv: tarifa,
    valorUnitarioSunat: vuRounded.toFixed(chosenDec),
    subtotalBase,
    igvMonto,
    total,
  };
}

function detectarTipoComensal(tipoCol: string, descCol: string): {
  tipo: TipoComensalLote;
  prefijo: 'G/C' | 'CONDUCTOR';
} {
  const t = `${tipoCol} ${descCol}`.toUpperCase();
  if (/\bCONDUCTOR\b/.test(t) && !/\bG\/C\b/.test(t)) {
    return { tipo: 'GUIA', prefijo: 'CONDUCTOR' };
  }
  if (/\b(?:GU[IÍ]A|G\/C|CHOFER|TC|TOUR\s*CONDUCTOR)\b/.test(t)) {
    return { tipo: 'GUIA', prefijo: 'G/C' };
  }
  return { tipo: 'PASAJERO', prefijo: 'G/C' };
}

function extraerNombresLimpios(descOrNames: string): string {
  return (descOrNames || '')
    .replace(/\(\s*SERVICIO[^)]*\)\s*$/i, '')
    .replace(/^\d+\s+CENAS?\s+(?:G\/C\s+|CONDUCTOR\s+|GU[IÍ]A\s+)?/i, '')
    .trim();
}

/**
 * Parsea texto tabulado de Excel, CSV o líneas extraídas de un PDF de "Relación de Descripciones para Facturación SUNAT".
 */
export function parsearTextoRelacionCenas(
  rawText: string,
  cfg: BatchCenasConfig
): RegistroCenaLote[] {
  const lines = rawText
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const registros: RegistroCenaLote[] = [];
  let seq = 1;

  // Regex directo para filas de PDF "Relación de Descripciones" como:
  // "1 000605 03/01/2024 Guía 4 4 CENAS G/C VICTOR RIVERO...(SERVICIO 3 DE ENERO DEL 2024) S/ 60.00"
  const pdfRowRegex =
    /^(?:(\d{1,4})\s+)?(\d{3,8})\s+(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\*?)\s+(Pasajero|Gu[ií]a|Conductor|G\/C)\s+(\d{1,4})\s+(.+?)(?:\s+S\/\.?\s*[\d,]+\.\d{2})?$/i;

  for (const line of lines) {
    if (
      /^(?:#\s*Recibo|Recibo\s+Fecha|Concepto\s+Registros|Relaci[óo]n\s+de\s+Descripciones|Listado\s+completo|TOTAL\s+GENERAL)/i.test(
        line
      )
    ) {
      continue;
    }

    // 1. Intentar formato PDF Relación
    const mPdf = line.match(pdfRowRegex);
    if (mPdf) {
      const recibo = mPdf[2].padStart(6, '0');
      const fechaRaw = mPdf[3];
      const f = parseFechaCenaRobusta(fechaRaw);
      const det = detectarTipoComensal(mPdf[4], mPdf[6]);
      const cant = Math.max(1, parseInt(mPdf[5], 10) || 1);
      const descOriginal = mPdf[6].replace(/\s+S\/\.?\s*[\d,]+\.\d{2}\s*$/i, '').trim();
      const nombres = extraerNombresLimpios(descOriginal);

      registros.push(
        recalcularFilaCena(
          {
            id: crypto.randomUUID(),
            indice: seq++,
            recibo,
            fechaRaw,
            fechaISO: f.fechaISO,
            fechaDisplay: f.fechaDisplay,
            alertaFecha: f.alertaFecha,
            tipo: det.tipo,
            prefijoGuia: det.prefijo,
            cantidad: cant,
            nombresPasajeros: nombres,
            descripcionSunat: descOriginal,
            emitido: false,
          },
          cfg
        )
      );
      continue;
    }

    // 2. Intentar formato Excel / TSV / Pipe / CSV:
    // Soporta:
    //  [#, Recibo, Fecha, Tipo, Cant, Nombres/Descripcion, Total?]
    //  [Recibo, Fecha, Tipo, Cant, Nombres/Descripcion, Total?]
    //  [Recibo, Fecha, Cant, Nombres/Descripcion]
    const sep = line.includes('\t') ? '\t' : line.includes('|') ? '|' : line.includes(';') ? ';' : null;
    if (!sep) continue;

    const cols = line.split(sep).map((c) => c.trim());
    if (cols.length < 3) continue;
    if (/recibo|fecha|descripci/i.test(cols[0]) || /recibo|fecha/i.test(cols[1])) continue;

    // Detectar si la columna 0 es un correlativo (#) y la columna 2 es la fecha
    const col1LooksDate = /\d{1,2}[\/\-]\d{1,2}|\d{4}-\d{2}|^\d{5}$/.test(cols[1] || '');
    const col2LooksDate = /\d{1,2}[\/\-]\d{1,2}|\d{4}-\d{2}|^\d{5}$/.test(cols[2] || '');
    const offset = !col1LooksDate && col2LooksDate ? 1 : 0;

    const recibo = (cols[offset] || `${seq}`).padStart(6, '0');
    const fechaRaw = cols[offset + 1] || '';
    const f = parseFechaCenaRobusta(fechaRaw);

    let tipoStr = '';
    let cant = 1;
    let descRaw = '';

    if (cols.length - offset >= 5) {
      // Recibo | Fecha | Tipo | Cant | Nombres
      const maybeCant3 = parseInt(cols[offset + 3], 10);
      if (Number.isFinite(maybeCant3) && maybeCant3 > 0) {
        tipoStr = cols[offset + 2];
        cant = maybeCant3;
        descRaw = cols[offset + 4];
      } else {
        // Recibo | Fecha | Cant | Tipo | Nombres
        cant = Math.max(1, parseInt(cols[offset + 2], 10) || 1);
        tipoStr = cols[offset + 3];
        descRaw = cols[offset + 4];
      }
    } else if (cols.length - offset === 4) {
      // Recibo | Fecha | Cant | Nombres
      cant = Math.max(1, parseInt(cols[offset + 2], 10) || 1);
      descRaw = cols[offset + 3];
    } else {
      descRaw = cols[offset + 2] || '';
    }

    const det = detectarTipoComensal(tipoStr, descRaw);
    const nombres = extraerNombresLimpios(descRaw);

    registros.push(
      recalcularFilaCena(
        {
          id: crypto.randomUUID(),
          indice: seq++,
          recibo,
          fechaRaw,
          fechaISO: f.fechaISO,
          fechaDisplay: f.fechaDisplay,
          alertaFecha: f.alertaFecha,
          tipo: det.tipo,
          prefijoGuia: det.prefijo,
          cantidad: cant,
          nombresPasajeros: nombres,
          descripcionSunat: descRaw,
          emitido: false,
        },
        cfg
      )
    );
  }

  return registros;
}

/**
 * Lee un archivo Excel (.xlsx / .xls / .csv) directamente a registros de cenas.
 */
export async function importarExcelRelacionCenas(
  file: File,
  cfg: BatchCenasConfig
): Promise<RegistroCenaLote[]> {
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
  const tsv = rows
    .filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim() !== ''))
    .map((r) => r.map((c) => String(c ?? '').replace(/\r?\n/g, ' ').trim()).join('\t'))
    .join('\n');
  return parsearTextoRelacionCenas(tsv, cfg);
}

/**
 * Convierte el lote de cenas en ComprobanteRecords según la estrategia de automatización elegida:
 * - 'UNA_POR_RECIBO': 1 Factura independiente por cada recibo (ej. 262 facturas individuales E001-1510..1771)
 * - 'AGRUPAR_POR_MES': 1 Factura consolidada por cada mes (ej. 12 facturas mensuales con los ítems del mes)
 * - 'UNA_FACTURA_DETALLADA': 1 sola Factura con los N ítems adentro (o dividida cada 100 ítems)
 * - 'UNA_FACTURA_RESUMEN_2_LINEAS': 1 sola Factura con 2 líneas ("X Cenas de Pasajeros" + "Y Cenas de Guías y Conductores")
 */
export type EstrategiaEmisionLote =
  | 'UNA_POR_RECIBO'
  | 'AGRUPAR_POR_MES'
  | 'UNA_FACTURA_DETALLADA'
  | 'UNA_FACTURA_RESUMEN_2_LINEAS';

export function convertirLoteCenasAComprobantes(
  registros: RegistroCenaLote[],
  cfg: BatchCenasConfig,
  estrategia: EstrategiaEmisionLote
): ComprobanteRecord[] {
  if (!registros.length) return [];
  const hoy = getHoyPeruISO();
  const now = new Date().toISOString();
  let nextNum = cfg.correlativoInicial;

  const buildBaseRecord = (
    notaRef: string,
    fechaConsumo: string,
    items: ComprobanteItem[],
    obs: string
  ): ComprobanteRecord => {
    const numStr = String(nextNum++).padStart(6, '0');
    return {
      id: crypto.randomUUID(),
      notaInterna: notaRef,
      tipoComprobante: '01',
      fechaConsumo: fechaConsumo || hoy,
      fechaEmisionSunat: hoy,
      serieSunat: cfg.serieFactura || 'E001',
      numeroSunat: numStr,
      tipoDocCliente: '6',
      numeroDocCliente: cfg.rucCliente,
      razonSocialCliente: cfg.razonSocialCliente,
      direccionCliente: cfg.direccionCliente,
      emailCliente: '',
      moneda: 'PEN',
      tipoCambio: 3.75,
      modoCalculo: 'INCLUYE_IGV',
      tasaIgv: cfg.tasaIgv,
      recargoConsumoPct: 0,
      descuentoGlobal: 0,
      formaPago: 'CONTADO',
      incluirRefFechaEnDesc: false,
      observaciones: obs,
      items,
      estado: 'PENDIENTE',
      creadoEn: now,
      actualizadoEn: now,
    };
  };

  if (estrategia === 'UNA_POR_RECIBO') {
    return registros.map((r) =>
      buildBaseRecord(
        `REC-${r.recibo}`,
        r.fechaISO,
        [
          {
            id: crypto.randomUUID(),
            codigo: r.tipo === 'GUIA' ? 'CENA-GC' : 'CENA-PAX',
            unidad: 'NIU',
            descripcion: r.descripcionSunat,
            cantidad: r.cantidad,
            montoIngresado: r.tarifaUnitariaConIgv,
            esTotalLinea: false,
            afectacion: cfg.tasaIgv > 0 ? '10' : '20',
          },
        ],
        `Recibo N° ${r.recibo} (${r.tipo})`
      )
    );
  }

  if (estrategia === 'AGRUPAR_POR_MES') {
    const byMonth = new Map<string, RegistroCenaLote[]>();
    for (const r of registros) {
      const ym = (r.fechaISO || hoy).slice(0, 7);
      const list = byMonth.get(ym) || [];
      list.push(r);
      byMonth.set(ym, list);
    }
    return Array.from(byMonth.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([ym, list]) =>
        buildBaseRecord(
          `MES-${ym}`,
          `${ym}-28`,
          list.map((r) => ({
            id: crypto.randomUUID(),
            codigo: `R-${r.recibo}`,
            unidad: 'NIU',
            descripcion: `[Rec. ${r.recibo}] ${r.descripcionSunat}`,
            cantidad: r.cantidad,
            montoIngresado: r.tarifaUnitariaConIgv,
            esTotalLinea: false,
            afectacion: cfg.tasaIgv > 0 ? '10' : '20',
          })),
          `Consolidado mensual ${ym} (${list.length} recibos)`
        )
      );
  }

  if (estrategia === 'UNA_FACTURA_DETALLADA') {
    // Dividir en bloques de máximo 100 ítems por factura (límite práctico SUNAT SEE-SOL)
    const chunks: RegistroCenaLote[][] = [];
    for (let i = 0; i < registros.length; i += 100) {
      chunks.push(registros.slice(i, i + 100));
    }
    return chunks.map((chunk, idx) =>
      buildBaseRecord(
        `LOTE-${idx + 1}`,
        hoy,
        chunk.map((r) => ({
          id: crypto.randomUUID(),
          codigo: `R-${r.recibo}`,
          unidad: 'NIU',
          descripcion: r.descripcionSunat,
          cantidad: r.cantidad,
          montoIngresado: r.tarifaUnitariaConIgv,
          esTotalLinea: false,
          afectacion: cfg.tasaIgv > 0 ? '10' : '20',
        })),
        `Relación detallada bloque ${idx + 1}/${chunks.length} (${chunk.length} recibos)`
      )
    );
  }

  // UNA_FACTURA_RESUMEN_2_LINEAS
  const pasaj = registros.filter((r) => r.tipo === 'PASAJERO');
  const guias = registros.filter((r) => r.tipo === 'GUIA');
  const cantPasaj = pasaj.reduce((a, b) => a + b.cantidad, 0);
  const cantGuias = guias.reduce((a, b) => a + b.cantidad, 0);

  const resumenItems: ComprobanteItem[] = [];
  if (cantPasaj > 0) {
    resumenItems.push({
      id: crypto.randomUUID(),
      codigo: 'CENA-PAX',
      unidad: 'NIU',
      descripcion: `SERVICIO DE CENAS DE PASAJEROS SEGUN RELACION ADJUNTA (${pasaj.length} RECIBOS)`,
      cantidad: cantPasaj,
      montoIngresado: cfg.tarifaPasajero,
      esTotalLinea: false,
      afectacion: cfg.tasaIgv > 0 ? '10' : '20',
    });
  }
  if (cantGuias > 0) {
    resumenItems.push({
      id: crypto.randomUUID(),
      codigo: 'CENA-GC',
      unidad: 'NIU',
      descripcion: `SERVICIO DE CENAS DE GUIAS Y CONDUCTORES SEGUN RELACION ADJUNTA (${guias.length} RECIBOS)`,
      cantidad: cantGuias,
      montoIngresado: cfg.tarifaGuia,
      esTotalLinea: false,
      afectacion: cfg.tasaIgv > 0 ? '10' : '20',
    });
  }

  return [
    buildBaseRecord(
      `RESUMEN-${registros.length}`,
      hoy,
      resumenItems,
      `Liquidación total consolidada de ${registros.length} recibos (${cantPasaj + cantGuias} cenas)`
    ),
  ];
}

/**
 * Genera el PDF ejecutivo "Relación de Descripciones para Facturación SUNAT" (idéntico al formato profesional
 * con cuadro resumen de Pasajeros vs Guías/Conductores, alertas resaltadas en amarillo y listado completo).
 */
export function descargarPdfRelacionCenas(
  registros: RegistroCenaLote[],
  cfg: BatchCenasConfig
): void {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'landscape' });

  const pasaj = registros.filter((r) => r.tipo === 'PASAJERO');
  const guias = registros.filter((r) => r.tipo === 'GUIA');
  const cenasPasaj = pasaj.reduce((a, b) => a + b.cantidad, 0);
  const cenasGuias = guias.reduce((a, b) => a + b.cantidad, 0);
  const impPasaj = roundSunat(pasaj.reduce((a, b) => a + b.total, 0), 2);
  const impGuias = roundSunat(guias.reduce((a, b) => a + b.total, 0), 2);
  const impTotal = roundSunat(impPasaj + impGuias, 2);

  // Encabezado
  doc.setTextColor(30, 41, 59);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.text(
    `${cfg.nombreComercialEmisor} — ${cfg.razonSocialEmisor} (RUC ${cfg.rucEmisor})`,
    14,
    13
  );
  doc.setFontSize(15);
  doc.setTextColor(15, 23, 42);
  doc.text(
    `Relación de Descripciones para Facturación SUNAT — ${cfg.razonSocialCliente}`,
    14,
    21
  );
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(100, 116, 139);
  doc.text(
    `Cliente RUC: ${cfg.rucCliente}  |  Serie: ${cfg.serieFactura}  |  IGV: ${cfg.tasaIgv}%  |  ${registros.length} registros (${cenasPasaj + cenasGuias} cenas)`,
    14,
    27
  );
  doc.setDrawColor(30, 58, 138);
  doc.setLineWidth(0.6);
  doc.line(14, 30, 283, 30);

  // Tabla Resumen Superior
  const antGuia = cfg.tarifaGuiaAnterior;
  const ajusteDiff =
    antGuia && antGuia > 0 ? roundSunat((cfg.tarifaGuia - antGuia) * cenasGuias, 2) : 0;

  autoTable(doc, {
    startY: 34,
    head: [['Concepto', 'Registros', 'Total Cenas', 'Tarifa Unit.', 'V.U. SUNAT (Sin IGV)', 'Importe Total']],
    body: [
      [
        'Cenas de Pasajeros',
        String(pasaj.length),
        String(cenasPasaj),
        `S/ ${formatFixed(cfg.tarifaPasajero)}`,
        (cfg.tarifaPasajero / (1 + cfg.tasaIgv / 100)).toFixed(cfg.decimalesValorUnitario),
        `S/ ${impPasaj.toLocaleString('es-PE', { minimumFractionDigits: 2 })}`,
      ],
      [
        antGuia
          ? `Cenas de Guías y Conductores (antes S/ ${formatFixed(antGuia)} = S/ ${formatFixed(antGuia * cenasGuias)})`
          : 'Cenas de Guías y Conductores',
        String(guias.length),
        String(cenasGuias),
        `S/ ${formatFixed(cfg.tarifaGuia)}`,
        (cfg.tarifaGuia / (1 + cfg.tasaIgv / 100)).toFixed(cfg.decimalesValorUnitario),
        `S/ ${impGuias.toLocaleString('es-PE', { minimumFractionDigits: 2 })}`,
      ],
      [
        ajusteDiff !== 0
          ? `TOTAL GENERAL (${ajusteDiff > 0 ? '+' : ''}S/ ${formatFixed(ajusteDiff)} por ajuste de guías)`
          : 'TOTAL GENERAL',
        String(registros.length),
        String(cenasPasaj + cenasGuias),
        '—',
        '—',
        `S/ ${impTotal.toLocaleString('es-PE', { minimumFractionDigits: 2 })}`,
      ],
    ],
    headStyles: { fillColor: [241, 245, 249], textColor: [30, 41, 59], fontStyle: 'bold', fontSize: 8.5 },
    styles: { fontSize: 8.5, cellPadding: 2.5 },
    columnStyles: {
      1: { halign: 'center' },
      2: { halign: 'center' },
      3: { halign: 'right' },
      4: { halign: 'right' },
      5: { halign: 'right', fontStyle: 'bold' },
    },
  });

  const yAfterSummary =
    (doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY || 68;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(30, 58, 138);
  doc.text('Listado completo listo para emisión en SUNAT', 14, yAfterSummary + 8);

  // Tabla Completa de Registros (resaltando en amarillo las filas con alerta de fecha!)
  autoTable(doc, {
    startY: yAfterSummary + 11,
    head: [['#', 'Recibo', 'Fecha', 'Tipo', 'Cant.', 'Descripción para SUNAT', 'V.U. SUNAT', 'Total']],
    body: registros.map((r, idx) => [
      String(idx + 1),
      r.recibo,
      r.alertaFecha ? `${r.fechaDisplay}*` : r.fechaDisplay,
      r.tipo === 'GUIA' ? 'Guía' : 'Pasajero',
      String(r.cantidad),
      r.descripcionSunat,
      r.valorUnitarioSunat,
      `S/ ${formatFixed(r.total)}`,
    ]),
    headStyles: { fillColor: [23, 43, 77], textColor: [255, 255, 255], fontSize: 8 },
    styles: { fontSize: 7.8, cellPadding: 2 },
    columnStyles: {
      0: { halign: 'center', cellWidth: 10 },
      1: { halign: 'center', cellWidth: 18, fontStyle: 'bold' },
      2: { halign: 'center', cellWidth: 22 },
      3: { halign: 'center', cellWidth: 18 },
      4: { halign: 'center', cellWidth: 12, fontStyle: 'bold' },
      6: { halign: 'right', cellWidth: 22 },
      7: { halign: 'right', cellWidth: 22, fontStyle: 'bold' },
    },
    didParseCell: (hookData) => {
      if (hookData.section === 'body') {
        const rec = registros[hookData.row.index];
        if (rec?.alertaFecha) {
          hookData.cell.styles.fillColor = [254, 249, 195]; // Amarillo suave de advertencia
        }
      }
    },
  });

  triggerDownload(
    doc.output('blob'),
    `Relacion_Facturacion_SUNAT_${cfg.razonSocialCliente.slice(0, 18).replace(/\s+/g, '_')}.pdf`
  );
}

export function createSampleLoteQuenas(cfg: BatchCenasConfig = DEFAULT_BATCH_CENAS_CONFIG): RegistroCenaLote[] {
  const sampleText = [
    '1\t000605\t03/11/2026\tGuía\t4\tVICTOR RIVERO, HENRRY VALENCIA, ROY JORDAN, FELIPE CARCAMO',
    '2\t000606\t03/11/2026\tPasajero\t2\tANGELA ZIMMER, DENNIFER HILTER',
    '3\t000607\t04/11/2026\tPasajero\t5\tYERIEL DUELLAND CRESPO, BRENDA MARIA GONZALES',
    '4\t000610\t06/11/2026\tPasajero\t1\tSOPHIA IZGENFELD',
    '5\t000614\t12/11/2026\tGuía\t1\tCONDUCTOR FRANCISCO CASANI',
    '6\t000623\t18/11/2026\tPasajero\t8\tMARVIN A. GOMEZ',
    '7\t000421\t24/01/1900\tPasajero\t2\tCELINE SCHMUZIGER, NADINE HEINZELMAN',
  ].join('\n');
  return parsearTextoRelacionCenas(sampleText, cfg);
}
