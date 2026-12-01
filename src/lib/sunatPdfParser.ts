import type { TipoComprobante } from '../types/sunat';
import { roundSunat } from './sunatMath';

export interface ParsedSunatItem {
  cantidad: number;
  unidadesReales: number; // Si Cantidad=1 pero glosa dice "4 CENAS ...", unidadesReales=4
  unidad: string;
  codigo?: string;
  descripcion: string;
  valorUnitario: number; // Sin IGV
  precioUnitarioConIgv: number; // Con IGV
  totalLineaEstimado: number;
  fechaServicioItem?: string; // YYYY-MM-DD si se detecta en la descripción
  rawLine: string;
}

export interface PdfPositionedCell {
  x: number;
  str: string;
}

export interface PdfVisualRow {
  page: number;
  y: number;
  cells: PdfPositionedCell[];
  text: string;
}

export interface ParsedSunatPdf {
  fileName: string;
  relativePath?: string;
  numPages?: number;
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
  cantidadItemsFacturados?: number; // Suma de columna Cantidad de ítems
  unidadesServicioDetectadas?: number; // Suma real de unidades/pax/cenas
  docModificado?: string; // ej. E001-001509 cuando es Nota de Crédito/Débito
  motivoNota?: string;
  observacion?: string;
  items: ParsedSunatItem[];
  esOficialSunat: boolean;
  esRelacionMultipagina?: boolean;
  visualRows?: PdfVisualRow[];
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
    /\b(\d{1,2})\s+DE\s+(ENERO|FEBRERO|MARZO|ABRIL|MAYO|JUNIO|JULIO|AGOSTO|SETIEMBRE|SEPTIEMBRE|OCTUBRE|NOVIEMBRE|DICIEMBRE)\s+(?:DEL?|DE\s+EL)?\s*(19\d{2}|20\d{2})\b/
  );
  if (mText) {
    const dd = mText[1].padStart(2, '0');
    const mm = MESES_ES_MAP[mText[2]];
    const yyyy = mText[3];
    if (mm) return `${yyyy}-${mm}-${dd}`;
  }

  // Patrón 2: "[Ref. ... - 2026-10-24]" o "SERVICIO 2026-10-24"
  const mIso = upper.match(/(?:SERVICIO|CONSUMO|FECHA|REF\.?[^)\]]*?)\s*(20\d{2}-\d{2}-\d{2})/);
  if (mIso) return mIso[1];

  const mSlash = upper.match(/(?:SERVICIO|CONSUMO)\s*[:\-]?\s*(\d{1,2})[\/\-](\d{1,2})[\/\-](20\d{2})/);
  if (mSlash) {
    return `${mSlash[3]}-${mSlash[2].padStart(2, '0')}-${mSlash[1].padStart(2, '0')}`;
  }

  return undefined;
}

/**
 * Parsea números en formato peruano/internacional ("14,775.00", "1.250,50", "S/ 15.00", "13.5747").
 */
export function parseFlexibleNumber(str?: string | number | null): number | undefined {
  if (str === null || str === undefined) return undefined;
  if (typeof str === 'number') return Number.isFinite(str) ? str : undefined;
  let cleaned = String(str)
    .replace(/(?:S\/\.?|PEN|SOLES|US\$|USD|\$)/gi, '')
    .trim();
  if (!cleaned) return undefined;

  const isNeg = cleaned.startsWith('-') || /^\(.*\)$/.test(cleaned);
  cleaned = cleaned.replace(/[^\d.,]/g, '');
  if (!cleaned) return undefined;

  // Detectar si usa coma decimal europea/latina: ej. "1.250,00" o "150,50"
  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');
  if (lastComma > lastDot) {
    const decimalsAfterComma = cleaned.length - lastComma - 1;
    if (decimalsAfterComma >= 1 && decimalsAfterComma <= 6 && (lastDot >= 0 || decimalsAfterComma !== 3)) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else {
    cleaned = cleaned.replace(/,/g, '');
  }

  const n = parseFloat(cleaned);
  if (!Number.isFinite(n)) return undefined;
  return isNeg ? -n : n;
}

/**
 * Detecta unidades reales si la columna Cantidad fue 1.00 pero la descripción indica explícitamente "4 CENAS ...", "6 PAX ...", etc.
 */
export function inferUnidadesRealesFromDescripcion(cantidadCol: number, descripcion: string): number {
  if (cantidadCol !== 1 || !descripcion) return cantidadCol;
  const m = descripcion
    .trim()
    .match(/^(\d{1,4})\s+(?:CENAS?|ALMUERZOS?|DESAYUNOS?|MEN[ÚU]S?|PLATOS?|PAX|PASAJEROS?|PERSONAS?|ENTRADAS?|SERVICIOS?|UNIDADES?)\b/i);
  if (m) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1 && n <= 2000) return n;
  }
  return cantidadCol;
}

const KNOWN_UNITS_REGEX =
  /^(?:UNIDAD(?:ES)?|UNID\.?|UND\.?|NIU|ZZ|SERVICIO(?:S)?|SRV|GLOBAL|GLB|CAJA(?:S)?|CJ|PAQUETE(?:S)?|PK|KG|KGM|LT|LTR|GAL|GLL|HORA(?:S)?|HUR|DIA(?:S)?|DAY|MES(?:ES)?|MON|BOLSA|BG|BOTELLA|BO|PLATO|MENU|PORCION|PAR|DOCENA|DZN|MTR|MTK|PZA|PIEZA|KIT|SET|U)$/i;

/**
 * Extrae líneas de detalle (Cantidad, Unidad, Descripción, Valor/Precio Unitario) de comprobantes SUNAT SEE-SOL,
 * Nubefact, Efact, Bizlinks, Alegra, Odoo y tickets 80mm, reconstruyendo descripciones multilínea completas.
 */
function extractSunatItems(
  lines: string[],
  tasaDecimal: number,
  comprobanteTotal?: number
): ParsedSunatItem[] {
  const items: ParsedSunatItem[] = [];

  const headerTableStartRegex =
    /\b(?:CANTIDAD|CANT\.?)\b.*\b(?:DESCRIPCI[ÓO]N|DETALLE|CONCEPTO)\b|\b(?:DESCRIPCI[ÓO]N|CONCEPTO)\b.*\b(?:CANT\.?|CANTIDAD|P\.?\s*UNIT|IMPORTE)\b/i;

  const skipHeaderRegex =
    /^(?:ITEM\s+)?(?:CANTIDAD|CANT\.?|CODIGO|C[ÓO]D\.?|UNIDAD(?:\s+DE)?(?:\s+MEDIDA)?|U\.?M\.?|DESCRIPCI[ÓO]N|VALOR\s+UNITARIO|PRECIO\s+UNITARIO|P\.?\s*UNIT\.?|SUB\s*TOTAL|OP\.?\s*GRAVADA|I\.?G\.?V\.?|IMPORTE\s+TOTAL|FECHA\s+DE|SE[ÑN]OR|RUC\s*:|DNI\s*:|TIPO\s+DE\s+MONEDA|FORMA\s+DE\s+PAGO|ESTABLECIMIENTO|OBSERVACI[ÓO]N\s*:)/i;

  const stopItemsSectionRegex =
    /^(?:VALOR\s+DE\s+VENTA\s+DE\s+OPERACIONES\s+GRATUITAS|SUB\s*TOTAL\s*VENTAS|OP\.?\s*GRAVADA(?:S)?\s*:?|OP\.?\s*EXONERADA(?:S)?\s*:?|OP\.?\s*INAFECTA(?:S)?\s*:?|ANTICIPOS\s*:|DESCUENTOS\s*:|VALOR\s+VENTA\s*:|SON\s*:|IMPORTE\s+TOTAL\s*:?|TOTAL\s+A\s+PAGAR|TOTAL\s+VENTA|ESTA\s+ES\s+UNA\s+REPRESENTACI[ÓO]N|REPRESENTACI[ÓO]N\s+IMPRESA|RESUMEN\s*:|HASH\s*:)/i;

  const numToken = `(?:S\\/\\.?|US\\$|\\$)?\\s*(?:\\d{1,3}(?:,\\d{3})+\\.\\d{2,10}|\\d+\\.\\d{2,10})`;

  // Patrón A (SUNAT SEE-SOL y OSE clásico, soporta de 1 hasta 5 columnas numéricas al final):
  // "[Idx?] [Cant] [Unidad] [Codigo?] [Descripcion] [Num1] [Num2?] [Num3?] [Num4?] [Num5?]"
  const solFlexRegex = new RegExp(
    `^(?:\\d{1,3}\\s+)?(\\d+(?:[.,]\\d{1,4})?)\\s+([A-ZÁÉÍÓÚÑ0-9./-]{1,16})\\s+(.+?)\\s+(${numToken})(?:\\s+(${numToken}))?(?:\\s+(${numToken}))?(?:\\s+(${numToken}))?(?:\\s+(${numToken}))?\\s*$`,
    'i'
  );

  // Patrón B (Código alfanumérico primero: "COD-01 4.00 NIU DESCRIPCION 22.62 100.00")
  const codeFirstRegex = new RegExp(
    `^([A-Z0-9][A-Z0-9._-]{1,18})\\s+(\\d+(?:[.,]\\d{1,4})?)\\s+([A-ZÁÉÍÓÚÑ0-9./]{1,14})\\s+(.+?)\\s+(${numToken})(?:\\s+(${numToken}))?(?:\\s+(${numToken}))?(?:\\s+(${numToken}))?\\s*$`,
    'i'
  );

  // Patrón C (Descripción primero, luego Cantidad, P.Unit y Total: "[Idx?] [Descripcion] [Cant] [Unidad?] [P.Unit] [Total]")
  const descFirstRegex = new RegExp(
    `^(?:\\d{1,3}\\s+)?([A-ZÁÉÍÓÚÑ][^\\d]{3,}?.*?)\\s+(\\d+(?:\\.\\d{1,4})?)(?:\\s+([A-Z]{2,10}))?\\s+(${numToken})\\s+(${numToken})\\s*$`,
    'i'
  );

  // Pre-fusión para OCR donde "1.00 UNIDAD DESCRIPCION..." quedó arriba y "13.574 0.00" quedó abajo
  const startItemWithoutPriceRegex =
    /^(\d+(?:[.,]\d{1,4})?)\s+(UNIDAD(?:ES)?|UNID\.?|NIU|ZZ|SERVICIO|GLOBAL|CAJA|PAQUETE|KG|LT|GAL|HORA|DIA|MES|BOLSA|BOTELLA|PLATO|MENU|PORCION)\s+(.+)$/i;
  const trailingPricesOnlyRegex = new RegExp(
    `^(${numToken})(?:\\s+(${numToken}))?(?:\\s+(${numToken}))?(?:\\s+(${numToken}))?\\s*$`,
    'i'
  );

  const mergedLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i].trim();
    if (!cur) continue;
    if (!solFlexRegex.test(cur) && !codeFirstRegex.test(cur) && startItemWithoutPriceRegex.test(cur)) {
      let combined = cur;
      let j = i + 1;
      let consumed = false;
      while (j < lines.length && j <= i + 5) {
        const nxt = lines[j].trim();
        if (!nxt || stopItemsSectionRegex.test(nxt)) break;
        combined = `${combined} ${nxt}`;
        if (trailingPricesOnlyRegex.test(nxt) || solFlexRegex.test(combined)) {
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

  let seenTableHeader = false;
  let canAppendContinuation = false;

  for (const rawLine of mergedLines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (headerTableStartRegex.test(line)) {
      seenTableHeader = true;
      canAppendContinuation = false;
      continue;
    }

    if (stopItemsSectionRegex.test(line)) {
      canAppendContinuation = false;
      continue;
    }

    if (skipHeaderRegex.test(line)) {
      canAppendContinuation = false;
      continue;
    }

    if (
      /(?:SUB\s*TOTAL|OP\.?\s*GRAVADA|IMPORTE\s+TOTAL|TOTAL\s+VENTA|TOTAL\s+A\s+PAGAR|DESCUENTOS\s+TOTALES|ANTICIPOS\s*:|OTROS\s+CARGOS\s*:|ICBPER\s*:|MONTO\s+DE\s+REDONDEO|OTROS\s+TRIBUTOS)/i.test(
        line
      )
    ) {
      canAppendContinuation = false;
      continue;
    }

    let cantidad: number | undefined;
    let unidad = 'NIU';
    let codigo: string | undefined;
    let descripcion = '';
    let nums: number[] = [];

    const mSol = line.length >= 8 ? line.match(solFlexRegex) : null;
    if (mSol && (KNOWN_UNITS_REGEX.test(mSol[2]) || seenTableHeader)) {
      cantidad = parseFlexibleNumber(mSol[1]);
      unidad = mSol[2].toUpperCase();
      descripcion = mSol[3].trim();
      nums = [mSol[4], mSol[5], mSol[6], mSol[7], mSol[8]]
        .map((x) => parseFlexibleNumber(x))
        .filter((x): x is number => x !== undefined);
    } else {
      const mCode = line.length >= 10 ? line.match(codeFirstRegex) : null;
      if (mCode && KNOWN_UNITS_REGEX.test(mCode[3])) {
        codigo = mCode[1];
        cantidad = parseFlexibleNumber(mCode[2]);
        unidad = mCode[3].toUpperCase();
        descripcion = mCode[4].trim();
        nums = [mCode[5], mCode[6], mCode[7], mCode[8]]
          .map((x) => parseFlexibleNumber(x))
          .filter((x): x is number => x !== undefined);
      } else if (seenTableHeader) {
        const mDesc = line.match(descFirstRegex);
        if (mDesc && (!mDesc[3] || KNOWN_UNITS_REGEX.test(mDesc[3]))) {
          descripcion = mDesc[1].trim();
          cantidad = parseFlexibleNumber(mDesc[2]);
          unidad = (mDesc[3] || 'NIU').toUpperCase();
          nums = [mDesc[4], mDesc[5]]
            .map((x) => parseFlexibleNumber(x))
            .filter((x): x is number => x !== undefined);
        }
      }
    }

    if (!cantidad || cantidad <= 0 || cantidad > 100_000 || nums.length === 0 || descripcion.length < 2 || /^\d{2}\/\d{2}\/\d{4}/.test(line)) {
      if (
        canAppendContinuation &&
        items.length > 0 &&
        line.length >= 2 &&
        line.length <= 160 &&
        !/^(?:RUC\s*:|FECHA\s+DE|PAGINA\s+\d|PÁGINA\s+\d|\d{2}\/\d{2}\/\d{4}\s*$)/i.test(line)
      ) {
        const last = items[items.length - 1];
        last.descripcion = `${last.descripcion} ${line}`.replace(/\s+/g, ' ').trim();
        last.unidadesReales = inferUnidadesRealesFromDescripcion(last.cantidad, last.descripcion);
        last.fechaServicioItem = extractServiceDateFromText(last.descripcion) || last.fechaServicioItem;
      } else {
        canAppendContinuation = false;
      }
      continue;
    }

    // Determinar inteligentemente si nums[0] es Valor Unitario (sin IGV) o Precio Unitario (con IGV)
    const firstPositive = nums.find((n) => n > 0) ?? nums[0];
    const lastPositive = [...nums].reverse().find((n) => n > 0) ?? firstPositive;

    let valorUnitario = firstPositive;
    let precioUnitarioConIgv = roundSunat(valorUnitario * (1 + tasaDecimal), 4);
    let totalLineaEstimado = roundSunat(precioUnitarioConIgv * cantidad, 2);

    // Si en el PDF vienen tanto V.U. como P.U. y Total (ej. [22.62, 25.00, 100.00]) o el precio impreso ya incluye IGV:
    if (nums.length >= 2 && lastPositive > 0) {
      // Caso PSE donde imprimen [P.Unit con IGV, Total con IGV]: ej. cant=4, nums=[25.00, 100.00]
      if (
        Math.abs(firstPositive * cantidad - lastPositive) <= 0.06 &&
        comprobanteTotal !== undefined &&
        Math.abs(lastPositive - comprobanteTotal) <= 0.06
      ) {
        precioUnitarioConIgv = firstPositive;
        valorUnitario = tasaDecimal > 0 ? roundSunat(precioUnitarioConIgv / (1 + tasaDecimal), 6) : precioUnitarioConIgv;
        totalLineaEstimado = roundSunat(lastPositive, 2);
      } else if (
        // Caso SUNAT SOL: [13.574, 0.00] donde el segundo número es ICBPER = 0.00
        nums.length === 2 &&
        nums[1] === 0
      ) {
        valorUnitario = nums[0];
        precioUnitarioConIgv = roundSunat(valorUnitario * (1 + tasaDecimal), 4);
        totalLineaEstimado = roundSunat(precioUnitarioConIgv * cantidad, 2);
      } else if (Math.abs(lastPositive - valorUnitario * cantidad) <= Math.max(1.5, lastPositive * 0.08)) {
        // Última columna es Valor Venta de línea (sin IGV)
        totalLineaEstimado = roundSunat(lastPositive * (1 + tasaDecimal), 2);
      } else if (Math.abs(lastPositive - precioUnitarioConIgv * cantidad) <= Math.max(1.5, lastPositive * 0.08)) {
        // Última columna ya es Total de línea (con IGV)
        totalLineaEstimado = roundSunat(lastPositive, 2);
      }
    } else if (
      nums.length === 1 &&
      comprobanteTotal !== undefined &&
      tasaDecimal > 0 &&
      Math.abs(firstPositive * cantidad - comprobanteTotal) <= 0.05 &&
      Math.abs(firstPositive * cantidad * (1 + tasaDecimal) - comprobanteTotal) > 0.5
    ) {
      // Un único precio en ticket térmico que ya incluye IGV
      precioUnitarioConIgv = firstPositive;
      valorUnitario = roundSunat(precioUnitarioConIgv / (1 + tasaDecimal), 6);
      totalLineaEstimado = roundSunat(firstPositive * cantidad, 2);
    }

    const unidadesReales = inferUnidadesRealesFromDescripcion(cantidad, descripcion);

    items.push({
      cantidad,
      unidadesReales,
      unidad,
      codigo,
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

function matchLabeledAmount(normalized: string, labelPattern: string): number | undefined {
  const re = new RegExp(
    `(?:${labelPattern})\\s*(?:\\([\\d.,%\\s]+\\))?\\s*(?:SOLES|PEN|D[ÓO]LARES|USD)?\\s*[:\\-]?\\s*(?:S\\/\\.?|US\\$|\\$|PEN|USD)?\\s*([\\d,]+\\.\\d{2}|\\d{1,3}(?:\\.\\d{3})+,\\d{2})`,
    'im'
  );
  const m = normalized.match(re);
  if (m) return parseFlexibleNumber(m[1]);

  // Fallback si el monto saltó a la línea inmediatamente siguiente (típico en tickets 80mm o cajas estrechas)
  const reMultiline = new RegExp(
    `(?:${labelPattern})\\s*[:\\-]?\\s*\\n\\s*(?:S\\/\\.?|US\\$|\\$)?\\s*([\\d,]+\\.\\d{2})`,
    'im'
  );
  const m2 = normalized.match(reMultiline);
  return m2 ? parseFlexibleNumber(m2[1]) : undefined;
}

/**
 * Extrae metadatos e ítems de un comprobante electrónico peruano (Portal SUNAT SOL, Nubefact, OSE/PSE, Ticket 80mm)
 * o identifica si el PDF es una Relación/Listado multipágina de registros.
 */
export function parseSunatText(
  rawText: string,
  fileName: string,
  relativePath?: string,
  visualRows?: PdfVisualRow[],
  numPages?: number
): ParsedSunatPdf {
  const rawLines = rawText
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  const normalized = rawLines.join('\n');
  const upper = normalized.toUpperCase();

  // Detectar si es un PDF de Relación / Listado de facturación (como el de 14 páginas / 262 registros)
  const esRelacionMultipagina =
    /RELACI[ÓO]N\s+DE\s+DESCRIPCIONES\s+PARA\s+FACTURACI[ÓO]N|LISTADO\s+COMPLETO\s+LISTO\s+PARA\s+(?:COPIAR|EMISI[ÓO]N)|DESCRIPCI[ÓO]N\s+PARA\s+SUNAT\s*\(COPIAR/i.test(
      upper
    );

  // 1. Tipo de comprobante
  let tipoComprobante: TipoComprobante | undefined;
  if (!esRelacionMultipagina) {
    if (/NOTA\s+DE\s+CR[ÉE]DITO/.test(upper) || /PDF-NC|NOTA[_-\s]*CREDITO/i.test(fileName)) tipoComprobante = '07';
    else if (/NOTA\s+DE\s+D[ÉE]BITO/.test(upper) || /PDF-ND|NOTA[_-\s]*DEBITO/i.test(fileName)) tipoComprobante = '08';
    else if (/BOLETA\s+DE\s+VENTA/.test(upper) || /PDF-BOLETA|EB\d{2}|B\d{3}/i.test(fileName))
      tipoComprobante = '03';
    else if (/FACTURA\s+ELECTR[ÓO]NICA/.test(upper) || /PDF-FACTURA|PDF-DOC-E0|E0\d{2}|F\d{3}/i.test(fileName))
      tipoComprobante = '01';
  }

  // 2. Serie y Número (E001-123, EB01-456, F001-00000123, B001-000123, etc.)
  let serie: string | undefined;
  let numero: string | undefined;
  if (!esRelacionMultipagina) {
    const serieRegex = /\b([EFB][A-Z0-9]{3})\s*[-–]\s*0*(\d{1,8})\b/i;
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
  }

  const numeroInt = numero && /^\d+$/.test(numero) ? parseInt(numero, 10) : undefined;
  const serieNumero = serie && numero ? `${serie}-${numero.padStart(6, '0')}` : undefined;

  // Documento modificado cuando es Nota de Crédito (07) o Nota de Débito (08)
  let docModificado: string | undefined;
  let motivoNota: string | undefined;
  if (tipoComprobante === '07' || tipoComprobante === '08') {
    const allSeriesMatches = Array.from(normalized.matchAll(/\b([EFB][A-Z0-9]{3})\s*[-–]\s*0*(\d{1,8})\b/gi));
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
    /Fecha\s+(?:de\s+)?Emisi[óo]n\s*[:\-]?\s*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}|\d{4}-\d{2}-\d{2})/i
  );
  const fechaAnyMatch = !esRelacionMultipagina ? normalized.match(/\b(\d{2}\/\d{2}\/\d{4})\b/) : null;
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
  const parsedFromFile = extractSerieNumeroFromFileName(fileName);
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
    /(?:Se[ñn]or(?:\(es\))?|Cliente|Adquirente|Raz[óo]n\s+Social)[\s\S]{0,180}?(?:RUC|DNI|DOC\.?\s*(?:DE\s+)?IDENTIDAD|NRO\.?\s*DOC\.?)\s*[:\-]?\s*(\d{8,11})/i
  );
  if (rucClienteMatch) {
    docCliente = rucClienteMatch[1];
  } else {
    const distinctRuc = allRucs.find((r) => r !== rucEmisor);
    if (distinctRuc) {
      docCliente = distinctRuc;
    } else {
      const dniMatch = normalized.match(/\b(?:DNI|DOC\.?\s*IDENTIDAD)\s*[:\-]?\s*(\d{8})\b/i);
      if (dniMatch) docCliente = dniMatch[1];
    }
  }

  // 5. Razón Social del Cliente
  let razonSocialCliente: string | undefined;
  const clientMatch = normalized.match(
    /(?:Se[ñn]or(?:\(es\))?|Adquirente|Cliente|Denominaci[óo]n)\s*[:\-]\s*([^\n\r]{2,120})/i
  );
  if (clientMatch) {
    razonSocialCliente = clientMatch[1]
      .replace(
        /(?:RUC|DNI|Fecha|Direcci[óo]n|Tipo\s+de\s+Moneda|Moneda|Forma\s+de\s+pago|Condici[óo]n\s+de\s+pago|Gu[íi]a\s+de\s+Remisi[óo]n).*$/i,
        ''
      )
      .trim();
  }

  // 6. Moneda y Forma de Pago
  const moneda: 'PEN' | 'USD' = /D[ÓO]LARES|(?:\bMONEDA\s*[:\-]?\s*USD\b)|\bUS\$/i.test(upper) ? 'USD' : 'PEN';
  const formaPago: 'CONTADO' | 'CREDITO' = /(?:FORMA|CONDICI[ÓO]N)\s+DE\s+PAGO\s*[:\-]?\s*CR[ÉE]DITO/i.test(upper)
    ? 'CREDITO'
    : 'CONTADO';

  // Observación
  let observacion: string | undefined;
  const obsMatch = normalized.match(/Observaci[óo]n(?:es)?\s*[:\-]\s*([^\n\r]{2,140})/i);
  if (obsMatch) {
    const candidate = obsMatch[1].replace(/^(?:Cantidad|Unidad\s+Medida|Forma\s+de\s+pago).*$/i, '').trim();
    if (candidate) observacion = candidate;
  }

  // 7. Montos (Total, IGV, Op. Gravada / Subtotal, Exonerada, Inafecta, Gratuita, Descuentos, ICBPER, Otros)
  const total = !esRelacionMultipagina
    ? matchLabeledAmount(
        normalized,
        'Importe\\s+Total|Total\\s+a\\s+Pagar|Total\\s+Venta|Total\\s+Comprobante|Total\\s+Documento|Precio\\s+Venta'
      )
    : undefined;

  const igv = !esRelacionMultipagina
    ? matchLabeledAmount(normalized, '\\bI\\.?G\\.?V\\.?')
    : undefined;

  const subRaw = !esRelacionMultipagina
    ? matchLabeledAmount(
        normalized,
        'Op\\.?\\s*Gravada(?:s)?|Operaciones\\s+Gravadas|Sub\\s*Total\\s*Ventas|Valor\\s*Venta(?!\\s+de\\s+Operaciones\\s+Gratuitas)'
      )
    : undefined;

  const opExonerada = !esRelacionMultipagina
    ? matchLabeledAmount(normalized, 'Op\\.?\\s*Exonerada(?:s)?|Operaciones\\s+Exoneradas')
    : undefined;
  const opInafecta = !esRelacionMultipagina
    ? matchLabeledAmount(normalized, 'Op\\.?\\s*Inafecta(?:s)?|Operaciones\\s+Inafectas')
    : undefined;
  const opGratuita = !esRelacionMultipagina
    ? matchLabeledAmount(normalized, 'Operaciones\\s+Gratuitas|Op\\.?\\s*Gratuita(?:s)?')
    : undefined;
  const descuentos = !esRelacionMultipagina
    ? matchLabeledAmount(normalized, 'Descuentos(?:\\s+Totales)?')
    : undefined;
  const icbper = !esRelacionMultipagina ? matchLabeledAmount(normalized, 'ICBPER') : undefined;
  const otrosCargos = !esRelacionMultipagina
    ? matchLabeledAmount(normalized, 'Otros\\s+Cargos')
    : undefined;

  const opGravada =
    subRaw ??
    (total !== undefined && igv !== undefined && total >= igv
      ? roundSunat(total - igv - (opExonerada || 0) - (opInafecta || 0), 2)
      : undefined);

  // 8. Tasa IGV real detectada del PDF
  let tasaIgvDetectada: number | undefined;
  if (opGravada && opGravada > 0 && igv !== undefined) {
    const rawPct = (igv / opGravada) * 100;
    if (Math.abs(rawPct - 18) < 0.65) tasaIgvDetectada = 18;
    else if (Math.abs(rawPct - 10.5) < 0.55) tasaIgvDetectada = 10.5;
    else if (Math.abs(rawPct - 10) < 0.4) tasaIgvDetectada = 10;
    else if (Math.abs(rawPct - 15) < 0.5) tasaIgvDetectada = 15;
    else if (rawPct < 0.2) tasaIgvDetectada = 0;
    else tasaIgvDetectada = roundSunat(rawPct, 2);
  } else if (total !== undefined && igv !== undefined && total > igv) {
    const baseEst = total - igv;
    const rawPct = baseEst > 0 ? (igv / baseEst) * 100 : 18;
    if (Math.abs(rawPct - 18) < 0.65) tasaIgvDetectada = 18;
    else if (Math.abs(rawPct - 10.5) < 0.55) tasaIgvDetectada = 10.5;
    else tasaIgvDetectada = roundSunat(rawPct, 2);
  }

  const tasaDecimal = (tasaIgvDetectada ?? 18) / 100;

  // 9. Extracción de ítems / líneas de detalle con cantidad real y valor unitario
  const items = !esRelacionMultipagina ? extractSunatItems(rawLines, tasaDecimal, total) : [];

  const cantidadItemsFacturados =
    items.length > 0 ? roundSunat(items.reduce((acc, it) => acc + it.cantidad, 0), 4) : undefined;
  const unidadesServicioDetectadas =
    items.length > 0 ? roundSunat(items.reduce((acc, it) => acc + it.unidadesReales, 0), 4) : undefined;

  // 10. Fecha de servicio real detectada
  const fechaServicioDetectada = !esRelacionMultipagina
    ? items.find((it) => it.fechaServicioItem)?.fechaServicioItem ||
      extractServiceDateFromText(observacion || '') ||
      extractServiceDateFromText(normalized)
    : undefined;

  const esOficialSunat =
    !esRelacionMultipagina &&
    Boolean(serie && numero && total !== undefined && Number.isFinite(total));

  return {
    fileName,
    relativePath,
    numPages,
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
    cantidadItemsFacturados,
    unidadesServicioDetectadas,
    docModificado,
    motivoNota,
    observacion,
    items,
    esOficialSunat,
    esRelacionMultipagina,
    visualRows,
    rawTextPreview: normalized.slice(0, 600),
    fullText: normalized,
  };
}

/**
 * Lee un XML UBL 2.1 de SUNAT (Factura, Boleta, Nota de Crédito/Débito) con 100% de sus ítems y cantidades.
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

  // Tomar el ID de nivel raíz (antes de Signature / AccountingSupplierParty)
  const headerSlice = xmlText.split(/<(?:[a-zA-Z0-9]+:)?AccountingSupplierParty/i)[0] || xmlText;
  const rawId = tagVal('ID', headerSlice) || tagVal('ID') || '';
  const idMatch = rawId.match(/^([A-Z0-9]{4})-0*(\d{1,8})$/i);
  const fromFile = extractSerieNumeroFromFileName(fileName);
  const serie = idMatch ? idMatch[1].toUpperCase() : fromFile?.serie;
  const numero = idMatch ? idMatch[2].replace(/^0+/, '') || '0' : fromFile?.numero;
  const numeroInt = numero && /^\d+$/.test(numero) ? parseInt(numero, 10) : undefined;
  const serieNumero = serie && numero ? `${serie}-${numero.padStart(6, '0')}` : undefined;

  const fechaEmision = tagVal('IssueDate', headerSlice) || tagVal('IssueDate');
  const monedaRaw = tagVal('DocumentCurrencyCode', headerSlice) || 'PEN';
  const moneda: 'PEN' | 'USD' = monedaRaw.toUpperCase() === 'USD' ? 'USD' : 'PEN';

  const supplierBlock = tagVal('AccountingSupplierParty') || '';
  const customerBlock = tagVal('AccountingCustomerParty') || '';
  const rucEmisor = tagVal('ID', supplierBlock) || fromFile?.rucFile;
  const razonSocialEmisor = tagVal('RegistrationName', supplierBlock);
  const docCliente = tagVal('ID', customerBlock);
  const razonSocialCliente = tagVal('RegistrationName', customerBlock);

  const legalMonetary = tagVal('LegalMonetaryTotal') || tagVal('RequestedMonetaryTotal') || '';
  const total = parseFlexibleNumber(tagVal('PayableAmount', legalMonetary));
  const opGravada = parseFlexibleNumber(tagVal('LineExtensionAmount', legalMonetary));
  const igv = parseFlexibleNumber(tagVal('TaxAmount'));

  let tasaIgvDetectada: number | undefined;
  const pctXml = parseFlexibleNumber(tagVal('Percent'));
  if (pctXml !== undefined) tasaIgvDetectada = pctXml;
  else if (opGravada && opGravada > 0 && igv !== undefined) {
    const rawPct = (igv / opGravada) * 100;
    tasaIgvDetectada = Math.abs(rawPct - 10.5) < 0.55 ? 10.5 : Math.abs(rawPct - 18) < 0.65 ? 18 : roundSunat(rawPct, 2);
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
    const cantidad =
      parseFlexibleNumber(
        tagVal('InvoicedQuantity', blk) || tagVal('CreditedQuantity', blk) || tagVal('DebitedQuantity', blk)
      ) || 1;
    const unitMatch = blk.match(/unitCode="([^"]+)"/i);
    const unidad = (unitMatch?.[1] || 'NIU').toUpperCase();
    const descripcion = tagVal('Description', tagVal('Item', blk) || blk) || 'SERVICIO';
    const valorUnitario = parseFlexibleNumber(tagVal('PriceAmount', tagVal('Price', blk) || '')) || 0;
    const precioRef = parseFlexibleNumber(tagVal('PriceAmount', tagVal('AlternativeConditionPrice', blk) || ''));
    const precioUnitarioConIgv = precioRef ?? roundSunat(valorUnitario * (1 + tasaDecimal), 4);
    const lineExt = parseFlexibleNumber(tagVal('LineExtensionAmount', blk)) ?? valorUnitario * cantidad;
    const totalLineaEstimado = roundSunat(lineExt * (1 + tasaDecimal), 2);
    const unidadesReales = inferUnidadesRealesFromDescripcion(cantidad, descripcion);
    return {
      cantidad,
      unidadesReales,
      unidad,
      descripcion,
      valorUnitario,
      precioUnitarioConIgv,
      totalLineaEstimado,
      fechaServicioItem: extractServiceDateFromText(descripcion),
      rawLine: `${cantidad} ${unidad} ${descripcion} ${valorUnitario}`,
    };
  });

  const cantidadItemsFacturados =
    items.length > 0 ? roundSunat(items.reduce((acc, it) => acc + it.cantidad, 0), 4) : undefined;
  const unidadesServicioDetectadas =
    items.length > 0 ? roundSunat(items.reduce((acc, it) => acc + it.unidadesReales, 0), 4) : undefined;
  const fechaServicioDetectada = items.find((it) => it.fechaServicioItem)?.fechaServicioItem;

  return {
    fileName,
    relativePath,
    numPages: 1,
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
    cantidadItemsFacturados,
    unidadesServicioDetectadas,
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
 * Extrae el 100% de las páginas (1..numPages sin truncar jamás páginas intermedias) de un archivo PDF,
 * reconstruyendo cada fila visual por coordenadas (Y, X) y liberando memoria tras cada página.
 */
export async function extractAllPdfVisualRows(file: File): Promise<{
  numPages: number;
  visualRows: PdfVisualRow[];
  fullText: string;
}> {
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

    const visualRows: PdfVisualRow[] = [];

    // Leer ABSOLUTAMENTE TODAS LAS PÁGINAS del documento (1 a numPages)
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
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
      const pageRows: Array<{ y: number; cells: PdfPositionedCell[] }> = [];

      for (const tok of positioned) {
        const existingRow = pageRows.find((r) => Math.abs(r.y - tok.y) <= 3.5);
        if (existingRow) {
          existingRow.cells.push({ x: tok.x, str: tok.str });
        } else {
          pageRows.push({ y: tok.y, cells: [{ x: tok.x, str: tok.str }] });
        }
      }

      for (const row of pageRows) {
        row.cells.sort((a, b) => a.x - b.x);
        visualRows.push({
          page: pageNum,
          y: row.y,
          cells: row.cells,
          text: row.cells.map((c) => c.str).join(' '),
        });
      }

      try {
        page.cleanup();
      } catch {
        // ignore
      }
    }

    return {
      numPages: pdf.numPages,
      visualRows,
      fullText: visualRows.map((r) => r.text).join('\n'),
    };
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

/**
 * Lee un archivo PDF o XML real en el navegador leyendo el 100% de sus páginas, filas e ítems.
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

  try {
    const { numPages, visualRows, fullText } = await extractAllPdfVisualRows(file);
    return parseSunatText(fullText, file.name, relPath, visualRows, numPages);
  } catch {
    return parseSunatText('', file.name, relPath);
  }
}
