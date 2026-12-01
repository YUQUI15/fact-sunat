import type { TipoComprobante } from '../types/sunat';
import { roundSunat } from './sunatMath';

export interface ParsedSunatItem {
  cantidad: number;
  unidad: string;
  descripcion: string;
  valorUnitario: number; // Sin IGV tal como imprime SUNAT SEE-SOL
  precioUnitarioConIgv: number; // Calculado con la tasa detectada del PDF
  totalLineaEstimado: number;
  fechaServicioItem?: string; // YYYY-MM-DD si se detecta "(SERVICIO 24 DE OCTUBRE DEL 2026)"
  rawLine: string;
}

export interface ParsedSunatPdf {
  fileName: string;
  relativePath?: string;
  tipoComprobante?: TipoComprobante;
  serie?: string;
  numero?: string;
  numeroInt?: number;
  serieNumero?: string;
  fechaEmision?: string; // YYYY-MM-DD
  fechaServicioDetectada?: string; // YYYY-MM-DD detectada en glosa/descripción
  rucEmisor?: string;
  razonSocialEmisor?: string;
  docCliente?: string;
  razonSocialCliente?: string;
  moneda?: 'PEN' | 'USD';
  formaPago?: 'CONTADO' | 'CREDITO';
  opGravada?: number;
  opExonerada?: number;
  opInafecta?: number;
  opGratuita?: number;
  descuentos?: number;
  icbper?: number;
  otrosCargos?: number;
  igv?: number;
  total?: number;
  tasaIgvDetectada?: number; // ej. 18, 10.5, 10, 0
  docModificado?: string; // ej. E001-001509 cuando es Nota de Crédito/Débito
  motivoNota?: string;
  observacion?: string;
  items: ParsedSunatItem[];
  esOficialSunat: boolean;
  rawTextPreview: string;
  fullText: string;
}

const MESES_ES_MAP: Record<string, string> = {
  ENERO: '01',
  FEBRERO: '02',
  MARZO: '03',
  ABRIL: '04',
  MAYO: '05',
  JUNIO: '06',
  JULIO: '07',
  AGOSTO: '08',
  SETIEMBRE: '09',
  SEPTIEMBRE: '09',
  OCTUBRE: '10',
  NOVIEMBRE: '11',
  DICIEMBRE: '12',
};

export function extractServiceDateFromText(text: string): string | undefined {
  if (!text) return undefined;
  const upper = text.toUpperCase();

  // Patrón 1: "SERVICIO 24 DE OCTUBRE DEL 2026" o "24 DE OCTUBRE DE 2024"
  const mText = upper.match(
    /\b(\d{1,2})\s+DE\s+(ENERO|FEBRERO|MARZO|ABRIL|MAYO|JUNIO|JULIO|AGOSTO|SETIEMBRE|SEPTIEMBRE|OCTUBRE|NOVIEMBRE|DICIEMBRE)\s+(?:DEL?|DE\s+EL)?\s*(20\d{2})\b/
  );
  if (mText) {
    const dd = mText[1].padStart(2, '0');
    const mm = MESES_ES_MAP[mText[2]];
    const yyyy = mText[3];
    if (mm) return `${yyyy}-${mm}-${dd}`;
  }

  // Patrón 2: "[Ref. ... - 2026-10-24]" o "SERVICIO 24/10/2026"
  const mIso = upper.match(/(?:SERVICIO|CONSUMO|FECHA|REF\.?[^)\]]*?)\s*(20\d{2}-\d{2}-\d{2})/);
  if (mIso) return mIso[1];

  const mSlash = upper.match(/(?:SERVICIO|CONSUMO)\s*[:\-]?\s*(\d{2})[\/\-](\d{2})[\/\-](20\d{2})/);
  if (mSlash) return `${mSlash[3]}-${mSlash[2]}-${mSlash[1]}`;

  return undefined;
}

function parseLocalizedNumber(str?: string): number | undefined {
  if (!str) return undefined;
  const cleaned = str.replace(/[^\d.,]/g, '').replace(/,(?=\d{3}(?:\D|$))/g, '').replace(/,/g, '');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Extrae líneas de detalle (Cantidad, Unidad, Descripción, Valor Unitario) de texto SUNAT SEE-SOL y OSE/PSE,
 * reconstruyendo descripciones multilínea partidas en 2 o 3 renglones.
 */
function extractSunatItems(lines: string[], tasaDecimal: number): ParsedSunatItem[] {
  const items: ParsedSunatItem[] = [];
  const skipHeaderRegex =
    /^(?:CANTIDAD|CANT\.?|UNIDAD|U\.M\.|DESCRIPCI[ÓO]N|VALOR\s+UNITARIO|SUB\s*TOTAL|OP\.?\s*GRAVADA|I\.?G\.?V\.?|IMPORTE\s+TOTAL|SON:|FECHA|SE[ÑN]OR|RUC|DNI|TIPO\s+DE\s+MONEDA|FORMA\s+DE\s+PAGO|REPRESENTACI[ÓO]N|ESTABLECIMIENTO|OBSERVACI[ÓO]N)/i;

  const stopItemsSectionRegex =
    /^(?:VALOR\s+DE\s+VENTA\s+DE\s+OPERACIONES\s+GRATUITAS|SUB\s*TOTAL\s*VENTAS|ANTICIPOS\s*:|DESCUENTOS\s*:|VALOR\s+VENTA\s*:|OP\.?\s*GRAVADA|OP\.?\s*EXONERADA|OP\.?\s*INAFECTA|SON\s*:|IMPORTE\s+TOTAL|ESTA\s+ES\s+UNA\s+REPRESENTACI[ÓO]N)/i;

  // Patrón 1 (SUNAT Portal SEE-SOL clásico):
  // "10.00 UNIDAD SERVICIO DE ATENCION 4.24" o "5.00 NIU PRODUCTO X 4.2373 0.00"
  const solLineRegex =
    /^(\d+(?:[.,]\d{1,4})?)\s+([A-ZÁÉÍÓÚÑ0-9./]{2,16})\s+(.+?)\s+(\d{1,3}(?:,\d{3})*\.\d{2,10}|\d+\.\d{2,10})(?:\s+(\d{1,3}(?:,\d{3})*\.\d{2,10}|\d+\.\d{2,10}))?(?:\s+(\d{1,3}(?:,\d{3})*\.\d{2,10}|\d+\.\d{2,10}))?\s*$/i;

  // Patrón 2 (algunos PSE/Nubefact donde primero viene código/ítem):
  // "1 10.00 ZZ DESCRIPCION 4.2373 42.37"
  const indexedLineRegex =
    /^\d{1,3}\s+(\d+(?:[.,]\d{1,4})?)\s+([A-ZÁÉÍÓÚÑ0-9./]{2,16})\s+(.+?)\s+(\d{1,3}(?:,\d{3})*\.\d{2,10}|\d+\.\d{2,10})(?:\s+(\d{1,3}(?:,\d{3})*\.\d{2,10}|\d+\.\d{2,10}))?\s*$/i;

  // Patrón 3 (OCR donde descripción parte la línea antes de los importes):
  // Línea A: "1.00 UNIDAD 1 CENA CONDUCTOR..." -> Línea B: "DE OCTUBRE DEL 2026)" -> Línea C: "13.574 0.00"
  const startItemWithoutPriceRegex =
    /^(\d+(?:[.,]\d{1,4})?)\s+(UNIDAD|NIU|ZZ|SERVICIO|GLOBAL|CAJA|PAQUETE|KG|LT|GAL|HORA|DIA|MES|BOLSA|BOTELLA|PLATO|MENU|PORCION)\s+(.+)$/i;
  const trailingPricesOnlyRegex =
    /^(\d{1,3}(?:,\d{3})*\.\d{2,10}|\d+\.\d{2,10})(?:\s+(\d{1,3}(?:,\d{3})*\.\d{2,10}|\d+\.\d{2,10}))?(?:\s+(\d{1,3}(?:,\d{3})*\.\d{2,10}|\d+\.\d{2,10}))?\s*$/;

  // Pre-normalizar bloques partidos tipo OCR (cuando el precio quedó en línea suelta abajo)
  const mergedLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i].trim();
    if (!cur) continue;
    if (!solLineRegex.test(cur) && !indexedLineRegex.test(cur) && startItemWithoutPriceRegex.test(cur)) {
      let combined = cur;
      let j = i + 1;
      let consumed = false;
      while (j < lines.length && j <= i + 4) {
        const nxt = lines[j].trim();
        if (!nxt || stopItemsSectionRegex.test(nxt)) break;
        combined = `${combined} ${nxt}`;
        if (trailingPricesOnlyRegex.test(nxt) || solLineRegex.test(combined)) {
          consumed = true;
          i = j;
          break;
        }
        j++;
      }
      mergedLines.push(consumed ? combined : cur);
    } else {
      mergedLines.push(cur);
    }
  }

  let canAppendContinuation = false;

  for (const rawLine of mergedLines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (stopItemsSectionRegex.test(line)) {
      canAppendContinuation = false;
      continue;
    }

    if (skipHeaderRegex.test(line)) {
      canAppendContinuation = false;
      continue;
    }
    if (/(?:SUB\s*TOTAL|OP\.?\s*GRAVADA|IMPORTE\s+TOTAL|TOTAL\s+VENTA|DESCUENTOS\s+TOTALES|ANTICIPOS|OTROS\s+CARGOS|ICBPER\s*:|MONTO\s+DE\s+REDONDEO|OTROS\s+TRIBUTOS)/i.test(line)) {
      canAppendContinuation = false;
      continue;
    }

    const m1 = line.length >= 8 ? line.match(solLineRegex) : null;
    const m2 = !m1 && line.length >= 8 ? line.match(indexedLineRegex) : null;
    const m = m1 || m2;

    if (!m) {
      // Si venimos inmediatamente después de un ítem (ej. "DE OCTUBRE DEL 2026)"), anexar a la descripción anterior
      if (
        canAppendContinuation &&
        items.length > 0 &&
        line.length >= 2 &&
        line.length <= 120 &&
        !/^(?:RUC|FECHA|PAGINA|PÁGINA|\d{2}\/\d{2}\/\d{4})/i.test(line)
      ) {
        const last = items[items.length - 1];
        last.descripcion = `${last.descripcion} ${line}`.replace(/\s+/g, ' ').trim();
        last.fechaServicioItem = extractServiceDateFromText(last.descripcion) || last.fechaServicioItem;
      } else {
        canAppendContinuation = false;
      }
      continue;
    }

    const cantidad = parseLocalizedNumber(m[1]);
    const unidad = (m[2] || 'ZZ').toUpperCase();
    const descripcion = (m[3] || '').trim();
    const n1 = parseLocalizedNumber(m[4]);
    const n2 = parseLocalizedNumber(m[5]);
    const n3 = parseLocalizedNumber(m[6]);

    if (!cantidad || cantidad <= 0 || !n1 || n1 <= 0 || descripcion.length < 2) {
      canAppendContinuation = false;
      continue;
    }
    // Evitar confundir una fecha "18/11/2026" o número de RUC con cantidad
    if (cantidad > 100_000 || /^\d{2}\/\d{2}\/\d{4}/.test(line)) {
      canAppendContinuation = false;
      continue;
    }

    const valorUnitario = n1;
    const precioUnitarioConIgv = roundSunat(valorUnitario * (1 + tasaDecimal), 4);
    const totalLineaEstimado =
      n3 && n3 > 0 && Math.abs(n3 - valorUnitario * cantidad) < Math.max(2, n3 * 0.25)
        ? roundSunat(n3 * (1 + tasaDecimal), 2)
        : n2 && n2 > 0 && Math.abs(n2 - valorUnitario * cantidad) < Math.max(1, n2 * 0.25)
          ? roundSunat(n2 * (1 + tasaDecimal), 2)
          : roundSunat(valorUnitario * cantidad * (1 + tasaDecimal), 2);

    items.push({
      cantidad,
      unidad,
      descripcion,
      valorUnitario,
      precioUnitarioConIgv,
      totalLineaEstimado,
      fechaServicioItem: extractServiceDateFromText(descripcion),
      rawLine: line,
    });
    canAppendContinuation = true;
  }

  return items;
}

/**
 * Extrae Serie y Número limpiando el RUC de 11 dígitos pegado al final en nombres SUNAT SOL:
 * ej. "PDF-DOC-E001-150910459037336.pdf" -> serie="E001", numero="1509"
 */
function extractSerieNumeroFromFileName(fileName: string): { serie: string; numero: string; rucFile?: string } | null {
  const solConcat = fileName.match(/\b([EFB][A-Z0-9]{3})\s*[-_]\s*(\d{1,8})((?:10|15|16|17|20)\d{9})(?:\D|$)/i);
  if (solConcat) {
    return {
      serie: solConcat[1].toUpperCase(),
      numero: solConcat[2].replace(/^0+/, '') || '0',
      rucFile: solConcat[3],
    };
  }
  const regular = fileName.match(/\b([EFB][A-Z0-9]{3})\s*[-–_]\s*(\d{1,8})\b/i);
  if (regular) {
    return {
      serie: regular[1].toUpperCase(),
      numero: regular[2].replace(/^0+/, '') || '0',
    };
  }
  return null;
}

/**
 * Extrae metadatos e ítems de un comprobante electrónico peruano (Portal SUNAT SOL, Nubefact, OSE/PSE)
 * a partir del texto plano del PDF y el nombre de archivo.
 */
export function parseSunatText(rawText: string, fileName: string, relativePath?: string): ParsedSunatPdf {
  const rawLines = rawText
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  const normalized = rawLines.join('\n');
  const upper = normalized.toUpperCase();

  // 1. Tipo de comprobante
  let tipoComprobante: TipoComprobante | undefined;
  if (/NOTA\s+DE\s+CR[ÉE]DITO/.test(upper) || /PDF-NC|NOTA[_-\s]*CREDITO/i.test(fileName)) tipoComprobante = '07';
  else if (/NOTA\s+DE\s+D[ÉE]BITO/.test(upper) || /PDF-ND|NOTA[_-\s]*DEBITO/i.test(fileName)) tipoComprobante = '08';
  else if (/BOLETA\s+DE\s+VENTA/.test(upper) || /PDF-BOLETA|EB\d{2}|B\d{3}/i.test(fileName))
    tipoComprobante = '03';
  else if (/FACTURA\s+ELECTR[ÓO]NICA/.test(upper) || /PDF-FACTURA|PDF-DOC-E0|E0\d{2}|F\d{3}/i.test(fileName))
    tipoComprobante = '01';

  // 2. Serie y Número (E001-123, EB01-456, F001-00000123, B001-000123, etc.)
  let serie: string | undefined;
  let numero: string | undefined;
  const serieRegex = /\b([EFB][A-Z0-9]{3})\s*[-–]\s*(\d{1,8})\b/i;
  const matchSerieText = normalized.match(serieRegex);
  const parsedFromFile = extractSerieNumeroFromFileName(fileName);

  if (matchSerieText) {
    serie = matchSerieText[1].toUpperCase();
    numero = matchSerieText[2].replace(/^0+/, '') || '0';
  } else if (parsedFromFile) {
    serie = parsedFromFile.serie;
    numero = parsedFromFile.numero;
  }

  if (serie && !tipoComprobante) {
    if (serie.startsWith('EC') || serie.startsWith('FC') || serie.startsWith('BC')) tipoComprobante = '07';
    else if (serie.startsWith('ED') || serie.startsWith('FD') || serie.startsWith('BD')) tipoComprobante = '08';
    else if (serie.startsWith('EB') || serie.startsWith('B')) tipoComprobante = '03';
    else if (serie.startsWith('E') || serie.startsWith('F')) tipoComprobante = '01';
  }

  const numeroInt = numero && /^\d+$/.test(numero) ? parseInt(numero, 10) : undefined;
  const serieNumero = serie && numero ? `${serie}-${numero.padStart(6, '0')}` : undefined;

  // Documento modificado cuando es Nota de Crédito (07) o Nota de Débito (08)
  let docModificado: string | undefined;
  let motivoNota: string | undefined;
  if (tipoComprobante === '07' || tipoComprobante === '08') {
    const allSeriesMatches = Array.from(normalized.matchAll(/\b([EFB][A-Z0-9]{3})\s*[-–]\s*(\d{1,8})\b/gi));
    const otherDoc = allSeriesMatches.find((m) => {
      const s = m[1].toUpperCase();
      const n = m[2].replace(/^0+/, '') || '0';
      return !(s === serie && n === numero);
    });
    if (otherDoc) {
      docModificado = `${otherDoc[1].toUpperCase()}-${(otherDoc[2].replace(/^0+/, '') || '0').padStart(6, '0')}`;
    }
    const motMatch = normalized.match(/(?:Motivo|Sustento(?:\s+de\s+emisi[óo]n)?)\s*[:\-]\s*([^\n\r]{3,100})/i);
    if (motMatch) motivoNota = motMatch[1].trim();
  }

  // 3. Fecha de emisión (DD/MM/YYYY o YYYY-MM-DD)
  let fechaEmision: string | undefined;
  const fechaLabelMatch = normalized.match(
    /Fecha\s+de\s+Emisi[óo]n\s*[:\-]?\s*(\d{2}[\/\-]\d{2}[\/\-]\d{4}|\d{4}-\d{2}-\d{2})/i
  );
  const fechaAnyMatch = normalized.match(/\b(\d{2}\/\d{2}\/\d{4})\b/);
  const rawDate = fechaLabelMatch?.[1] || fechaAnyMatch?.[1];
  if (rawDate) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      fechaEmision = rawDate;
    } else {
      const [dd, mm, yyyy] = rawDate.split(/[\/\-]/);
      if (yyyy && mm && dd) fechaEmision = `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
    }
  }

  // 4. RUC Emisor, Razón Social Emisor y Documento Cliente
  const allRucs = Array.from(normalized.matchAll(/\b((?:10|15|16|17|20)\d{9})\b/g)).map((m) => m[1]);
  const rucEmisor = allRucs[0] || parsedFromFile?.rucFile;

  let razonSocialEmisor: string | undefined;
  if (rawLines.length > 0) {
    const firstNonHeader = rawLines.find(
      (l) =>
        l.length >= 4 &&
        !/^(?:FACTURA|BOLETA|NOTA\s+DE|RUC\s*:|[EFB][A-Z0-9]{3}\s*-)/i.test(l)
    );
    if (firstNonHeader) {
      razonSocialEmisor = firstNonHeader
        .replace(/\b(?:FACTURA\s+ELECTR[ÓO]NICA|BOLETA\s+DE\s+VENTA.*|NOTA\s+DE\s+CR[ÉE]DITO.*)$/i, '')
        .trim();
    }
  }

  let docCliente: string | undefined;
  const rucClienteMatch = normalized.match(
    /(?:Se[ñn]or(?:\(es\))?|Cliente|Adquirente)[\s\S]{0,160}?(?:RUC|DNI|DOC\.?\s*IDENTIDAD)\s*[:\-]?\s*(\d{8,11})/i
  );
  if (rucClienteMatch) {
    docCliente = rucClienteMatch[1];
  } else {
    const distinctRuc = allRucs.find((r) => r !== rucEmisor);
    if (distinctRuc) {
      docCliente = distinctRuc;
    } else {
      const dniMatch = normalized.match(/\bDNI\s*[:\-]?\s*(\d{8})\b/i);
      if (dniMatch) docCliente = dniMatch[1];
    }
  }

  // 5. Razón Social del Cliente
  let razonSocialCliente: string | undefined;
  const clientMatch = normalized.match(
    /(?:Se[ñn]or(?:\(es\))?|Adquirente|Cliente)\s*[:\-]\s*([^\n\r]{2,110})/i
  );
  if (clientMatch) {
    razonSocialCliente = clientMatch[1]
      .replace(/(?:RUC|DNI|Fecha|Direcci[óo]n|Tipo\s+de\s+Moneda|Forma\s+de\s+pago|Gu[íi]a\s+de\s+Remisi[óo]n).*$/i, '')
      .trim();
  }

  // 6. Moneda y Forma de Pago
  const moneda: 'PEN' | 'USD' = /D[ÓO]LARES|USD|\bUS\$/i.test(upper) ? 'USD' : 'PEN';
  const formaPago: 'CONTADO' | 'CREDITO' = /FORMA\s+DE\s+PAGO\s*[:\-]?\s*CR[ÉE]DITO/i.test(upper)
    ? 'CREDITO'
    : 'CONTADO';

  // Observación
  let observacion: string | undefined;
  const obsMatch = normalized.match(/Observaci[óo]n\s*[:\-]\s*([^\n\r]{2,140})/i);
  if (obsMatch) {
    const candidate = obsMatch[1].replace(/^(?:Cantidad|Unidad\s+Medida).*$/i, '').trim();
    if (candidate) observacion = candidate;
  }

  // 7. Montos (Op. Gravada / Subtotal, Exonerada, Inafecta, Gratuita, Descuentos, ICBPER, Otros, IGV, Total)
  const totalMatch = normalized.match(
    /(?:Importe\s+Total|Total\s+Venta|Total\s+Comprobante)\s*[:\-]?\s*(?:S\/\.?|US\$|\$)?\s*([\d,]+\.\d{2})/i
  );
  const igvMatch = normalized.match(
    /\bI\.?G\.?V\.?(?:\s*\([\d.]+%?\))?\s*[:\-]?\s*(?:S\/\.?|US\$|\$)?\s*([\d,]+\.\d{2})/i
  );
  const subMatch = normalized.match(
    /(?:Sub\s*Total\s*Ventas|Op\.?\s*Gravada(?:s)?|Valor\s*Venta)\s*[:\-]?\s*(?:S\/\.?|US\$|\$)?\s*([\d,]+\.\d{2})/i
  );
  const exoMatch = normalized.match(
    /Op\.?\s*Exonerada(?:s)?\s*[:\-]?\s*(?:S\/\.?|US\$|\$)?\s*([\d,]+\.\d{2})/i
  );
  const inaMatch = normalized.match(
    /Op\.?\s*Inafecta(?:s)?\s*[:\-]?\s*(?:S\/\.?|US\$|\$)?\s*([\d,]+\.\d{2})/i
  );
  const gratMatch = normalized.match(
    /Operaciones\s+Gratuitas\s*[:\-]?\s*(?:S\/\.?|US\$|\$)?\s*([\d,]+\.\d{2})/i
  );
  const descMatch = normalized.match(
    /Descuentos\s*[:\-]?\s*(?:S\/\.?|US\$|\$)?\s*([\d,]+\.\d{2})/i
  );
  const icbperMatch = normalized.match(
    /ICBPER\s*[:\-]\s*(?:S\/\.?|US\$|\$)?\s*([\d,]+\.\d{2})/i
  );
  const otrosMatch = normalized.match(
    /Otros\s+Cargos\s*[:\-]?\s*(?:S\/\.?|US\$|\$)?\s*([\d,]+\.\d{2})/i
  );

  const total = parseLocalizedNumber(totalMatch?.[1]);
  const igv = parseLocalizedNumber(igvMatch?.[1]);
  const opGravada =
    parseLocalizedNumber(subMatch?.[1]) ??
    (total !== undefined && igv !== undefined && total >= igv ? roundSunat(total - igv, 2) : undefined);
  const opExonerada = parseLocalizedNumber(exoMatch?.[1]);
  const opInafecta = parseLocalizedNumber(inaMatch?.[1]);
  const opGratuita = parseLocalizedNumber(gratMatch?.[1]);
  const descuentos = parseLocalizedNumber(descMatch?.[1]);
  const icbper = parseLocalizedNumber(icbperMatch?.[1]);
  const otrosCargos = parseLocalizedNumber(otrosMatch?.[1]);

  // 8. Tasa IGV real detectada del PDF
  let tasaIgvDetectada: number | undefined;
  if (opGravada && opGravada > 0 && igv !== undefined) {
    const rawPct = (igv / opGravada) * 100;
    if (Math.abs(rawPct - 18) < 0.6) tasaIgvDetectada = 18;
    else if (Math.abs(rawPct - 10.5) < 0.5) tasaIgvDetectada = 10.5;
    else if (Math.abs(rawPct - 10) < 0.4) tasaIgvDetectada = 10;
    else if (Math.abs(rawPct - 15) < 0.5) tasaIgvDetectada = 15;
    else if (rawPct < 0.2) tasaIgvDetectada = 0;
    else tasaIgvDetectada = roundSunat(rawPct, 2);
  } else if (total !== undefined && igv !== undefined && total > igv) {
    const baseEst = total - igv;
    const rawPct = baseEst > 0 ? (igv / baseEst) * 100 : 18;
    if (Math.abs(rawPct - 18) < 0.6) tasaIgvDetectada = 18;
    else if (Math.abs(rawPct - 10.5) < 0.5) tasaIgvDetectada = 10.5;
    else tasaIgvDetectada = roundSunat(rawPct, 2);
  }

  const tasaDecimal = (tasaIgvDetectada ?? 18) / 100;

  // 9. Extracción de ítems / líneas de detalle con cantidad y valor unitario
  const items = extractSunatItems(rawLines, tasaDecimal);

  // 10. Fecha de servicio real detectada (desde ítems u observación o cuerpo del PDF)
  const fechaServicioDetectada =
    items.find((it) => it.fechaServicioItem)?.fechaServicioItem ||
    extractServiceDateFromText(observacion || '') ||
    extractServiceDateFromText(normalized);

  // Evitar confundir una relación multipágina sin "Importe Total" ni estructura de comprobante
  const esRelacionNoComprobante =
    /DESCRIPCIONES\s+PARA\s+FACTURACI[ÓO]N|RELACI[ÓO]N\s+DETALLADA\s+DE\s+SERVICIOS/i.test(upper) &&
    total === undefined;

  const esOficialSunat =
    !esRelacionNoComprobante &&
    (/SUNAT|FACTURA ELECTR[ÓO]NICA|BOLETA DE VENTA ELECTR[ÓO]NICA|NOTA DE CR[ÉE]DITO ELECTR[ÓO]NICA|REPRESENTACI[ÓO]N IMPRESA/i.test(
      upper
    ) ||
      Boolean(serie && numero && total !== undefined));

  return {
    fileName,
    relativePath,
    tipoComprobante,
    serie,
    numero,
    numeroInt,
    serieNumero,
    fechaEmision,
    fechaServicioDetectada,
    rucEmisor,
    razonSocialEmisor,
    docCliente,
    razonSocialCliente,
    moneda,
    formaPago,
    opGravada,
    opExonerada,
    opInafecta,
    opGratuita,
    descuentos,
    icbper,
    otrosCargos,
    igv,
    total,
    tasaIgvDetectada,
    docModificado,
    motivoNota,
    observacion,
    items,
    esOficialSunat,
    rawTextPreview: normalized.slice(0, 600),
    fullText: normalized,
  };
}

/**
 * Lee un XML UBL 2.1 de SUNAT (Factura, Boleta, Nota de Crédito/Débito) si viene dentro de la carpeta.
 */
export function parseSunatXmlText(xmlText: string, fileName: string, relativePath?: string): ParsedSunatPdf {
  const tagVal = (tag: string, src = xmlText): string | undefined => {
    const re = new RegExp(`<(?:[a-zA-Z0-9]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9]+:)?${tag}>`, 'i');
    const m = src.match(re);
    return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : undefined;
  };

  let tipoComprobante: TipoComprobante = '01';
  if (/<(?:[a-zA-Z0-9]+:)?CreditNote\b/i.test(xmlText)) tipoComprobante = '07';
  else if (/<(?:[a-zA-Z0-9]+:)?DebitNote\b/i.test(xmlText)) tipoComprobante = '08';
  else {
    const typeCode = tagVal('InvoiceTypeCode');
    if (typeCode === '03') tipoComprobante = '03';
    else if (typeCode === '01') tipoComprobante = '01';
  }

  const rawId = tagVal('ID') || '';
  const idMatch = rawId.match(/^([A-Z0-9]{4})-(\d{1,8})$/i);
  const fromFile = extractSerieNumeroFromFileName(fileName);
  const serie = idMatch ? idMatch[1].toUpperCase() : fromFile?.serie;
  const numero = idMatch ? idMatch[2].replace(/^0+/, '') || '0' : fromFile?.numero;
  const numeroInt = numero && /^\d+$/.test(numero) ? parseInt(numero, 10) : undefined;
  const serieNumero = serie && numero ? `${serie}-${numero.padStart(6, '0')}` : undefined;

  const fechaEmision = tagVal('IssueDate');
  const monedaRaw = tagVal('DocumentCurrencyCode') || 'PEN';
  const moneda: 'PEN' | 'USD' = monedaRaw.toUpperCase() === 'USD' ? 'USD' : 'PEN';

  const supplierBlock = tagVal('AccountingSupplierParty') || '';
  const customerBlock = tagVal('AccountingCustomerParty') || '';
  const rucEmisor = tagVal('ID', supplierBlock) || fromFile?.rucFile;
  const razonSocialEmisor = tagVal('RegistrationName', supplierBlock);
  const docCliente = tagVal('ID', customerBlock);
  const razonSocialCliente = tagVal('RegistrationName', customerBlock);

  const legalMonetary = tagVal('LegalMonetaryTotal') || tagVal('RequestedMonetaryTotal') || '';
  const total = parseLocalizedNumber(tagVal('PayableAmount', legalMonetary));
  const opGravada = parseLocalizedNumber(tagVal('LineExtensionAmount', legalMonetary));
  const igv = parseLocalizedNumber(tagVal('TaxAmount'));

  let tasaIgvDetectada: number | undefined;
  const pctXml = parseLocalizedNumber(tagVal('Percent'));
  if (pctXml !== undefined) tasaIgvDetectada = pctXml;
  else if (opGravada && opGravada > 0 && igv !== undefined) {
    const rawPct = (igv / opGravada) * 100;
    tasaIgvDetectada = Math.abs(rawPct - 10.5) < 0.5 ? 10.5 : Math.abs(rawPct - 18) < 0.6 ? 18 : roundSunat(rawPct, 2);
  }
  const tasaDecimal = (tasaIgvDetectada ?? 18) / 100;

  let docModificado: string | undefined;
  const billingRef = tagVal('BillingReference') || '';
  const refId = tagVal('ID', billingRef);
  if (refId && /^[A-Z0-9]{4}-\d{1,8}$/i.test(refId)) {
    const [rs, rn] = refId.split('-');
    docModificado = `${rs.toUpperCase()}-${(rn.replace(/^0+/, '') || '0').padStart(6, '0')}`;
  }
  const motivoNota = tagVal('Description', tagVal('DiscrepancyResponse') || '');

  const lineRegex = /<(?:[a-zA-Z0-9]+:)?(?:InvoiceLine|CreditNoteLine|DebitNoteLine)\b[\s\S]*?<\/(?:[a-zA-Z0-9]+:)?(?:InvoiceLine|CreditNoteLine|DebitNoteLine)>/gi;
  const lineBlocks = Array.from(xmlText.matchAll(lineRegex)).map((m) => m[0]);
  const items: ParsedSunatItem[] = lineBlocks.map((blk) => {
    const cantidad = parseLocalizedNumber(tagVal('InvoicedQuantity', blk) || tagVal('CreditedQuantity', blk) || tagVal('DebitedQuantity', blk)) || 1;
    const unitMatch = blk.match(/unitCode="([^"]+)"/i);
    const unidad = (unitMatch?.[1] || 'NIU').toUpperCase();
    const descripcion = tagVal('Description', tagVal('Item', blk) || blk) || 'SERVICIO';
    const valorUnitario = parseLocalizedNumber(tagVal('PriceAmount', tagVal('Price', blk) || '')) || 0;
    const precioRef = parseLocalizedNumber(tagVal('PriceAmount', tagVal('AlternativeConditionPrice', blk) || ''));
    const precioUnitarioConIgv = precioRef ?? roundSunat(valorUnitario * (1 + tasaDecimal), 4);
    const lineExt = parseLocalizedNumber(tagVal('LineExtensionAmount', blk)) ?? valorUnitario * cantidad;
    const totalLineaEstimado = roundSunat(lineExt * (1 + tasaDecimal), 2);
    return {
      cantidad,
      unidad,
      descripcion,
      valorUnitario,
      precioUnitarioConIgv,
      totalLineaEstimado,
      fechaServicioItem: extractServiceDateFromText(descripcion),
      rawLine: `${cantidad} ${unidad} ${descripcion} ${valorUnitario}`,
    };
  });

  const fechaServicioDetectada = items.find((it) => it.fechaServicioItem)?.fechaServicioItem;

  return {
    fileName,
    relativePath,
    tipoComprobante,
    serie,
    numero,
    numeroInt,
    serieNumero,
    fechaEmision,
    fechaServicioDetectada,
    rucEmisor,
    razonSocialEmisor,
    docCliente,
    razonSocialCliente,
    moneda,
    formaPago: /Credito/i.test(tagVal('PaymentMeansID') || '') ? 'CREDITO' : 'CONTADO',
    opGravada,
    igv,
    total,
    tasaIgvDetectada,
    docModificado,
    motivoNota,
    items,
    esOficialSunat: Boolean(serie && numero && total !== undefined),
    rawTextPreview: xmlText.slice(0, 600),
    fullText: xmlText,
  };
}

let workerInitialized = false;

interface PdfTextItemLike {
  str: string;
  transform: number[]; // [a, b, c, d, x, y]
}

/**
 * Lee un archivo PDF real en el navegador con pdfjs-dist, reconstruyendo las filas visuales
 * mediante coordenadas (Y, X) y liberando memoria del worker tras cada documento (apto para 500-2000+ PDFs).
 */
export async function parseSunatPdfFile(file: File, relativePath?: string): Promise<ParsedSunatPdf> {
  const relPath = relativePath || (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;

  if (file.name.toLowerCase().endsWith('.xml')) {
    try {
      const xmlText = await file.text();
      return parseSunatXmlText(xmlText, file.name, relPath);
    } catch {
      return parseSunatText('', file.name, relPath);
    }
  }

  let loadingTask: { promise: Promise<unknown>; destroy: () => Promise<void> } | null = null;
  let pdfDoc: { numPages: number; getPage: (n: number) => Promise<unknown>; destroy: () => Promise<void> } | null = null;

  try {
    const pdfjs = await import('pdfjs-dist');
    if (!workerInitialized) {
      const workerModule = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
      pdfjs.GlobalWorkerOptions.workerSrc = workerModule.default;
      workerInitialized = true;
    }

    const buffer = await file.arrayBuffer();
    const task = pdfjs.getDocument({ data: new Uint8Array(buffer) });
    loadingTask = task as unknown as { promise: Promise<unknown>; destroy: () => Promise<void> };
    const pdf = await task.promise;
    pdfDoc = pdf as unknown as {
      numPages: number;
      getPage: (n: number) => Promise<unknown>;
      destroy: () => Promise<void>;
    };

    // Leer hasta las primeras 6 páginas y SIEMPRE incluir la última página si tiene más de 6
    // (para nunca perder el Importe Total que va al pie de la última página en facturas extensas)
    const pageNumbers: number[] = [];
    const limitFirst = Math.min(pdf.numPages, 6);
    for (let p = 1; p <= limitFirst; p++) pageNumbers.push(p);
    if (pdf.numPages > limitFirst) pageNumbers.push(pdf.numPages);

    const allLines: string[] = [];

    for (const pageNum of pageNumbers) {
      const page = await pdf.getPage(pageNum);
      const content = await page.getTextContent();

      const positioned: Array<{ str: string; x: number; y: number }> = [];
      for (const item of content.items) {
        if ('str' in item && 'transform' in item) {
          const it = item as unknown as PdfTextItemLike;
          const text = (it.str || '').trim();
          if (!text) continue;
          const x = it.transform?.[4] ?? 0;
          const y = it.transform?.[5] ?? 0;
          positioned.push({ str: text, x, y });
        }
      }

      // Agrupar tokens por fila visual (misma coordenada Y con tolerancia de ±3.5 pt)
      positioned.sort((a, b) => b.y - a.y || a.x - b.x);
      const rows: Array<{ y: number; cells: Array<{ x: number; str: string }> }> = [];

      for (const tok of positioned) {
        const existingRow = rows.find((r) => Math.abs(r.y - tok.y) <= 3.5);
        if (existingRow) {
          existingRow.cells.push({ x: tok.x, str: tok.str });
        } else {
          rows.push({ y: tok.y, cells: [{ x: tok.x, str: tok.str }] });
        }
      }

      for (const row of rows) {
        row.cells.sort((a, b) => a.x - b.x);
        allLines.push(row.cells.map((c) => c.str).join(' '));
      }

      try {
        page.cleanup();
      } catch {
        // Ignorar si no aplica
      }
    }

    return parseSunatText(allLines.join('\n'), file.name, relPath);
  } catch {
    return parseSunatText('', file.name, relPath);
  } finally {
    try {
      if (pdfDoc) await pdfDoc.destroy();
    } catch {
      // ignore
    }
    try {
      if (loadingTask) await loadingTask.destroy();
    } catch {
      // ignore
    }
  }
}
