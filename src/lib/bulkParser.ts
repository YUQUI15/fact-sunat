import type { ComprobanteRecord, EmpresaEmisoraConfig, TipoComprobante, TipoDocIdentidad } from '../types/sunat';
import { parseSunatPdfFile } from './sunatPdfParser';
import { parsearTextoRelacionCenas, DEFAULT_BATCH_CENAS_CONFIG } from './penaBatchAutomatizador';
import {
  extractNormalizedRowsFromGrid,
  readAllSheetsNormalized,
  type UniversalNormalizedRow,
} from './universalSpreadsheetParser';
import { roundSunat } from './sunatMath';
import { getHoyPeruISO } from './sunatValidators';

export interface BulkParsedRow {
  lineNumber: number;
  fechaConsumo: string;
  notaInterna: string;
  serieNumeroDetectado?: string;
  tipoComprobante: TipoComprobante;
  tipoDocCliente: TipoDocIdentidad;
  numeroDocCliente: string;
  razonSocialCliente: string;
  cantidad: number;
  descripcion: string;
  precioUnitario?: number;
  monto: number; // Importe Total de la fila
  tasaIgv: number;
  error?: string;
}

function mapUniversalRowToBulkRow(
  u: UniversalNormalizedRow,
  idx: number,
  config: EmpresaEmisoraConfig
): BulkParsedRow {
  const cant = u.cantidad > 0 ? u.cantidad : 1;
  let monto = u.total ?? (u.precioUnitario !== undefined ? roundSunat(u.precioUnitario * cant, 2) : NaN);

  // Si no vino monto pero es fila tipo relación de cenas (Pasajero / Guía), calcular con tarifa referencial si existe
  if ((!Number.isFinite(monto) || monto <= 0) && /\bCENAS?\b/i.test(u.descripcion)) {
    const tarifaFallback = u.categoriaComensal === 'GUIA' ? 15 : 25;
    monto = roundSunat(cant * tarifaFallback, 2);
  }

  const docClean = (u.docCliente || '').trim();
  const docDigits = docClean.replace(/\D/g, '');
  let tipoDocCliente: TipoDocIdentidad = '0';
  let numeroDocCliente = '-';
  let tipoComprobante: TipoComprobante = u.tipoComprobante || '03';

  if (docDigits.length === 11) {
    tipoDocCliente = '6';
    numeroDocCliente = docDigits;
    if (!u.tipoComprobante) tipoComprobante = '01';
  } else if (docDigits.length === 8) {
    tipoDocCliente = '1';
    numeroDocCliente = docDigits;
  } else if (docClean && !/^varios$|^-$/i.test(docClean)) {
    tipoDocCliente = '7';
    numeroDocCliente = docClean.toUpperCase();
  }

  const razonSocialCliente =
    u.razonSocialCliente ||
    (tipoDocCliente === '0' ? 'CLIENTES VARIOS' : `CLIENTE ${numeroDocCliente}`);

  const error =
    !Number.isFinite(monto) || monto <= 0
      ? `No se detectó importe válido en la fila ${u.rowNumber}.`
      : undefined;

  return {
    lineNumber: idx + 1,
    fechaConsumo: u.fechaISO || getHoyPeruISO(),
    notaInterna: u.reciboNota || `N-${String(idx + 1).padStart(3, '0')}`,
    serieNumeroDetectado: u.serieNumero,
    tipoComprobante,
    tipoDocCliente,
    numeroDocCliente,
    razonSocialCliente,
    cantidad: cant,
    descripcion: u.descripcion || config.conceptosRapidos[0] || 'Prestación de Servicios',
    precioUnitario:
      u.precioUnitario ?? (Number.isFinite(monto) && cant > 0 ? roundSunat(monto / cant, 4) : undefined),
    monto: Number.isFinite(monto) ? roundSunat(monto, 2) : 0,
    tasaIgv: config.tasaIgvDefecto,
    error,
  };
}

/**
 * Parsea texto pegado desde Excel, CSV, WhatsApp, Bloc de notas o tablas PDF multipágina,
 * reconociendo automáticamente encabezados, cantidades reales, precios unitarios y totales.
 */
export function parseBulkLines(rawText: string, config: EmpresaEmisoraConfig): BulkParsedRow[] {
  if (!rawText || !rawText.trim()) return [];

  // 1. Verificar únicamente si el texto pegado tiene filas reales de PDF de Relación de Descripciones
  const looksLikePdfRelacion =
    /^\s*(?:\d{1,4}\s+)?\d{3,8}\s+\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\*?\s+(?:Pasajero|Gu[ií]a|Conductor|G\/C)\s+\d{1,4}\s+/im.test(
      rawText
    );
  if (looksLikePdfRelacion) {
    const cenasTry = parsearTextoRelacionCenas(rawText, {
      ...DEFAULT_BATCH_CENAS_CONFIG,
      tasaIgv: config.tasaIgvDefecto,
    });
    if (cenasTry.length >= 1) {
      return cenasTry.map((r, idx) => ({
        lineNumber: idx + 1,
        fechaConsumo: r.fechaISO || getHoyPeruISO(),
        notaInterna: `REC-${r.recibo}`,
        tipoComprobante: '01',
        tipoDocCliente: '6',
        numeroDocCliente: DEFAULT_BATCH_CENAS_CONFIG.rucCliente,
        razonSocialCliente: DEFAULT_BATCH_CENAS_CONFIG.razonSocialCliente,
        cantidad: r.cantidad,
        descripcion: r.descripcionSunat,
        precioUnitario: r.tarifaUnitariaConIgv,
        monto: r.total,
        tasaIgv: config.tasaIgvDefecto,
      }));
    }
  }

  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//'));

  if (!lines.length) return [];

  // Detectar separador predominante (tabulador de Excel, pipe |, punto y coma ; o coma ,)
  const hasTabs = lines.some((l) => l.includes('\t'));
  const hasPipes = !hasTabs && lines.some((l) => l.includes('|'));
  const hasSemi = !hasTabs && !hasPipes && lines.some((l) => l.includes(';'));

  // Si tiene encabezados reconocibles de Excel (Fecha, Recibo, Cantidad, Total, etc.), usar el motor universal
  const firstLinesUpper = lines.slice(0, 5).join(' ').toUpperCase();
  const looksStructuredGrid =
    hasTabs &&
    /\b(?:RECIBO|CANTIDAD|CANT\.?|IMPORTE|SUBTOTAL|PRECIO|PASAJERO|SERIE)\b/.test(firstLinesUpper);

  if (looksStructuredGrid) {
    const grid = lines.map((l) => l.split('\t').map((c) => c.trim()));
    const norm = extractNormalizedRowsFromGrid(grid, 'TextoPegado');
    if (norm.length > 0) {
      return norm.map((u, idx) => mapUniversalRowToBulkRow(u, idx, config));
    }
  }

  // Modo flexible línea por línea (soporta formatos clásicos 2..8 columnas y extrae cantidad si viene incluida)
  const hoy = getHoyPeruISO();
  const results: BulkParsedRow[] = [];
  let autoNotaSeq = 1;

  lines.forEach((line, idx) => {
    const sep = hasTabs ? '\t' : hasPipes ? '|' : hasSemi ? ';' : ',';
    const cols = line.split(sep).map((c) => c.trim());

    // Omitir encabezados y filas de TOTAL GENERAL
    if (
      (idx === 0 && /fecha|recibo|nota|cliente/i.test(line) && /monto|total|importe|descripci/i.test(line)) ||
      /^(?:total(?:\s+general)?|subtotal|suma)\b/i.test(cols[0] || '')
    ) {
      return;
    }

    const gridSingle = extractNormalizedRowsFromGrid([cols], 'Linea');
    // Mantener compatibilidad exacta con el formato rápido explícito:
    // Fecha | Nota | Tipo(F/B) | RUC/DNI/VARIOS | Cliente | [Cant?] | Descripción | Monto
    if (cols.length >= 6 && /^[FB0][13]?$/i.test(cols[2] || '')) {
      const fNorm = gridSingle[0]?.fechaISO || hoy;
      const notaInterna = cols[1] || `N-${String(autoNotaSeq++).padStart(3, '0')}`;
      const tipoRaw = (cols[2] || '').toUpperCase();
      let tipoComprobante: TipoComprobante = tipoRaw.startsWith('F') || tipoRaw === '01' ? '01' : '03';
      const docDigits = (cols[3] || '').replace(/\D/g, '');
      let tipoDocCliente: TipoDocIdentidad = '0';
      let numeroDocCliente = '-';
      if (docDigits.length === 11) {
        tipoDocCliente = '6';
        numeroDocCliente = docDigits;
        tipoComprobante = '01';
      } else if (docDigits.length === 8) {
        tipoDocCliente = '1';
        numeroDocCliente = docDigits;
      } else if (cols[3] && !/^varios$|^-$/i.test(cols[3])) {
        tipoDocCliente = '7';
        numeroDocCliente = cols[3].toUpperCase();
      }
      const razonSocialCliente = cols[4] || (tipoDocCliente === '0' ? 'CLIENTES VARIOS' : '');

      let cantidad = 1;
      let descripcion = config.conceptosRapidos[0] || 'Consumo de Alimentos y Bebidas';
      let montoStr = cols[cols.length - 1];

      if (cols.length >= 8 && /^\d+(?:\.\d+)?$/.test(cols[5])) {
        cantidad = parseFloat(cols[5]) || 1;
        descripcion = cols[6] || descripcion;
        montoStr = cols[7];
      } else if (cols.length >= 7) {
        descripcion = cols[5] || descripcion;
        montoStr = cols[6];
        const mLead = descripcion.match(/^(\d{1,4})\s+(?:CENAS?|PAX|UNID|SERVICIOS?|MENUS?)\b/i);
        if (mLead) cantidad = parseInt(mLead[1], 10);
      }

      const cleanedMonto = (montoStr || '')
        .replace(/S\/\.?|US\$|\$/gi, '')
        .replace(/\s/g, '')
        .replace(/,(?=\d{3}(?:\D|$))/g, '')
        .replace(',', '.');
      const monto = parseFloat(cleanedMonto);

      results.push({
        lineNumber: idx + 1,
        fechaConsumo: fNorm,
        notaInterna,
        tipoComprobante,
        tipoDocCliente,
        numeroDocCliente,
        razonSocialCliente,
        cantidad,
        descripcion,
        precioUnitario: Number.isFinite(monto) && cantidad > 0 ? roundSunat(monto / cantidad, 4) : undefined,
        monto: Number.isFinite(monto) ? roundSunat(monto, 2) : 0,
        tasaIgv: config.tasaIgvDefecto,
        error: !Number.isFinite(monto) || monto <= 0 ? `Monto inválido en línea ${idx + 1}.` : undefined,
      });
      return;
    }

    if (gridSingle.length > 0) {
      for (const u of gridSingle) {
        results.push(mapUniversalRowToBulkRow(u, results.length, config));
      }
    }
  });

  return results;
}

/**
 * Importa directamente cualquier archivo subido (.xlsx, .xls, .csv, .pdf de SUNAT o .pdf de Relación multipágina)
 * convirtiendo el 100% de sus hojas, páginas y cantidades en BulkParsedRow[] listos para Bandeja.
 */
export async function importAnyFileToBulkRows(
  files: File[],
  config: EmpresaEmisoraConfig
): Promise<{ rows: BulkParsedRow[]; summaryMsg: string }> {
  const allRows: BulkParsedRow[] = [];
  let sheetsCount = 0;
  let pdfCount = 0;

  for (const file of files) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.pdf') || lower.endsWith('.xml')) {
      pdfCount++;
      const parsedPdf = await parseSunatPdfFile(file);
      if (parsedPdf.esRelacionMultipagina || !parsedPdf.esOficialSunat) {
        const relRows = parsearTextoRelacionCenas(parsedPdf.fullText, {
          ...DEFAULT_BATCH_CENAS_CONFIG,
          tasaIgv: config.tasaIgvDefecto,
        });
        relRows.forEach((r) => {
          allRows.push({
            lineNumber: allRows.length + 1,
            fechaConsumo: r.fechaISO || getHoyPeruISO(),
            notaInterna: `REC-${r.recibo}`,
            tipoComprobante: '01',
            tipoDocCliente: '6',
            numeroDocCliente: DEFAULT_BATCH_CENAS_CONFIG.rucCliente,
            razonSocialCliente: DEFAULT_BATCH_CENAS_CONFIG.razonSocialCliente,
            cantidad: r.cantidad,
            descripcion: r.descripcionSunat,
            precioUnitario: r.tarifaUnitariaConIgv,
            monto: r.total,
            tasaIgv: config.tasaIgvDefecto,
          });
        });
      } else {
        const cant =
          parsedPdf.unidadesServicioDetectadas ??
          parsedPdf.cantidadItemsFacturados ??
          1;
        const doc = parsedPdf.docCliente || '-';
        const tipoDoc: TipoDocIdentidad = doc.length === 11 ? '6' : doc.length === 8 ? '1' : '0';
        const desc =
          parsedPdf.items.length > 0
            ? parsedPdf.items.map((i) => i.descripcion).join(' | ')
            : `Comprobante ${parsedPdf.serieNumero || file.name}`;
        allRows.push({
          lineNumber: allRows.length + 1,
          fechaConsumo: parsedPdf.fechaServicioDetectada || parsedPdf.fechaEmision || getHoyPeruISO(),
          notaInterna: parsedPdf.serieNumero || file.name.replace(/\.[^.]+$/, ''),
          serieNumeroDetectado: parsedPdf.serieNumero,
          tipoComprobante: parsedPdf.tipoComprobante || '01',
          tipoDocCliente: tipoDoc,
          numeroDocCliente: doc,
          razonSocialCliente: parsedPdf.razonSocialCliente || 'CLIENTES VARIOS',
          cantidad: cant,
          descripcion: desc,
          precioUnitario:
            parsedPdf.total && cant > 0 ? roundSunat(parsedPdf.total / cant, 4) : parsedPdf.total,
          monto: parsedPdf.total || 0,
          tasaIgv: parsedPdf.tasaIgvDetectada ?? config.tasaIgvDefecto,
        });
      }
    } else if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv')) {
      const { rows, sheetsProcessed } = await readAllSheetsNormalized(file);
      sheetsCount += sheetsProcessed.length;
      rows.forEach((u) => {
        allRows.push(mapUniversalRowToBulkRow(u, allRows.length, config));
      });
    } else {
      const txt = await file.text();
      const parsedTxt = parseBulkLines(txt, config);
      allRows.push(...parsedTxt);
    }
  }

  const totalUnidades = roundSunat(
    allRows.filter((r) => !r.error).reduce((acc, r) => acc + r.cantidad, 0),
    2
  );
  const totalSoles = roundSunat(
    allRows.filter((r) => !r.error).reduce((acc, r) => acc + r.monto, 0),
    2
  );

  return {
    rows: allRows,
    summaryMsg: `Se leyeron ${allRows.length} registros completos (${totalUnidades} unidades · S/ ${totalSoles.toFixed(2)})${
      sheetsCount ? ` de ${sheetsCount} hoja(s) Excel` : ''
    }${pdfCount ? ` de ${pdfCount} PDF(s)` : ''}.`,
  };
}

export function bulkRowToComprobante(
  row: BulkParsedRow,
  config: EmpresaEmisoraConfig
): ComprobanteRecord {
  const now = new Date().toISOString();
  const hoy = getHoyPeruISO();
  const cant = row.cantidad > 0 ? row.cantidad : 1;
  const seriePart = row.serieNumeroDetectado?.split('-')[0];
  const numPart = row.serieNumeroDetectado?.split('-')[1];

  return {
    id: crypto.randomUUID(),
    notaInterna: row.notaInterna,
    tipoComprobante: row.tipoComprobante,
    fechaConsumo: row.fechaConsumo,
    fechaEmisionSunat: hoy,
    serieSunat:
      seriePart || (row.tipoComprobante === '01' ? config.serieFacturaSol : config.serieBoletaSol),
    numeroSunat: numPart || '',
    tipoDocCliente: row.tipoDocCliente,
    numeroDocCliente: row.numeroDocCliente,
    razonSocialCliente: row.razonSocialCliente,
    direccionCliente: '',
    emailCliente: '',
    moneda: 'PEN',
    tipoCambio: 3.75,
    modoCalculo: config.modoCalculoDefecto,
    tasaIgv: row.tasaIgv,
    recargoConsumoPct: config.recargoConsumoDefecto,
    descuentoGlobal: 0,
    formaPago: 'CONTADO',
    incluirRefFechaEnDesc: config.incluirRefFechaDefecto,
    observaciones: '',
    items: [
      {
        id: crypto.randomUUID(),
        unidad: cant !== 1 ? 'NIU' : 'ZZ',
        descripcion: row.descripcion,
        cantidad: cant,
        montoIngresado: row.monto,
        esTotalLinea: true,
        afectacion: row.tasaIgv > 0 ? '10' : '20',
      },
    ],
    estado: row.serieNumeroDetectado ? 'EMITIDO' : 'PENDIENTE',
    creadoEn: now,
    actualizadoEn: now,
  };
}
