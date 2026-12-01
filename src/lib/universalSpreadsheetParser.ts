import * as XLSX from 'xlsx';
import { parseFlexibleNumber } from './sunatPdfParser';
import { roundSunat } from './sunatMath';
import { getHoyPeruISO } from './sunatValidators';

export interface UniversalNormalizedRow {
  sheetName: string;
  rowNumber: number;
  reciboNota: string;
  serieNumero?: string;
  fechaISO: string;
  fechaDisplay: string;
  alertaFecha?: string;
  tipoComprobante?: '01' | '03' | '07' | '08';
  categoriaComensal?: 'PASAJERO' | 'GUIA';
  docCliente?: string;
  razonSocialCliente?: string;
  cantidad: number;
  descripcion: string;
  precioUnitario?: number;
  subtotal?: number;
  igv?: number;
  total?: number;
}

const MESES_CORTOS_MAP: Record<string, number> = {
  ENE: 1, ENERO: 1, JAN: 1,
  FEB: 2, FEBRERO: 2,
  MAR: 3, MARZO: 3,
  ABR: 4, ABRIL: 4, APR: 4,
  MAY: 5, MAYO: 5,
  JUN: 6, JUNIO: 6,
  JUL: 7, JULIO: 7,
  AGO: 8, AGOSTO: 8, AUG: 8,
  SET: 9, SEP: 9, SETIEMBRE: 9, SEPTIEMBRE: 9,
  OCT: 10, OCTUBRE: 10,
  NOV: 11, NOVIEMBRE: 11,
  DIC: 12, DICIEMBRE: 12, DEC: 12,
};

/**
 * Parsea cualquier representación de fecha de Excel (Date nativa, serial numérico como 45294,
 * DD/MM/YYYY, YYYY-MM-DD, "03-Ene-2024", "24 DE OCTUBRE DEL 2024") sin caer en el error M/D/YY.
 */
export function parseUniversalExcelDate(rawVal: unknown): {
  valid: boolean;
  fechaISO: string;
  fechaDisplay: string;
  year: number;
  month: number;
  day: number;
  alertaFecha?: string;
} {
  const hoy = getHoyPeruISO();
  const [hy, hm, hd] = hoy.split('-').map(Number);

  if (rawVal instanceof Date && !Number.isNaN(rawVal.getTime())) {
    const y = rawVal.getUTCFullYear();
    const m = rawVal.getUTCMonth() + 1;
    const d = rawVal.getUTCDate();
    return {
      valid: true,
      fechaISO: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      fechaDisplay: `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`,
      year: y,
      month: m,
      day: d,
      alertaFecha: y < 2018 || y > 2035 ? `Fecha inusual (${d}/${m}/${y}) en Excel.` : undefined,
    };
  }

  // Serial numérico de Excel (rango razonable: 1..75000; ej. 24 = 24/01/1900 error típico, 45294 = 03/01/2024)
  if (typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal >= 1 && rawVal <= 80000) {
    const serial = Math.floor(rawVal);
    // Ajuste clásico Lotus 1-2-3 de Excel (25569 = 1970-01-01)
    const utcDays = serial > 60 ? serial - 25569 : serial - 25568;
    const dt = new Date(utcDays * 86_400_000);
    const y = dt.getUTCFullYear();
    const m = dt.getUTCMonth() + 1;
    const d = dt.getUTCDate();
    const disp = `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
    return {
      valid: true,
      fechaISO: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      fechaDisplay: disp,
      year: y,
      month: m,
      day: d,
      alertaFecha:
        y < 2018 || y > 2035
          ? `Fecha sospechosa (${disp}) detectada en Excel (posible número serial o año mal digitado).`
          : undefined,
    };
  }

  const s = String(rawVal ?? '').trim().replace(/\*+$/, '');
  if (!s) {
    return {
      valid: false,
      fechaISO: hoy,
      fechaDisplay: `${String(hd).padStart(2, '0')}/${String(hm).padStart(2, '0')}/${hy}`,
      year: hy,
      month: hm,
      day: hd,
    };
  }

  // Si es string puramente numérico de 5 dígitos (serial Excel texto ej. "45294")
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    return parseUniversalExcelDate(parseFloat(s));
  }

  // YYYY-MM-DD o YYYY/MM/DD
  const ymd = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (ymd) {
    const y = parseInt(ymd[1], 10);
    const m = parseInt(ymd[2], 10);
    const d = parseInt(ymd[3], 10);
    const disp = `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
    return {
      valid: true,
      fechaISO: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      fechaDisplay: disp,
      year: y,
      month: m,
      day: d,
      alertaFecha: y < 2018 || y > 2035 ? `Fecha inusual (${disp}).` : undefined,
    };
  }

  // DD/MM/YYYY o DD-MM-YY
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmy) {
    let p1 = parseInt(dmy[1], 10);
    let p2 = parseInt(dmy[2], 10);
    let y = parseInt(dmy[3], 10);
    if (dmy[3].length === 2) y += 2000;
    // Si vino en formato US accidental M/D/YYYY donde p2 > 12 y p1 <= 12, invertir a D/M/YYYY
    if (p2 > 12 && p1 <= 12) {
      const tmp = p1;
      p1 = p2;
      p2 = tmp;
    }
    const disp = `${String(p1).padStart(2, '0')}/${String(p2).padStart(2, '0')}/${y}`;
    return {
      valid: p2 >= 1 && p2 <= 12 && p1 >= 1 && p1 <= 31,
      fechaISO: `${String(y).padStart(4, '0')}-${String(p2).padStart(2, '0')}-${String(p1).padStart(2, '0')}`,
      fechaDisplay: disp,
      year: y,
      month: p2,
      day: p1,
      alertaFecha:
        y < 2018 || y > 2035
          ? `Fecha con posible error de tipeo (${disp}). Verifica el año real.`
          : undefined,
    };
  }

  // DD-MMM-YYYY o "3 DE ENERO DEL 2024"
  const dText = s
    .toUpperCase()
    .match(/(\d{1,2})[\s\/\-]+(?:DE\s+)?([A-ZÁÉÍÓÚ]{3,10})[\s\/\-]*(?:DEL?\s+)?(\d{2,4})?/);
  if (dText && MESES_CORTOS_MAP[dText[2]]) {
    const d = parseInt(dText[1], 10);
    const m = MESES_CORTOS_MAP[dText[2]];
    let y = dText[3] ? parseInt(dText[3], 10) : hy;
    if (y < 100) y += 2000;
    const disp = `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
    return {
      valid: true,
      fechaISO: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      fechaDisplay: disp,
      year: y,
      month: m,
      day: d,
      alertaFecha: y < 2018 || y > 2035 ? `Fecha inusual (${disp}).` : undefined,
    };
  }

  return {
    valid: false,
    fechaISO: hoy,
    fechaDisplay: s,
    year: hy,
    month: hm,
    day: hd,
  };
}

interface ColumnMap {
  headerRowIdx: number;
  idxCol?: number;
  reciboCol?: number;
  serieCol?: number;
  numeroCol?: number;
  fechaCol?: number;
  tipoDocSunatCol?: number;
  tipoComensalCol?: number;
  docClienteCol?: number;
  clienteCol?: number;
  cantCol?: number;
  cantPasajeroCol?: number;
  cantGuiaCol?: number;
  descCol?: number;
  pUnitCol?: number;
  subtotalCol?: number;
  igvCol?: number;
  totalCol?: number;
}

function normHeader(cell: unknown): string {
  return String(cell ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Busca la fila de encabezados reales dentro de las primeras 35 filas de una hoja Excel
 * y mapea semánticamente cada columna sin importar el orden en que el usuario armó su cuadro.
 */
function detectHeaderMapping(rows: unknown[][]): ColumnMap | null {
  let bestScore = 0;
  let bestMap: ColumnMap | null = null;

  const limit = Math.min(rows.length, 35);
  for (let r = 0; r < limit; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;
    const nonEmpty = row.filter((c) => String(c ?? '').trim() !== '');
    if (nonEmpty.length < 2) continue;

    let score = 0;
    const map: ColumnMap = { headerRowIdx: r };

    row.forEach((rawCell, cIdx) => {
      const h = normHeader(rawCell);
      if (!h || h.length > 65) return;

      if ((h === '#' || h === 'N°' || h === 'NRO' || h === 'ITEM' || h === 'ORDEN') && map.idxCol === undefined) {
        map.idxCol = cIdx;
        score += 1;
        return;
      }
      if (/\b(?:RECIBO|BOLETA\s*INTERNA|NOTA|VOUCHER|TICKET|COMANDA|NRO\.?\s*RECIBO)\b/.test(h) && map.reciboCol === undefined) {
        map.reciboCol = cIdx;
        score += 3;
        return;
      }
      if (/^(?:SERIE|SERIE[-_\s]*NUMERO|COMPROBANTE(?:\s+SUNAT)?|FACTURA|NRO\.?\s*COMPROBANTE)$/.test(h) && map.serieCol === undefined) {
        map.serieCol = cIdx;
        score += 3;
        return;
      }
      if (/^(?:NUMERO|CORRELATIVO|NRO\.?\s*DOC)$/.test(h) && map.numeroCol === undefined && map.serieCol !== undefined) {
        map.numeroCol = cIdx;
        score += 2;
        return;
      }
      if (/\b(?:FECHA|F\.?\s*EMISION|F\.?\s*SERVICIO|F\.?\s*CONSUMO|DIA)\b/.test(h) && map.fechaCol === undefined) {
        map.fechaCol = cIdx;
        score += 3;
        return;
      }
      // Columnas separadas de cantidad Pasajeros vs Guías (muy común en cuadros de turismo/restaurantes)
      if (/\b(?:PASAJERO(?:S)?|PAX|ADULTO(?:S)?|TURISTA(?:S)?)\b/.test(h) && !/TARIFA|PRECIO|MONTO|TOTAL|IMPORTE|NOMBRE/.test(h)) {
        if (map.cantPasajeroCol === undefined) {
          map.cantPasajeroCol = cIdx;
          score += 3;
          return;
        }
      }
      if (/\b(?:GUIA(?:S)?|CONDUCTOR(?:ES)?|CHOFER(?:ES)?|G\/C|TC)\b/.test(h) && !/TARIFA|PRECIO|MONTO|TOTAL|IMPORTE|NOMBRE/.test(h)) {
        if (map.cantGuiaCol === undefined) {
          map.cantGuiaCol = cIdx;
          score += 3;
          return;
        }
      }
      if (/\b(?:CANTIDAD|CANT\.?|UNID\.?|UNIDADES|NRO\.?\s*CENAS|TOTAL\s*CENAS)\b/.test(h) && map.cantCol === undefined) {
        map.cantCol = cIdx;
        score += 3;
        return;
      }
      if (/\b(?:TIPO\s*(?:DE\s*)?COMPROBANTE|COD\.?\s*TIPO)\b/.test(h) && map.tipoDocSunatCol === undefined) {
        map.tipoDocSunatCol = cIdx;
        score += 2;
        return;
      }
      if (/^(?:TIPO|CATEGORIA|CONDICION|PERFIL)$/.test(h) && map.tipoComensalCol === undefined) {
        map.tipoComensalCol = cIdx;
        score += 2;
        return;
      }
      if (/\b(?:RUC|DNI|DOC\.?\s*CLIENTE|RUC\s*\/?\s*DNI|DOCUMENTO|NRO\.?\s*IDENTIDAD)\b/.test(h) && map.docClienteCol === undefined) {
        map.docClienteCol = cIdx;
        score += 3;
        return;
      }
      if (/\b(?:RAZON\s*SOCIAL|CLIENTE|AGENCIA|EMPRESA|ADQUIRENTE|SENOR)\b/.test(h) && map.clienteCol === undefined) {
        map.clienteCol = cIdx;
        score += 3;
        return;
      }
      if (/\b(?:DESCRIPCION|NOMBRE(?:S)?|PASAJERO(?:S)?\s*\/\s*GUIA|DETALLE|CONCEPTO|GLOSA|SERVICIO|COMENSAL(?:ES)?)\b/.test(h) && map.descCol === undefined) {
        map.descCol = cIdx;
        score += 3;
        return;
      }
      if (/\b(?:PRECIO\s*UNIT|P\.?\s*U\.?|P\.?\s*UNIT|VALOR\s*UNIT|V\.?\s*U\.?|TARIFA|COSTO\s*UNIT)\b/.test(h) && map.pUnitCol === undefined) {
        map.pUnitCol = cIdx;
        score += 2;
        return;
      }
      if (/\b(?:SUB\s*TOTAL|BASE\s*IMPONIBLE|OP\.?\s*GRAVADA|VALOR\s*VENTA)\b/.test(h) && map.subtotalCol === undefined) {
        map.subtotalCol = cIdx;
        score += 2;
        return;
      }
      if (/^(?:IGV|I\.G\.V\.?|IMPUESTO)(?:\s*\(.*\))?$/.test(h) && map.igvCol === undefined) {
        map.igvCol = cIdx;
        score += 2;
        return;
      }
      if (/\b(?:IMPORTE\s*TOTAL|TOTAL\s*VENTA|TOTAL\s*S\/|TOTAL|IMPORTE|MONTO)\b/.test(h)) {
        // Quedarse con la última columna de Total a la derecha (por si antes había Subtotal)
        map.totalCol = cIdx;
        score += 3;
      }
    });

    if (score > bestScore && score >= 5) {
      bestScore = score;
      bestMap = map;
    }
  }

  return bestMap;
}

function isSummaryOrFooterRow(row: unknown[]): boolean {
  const joined = row
    .map((c) => normHeader(c))
    .filter(Boolean)
    .join(' ');
  if (!joined) return true;
  if (
    /^(?:TOTAL(?:\s+GENERAL|\s+MES|\s+DIA|\s+PARCIAL|\s+VENTAS|\s+CORREGIDO)?|SUB\s*TOTAL|SUMA\s+TOTAL|RESUMEN|GRAN\s+TOTAL|SON\s*:|NOTAS\s+DE\s+CONTROL|CUADRE\s+CON\s+EL\s+TOTAL)\b/.test(
      joined
    )
  ) {
    return true;
  }
  // También si alguna de las primeras 3 celdas dice exactamente "TOTAL" o "TOTAL GENERAL"
  for (let i = 0; i < Math.min(4, row.length); i++) {
    const c = normHeader(row[i]);
    if (/^(?:TOTAL|TOTAL\s+GENERAL|SUBTOTAL|SUMA)$/.test(c)) return true;
  }
  return false;
}

/**
 * Parsea una hoja bidimensional (de Excel o CSV) devolviendo el 100% de sus filas útiles,
 * con cantidades, precios y totales exactos (incluyendo hojas con doble columna Pasajeros + Guías).
 */
export function extractNormalizedRowsFromGrid(
  grid: unknown[][],
  sheetName = 'Hoja1'
): UniversalNormalizedRow[] {
  if (!grid || !grid.length) return [];

  // Recortar columnas vacías a la izquierda si todas las filas empiezan en Columna B/C
  let minNonEmptyCol = Infinity;
  for (const r of grid) {
    if (!Array.isArray(r)) continue;
    for (let c = 0; c < r.length; c++) {
      if (String(r[c] ?? '').trim() !== '') {
        if (c < minNonEmptyCol) minNonEmptyCol = c;
        break;
      }
    }
  }
  const trimmedGrid =
    Number.isFinite(minNonEmptyCol) && minNonEmptyCol > 0
      ? grid.map((r) => (Array.isArray(r) ? r.slice(minNonEmptyCol) : []))
      : grid;

  const colMap = detectHeaderMapping(trimmedGrid);
  const startRow = colMap ? colMap.headerRowIdx + 1 : 0;
  const results: UniversalNormalizedRow[] = [];
  let autoSeq = 1;

  // Recordar la última fecha válida por si en Excel agruparon varias filas bajo una misma fecha con celda combinada/vacía
  let lastValidDate: ReturnType<typeof parseUniversalExcelDate> | null = null;

  for (let rIdx = startRow; rIdx < trimmedGrid.length; rIdx++) {
    const row = trimmedGrid[rIdx];
    if (!Array.isArray(row)) continue;
    const nonEmptyCells = row.filter((c) => String(c ?? '').trim() !== '');
    if (nonEmptyCells.length === 0) continue;
    if (isSummaryOrFooterRow(row)) continue;

    // Evitar encabezados repetidos a mitad de hoja
    const firstNorm = normHeader(nonEmptyCells[0]);
    if (
      (firstNorm === '#' || firstNorm === 'RECIBO' || firstNorm === 'FECHA' || firstNorm === 'ITEM') &&
      nonEmptyCells.some((c) => /DESCRIPCION|IMPORTE|TOTAL|CANT/i.test(normHeader(c)))
    ) {
      continue;
    }

    if (colMap) {
      const getVal = (idx?: number) => (idx !== undefined ? row[idx] : undefined);

      // Fecha (con arrastre inteligente si celda combinada en Excel dejó vacío pero la fila tiene recibo/datos)
      const rawFecha = getVal(colMap.fechaCol);
      let parsedDate = parseUniversalExcelDate(rawFecha);
      if (!parsedDate.valid && String(rawFecha ?? '').trim() === '' && lastValidDate) {
        parsedDate = lastValidDate;
      } else if (parsedDate.valid) {
        lastValidDate = parsedDate;
      }

      const rawRecibo = String(getVal(colMap.reciboCol) ?? '').trim();
      const rawSerie = String(getVal(colMap.serieCol) ?? '').trim();
      const rawNumero = String(getVal(colMap.numeroCol) ?? '').trim();

      let serieNumero: string | undefined;
      if (rawSerie && /^[EFB][A-Z0-9]{3}\s*-\s*\d+/i.test(rawSerie)) {
        const [s, n] = rawSerie.split('-').map((x) => x.trim());
        serieNumero = `${s.toUpperCase()}-${(n.replace(/^0+/, '') || '0').padStart(6, '0')}`;
      } else if (rawSerie && rawNumero) {
        serieNumero = `${rawSerie.toUpperCase()}-${(rawNumero.replace(/\D/g, '').replace(/^0+/, '') || '0').padStart(6, '0')}`;
      }

      const docRaw = String(getVal(colMap.docClienteCol) ?? '').replace(/\s+/g, '');
      const docDigits = docRaw.replace(/\D/g, '');
      const docCliente = docDigits.length === 11 || docDigits.length === 8 ? docDigits : docRaw || undefined;
      const razonSocialCliente = String(getVal(colMap.clienteCol) ?? '').trim() || undefined;

      let desc = String(getVal(colMap.descCol) ?? '').trim();
      // Si no había columna explícita de descripción, buscar la celda de texto más larga no numérica
      if (!desc) {
        const textCandidate = row
          .map((c, idx) => ({ idx, s: String(c ?? '').trim() }))
          .filter(
            (x) =>
              x.s.length >= 3 &&
              x.idx !== colMap.reciboCol &&
              x.idx !== colMap.fechaCol &&
              x.idx !== colMap.clienteCol &&
              !/^[\d.,/\-\sS/$]+$/i.test(x.s)
          )
          .sort((a, b) => b.s.length - a.s.length)[0];
        if (textCandidate) desc = textCandidate.s;
      }

      const pUnit = parseFlexibleNumber(getVal(colMap.pUnitCol) as string | number);
      const subtotal = parseFlexibleNumber(getVal(colMap.subtotalCol) as string | number);
      const igv = parseFlexibleNumber(getVal(colMap.igvCol) as string | number);
      let total = parseFlexibleNumber(getVal(colMap.totalCol) as string | number);

      // Determinar Tipo Comprobante SUNAT si aplica
      const rawTipoSunat = normHeader(getVal(colMap.tipoDocSunatCol));
      let tipoComprobante: UniversalNormalizedRow['tipoComprobante'];
      if (rawTipoSunat === '07' || /CREDITO|NC/.test(rawTipoSunat)) tipoComprobante = '07';
      else if (rawTipoSunat === '08' || /DEBITO|ND/.test(rawTipoSunat)) tipoComprobante = '08';
      else if (rawTipoSunat === '01' || /^F/.test(rawTipoSunat) || serieNumero?.startsWith('E0') || serieNumero?.startsWith('F'))
        tipoComprobante = '01';
      else if (rawTipoSunat === '03' || /^B/.test(rawTipoSunat) || serieNumero?.startsWith('EB') || serieNumero?.startsWith('B'))
        tipoComprobante = '03';
      else if (docCliente && docCliente.length === 11) tipoComprobante = '01';

      // Caso especial: Hojas con columnas separadas de "Cant. Pasajeros" y "Cant. Guías"
      if (colMap.cantPasajeroCol !== undefined || colMap.cantGuiaCol !== undefined) {
        const cantPax = Math.max(0, parseFlexibleNumber(getVal(colMap.cantPasajeroCol) as string | number) || 0);
        const cantGuia = Math.max(0, parseFlexibleNumber(getVal(colMap.cantGuiaCol) as string | number) || 0);

        if (cantPax <= 0 && cantGuia <= 0) {
          // Verificar si había cantidad general
          const cGen = parseFlexibleNumber(getVal(colMap.cantCol) as string | number) || 0;
          if (cGen <= 0 && (total === undefined || total <= 0)) continue;
        }

        const reciboBase = rawRecibo || serieNumero || String(autoSeq++);

        if (cantPax > 0 && cantGuia > 0) {
          // La fila tiene ambos (ej. 4 Pasajeros y 1 Guía en el mismo recibo): desglosar en 2 registros exactos sin perder ninguno
          results.push({
            sheetName,
            rowNumber: rIdx + 1,
            reciboNota: reciboBase,
            serieNumero,
            fechaISO: parsedDate.fechaISO,
            fechaDisplay: parsedDate.fechaDisplay,
            alertaFecha: parsedDate.alertaFecha,
            tipoComprobante,
            categoriaComensal: 'PASAJERO',
            docCliente,
            razonSocialCliente,
            cantidad: cantPax,
            descripcion: desc || `${cantPax} PASAJEROS`,
            precioUnitario: pUnit,
          });
          results.push({
            sheetName,
            rowNumber: rIdx + 1,
            reciboNota: `${reciboBase}-G`,
            serieNumero,
            fechaISO: parsedDate.fechaISO,
            fechaDisplay: parsedDate.fechaDisplay,
            alertaFecha: parsedDate.alertaFecha,
            tipoComprobante,
            categoriaComensal: 'GUIA',
            docCliente,
            razonSocialCliente,
            cantidad: cantGuia,
            descripcion: desc ? `G/C ${desc}` : `${cantGuia} GUIA / CONDUCTOR`,
          });
          continue;
        }

        const esGuia = cantGuia > 0;
        const cantEfectiva = esGuia ? cantGuia : cantPax;
        if (cantEfectiva <= 0 && !desc && !total) continue;

        results.push({
          sheetName,
          rowNumber: rIdx + 1,
          reciboNota: reciboBase,
          serieNumero,
          fechaISO: parsedDate.fechaISO,
          fechaDisplay: parsedDate.fechaDisplay,
          alertaFecha: parsedDate.alertaFecha,
          tipoComprobante,
          categoriaComensal: esGuia ? 'GUIA' : 'PASAJERO',
          docCliente,
          razonSocialCliente,
          cantidad: cantEfectiva > 0 ? cantEfectiva : 1,
          descripcion: desc || (esGuia ? 'SERVICIO GUIA' : 'SERVICIO PASAJEROS'),
          precioUnitario: pUnit,
          subtotal,
          igv,
          total,
        });
        continue;
      }

      // Caso estándar con columna Cantidad única (o inferida)
      let cant = parseFlexibleNumber(getVal(colMap.cantCol) as string | number);
      if ((cant === undefined || cant <= 0) && desc) {
        const mLead = desc.match(/^(\d{1,4})\s+(?:CENAS?|PAX|PASAJEROS?|PERSONAS?|MENUS?|PLATOS?|SERVICIOS?|UNIDADES?)\b/i);
        if (mLead) cant = parseInt(mLead[1], 10);
      }
      if ((cant === undefined || cant <= 0) && total && pUnit && pUnit > 0) {
        cant = roundSunat(total / pUnit, 2);
      }
      if (cant === undefined || cant <= 0) cant = 1;

      if (total === undefined && pUnit !== undefined && pUnit > 0) {
        total = roundSunat(pUnit * cant, 2);
      }
      if (total === undefined && subtotal !== undefined && igv !== undefined) {
        total = roundSunat(subtotal + igv, 2);
      }

      // Descartar filas vacías informativas donde no hay ni recibo, ni descripción válida, ni monto
      const hasUsefulData =
        Boolean(serieNumero) ||
        (total !== undefined && total > 0) ||
        (pUnit !== undefined && pUnit > 0) ||
        (Boolean(rawRecibo) && Boolean(desc));
      if (!hasUsefulData) continue;

      const rawCat = `${String(getVal(colMap.tipoComensalCol) ?? '')} ${desc}`.toUpperCase();
      const categoriaComensal: 'PASAJERO' | 'GUIA' =
        /\b(?:GU[IÍ]A|CONDUCTOR|CHOFER|G\/C|TOUR\s*CONDUCTOR)\b/.test(rawCat) ? 'GUIA' : 'PASAJERO';

      results.push({
        sheetName,
        rowNumber: rIdx + 1,
        reciboNota: rawRecibo || serieNumero || String(autoSeq++),
        serieNumero,
        fechaISO: parsedDate.fechaISO,
        fechaDisplay: parsedDate.fechaDisplay,
        alertaFecha: parsedDate.alertaFecha,
        tipoComprobante,
        categoriaComensal,
        docCliente,
        razonSocialCliente,
        cantidad: cant,
        descripcion: desc || 'Prestación de Servicios',
        precioUnitario: pUnit,
        subtotal,
        igv,
        total,
      });
    } else {
      // MODO SIN ENCABEZADO (detección automática celda por celda en cada fila!)
      const cells = row.map((c) => c).filter((c) => String(c ?? '').trim() !== '');
      if (cells.length < 2) continue;

      let fechaFound: ReturnType<typeof parseUniversalExcelDate> | null = null;
      let docCliente: string | undefined;
      let serieNumero: string | undefined;
      let reciboNota = '';
      const texts: string[] = [];
      const numbers: number[] = [];

      for (const cell of cells) {
        const str = String(cell ?? '').trim();
        if (!fechaFound) {
          // Probar si es fecha con separador o Date nativa
          if (cell instanceof Date || /^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\*?$/.test(str) || /^\d{4}-\d{2}-\d{2}$/.test(str)) {
            const pf = parseUniversalExcelDate(cell);
            if (pf.valid) {
              fechaFound = pf;
              continue;
            }
          }
        }
        if (!serieNumero && /^[EFB][A-Z0-9]{3}\s*-\s*\d{1,8}$/i.test(str)) {
          const [s, n] = str.split('-').map((x) => x.trim());
          serieNumero = `${s.toUpperCase()}-${(n.replace(/^0+/, '') || '0').padStart(6, '0')}`;
          continue;
        }
        if (!docCliente && /^(?:10|15|16|17|20)\d{9}$/.test(str)) {
          docCliente = str;
          continue;
        }
        if (!reciboNota && /^0\d{3,7}$/.test(str)) {
          reciboNota = str;
          continue;
        }

        const asNum = parseFlexibleNumber(cell as string | number);
        if (asNum !== undefined && /^[\sS/$USPEN.,\d\-()]+$/i.test(str)) {
          numbers.push(asNum);
        } else {
          texts.push(str);
        }
      }

      if (!fechaFound && lastValidDate) fechaFound = lastValidDate;
      if (fechaFound?.valid) lastValidDate = fechaFound;

      const joinedText = texts.join(' — ');
      const categoriaComensal: 'PASAJERO' | 'GUIA' =
        /\b(?:GU[IÍ]A|CONDUCTOR|CHOFER|G\/C)\b/i.test(joinedText) ? 'GUIA' : 'PASAJERO';

      // Distinguir en numbers[] cuál es índice/recibo, cuál es cantidad y cuál es total/precio
      let cantidad = 1;
      let total: number | undefined;
      let precioUnitario: number | undefined;

      if (numbers.length >= 3) {
        // ej. [#, cant, total] o [cant, pUnit, total]
        const last = numbers[numbers.length - 1];
        const prev = numbers[numbers.length - 2];
        const prev2 = numbers[numbers.length - 3];
        if (prev > 0 && prev2 > 0 && Math.abs(prev2 * prev - last) <= 0.1) {
          cantidad = prev2;
          precioUnitario = prev;
          total = last;
        } else {
          if (!reciboNota && Number.isInteger(numbers[0]) && numbers[0] > 0) {
            reciboNota = String(numbers[0]).padStart(6, '0');
          }
          cantidad = prev > 0 && prev <= 5000 ? prev : 1;
          total = last;
        }
      } else if (numbers.length === 2) {
        // ej. [cant, total] o [recibo, monto]
        if (numbers[0] >= 1 && numbers[0] <= 500 && numbers[1] >= numbers[0] * 3) {
          cantidad = numbers[0];
          total = numbers[1];
        } else {
          if (!reciboNota) reciboNota = String(Math.round(numbers[0]));
          total = numbers[1];
        }
      } else if (numbers.length === 1) {
        // Si solo hay 1 número: si el texto dice "4 CENAS" o es entero chico sin S/ junto a nombres -> es cantidad; sino es monto
        const mCena = joinedText.match(/^(\d{1,4})\s+CENAS?\b/i);
        if (mCena) {
          cantidad = parseInt(mCena[1], 10);
          total = numbers[0] > cantidad ? numbers[0] : undefined;
        } else if (numbers[0] <= 60 && Number.isInteger(numbers[0]) && texts.length >= 1 && !/S\/|\./.test(String(cells[cells.length - 1]))) {
          cantidad = numbers[0];
        } else {
          total = numbers[0];
        }
      }

      if (!texts.length && total === undefined) continue;

      const fUse = fechaFound || parseUniversalExcelDate('');
      results.push({
        sheetName,
        rowNumber: rIdx + 1,
        reciboNota: reciboNota || serieNumero || `N-${String(autoSeq++).padStart(3, '0')}`,
        serieNumero,
        fechaISO: fUse.fechaISO,
        fechaDisplay: fUse.fechaDisplay,
        alertaFecha: fUse.alertaFecha,
        tipoComprobante: docCliente?.length === 11 ? '01' : undefined,
        categoriaComensal,
        docCliente,
        razonSocialCliente: texts.length >= 2 ? texts[0] : undefined,
        cantidad,
        descripcion: texts[texts.length - 1] || 'Prestación de Servicios',
        precioUnitario,
        total,
      });
    }
  }

  return results;
}

/**
 * Lee TODAS LAS HOJAS de un archivo Excel (.xlsx, .xls, .csv) devolviendo todas sus filas normalizadas.
 * Si el libro tiene una hoja "Resumen" pequeña y hojas de detalle, evita duplicar la hoja Resumen.
 */
export async function readAllSheetsNormalized(file: File): Promise<{
  rows: UniversalNormalizedRow[];
  sheetsProcessed: string[];
}> {
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array', cellDates: false });

  const perSheet: Array<{ name: string; isResumenName: boolean; rows: UniversalNormalizedRow[] }> = [];

  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    const grid = XLSX.utils.sheet_to_json<unknown[]>(ws, {
      header: 1,
      defval: '',
      raw: true, // Mantener números exactos y seriales de fecha sin formateo US M/D/YY
    });
    const extracted = extractNormalizedRowsFromGrid(grid, sheetName);
    if (extracted.length > 0) {
      perSheet.push({
        name: sheetName,
        isResumenName: /^(?:RESUMEN|PORTADA|CARATULA|CONSOLIDADO|CUADRO\s*RESUMEN|DASHBOARD)$/i.test(
          normHeader(sheetName)
        ),
        rows: extracted,
      });
    }
  }

  // Si hay tanto hojas de detalle como una hoja llamada "Resumen" (ej. 1_Resumen_Liquidacion + 2_Registro_Ventas),
  // usar solo las hojas de detalle para no duplicar totales
  const nonResumen = perSheet.filter((s) => !s.isResumenName);
  const chosen = nonResumen.length > 0 ? nonResumen : perSheet;

  return {
    rows: chosen.flatMap((s) => s.rows),
    sheetsProcessed: chosen.map((s) => s.name),
  };
}
