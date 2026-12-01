import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { ComprobanteRecord, EmpresaEmisoraConfig, TipoComprobante } from '../types/sunat';
import { parseSunatPdfFile, type ParsedSunatPdf } from './sunatPdfParser';
import { DEFAULT_BATCH_CENAS_CONFIG, parsearTextoRelacionCenas } from './penaBatchAutomatizador';
import { readAllSheetsNormalized } from './universalSpreadsheetParser';
import { formatFixed, roundSunat } from './sunatMath';

export interface LiquidacionRawEntry {
  id: string;
  file?: File;
  fileName: string;
  relativePath: string;
  parsed: ParsedSunatPdf;
  excluidoManual?: boolean;
}

export type RegimenTributarioLiquidacion =
  | 'MYPE_10'      // Régimen MYPE Tributario <= 300 UIT (1.0% Renta mensual)
  | 'MYPE_15'      // Régimen MYPE Tributario > 300 UIT o coef (1.5%)
  | 'RER_15'       // Régimen Especial de Renta (1.5% cancelatorio)
  | 'GENERAL_COEF' // Régimen General (coeficiente personalizado)
  | 'NRUS';        // Nuevo RUS / Cuota fija

export interface GastoDeduccionItem {
  id: string;
  concepto: string;
  categoria: 'OPERATIVO' | 'COMISION' | 'PERSONAL' | 'HONORARIOS' | 'DETRACCION' | 'OTRO';
  monto: number;
}

export interface PagoClienteControl {
  montoCobrado: number;
  estadoManual?: 'AUTO' | 'PAGADO' | 'PENDIENTE';
  notaCobro?: string;
}

export interface LiquidacionParams {
  tituloLiquidacion: string;
  periodoReferencia: string;
  tipoCambioUsd: number;
  regimen: RegimenTributarioLiquidacion;
  coeficientePersonalizado: number; // % ej. 1.5
  comprasFactura18ConIgv: number;   // Total compras con factura gravadas al 18% (IGV incluido)
  comprasFactura105ConIgv: number;  // Total compras con factura al 10.5% (IGV incluido)
  igvComprasAdicionalDirecto: number; // Crédito fiscal adicional ingresado directo
  saldoFavorIgvAnterior: number;    // Saldo a favor de IGV del período previo
  descontarImpuestosEnCaja: boolean;
  tasaDetraccionSpot: number;       // ej. 0, 10, 12 (%)
  umbralDetraccionPen: number;      // ej. 700
  gastosDeducciones: GastoDeduccionItem[];
  pagosPorCliente: Record<string, PagoClienteControl>;
}

export interface ComprobanteLiquidado {
  entryId: string;
  docKey: string;
  file?: File;
  fileName: string;
  relativePath: string;
  tipoComprobante: TipoComprobante;
  tipoLabel: string;
  signo: 1 | -1;
  serie: string;
  numero: string;
  numeroInt: number;
  serieNumero: string;
  fechaEmision: string;
  mesEmision: string; // YYYY-MM
  fechaServicio: string;
  mesServicio: string; // YYYY-MM
  tieneFechaServicioExplicita: boolean;
  docCliente: string;
  razonSocialCliente: string;
  moneda: 'PEN' | 'USD';
  formaPago: 'CONTADO' | 'CREDITO';
  tasaIgv: number;
  opGravadaOrig: number;
  opExoneradaOrig: number;
  opInafectaOrig: number;
  igvOrig: number;
  totalOrig: number;
  // Convertidos a PEN y con signo (+1 o -1 si es Nota de Crédito)
  basePenConSigno: number;
  igvPenConSigno: number;
  totalPenConSigno: number;
  unidadesConSigno: number;
  descripcionResumen: string;
  docModificado?: string;
  afectadoPorNc?: string;
  sujetoDetraccion: boolean;
  montoDetraccionEstimada: number;
  parsed: ParsedSunatPdf;
}

export interface ClienteLiquidacionRow {
  clienteKey: string;
  docCliente: string;
  razonSocial: string;
  facturasCount: number;
  boletasCount: number;
  notasCreditoCount: number;
  notasDebitoCount: number;
  totalComprobantes: number;
  unidadesNetas: number;
  ventasBrutasPen: number;
  notasCreditoPen: number;
  baseNetaPen: number;
  igvNetoPen: number;
  totalNetoPen: number;
  participacionPct: number;
  montoCobradoPen: number;
  saldoPorCobrarPen: number;
  estadoCobranza: 'PAGADO' | 'PARCIAL' | 'PENDIENTE' | 'SALDO_CERO';
  notaCobro: string;
  primeraFecha: string;
  ultimaFecha: string;
  comprobantes: ComprobanteLiquidado[];
}

export interface PeriodoLiquidacionRow {
  periodo: string; // YYYY-MM o SIN-FECHA
  periodoLabel: string;
  comprobantesCount: number;
  notasCreditoCount: number;
  unidadesNetas: number;
  baseNetaPen: number;
  igvNetoPen: number;
  totalNetoPen: number;
}

export interface TarifaConceptoRow {
  claveTarifa: string;
  precioUnitarioConIgv: number;
  valorUnitarioSinIgv: number;
  tasaIgv: number;
  comprobantesDondeAparece: number;
  unidadesNetas: number;
  totalEstimadoPen: number;
  ejemploDescripcion: string;
}

export interface SerieCorrelativoAudit {
  tipoComprobante: TipoComprobante;
  tipoLabel: string;
  serie: string;
  minNumero: number;
  maxNumero: number;
  esperadosEnRango: number;
  presentesUnicos: number;
  faltantes: string[]; // ej. ["E001-001204", "E001-001205"]
  totalFaltantes: number;
}

export interface ArchivoDescartadoInfo {
  entryId: string;
  fileName: string;
  relativePath: string;
  motivo: 'DUPLICADO' | 'NO_COMPROBANTE' | 'CDR_SUNAT' | 'EXCLUIDO_MANUAL';
  detalle: string;
  serieNumero?: string;
}

export interface ResultadoLiquidacionGeneral {
  // Conteos de archivos
  totalArchivosCargados: number;
  comprobantesValidosCount: number;
  facturasCount: number;
  boletasCount: number;
  notasCreditoCount: number;
  notasDebitoCount: number;
  duplicadosDescartados: ArchivoDescartadoInfo[];
  archivosNoComprobante: ArchivoDescartadoInfo[];

  // Rango temporal y emisor detectado
  rucEmisorDetectado?: string;
  razonSocialEmisorDetectada?: string;
  fechaEmisionMin?: string;
  fechaEmisionMax?: string;
  fechaServicioMin?: string;
  fechaServicioMax?: string;

  // Cuentas Generales de Ventas (PEN equivalente)
  ventasBrutasPen: number;        // Suma (+) de Facturas, Boletas y ND
  descuentoNotasCreditoPen: number; // Suma positiva de las NC restadas
  ventaNetaTotalPen: number;      // (=) Ventas Brutas - Notas de Crédito
  baseImponibleNetaPen: number;   // Valor Venta neto sin IGV
  exoInafectaNetaPen: number;     // Operaciones exoneradas + inafectas netas
  igvDebitoFiscalPen: number;     // IGV neto total de ventas
  igvTasa105Pen: number;          // Parte del IGV proveniente de comprobantes al 10.5% / 10%
  igvTasa18Pen: number;           // Parte del IGV proveniente de comprobantes al 18%
  unidadesTotalesNetas: number;

  // Desglose puro por moneda original
  totalNetaOriginalPen: number;
  totalNetaOriginalUsd: number;
  comprobantesUsdCount: number;

  // Simulador Tributario SUNAT (PDT 621 / Declara Fácil)
  tasaRentaAplicadaPct: number;
  igvCompras18Pen: number;
  igvCompras105Pen: number;
  creditoFiscalTotalPen: number;
  igvNetoPagarSunatPen: number;
  saldoFavorIgvSiguientePen: number;
  pagoCuentaRentaPen: number;
  cuotaNrusPen: number;
  totalImpuestosSunatPen: number;

  // Detracciones, Cobranzas y Caja / Liquidación Final
  comprobantesSujetosDetraccionCount: number;
  detraccionTotalEstimadaPen: number;
  totalGastosDeduccionesPen: number;
  ingresoLiquidoDespuesImpuestosPen: number;
  saldoFinalLiquidacionCajaPen: number;
  totalCobradoClientesPen: number;
  totalPendienteCobrarPen: number;

  // Vistas analíticas
  comprobantes: ComprobanteLiquidado[];
  porCliente: ClienteLiquidacionRow[];
  porMesEmision: PeriodoLiquidacionRow[];
  porMesServicio: PeriodoLiquidacionRow[];
  porTarifa: TarifaConceptoRow[];
  auditoriaSeries: SerieCorrelativoAudit[];
}

const MESES_NOMBRES: Record<string, string> = {
  '01': 'Enero',
  '02': 'Febrero',
  '03': 'Marzo',
  '04': 'Abril',
  '05': 'Mayo',
  '06': 'Junio',
  '07': 'Julio',
  '08': 'Agosto',
  '09': 'Septiembre',
  '10': 'Octubre',
  '11': 'Noviembre',
  '12': 'Diciembre',
};

export function formatPeriodoLabel(ym: string): string {
  if (!ym || ym === 'SIN-FECHA' || !/^\d{4}-\d{2}$/.test(ym)) return 'Sin fecha detectada';
  const [y, m] = ym.split('-');
  return `${MESES_NOMBRES[m] || m} ${y} (${ym})`;
}

export function getTipoCortoLabel(tipo?: TipoComprobante): string {
  if (tipo === '03') return 'Boleta';
  if (tipo === '07') return 'Nota de Crédito';
  if (tipo === '08') return 'Nota de Débito';
  return 'Factura';
}

// ============================================================================
// 1. LECTOR RECURSIVO DE CARPETAS ARRASTRADAS, .ZIP Y LOTES DE 500+ ARCHIVOS
// ============================================================================

interface WebkitEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (success: (entries: WebkitEntryLike[]) => void, error?: (err: unknown) => void) => void;
  };
}

async function readAllDirectoryEntries(dirEntry: WebkitEntryLike): Promise<WebkitEntryLike[]> {
  if (!dirEntry.createReader) return [];
  const reader = dirEntry.createReader();
  const all: WebkitEntryLike[] = [];

  // En Chromium readEntries devuelve máximo 100 entradas por llamada; iterar hasta recibir []
  while (true) {
    const batch = await new Promise<WebkitEntryLike[]>((resolve) => {
      reader.readEntries(
        (entries) => resolve(entries || []),
        () => resolve([])
      );
    });
    if (!batch.length) break;
    all.push(...batch);
  }
  return all;
}

async function traverseWebkitEntry(
  entry: WebkitEntryLike,
  prefixPath = ''
): Promise<Array<{ file: File; relativePath: string }>> {
  const results: Array<{ file: File; relativePath: string }> = [];
  if (entry.isFile && entry.file) {
    const fileObj = await new Promise<File | null>((resolve) => {
      entry.file!(
        (f) => resolve(f),
        () => resolve(null)
      );
    });
    if (fileObj) {
      const rel = (entry.fullPath || `${prefixPath}/${fileObj.name}`).replace(/^\/+/, '');
      results.push({ file: fileObj, relativePath: rel });
    }
  } else if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry);
    const nextPrefix = prefixPath ? `${prefixPath}/${entry.name}` : entry.name;
    for (const child of children) {
      const sub = await traverseWebkitEntry(child, nextPrefix);
      results.push(...sub);
    }
  }
  return results;
}

/**
 * Extrae todos los archivos al arrastrar y soltar carpetas completas (con subcarpetas) o cientos de archivos.
 */
export async function extractFilesFromDataTransfer(
  dataTransfer: DataTransfer
): Promise<Array<{ file: File; relativePath: string }>> {
  const items = dataTransfer.items;
  if (items && items.length > 0) {
    const entries: WebkitEntryLike[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as DataTransferItem & { webkitGetAsEntry?: () => WebkitEntryLike | null };
      if (typeof item.webkitGetAsEntry === 'function') {
        const entry = item.webkitGetAsEntry();
        if (entry) entries.push(entry);
      }
    }
    if (entries.length > 0) {
      const collected: Array<{ file: File; relativePath: string }> = [];
      for (const entry of entries) {
        const sub = await traverseWebkitEntry(entry);
        collected.push(...sub);
      }
      if (collected.length > 0) return collected;
    }
  }

  return Array.from(dataTransfer.files || []).map((f) => ({
    file: f,
    relativePath: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
  }));
}

/**
 * Expande archivos .ZIP si el usuario sube una carpeta comprimida con 500+ PDFs adentro,
 * filtrando únicamente .pdf y .xml válidos (ignorando __MACOSX y CDRs R-*.xml).
 */
async function expandCandidateFiles(
  rawItems: Array<{ file: File; relativePath: string }>
): Promise<{
  processable: Array<{ file: File; relativePath: string }>;
  skippedCdr: ArchivoDescartadoInfo[];
}> {
  const processable: Array<{ file: File; relativePath: string }> = [];
  const skippedCdr: ArchivoDescartadoInfo[] = [];

  for (const item of rawItems) {
    const lower = item.file.name.toLowerCase();
    if (item.relativePath.includes('__MACOSX') || item.file.name.startsWith('._')) continue;

    if (lower.endsWith('.zip')) {
      try {
        const zip = await JSZip.loadAsync(await item.file.arrayBuffer());
        const entries = Object.values(zip.files);
        for (const zEntry of entries) {
          if (zEntry.dir) continue;
          const zPath = zEntry.name;
          if (zPath.includes('__MACOSX') || zPath.split('/').pop()?.startsWith('._')) continue;
          const zBase = zPath.split('/').pop() || zPath;
          const zLower = zBase.toLowerCase();

          if (zLower.endsWith('.xml') && /^r[-_]/i.test(zBase)) {
            skippedCdr.push({
              entryId: `cdr_${Math.random().toString(36).slice(2, 8)}`,
              fileName: zBase,
              relativePath: `${item.file.name}/${zPath}`,
              motivo: 'CDR_SUNAT',
              detalle: 'Constancia de Recepción SUNAT (R-*.xml), no es comprobante sumable.',
            });
            continue;
          }

          if (
            zLower.endsWith('.pdf') ||
            zLower.endsWith('.xml') ||
            zLower.endsWith('.xlsx') ||
            zLower.endsWith('.xls') ||
            zLower.endsWith('.csv')
          ) {
            const blob = await zEntry.async('blob');
            const extractedFile = new File([blob], zBase, {
              type: zLower.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream',
            });
            processable.push({
              file: extractedFile,
              relativePath: `${item.file.name}/${zPath}`,
            });
          }
        }
      } catch {
        // Si el ZIP está dañado, lo reportaremos como no comprobante
      }
      continue;
    }

    if (lower.endsWith('.xml') && /^r[-_]/i.test(item.file.name)) {
      skippedCdr.push({
        entryId: `cdr_${Math.random().toString(36).slice(2, 8)}`,
        fileName: item.file.name,
        relativePath: item.relativePath,
        motivo: 'CDR_SUNAT',
        detalle: 'Constancia de Recepción SUNAT (R-*.xml), omitida para evitar confusión.',
      });
      continue;
    }

    if (
      lower.endsWith('.pdf') ||
      lower.endsWith('.xml') ||
      lower.endsWith('.xlsx') ||
      lower.endsWith('.xls') ||
      lower.endsWith('.csv')
    ) {
      processable.push(item);
    }
  }

  return { processable, skippedCdr };
}

/**
 * Procesa lotes de 500 a 2,500+ archivos PDF/XML/Excel/Relaciones con concurrencia máxima de 4 hilos
 * para mantener fluidez total de interfaz y bajo consumo de RAM.
 */
export async function ingestMassiveSunatFiles(
  rawItems: Array<{ file: File; relativePath: string }>,
  onProgress?: (info: { done: number; total: number; currentFile: string; sumaParcial: number }) => void,
  tasaIgvDefecto = 10.5
): Promise<{
  entries: LiquidacionRawEntry[];
  skippedCdr: ArchivoDescartadoInfo[];
}> {
  const { processable, skippedCdr } = await expandCandidateFiles(rawItems);
  const total = processable.length;
  const perFileResults: LiquidacionRawEntry[][] = new Array(total);
  const deferredRelations: Array<{ idx: number; target: { file: File; relativePath: string }; parsed: ParsedSunatPdf }> = [];

  let done = 0;
  let sumaParcial = 0;
  let individualSunatCount = 0;
  const CONCURRENCY = 4;
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= total) break;
      const target = processable[idx];
      const lowerName = target.file.name.toLowerCase();

      // Caso A: Libro Excel / CSV (.xlsx, .xls, .csv) -> leer el 100% de sus hojas y registros
      if (lowerName.endsWith('.xlsx') || lowerName.endsWith('.xls') || lowerName.endsWith('.csv')) {
        try {
          const { rows } = await readAllSheetsNormalized(target.file);
          const tasaDec = (tasaIgvDefecto > 0 ? tasaIgvDefecto : 18) / 100;
          const subEntries: LiquidacionRawEntry[] = rows.map((u, rIdx) => {
            const cant = Math.max(1, u.cantidad || 1);
            const fallbackTarifa = u.categoriaComensal === 'GUIA' ? 15 : 25;
            const tot =
              u.total !== undefined && u.total > 0
                ? roundSunat(u.total, 2)
                : u.precioUnitario !== undefined && u.precioUnitario > 0
                  ? roundSunat(u.precioUnitario * cant, 2)
                  : /\bCENAS?\b|Pasajero|Gu[ií]a/i.test(`${u.categoriaComensal || ''} ${u.descripcion}`)
                    ? roundSunat(cant * fallbackTarifa, 2)
                    : 0;
            const sub = u.subtotal ?? roundSunat(tot / (1 + tasaDec), 2);
            const igv = u.igv ?? roundSunat(tot - sub, 2);
            const pu = cant > 0 ? roundSunat(tot / cant, 4) : tot;
            const vu = cant > 0 ? roundSunat(sub / cant, 4) : sub;

            const rawSerie = u.serieNumero?.split('-')[0] || 'REG0';
            const rawNum = u.serieNumero?.split('-')[1] || u.reciboNota.replace(/\D/g, '') || String(rIdx + 1);
            const numClean = rawNum.replace(/^0+/, '') || String(rIdx + 1);
            const sn = `${rawSerie}-${numClean.padStart(6, '0')}`;

            sumaParcial = roundSunat(sumaParcial + (u.tipoComprobante === '07' ? -tot : tot), 2);

            return {
              id: `xls_${Date.now()}_${idx}_${rIdx}`,
              fileName: `${target.file.name} [Fila ${u.rowNumber}]`,
              relativePath: `${target.relativePath}#${u.sheetName}:${u.rowNumber}`,
              parsed: {
                fileName: `${target.file.name} [Fila ${u.rowNumber}]`,
                relativePath: `${target.relativePath}#${u.sheetName}:${u.rowNumber}`,
                tipoComprobante: u.tipoComprobante || '01',
                serie: rawSerie,
                numero: numClean,
                numeroInt: parseInt(numClean, 10) || rIdx + 1,
                serieNumero: sn,
                fechaEmision: u.fechaISO,
                fechaServicioDetectada: u.fechaISO,
                docCliente: u.docCliente || (u.razonSocialCliente ? 'SIN-DOC' : '20272990086'),
                razonSocialCliente: u.razonSocialCliente || 'CLIENTES / REGISTRO EXCEL',
                moneda: 'PEN',
                formaPago: 'CONTADO',
                opGravada: sub,
                igv,
                total: tot,
                tasaIgvDetectada: tasaIgvDefecto,
                cantidadItemsFacturados: cant,
                unidadesServicioDetectadas: cant,
                items: [
                  {
                    cantidad: cant,
                    unidadesReales: cant,
                    unidad: 'NIU',
                    descripcion: u.descripcion,
                    valorUnitario: vu,
                    precioUnitarioConIgv: pu,
                    totalLineaEstimado: tot,
                    fechaServicioItem: u.fechaISO,
                    rawLine: u.descripcion,
                  },
                ],
                esOficialSunat: tot > 0,
                rawTextPreview: u.descripcion,
                fullText: u.descripcion,
              },
            };
          });
          perFileResults[idx] = subEntries;
        } catch {
          perFileResults[idx] = [];
        }
      } else {
        // Caso B: PDF o XML
        const parsed = await parseSunatPdfFile(target.file, target.relativePath);
        if (parsed.esRelacionMultipagina) {
          deferredRelations.push({ idx, target, parsed });
          perFileResults[idx] = [];
        } else {
          if (parsed.esOficialSunat && parsed.total !== undefined && parsed.serieNumero) {
            individualSunatCount++;
            const sign = parsed.tipoComprobante === '07' ? -1 : 1;
            sumaParcial = roundSunat(sumaParcial + sign * parsed.total, 2);
          }
          perFileResults[idx] = [
            {
              id: `liq_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
              file: target.file,
              fileName: target.file.name,
              relativePath: target.relativePath,
              parsed,
            },
          ];
        }
      }

      done++;
      if (onProgress && (done % 2 === 0 || done === total || total <= 30)) {
        onProgress({
          done,
          total,
          currentFile: target.file.name,
          sumaParcial,
        });
      }
      if (done % 8 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  }

  const workersCount = Math.min(CONCURRENCY, Math.max(1, total));
  await Promise.all(Array.from({ length: workersCount }, () => worker()));

  // Resolver relaciones multipágina (ej. PDF de 262 registros):
  // - Si la carpeta YA contiene PDFs individuales oficiales de SUNAT, aislar la relación como no-comprobante para NO duplicar.
  // - Si el usuario subió directamente su PDF de Relación para sacarle cuentas generales, expandir el 100% de sus filas!
  for (const rel of deferredRelations) {
    if (individualSunatCount === 0) {
      const rows = parsearTextoRelacionCenas(rel.parsed.fullText, {
        ...DEFAULT_BATCH_CENAS_CONFIG,
        tasaIgv: tasaIgvDefecto,
      });
      if (rows.length > 0) {
        perFileResults[rel.idx] = rows.map((r, rIdx) => {
          const numClean = r.recibo.replace(/^0+/, '') || String(rIdx + 1);
          return {
            id: `rel_${Date.now()}_${rel.idx}_${rIdx}`,
            fileName: `${rel.target.file.name} [Recibo ${r.recibo}]`,
            relativePath: `${rel.target.relativePath}#Recibo-${r.recibo}`,
            parsed: {
              fileName: `${rel.target.file.name} [Recibo ${r.recibo}]`,
              relativePath: `${rel.target.relativePath}#Recibo-${r.recibo}`,
              tipoComprobante: '01',
              serie: 'REC0',
              numero: numClean,
              numeroInt: parseInt(numClean, 10) || rIdx + 1,
              serieNumero: `REC0-${r.recibo.padStart(6, '0')}`,
              fechaEmision: r.fechaISO,
              fechaServicioDetectada: r.fechaISO,
              rucEmisor: rel.parsed.rucEmisor || DEFAULT_BATCH_CENAS_CONFIG.rucEmisor,
              razonSocialEmisor: rel.parsed.razonSocialEmisor || DEFAULT_BATCH_CENAS_CONFIG.nombreComercialEmisor,
              docCliente: DEFAULT_BATCH_CENAS_CONFIG.rucCliente,
              razonSocialCliente: DEFAULT_BATCH_CENAS_CONFIG.razonSocialCliente,
              moneda: 'PEN',
              formaPago: 'CONTADO',
              opGravada: r.subtotalBase,
              igv: r.igvMonto,
              total: r.total,
              tasaIgvDetectada: tasaIgvDefecto,
              cantidadItemsFacturados: r.cantidad,
              unidadesServicioDetectadas: r.cantidad,
              items: [
                {
                  cantidad: r.cantidad,
                  unidadesReales: r.cantidad,
                  unidad: 'NIU',
                  descripcion: r.descripcionSunat,
                  valorUnitario: parseFloat(r.valorUnitarioSunat),
                  precioUnitarioConIgv: r.tarifaUnitariaConIgv,
                  totalLineaEstimado: r.total,
                  fechaServicioItem: r.fechaISO,
                  rawLine: r.descripcionSunat,
                },
              ],
              esOficialSunat: true,
              rawTextPreview: r.descripcionSunat,
              fullText: r.descripcionSunat,
            },
          };
        });
        continue;
      }
    }

    // Si coexiste con facturas SUNAT individuales, mantener como archivo informativo excluido
    perFileResults[rel.idx] = [
      {
        id: `rel_skip_${Date.now()}_${rel.idx}`,
        file: rel.target.file,
        fileName: rel.target.file.name,
        relativePath: rel.target.relativePath,
        parsed: rel.parsed,
      },
    ];
  }

  return { entries: perFileResults.flat().filter(Boolean), skippedCdr };
}

// ============================================================================
// 2. MOTOR CENTRAL DE CUENTAS GENERALES, DEDUPLICACIÓN Y LIQUIDACIÓN
// ============================================================================

export function computeLiquidacionGeneral(
  rawEntries: LiquidacionRawEntry[],
  params: LiquidacionParams,
  extraSkipped: ArchivoDescartadoInfo[] = []
): ResultadoLiquidacionGeneral {
  const duplicadosDescartados: ArchivoDescartadoInfo[] = [];
  const archivosNoComprobante: ArchivoDescartadoInfo[] = [...extraSkipped];

  const validMap = new Map<string, LiquidacionRawEntry>();

  for (const entry of rawEntries) {
    if (entry.excluidoManual) {
      archivosNoComprobante.push({
        entryId: entry.id,
        fileName: entry.fileName,
        relativePath: entry.relativePath,
        motivo: 'EXCLUIDO_MANUAL',
        detalle: 'Excluido manualmente del cálculo por el usuario.',
        serieNumero: entry.parsed.serieNumero,
      });
      continue;
    }

    const p = entry.parsed;
    if (!p.esOficialSunat || !p.serie || !p.numero || p.total === undefined || !Number.isFinite(p.total)) {
      archivosNoComprobante.push({
        entryId: entry.id,
        fileName: entry.fileName,
        relativePath: entry.relativePath,
        motivo: 'NO_COMPROBANTE',
        detalle: !p.serieNumero
          ? 'No contiene Serie-Número de comprobante SUNAT (ej. relación o documento informativo).'
          : 'No contiene Importe Total reconocible de comprobante SUNAT.',
        serieNumero: p.serieNumero,
      });
      continue;
    }

    const tipo: TipoComprobante = p.tipoComprobante || '01';
    const numNorm = String(p.numeroInt ?? (parseInt(p.numero, 10) || p.numero));
    // Clave única por Tipo + Serie + Número (en SUNAT SOL Factura E001-15 y NC E001-15 son distintos)
    const docKey = `${tipo}:${p.serie}:${numNorm}`;

    const existing = validMap.get(docKey);
    if (!existing) {
      validMap.set(docKey, entry);
    } else {
      // Si uno es PDF y el otro es XML del mismo comprobante, preferir conservar el PDF para archivo/vista
      const existingIsPdf = existing.fileName.toLowerCase().endsWith('.pdf');
      const currentIsPdf = entry.fileName.toLowerCase().endsWith('.pdf');
      if (!existingIsPdf && currentIsPdf) {
        duplicadosDescartados.push({
          entryId: existing.id,
          fileName: existing.fileName,
          relativePath: existing.relativePath,
          motivo: 'DUPLICADO',
          detalle: `XML par del PDF ${entry.fileName} (${p.serieNumero}) — consolidado sin duplicar monto.`,
          serieNumero: p.serieNumero,
        });
        validMap.set(docKey, entry);
      } else {
        duplicadosDescartados.push({
          entryId: entry.id,
          fileName: entry.fileName,
          relativePath: entry.relativePath,
          motivo: 'DUPLICADO',
          detalle: `Comprobante repetido (${p.serieNumero}), ya contabilizado desde "${existing.relativePath}".`,
          serieNumero: p.serieNumero,
        });
      }
    }
  }

  const tc = params.tipoCambioUsd > 0 ? params.tipoCambioUsd : 3.75;

  // Mapa de Notas de Crédito para marcar qué facturas fueron anuladas/descontadas
  const ncTargetMap = new Map<string, string>(); // "E001-001509" -> "E001-000045"
  const bySerieNumeroOrig = new Map<string, LiquidacionRawEntry>();
  for (const entry of validMap.values()) {
    if (entry.parsed.tipoComprobante !== '07' && entry.parsed.serieNumero) {
      bySerieNumeroOrig.set(entry.parsed.serieNumero, entry);
    }
    if (entry.parsed.tipoComprobante === '07' && entry.parsed.docModificado && entry.parsed.serieNumero) {
      ncTargetMap.set(entry.parsed.docModificado, entry.parsed.serieNumero);
    }
  }

  const comprobantes: ComprobanteLiquidado[] = [];

  let facturasCount = 0;
  let boletasCount = 0;
  let notasCreditoCount = 0;
  let notasDebitoCount = 0;

  let ventasBrutasPen = 0;
  let descuentoNotasCreditoPen = 0;
  let ventaNetaTotalPen = 0;
  let baseImponibleNetaPen = 0;
  let exoInafectaNetaPen = 0;
  let igvDebitoFiscalPen = 0;
  let igvTasa105Pen = 0;
  let igvTasa18Pen = 0;
  let unidadesTotalesNetas = 0;

  let totalNetaOriginalPen = 0;
  let totalNetaOriginalUsd = 0;
  let comprobantesUsdCount = 0;

  let comprobantesSujetosDetraccionCount = 0;
  let detraccionTotalEstimadaPen = 0;

  let rucEmisorDetectado: string | undefined;
  let razonSocialEmisorDetectada: string | undefined;

  for (const [docKey, entry] of validMap.entries()) {
    const p = entry.parsed;
    const tipo: TipoComprobante = p.tipoComprobante || '01';
    const signo: 1 | -1 = tipo === '07' ? -1 : 1;

    if (tipo === '01') facturasCount++;
    else if (tipo === '03') boletasCount++;
    else if (tipo === '07') notasCreditoCount++;
    else if (tipo === '08') notasDebitoCount++;

    if (!rucEmisorDetectado && p.rucEmisor) rucEmisorDetectado = p.rucEmisor;
    if (!razonSocialEmisorDetectada && p.razonSocialEmisor) razonSocialEmisorDetectada = p.razonSocialEmisor;

    const moneda = p.moneda || 'PEN';
    const factorMoneda = moneda === 'USD' ? tc : 1;

    const totalOrig = roundSunat(p.total || 0, 2);
    const exoOrig = roundSunat(p.opExonerada || 0, 2);
    const inaOrig = roundSunat(p.opInafecta || 0, 2);
    const igvOrig = roundSunat(
      p.igv ?? (p.opGravada !== undefined ? Math.max(0, totalOrig - p.opGravada - exoOrig - inaOrig) : 0),
      2
    );
    const gravOrig = roundSunat(
      p.opGravada ?? Math.max(0, totalOrig - igvOrig - exoOrig - inaOrig),
      2
    );

    const tasaIgv =
      p.tasaIgvDetectada ??
      (gravOrig > 0 ? roundSunat((igvOrig / gravOrig) * 100, 2) : 18);

    const totalPenAbs = roundSunat(totalOrig * factorMoneda, 2);
    const igvPenAbs = roundSunat(igvOrig * factorMoneda, 2);
    const exoInaPenAbs = roundSunat((exoOrig + inaOrig) * factorMoneda, 2);
    const basePenAbs = roundSunat(totalPenAbs - igvPenAbs - exoInaPenAbs, 2);

    const totalPenConSigno = roundSunat(signo * totalPenAbs, 2);
    const igvPenConSigno = roundSunat(signo * igvPenAbs, 2);
    const basePenConSigno = roundSunat(signo * basePenAbs, 2);
    const exoInaConSigno = roundSunat(signo * exoInaPenAbs, 2);

    let unidadesRaw =
      p.unidadesServicioDetectadas ??
      (p.items.length > 0
        ? p.items.reduce((acc, it) => acc + (it.unidadesReales || it.cantidad || 0), 0)
        : 1);
    if (p.items.length === 0 && tipo === '07' && p.docModificado) {
      const refDoc = bySerieNumeroOrig.get(p.docModificado);
      if (refDoc && refDoc.parsed.items.length > 0) {
        const refUnits = refDoc.parsed.items.reduce(
          (acc, it) => acc + (it.unidadesReales || it.cantidad || 0),
          0
        );
        const refTotal = refDoc.parsed.total || totalOrig;
        unidadesRaw = refTotal > 0 ? roundSunat(refUnits * Math.min(1, totalOrig / refTotal), 2) : refUnits;
      }
    }
    const unidadesConSigno = roundSunat(signo * unidadesRaw, 2);

    if (signo === 1) {
      ventasBrutasPen = roundSunat(ventasBrutasPen + totalPenAbs, 2);
    } else {
      descuentoNotasCreditoPen = roundSunat(descuentoNotasCreditoPen + totalPenAbs, 2);
    }

    ventaNetaTotalPen = roundSunat(ventaNetaTotalPen + totalPenConSigno, 2);
    baseImponibleNetaPen = roundSunat(baseImponibleNetaPen + basePenConSigno, 2);
    exoInafectaNetaPen = roundSunat(exoInafectaNetaPen + exoInaConSigno, 2);
    igvDebitoFiscalPen = roundSunat(igvDebitoFiscalPen + igvPenConSigno, 2);
    unidadesTotalesNetas = roundSunat(unidadesTotalesNetas + unidadesConSigno, 2);

    if (Math.abs(tasaIgv - 10.5) <= 0.7 || Math.abs(tasaIgv - 10) <= 0.5) {
      igvTasa105Pen = roundSunat(igvTasa105Pen + igvPenConSigno, 2);
    } else if (tasaIgv > 0.5) {
      igvTasa18Pen = roundSunat(igvTasa18Pen + igvPenConSigno, 2);
    }

    if (moneda === 'USD') {
      comprobantesUsdCount++;
      totalNetaOriginalUsd = roundSunat(totalNetaOriginalUsd + signo * totalOrig, 2);
    } else {
      totalNetaOriginalPen = roundSunat(totalNetaOriginalPen + signo * totalOrig, 2);
    }

    const serie = p.serie || 'E001';
    const numero = p.numero || '0';
    const numeroInt = p.numeroInt ?? (parseInt(numero, 10) || 0);
    const serieNumero = p.serieNumero || `${serie}-${numero.padStart(6, '0')}`;

    const fechaEmision = p.fechaEmision || '';
    const mesEmision = fechaEmision.length >= 7 ? fechaEmision.slice(0, 7) : 'SIN-FECHA';
    const tieneFechaServicioExplicita = Boolean(p.fechaServicioDetectada);
    const fechaServicio = p.fechaServicioDetectada || fechaEmision || '';
    const mesServicio = fechaServicio.length >= 7 ? fechaServicio.slice(0, 7) : 'SIN-FECHA';

    const docCliente = (p.docCliente || '').trim() || 'SIN-DOC';
    const razonSocialCliente =
      (p.razonSocialCliente || '').trim().toUpperCase() ||
      (docCliente === 'SIN-DOC' ? 'CLIENTES VARIOS / BOLETAS' : `CLIENTE ${docCliente}`);

    const afectadoPorNc = tipo !== '07' ? ncTargetMap.get(serieNumero) : undefined;
    const sujetoDetraccion =
      params.tasaDetraccionSpot > 0 &&
      tipo === '01' &&
      !afectadoPorNc &&
      totalPenAbs > params.umbralDetraccionPen;
    const montoDetraccionEstimada = sujetoDetraccion
      ? roundSunat(totalPenAbs * (params.tasaDetraccionSpot / 100), 0) // En SUNAT SPOT la detracción se redondea a entero
      : 0;

    if (sujetoDetraccion) {
      comprobantesSujetosDetraccionCount++;
      detraccionTotalEstimadaPen = roundSunat(detraccionTotalEstimadaPen + montoDetraccionEstimada, 2);
    }

    const descripcionResumen =
      p.items.length > 0
        ? p.items.map((it) => `${it.cantidad} ${it.descripcion}`).join(' | ')
        : p.observacion || getTipoCortoLabel(tipo);

    comprobantes.push({
      entryId: entry.id,
      docKey,
      file: entry.file,
      fileName: entry.fileName,
      relativePath: entry.relativePath,
      tipoComprobante: tipo,
      tipoLabel: getTipoCortoLabel(tipo),
      signo,
      serie,
      numero,
      numeroInt,
      serieNumero,
      fechaEmision,
      mesEmision,
      fechaServicio,
      mesServicio,
      tieneFechaServicioExplicita,
      docCliente,
      razonSocialCliente,
      moneda,
      formaPago: p.formaPago || 'CONTADO',
      tasaIgv,
      opGravadaOrig: gravOrig,
      opExoneradaOrig: exoOrig,
      opInafectaOrig: inaOrig,
      igvOrig,
      totalOrig,
      basePenConSigno,
      igvPenConSigno,
      totalPenConSigno,
      unidadesConSigno,
      descripcionResumen,
      docModificado: p.docModificado,
      afectadoPorNc,
      sujetoDetraccion,
      montoDetraccionEstimada,
      parsed: p,
    });
  }

  // Ordenar por Serie y Número correlativo ascendente
  comprobantes.sort((a, b) => {
    if (a.serie !== b.serie) return a.serie.localeCompare(b.serie);
    if (a.tipoComprobante !== b.tipoComprobante) return a.tipoComprobante.localeCompare(b.tipoComprobante);
    return a.numeroInt - b.numeroInt;
  });

  // Rango de fechas
  const fechasEmi = comprobantes.map((c) => c.fechaEmision).filter(Boolean).sort();
  const fechasSrv = comprobantes.map((c) => c.fechaServicio).filter(Boolean).sort();
  const fechaEmisionMin = fechasEmi[0];
  const fechaEmisionMax = fechasEmi[fechasEmi.length - 1];
  const fechaServicioMin = fechasSrv[0];
  const fechaServicioMax = fechasSrv[fechasSrv.length - 1];

  // Agrupación 1: Por Cliente / Agencia
  const clientAgg = new Map<string, ClienteLiquidacionRow>();
  for (const c of comprobantes) {
    const key = c.docCliente !== 'SIN-DOC' ? c.docCliente : c.razonSocialCliente;
    let row = clientAgg.get(key);
    if (!row) {
      row = {
        clienteKey: key,
        docCliente: c.docCliente,
        razonSocial: c.razonSocialCliente,
        facturasCount: 0,
        boletasCount: 0,
        notasCreditoCount: 0,
        notasDebitoCount: 0,
        totalComprobantes: 0,
        unidadesNetas: 0,
        ventasBrutasPen: 0,
        notasCreditoPen: 0,
        baseNetaPen: 0,
        igvNetoPen: 0,
        totalNetoPen: 0,
        participacionPct: 0,
        montoCobradoPen: 0,
        saldoPorCobrarPen: 0,
        estadoCobranza: 'PENDIENTE',
        notaCobro: '',
        primeraFecha: c.fechaEmision || '',
        ultimaFecha: c.fechaEmision || '',
        comprobantes: [],
      };
      clientAgg.set(key, row);
    }

    if (c.tipoComprobante === '01') row.facturasCount++;
    else if (c.tipoComprobante === '03') row.boletasCount++;
    else if (c.tipoComprobante === '07') row.notasCreditoCount++;
    else if (c.tipoComprobante === '08') row.notasDebitoCount++;
    row.totalComprobantes++;

    row.unidadesNetas = roundSunat(row.unidadesNetas + c.unidadesConSigno, 2);
    if (c.signo === 1) {
      row.ventasBrutasPen = roundSunat(row.ventasBrutasPen + Math.abs(c.totalPenConSigno), 2);
    } else {
      row.notasCreditoPen = roundSunat(row.notasCreditoPen + Math.abs(c.totalPenConSigno), 2);
    }
    row.baseNetaPen = roundSunat(row.baseNetaPen + c.basePenConSigno, 2);
    row.igvNetoPen = roundSunat(row.igvNetoPen + c.igvPenConSigno, 2);
    row.totalNetoPen = roundSunat(row.totalNetoPen + c.totalPenConSigno, 2);

    if (c.fechaEmision && (!row.primeraFecha || c.fechaEmision < row.primeraFecha)) row.primeraFecha = c.fechaEmision;
    if (c.fechaEmision && (!row.ultimaFecha || c.fechaEmision > row.ultimaFecha)) row.ultimaFecha = c.fechaEmision;
    row.comprobantes.push(c);
  }

  let totalCobradoClientesPen = 0;
  let totalPendienteCobrarPen = 0;

  const porCliente: ClienteLiquidacionRow[] = Array.from(clientAgg.values())
    .map((row) => {
      const pct = ventaNetaTotalPen > 0 ? roundSunat((row.totalNetoPen / ventaNetaTotalPen) * 100, 2) : 0;
      const ctrl = params.pagosPorCliente[row.clienteKey];
      let cobrado = 0;
      if (ctrl?.estadoManual === 'PAGADO') {
        cobrado = Math.max(0, row.totalNetoPen);
      } else if (ctrl?.estadoManual === 'PENDIENTE') {
        cobrado = 0;
      } else if (ctrl && ctrl.montoCobrado > 0) {
        cobrado = roundSunat(Math.min(Math.max(0, row.totalNetoPen), ctrl.montoCobrado), 2);
      }

      const saldo = roundSunat(Math.max(0, row.totalNetoPen - cobrado), 2);
      const estadoCobranza: ClienteLiquidacionRow['estadoCobranza'] =
        row.totalNetoPen <= 0
          ? 'SALDO_CERO'
          : saldo <= 0.01
            ? 'PAGADO'
            : cobrado > 0
              ? 'PARCIAL'
              : 'PENDIENTE';

      totalCobradoClientesPen = roundSunat(totalCobradoClientesPen + cobrado, 2);
      totalPendienteCobrarPen = roundSunat(totalPendienteCobrarPen + saldo, 2);

      return {
        ...row,
        participacionPct: pct,
        montoCobradoPen: cobrado,
        saldoPorCobrarPen: saldo,
        estadoCobranza,
        notaCobro: ctrl?.notaCobro || '',
      };
    })
    .sort((a, b) => b.totalNetoPen - a.totalNetoPen);

  // Agrupación 2 y 3: Por Mes de Emisión y Por Mes de Servicio
  const buildPeriodoRows = (mode: 'EMISION' | 'SERVICIO'): PeriodoLiquidacionRow[] => {
    const map = new Map<string, PeriodoLiquidacionRow>();
    for (const c of comprobantes) {
      const ym = mode === 'EMISION' ? c.mesEmision : c.mesServicio;
      let r = map.get(ym);
      if (!r) {
        r = {
          periodo: ym,
          periodoLabel: formatPeriodoLabel(ym),
          comprobantesCount: 0,
          notasCreditoCount: 0,
          unidadesNetas: 0,
          baseNetaPen: 0,
          igvNetoPen: 0,
          totalNetoPen: 0,
        };
        map.set(ym, r);
      }
      r.comprobantesCount++;
      if (c.tipoComprobante === '07') r.notasCreditoCount++;
      r.unidadesNetas = roundSunat(r.unidadesNetas + c.unidadesConSigno, 2);
      r.baseNetaPen = roundSunat(r.baseNetaPen + c.basePenConSigno, 2);
      r.igvNetoPen = roundSunat(r.igvNetoPen + c.igvPenConSigno, 2);
      r.totalNetoPen = roundSunat(r.totalNetoPen + c.totalPenConSigno, 2);
    }
    return Array.from(map.values()).sort((a, b) => a.periodo.localeCompare(b.periodo));
  };

  const porMesEmision = buildPeriodoRows('EMISION');
  const porMesServicio = buildPeriodoRows('SERVICIO');

  // Agrupación 4: Por Tarifa / Precio Unitario
  const tarifaMap = new Map<
    string,
    {
      precioConIgv: number;
      valorSinIgv: number;
      tasaIgv: number;
      docsSet: Set<string>;
      unidadesNetas: number;
      totalPen: number;
      ejemplo: string;
    }
  >();

  for (const c of comprobantes) {
    const factorMoneda = c.moneda === 'USD' ? tc : 1;
    if (c.parsed.items.length > 0) {
      for (const it of c.parsed.items) {
        const unitsUse = it.unidadesReales || it.cantidad || 1;
        const factorSplit = it.cantidad === 1 && unitsUse > 1 ? unitsUse : 1;
        const puRedondeado = roundSunat((it.precioUnitarioConIgv / factorSplit) * factorMoneda, 2);
        const vuEfectivo = roundSunat((it.valorUnitario / factorSplit) * factorMoneda, 4);
        const key = `${puRedondeado.toFixed(2)}_${c.tasaIgv}`;
        let entry = tarifaMap.get(key);
        if (!entry) {
          entry = {
            precioConIgv: puRedondeado,
            valorSinIgv: vuEfectivo,
            tasaIgv: c.tasaIgv,
            docsSet: new Set(),
            unidadesNetas: 0,
            totalPen: 0,
            ejemplo: it.descripcion.slice(0, 85),
          };
          tarifaMap.set(key, entry);
        }
        entry.docsSet.add(c.docKey);
        entry.unidadesNetas = roundSunat(entry.unidadesNetas + c.signo * unitsUse, 2);
        entry.totalPen = roundSunat(entry.totalPen + c.signo * it.totalLineaEstimado * factorMoneda, 2);
      }
    } else {
      const puFallback = Math.abs(c.totalPenConSigno);
      const key = `${puFallback.toFixed(2)}_${c.tasaIgv}`;
      let entry = tarifaMap.get(key);
      if (!entry) {
        entry = {
          precioConIgv: puFallback,
          valorSinIgv: Math.abs(c.basePenConSigno),
          tasaIgv: c.tasaIgv,
          docsSet: new Set(),
          unidadesNetas: 0,
          totalPen: 0,
          ejemplo: c.descripcionResumen.slice(0, 85),
        };
        tarifaMap.set(key, entry);
      }
      entry.docsSet.add(c.docKey);
      entry.unidadesNetas = roundSunat(entry.unidadesNetas + c.signo * 1, 2);
      entry.totalPen = roundSunat(entry.totalPen + c.totalPenConSigno, 2);
    }
  }

  const porTarifa: TarifaConceptoRow[] = Array.from(tarifaMap.entries())
    .map(([claveTarifa, v]) => ({
      claveTarifa,
      precioUnitarioConIgv: v.precioConIgv,
      valorUnitarioSinIgv: v.valorSinIgv,
      tasaIgv: v.tasaIgv,
      comprobantesDondeAparece: v.docsSet.size,
      unidadesNetas: v.unidadesNetas,
      totalEstimadoPen: v.totalPen,
      ejemploDescripcion: v.ejemplo,
    }))
    .sort((a, b) => b.totalEstimadoPen - a.totalEstimadoPen);

  // Agrupación 5: Auditoría de Correlativos / Huecos en Serie
  const serieGroups = new Map<string, { tipo: TipoComprobante; serie: string; nums: Set<number> }>();
  for (const c of comprobantes) {
    if (c.numeroInt <= 0) continue;
    const sk = `${c.tipoComprobante}:${c.serie}`;
    let grp = serieGroups.get(sk);
    if (!grp) {
      grp = { tipo: c.tipoComprobante, serie: c.serie, nums: new Set() };
      serieGroups.set(sk, grp);
    }
    grp.nums.add(c.numeroInt);
  }

  const auditoriaSeries: SerieCorrelativoAudit[] = Array.from(serieGroups.values()).map((grp) => {
    const sorted = Array.from(grp.nums).sort((a, b) => a - b);
    const minN = sorted[0] || 0;
    const maxN = sorted[sorted.length - 1] || 0;
    const span = maxN >= minN ? maxN - minN + 1 : 0;
    const faltantes: string[] = [];

    // Limitar escaneo si hubiera un salto artificial enorme (> 5000)
    if (span > 0 && span <= 5000) {
      for (let n = minN; n <= maxN; n++) {
        if (!grp.nums.has(n)) {
          faltantes.push(`${grp.serie}-${String(n).padStart(6, '0')}`);
        }
      }
    }

    return {
      tipoComprobante: grp.tipo,
      tipoLabel: getTipoCortoLabel(grp.tipo),
      serie: grp.serie,
      minNumero: minN,
      maxNumero: maxN,
      esperadosEnRango: span,
      presentesUnicos: sorted.length,
      faltantes: faltantes.slice(0, 250),
      totalFaltantes: span > 5000 ? span - sorted.length : faltantes.length,
    };
  });

  // Simulador Tributario SUNAT (PDT 621 / Declara Fácil)
  const igvCompras18Pen =
    params.comprasFactura18ConIgv > 0
      ? roundSunat(params.comprasFactura18ConIgv - params.comprasFactura18ConIgv / 1.18, 2)
      : 0;
  const igvCompras105Pen =
    params.comprasFactura105ConIgv > 0
      ? roundSunat(params.comprasFactura105ConIgv - params.comprasFactura105ConIgv / 1.105, 2)
      : 0;
  const creditoFiscalTotalPen = roundSunat(
    igvCompras18Pen + igvCompras105Pen + (params.igvComprasAdicionalDirecto || 0),
    2
  );

  const baseNetaGravadaRenta = Math.max(0, roundSunat(baseImponibleNetaPen + exoInafectaNetaPen, 2));

  let tasaRentaAplicadaPct = 1.0;
  let pagoCuentaRentaPen = 0;
  let cuotaNrusPen = 0;

  if (params.regimen === 'NRUS') {
    tasaRentaAplicadaPct = 0;
    cuotaNrusPen = ventaNetaTotalPen <= 5000 ? 20 : 50;
  } else {
    if (params.regimen === 'MYPE_10') tasaRentaAplicadaPct = 1.0;
    else if (params.regimen === 'MYPE_15' || params.regimen === 'RER_15') tasaRentaAplicadaPct = 1.5;
    else tasaRentaAplicadaPct = Math.max(0, params.coeficientePersonalizado || 1.5);

    pagoCuentaRentaPen = roundSunat(baseNetaGravadaRenta * (tasaRentaAplicadaPct / 100), 0); // SUNAT redondea tributo a sol entero
  }

  const igvRawDiff = roundSunat(
    igvDebitoFiscalPen - creditoFiscalTotalPen - (params.saldoFavorIgvAnterior || 0),
    2
  );
  const igvNetoPagarSunatPen =
    params.regimen === 'NRUS' ? 0 : Math.max(0, roundSunat(igvRawDiff, 0));
  const saldoFavorIgvSiguientePen =
    params.regimen === 'NRUS' || igvRawDiff >= 0 ? 0 : roundSunat(Math.abs(igvRawDiff), 2);

  const totalImpuestosSunatPen = roundSunat(
    igvNetoPagarSunatPen + pagoCuentaRentaPen + cuotaNrusPen,
    2
  );

  const totalGastosDeduccionesPen = roundSunat(
    params.gastosDeducciones.reduce((acc, g) => acc + (Number(g.monto) || 0), 0),
    2
  );

  const ingresoLiquidoDespuesImpuestosPen = roundSunat(
    ventaNetaTotalPen - totalImpuestosSunatPen,
    2
  );

  const saldoFinalLiquidacionCajaPen = roundSunat(
    ventaNetaTotalPen -
      (params.descontarImpuestosEnCaja ? totalImpuestosSunatPen : 0) -
      totalGastosDeduccionesPen,
    2
  );

  return {
    totalArchivosCargados: rawEntries.length + extraSkipped.length,
    comprobantesValidosCount: comprobantes.length,
    facturasCount,
    boletasCount,
    notasCreditoCount,
    notasDebitoCount,
    duplicadosDescartados,
    archivosNoComprobante,
    rucEmisorDetectado,
    razonSocialEmisorDetectada,
    fechaEmisionMin,
    fechaEmisionMax,
    fechaServicioMin,
    fechaServicioMax,
    ventasBrutasPen,
    descuentoNotasCreditoPen,
    ventaNetaTotalPen,
    baseImponibleNetaPen,
    exoInafectaNetaPen,
    igvDebitoFiscalPen,
    igvTasa105Pen,
    igvTasa18Pen,
    unidadesTotalesNetas,
    totalNetaOriginalPen,
    totalNetaOriginalUsd,
    comprobantesUsdCount,
    tasaRentaAplicadaPct,
    igvCompras18Pen,
    igvCompras105Pen,
    creditoFiscalTotalPen,
    igvNetoPagarSunatPen,
    saldoFavorIgvSiguientePen,
    pagoCuentaRentaPen,
    cuotaNrusPen,
    totalImpuestosSunatPen,
    comprobantesSujetosDetraccionCount,
    detraccionTotalEstimadaPen,
    totalGastosDeduccionesPen,
    ingresoLiquidoDespuesImpuestosPen,
    saldoFinalLiquidacionCajaPen,
    totalCobradoClientesPen,
    totalPendienteCobrarPen,
    comprobantes,
    porCliente,
    porMesEmision,
    porMesServicio,
    porTarifa,
    auditoriaSeries,
  };
}

// ============================================================================
// 3. EXPORTADOR 1: INFORME EJECUTIVO DE LIQUIDACIÓN GENERAL (PDF GERENCIAL)
// ============================================================================

export function exportLiquidacionEjecutivaPdf(
  res: ResultadoLiquidacionGeneral,
  params: LiquidacionParams,
  config: EmpresaEmisoraConfig
): void {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const emisorNombre =
    res.razonSocialEmisorDetectada || config.nombreComercial || config.razonSocial || 'EMPRESA EMISORA';
  const emisorRuc = res.rucEmisorDetectado || config.ruc || '-';

  // Encabezado Ejecutivo
  doc.setFillColor(30, 41, 59);
  doc.rect(0, 0, 210, 32, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text(params.tituloLiquidacion || 'INFORME EJECUTIVO DE LIQUIDACION GENERAL SUNAT', 14, 13);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(`Emisor: ${emisorNombre}   |   RUC: ${emisorRuc}`, 14, 20);
  doc.text(
    `Periodo: ${params.periodoReferencia || `${res.fechaEmisionMin || '-'} al ${res.fechaEmisionMax || '-'}`}   |   Comprobantes auditados: ${res.comprobantesValidosCount} unicos`,
    14,
    26
  );

  // Bloque 1: Cuentas Generales de Facturación
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('1. RESUMEN GENERAL DE FACTURACION Y LIQUIDACION FINANCIERA', 14, 40);

  autoTable(doc, {
    startY: 43,
    head: [['Concepto de Liquidacion', 'Detalle / Base', 'Importe (S/)']],
    body: [
      [
        'Ventas Brutas Emitidas (+)',
        `${res.facturasCount} Factura(s), ${res.boletasCount} Boleta(s), ${res.notasDebitoCount} Nota(s) Debito`,
        `S/ ${formatFixed(res.ventasBrutasPen)}`,
      ],
      [
        '(-) Anulaciones / Notas de Credito',
        `${res.notasCreditoCount} Nota(s) de Credito descontadas automaticamente`,
        res.descuentoNotasCreditoPen > 0 ? `- S/ ${formatFixed(res.descuentoNotasCreditoPen)}` : 'S/ 0.00',
      ],
      [
        '(=) TOTAL VENTA NETA FACTURADA (CON IGV)',
        `${formatFixed(res.unidadesTotalesNetas)} unidades / servicios netos`,
        `S/ ${formatFixed(res.ventaNetaTotalPen)}`,
      ],
      [
        'Base Imponible / Valor Venta Neto (SIN IGV)',
        'Ingreso neto operativo antes de impuestos',
        `S/ ${formatFixed(res.baseImponibleNetaPen + res.exoInafectaNetaPen)}`,
      ],
      [
        'IGV Debito Fiscal Facturado',
        `IGV 10.5% MYPE: S/ ${formatFixed(res.igvTasa105Pen)} | IGV 18%: S/ ${formatFixed(res.igvTasa18Pen)}`,
        `S/ ${formatFixed(res.igvDebitoFiscalPen)}`,
      ],
      [
        '(-) Credito Fiscal de Compras / Saldo Favor',
        `Compras 18%: S/ ${formatFixed(params.comprasFactura18ConIgv)} | Compras 10.5%: S/ ${formatFixed(params.comprasFactura105ConIgv)}`,
        `- S/ ${formatFixed(res.creditoFiscalTotalPen + (params.saldoFavorIgvAnterior || 0))}`,
      ],
      [
        'Impuestos Estimados SUNAT del Periodo',
        `IGV Neto: S/ ${formatFixed(res.igvNetoPagarSunatPen)} + Renta (${res.tasaRentaAplicadaPct}%): S/ ${formatFixed(res.pagoCuentaRentaPen + res.cuotaNrusPen)}`,
        `S/ ${formatFixed(res.totalImpuestosSunatPen)}`,
      ],
      [
        '(-) Gastos / Comisiones / Deducciones Internas',
        `${params.gastosDeducciones.length} partida(s) registrada(s)`,
        `- S/ ${formatFixed(res.totalGastosDeduccionesPen)}`,
      ],
      [
        '(=) SALDO LIQUIDO FINAL DE LIQUIDACION',
        params.descontarImpuestosEnCaja
          ? 'Venta Neta (-) Impuestos SUNAT (-) Deducciones'
          : 'Venta Neta (-) Deducciones registradas',
        `S/ ${formatFixed(res.saldoFinalLiquidacionCajaPen)}`,
      ],
    ],
    theme: 'grid',
    styles: { fontSize: 8.5, cellPadding: 2.3 },
    headStyles: { fillColor: [51, 65, 85], textColor: 255 },
    columnStyles: {
      0: { fontStyle: 'bold', cellWidth: 74 },
      1: { cellWidth: 74 },
      2: { halign: 'right', fontStyle: 'bold', cellWidth: 34 },
    },
    didParseCell: (data) => {
      if (data.section === 'body' && (data.row.index === 2 || data.row.index === 8)) {
        data.cell.styles.fillColor = [241, 245, 249];
      }
    },
  });

  // Bloque 2: Cuentas por Cliente / Agencia
  let curY = (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 120;
  if (curY > 235) {
    doc.addPage();
    curY = 16;
  } else {
    curY += 8;
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('2. LIQUIDACION DE CUENTAS POR CLIENTE / EMPRESA', 14, curY);

  autoTable(doc, {
    startY: curY + 3,
    head: [['RUC / Doc.', 'Cliente / Razon Social', 'Docs', 'Unid.', 'Subtotal', 'IGV', 'Total Neto', 'Por Cobrar']],
    body: res.porCliente.map((c) => [
      c.docCliente,
      c.razonSocial.slice(0, 36),
      `${c.totalComprobantes}${c.notasCreditoCount ? ` (${c.notasCreditoCount} NC)` : ''}`,
      formatFixed(c.unidadesNetas),
      formatFixed(c.baseNetaPen),
      formatFixed(c.igvNetoPen),
      `S/ ${formatFixed(c.totalNetoPen)}`,
      `S/ ${formatFixed(c.saldoPorCobrarPen)}`,
    ]),
    theme: 'striped',
    styles: { fontSize: 7.8, cellPadding: 2 },
    headStyles: { fillColor: [30, 64, 175], textColor: 255 },
    columnStyles: {
      2: { halign: 'center' },
      3: { halign: 'right' },
      4: { halign: 'right' },
      5: { halign: 'right' },
      6: { halign: 'right', fontStyle: 'bold' },
      7: { halign: 'right' },
    },
  });

  // Bloque 3: Desglose por Mes de Servicio y por Tarifa
  curY = (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 180;
  if (curY > 225) {
    doc.addPage();
    curY = 16;
  } else {
    curY += 8;
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('3. DESGLOSE POR PERIODO DE SERVICIO Y POR TARIFA UNITARIA', 14, curY);

  autoTable(doc, {
    startY: curY + 3,
    head: [['Periodo de Servicio', 'Comprobantes', 'Unidades / Pax', 'Base sin IGV', 'IGV', 'Total Neto (S/)']],
    body: res.porMesServicio.map((m) => [
      m.periodoLabel,
      String(m.comprobantesCount),
      formatFixed(m.unidadesNetas),
      `S/ ${formatFixed(m.baseNetaPen)}`,
      `S/ ${formatFixed(m.igvNetoPen)}`,
      `S/ ${formatFixed(m.totalNetoPen)}`,
    ]),
    theme: 'grid',
    styles: { fontSize: 8, cellPadding: 2 },
    headStyles: { fillColor: [15, 118, 110], textColor: 255 },
    columnStyles: {
      1: { halign: 'center' },
      2: { halign: 'right' },
      3: { halign: 'right' },
      4: { halign: 'right' },
      5: { halign: 'right', fontStyle: 'bold' },
    },
  });

  curY = (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 220;
  if (curY > 230) {
    doc.addPage();
    curY = 16;
  } else {
    curY += 6;
  }

  autoTable(doc, {
    startY: curY,
    head: [['Tarifa Unitaria (Con IGV)', 'Valor Unit. (Sin IGV)', 'Tasa IGV', 'Docs', 'Unidades Netas', 'Total Acumulado']],
    body: res.porTarifa.slice(0, 20).map((t) => [
      `S/ ${formatFixed(t.precioUnitarioConIgv)}`,
      formatFixed(t.valorUnitarioSinIgv, 4),
      `${t.tasaIgv}%`,
      String(t.comprobantesDondeAparece),
      formatFixed(t.unidadesNetas),
      `S/ ${formatFixed(t.totalEstimadoPen)}`,
    ]),
    theme: 'grid',
    styles: { fontSize: 8, cellPadding: 2 },
    headStyles: { fillColor: [71, 85, 105], textColor: 255 },
    columnStyles: {
      0: { fontStyle: 'bold' },
      1: { halign: 'right' },
      2: { halign: 'center' },
      3: { halign: 'center' },
      4: { halign: 'right' },
      5: { halign: 'right', fontStyle: 'bold' },
    },
  });

  // Bloque de Conformidad y Firmas
  curY = (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 250;
  if (curY > 250) {
    doc.addPage();
    curY = 30;
  } else {
    curY += 22;
  }

  doc.setDrawColor(148, 163, 184);
  doc.line(25, curY, 90, curY);
  doc.line(120, curY, 185, curY);
  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'bold');
  doc.text('ELABORADO / LIQUIDACION', 57.5, curY + 5, { align: 'center' });
  doc.text('CONFORMIDAD GERENCIA / ADMINISTRACION', 152.5, curY + 5, { align: 'center' });

  const cleanDate = new Date().toISOString().slice(0, 10);
  doc.save(`Informe_Liquidacion_General_${res.comprobantesValidosCount}_PDFs_${cleanDate}.pdf`);
}

// ============================================================================
// 4. EXPORTADOR 2: ESTADO DE CUENTA / COBRANZA INDIVIDUAL POR CLIENTE (PDF)
// ============================================================================

export function exportEstadoCuentaClientePdf(
  cliente: ClienteLiquidacionRow,
  res: ResultadoLiquidacionGeneral,
  config: EmpresaEmisoraConfig
): void {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const emisorNombre =
    res.razonSocialEmisorDetectada || config.nombreComercial || config.razonSocial || 'EMPRESA EMISORA';
  const emisorRuc = res.rucEmisorDetectado || config.ruc || '-';

  doc.setFillColor(30, 58, 138);
  doc.rect(0, 0, 297, 28, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.text('ESTADO DE CUENTA Y LIQUIDACION DETALLADA DE COMPROBANTES', 14, 12);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(`Emisor: ${emisorNombre} (RUC ${emisorRuc})`, 14, 19);
  doc.text(
    `Cliente: ${cliente.razonSocial} (${cliente.docCliente})   |   Comprobantes: ${cliente.totalComprobantes}   |   Total Neto: S/ ${formatFixed(cliente.totalNetoPen)}`,
    14,
    24.5
  );

  // Resumen superior del cliente
  autoTable(doc, {
    startY: 32,
    head: [['Ventas Brutas', '(-) Notas Credito', 'Subtotal sin IGV', 'IGV Total', 'Total Facturado Neto', 'Abonado / Pagado', 'SALDO POR PAGAR']],
    body: [
      [
        `S/ ${formatFixed(cliente.ventasBrutasPen)}`,
        `S/ ${formatFixed(cliente.notasCreditoPen)}`,
        `S/ ${formatFixed(cliente.baseNetaPen)}`,
        `S/ ${formatFixed(cliente.igvNetoPen)}`,
        `S/ ${formatFixed(cliente.totalNetoPen)}`,
        `S/ ${formatFixed(cliente.montoCobradoPen)}`,
        `S/ ${formatFixed(cliente.saldoPorCobrarPen)}`,
      ],
    ],
    theme: 'grid',
    styles: { fontSize: 9, halign: 'right', fontStyle: 'bold', cellPadding: 2.5 },
    headStyles: { fillColor: [51, 65, 85], textColor: 255, halign: 'right' },
  });

  const tableStartY = ((doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 48) + 4;

  autoTable(doc, {
    startY: tableStartY,
    head: [['#', 'Tipo', 'Serie-Numero', 'F. Emision', 'F. Servicio', 'Unid.', 'Descripcion / Concepto', 'Subtotal', 'IGV', 'Importe (S/)']],
    body: cliente.comprobantes.map((c, i) => [
      String(i + 1),
      c.tipoLabel,
      c.serieNumero,
      c.fechaEmision || '-',
      c.tieneFechaServicioExplicita ? c.fechaServicio : '-',
      formatFixed(c.unidadesConSigno),
      c.descripcionResumen.slice(0, 82),
      formatFixed(c.basePenConSigno),
      formatFixed(c.igvPenConSigno),
      formatFixed(c.totalPenConSigno),
    ]),
    theme: 'striped',
    styles: { fontSize: 7.5, cellPadding: 1.8 },
    headStyles: { fillColor: [30, 64, 175], textColor: 255 },
    columnStyles: {
      0: { cellWidth: 9, halign: 'center' },
      1: { cellWidth: 22 },
      2: { cellWidth: 27, fontStyle: 'bold' },
      3: { cellWidth: 21, halign: 'center' },
      4: { cellWidth: 21, halign: 'center' },
      5: { cellWidth: 14, halign: 'right' },
      6: { cellWidth: 95 },
      7: { cellWidth: 20, halign: 'right' },
      8: { cellWidth: 18, halign: 'right' },
      9: { cellWidth: 22, halign: 'right', fontStyle: 'bold' },
    },
  });

  const safeClient = cliente.razonSocial.replace(/[^A-Z0-9]+/gi, '_').slice(0, 30);
  doc.save(`Estado_Cuenta_${safeClient}_${cliente.totalComprobantes}_Docs.pdf`);
}

// ============================================================================
// 5. EXPORTADOR 3: EXCEL CONTABLE MAESTRO MULTI-HOJA (.XLSX DE 7 PESTAÑAS)
// ============================================================================

export function buildLiquidacionExcelBuffer(
  res: ResultadoLiquidacionGeneral,
  params: LiquidacionParams,
  config: EmpresaEmisoraConfig
): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const emisorNombre =
    res.razonSocialEmisorDetectada || config.nombreComercial || config.razonSocial || 'EMPRESA';
  const emisorRuc = res.rucEmisorDetectado || config.ruc || '-';

  // Hoja 1: Resumen Ejecutivo y Tributario
  const resumenRows = [
    { Seccion: 'IDENTIFICACION', Concepto: 'Empresa Emisora', Detalle: emisorNombre, Monto_PEN: '' },
    { Seccion: 'IDENTIFICACION', Concepto: 'RUC Emisor', Detalle: emisorRuc, Monto_PEN: '' },
    { Seccion: 'IDENTIFICACION', Concepto: 'Titulo Liquidacion', Detalle: params.tituloLiquidacion, Monto_PEN: '' },
    {
      Seccion: 'ARCHIVOS AUDITADOS',
      Concepto: 'Comprobantes Unicos Validos',
      Detalle: `${res.facturasCount} Facturas, ${res.boletasCount} Boletas, ${res.notasCreditoCount} NC, ${res.notasDebitoCount} ND`,
      Monto_PEN: res.comprobantesValidosCount,
    },
    {
      Seccion: 'ARCHIVOS AUDITADOS',
      Concepto: 'Duplicados Descartados Automaticamente',
      Detalle: 'No sumados para evitar doble conteo',
      Monto_PEN: res.duplicadosDescartados.length,
    },
    {
      Seccion: 'VENTAS GENERALES',
      Concepto: 'Ventas Brutas Emitidas (+)',
      Detalle: 'Facturas + Boletas + Notas de Debito',
      Monto_PEN: res.ventasBrutasPen,
    },
    {
      Seccion: 'VENTAS GENERALES',
      Concepto: '(-) Notas de Credito / Anulaciones',
      Detalle: `${res.notasCreditoCount} comprobante(s) que restan`,
      Monto_PEN: -res.descuentoNotasCreditoPen,
    },
    {
      Seccion: 'VENTAS GENERALES',
      Concepto: '(=) VENTA NETA TOTAL FACTURADA (CON IGV)',
      Detalle: `${res.unidadesTotalesNetas} unidades / servicios netos`,
      Monto_PEN: res.ventaNetaTotalPen,
    },
    {
      Seccion: 'DESGLOSE CONTABLE',
      Concepto: 'Base Imponible Gravada Neta (SIN IGV)',
      Detalle: 'Valor Venta Neto',
      Monto_PEN: res.baseImponibleNetaPen,
    },
    {
      Seccion: 'DESGLOSE CONTABLE',
      Concepto: 'Operaciones Exoneradas / Inafectas',
      Detalle: 'Sin afectacion IGV',
      Monto_PEN: res.exoInafectaNetaPen,
    },
    {
      Seccion: 'DESGLOSE CONTABLE',
      Concepto: 'IGV Debito Fiscal Total',
      Detalle: `IGV 10.5%: ${res.igvTasa105Pen} | IGV 18%: ${res.igvTasa18Pen}`,
      Monto_PEN: res.igvDebitoFiscalPen,
    },
    {
      Seccion: 'LIQUIDACION SUNAT',
      Concepto: '(-) Credito Fiscal IGV Compras',
      Detalle: `Compras 18%: ${params.comprasFactura18ConIgv} | Compras 10.5%: ${params.comprasFactura105ConIgv}`,
      Monto_PEN: -res.creditoFiscalTotalPen,
    },
    {
      Seccion: 'LIQUIDACION SUNAT',
      Concepto: '(-) Saldo a Favor IGV Mes Anterior',
      Detalle: 'Arrastre periodo previo',
      Monto_PEN: -(params.saldoFavorIgvAnterior || 0),
    },
    {
      Seccion: 'LIQUIDACION SUNAT',
      Concepto: 'IGV Neto Estimado a Pagar SUNAT',
      Detalle: res.saldoFavorIgvSiguientePen > 0 ? `Nuevo saldo a favor: S/ ${res.saldoFavorIgvSiguientePen}` : 'Tributo resultante',
      Monto_PEN: res.igvNetoPagarSunatPen,
    },
    {
      Seccion: 'LIQUIDACION SUNAT',
      Concepto: 'Pago a Cuenta Impuesto a la Renta',
      Detalle: `Tasa aplicada: ${res.tasaRentaAplicadaPct}%`,
      Monto_PEN: res.pagoCuentaRentaPen + res.cuotaNrusPen,
    },
    {
      Seccion: 'LIQUIDACION SUNAT',
      Concepto: 'TOTAL IMPUESTOS SUNAT DEL PERIODO',
      Detalle: 'IGV Neto + Renta Mensual',
      Monto_PEN: res.totalImpuestosSunatPen,
    },
    {
      Seccion: 'LIQUIDACION CAJA',
      Concepto: '(-) Gastos / Comisiones / Deducciones',
      Detalle: `${params.gastosDeducciones.length} partida(s)`,
      Monto_PEN: -res.totalGastosDeduccionesPen,
    },
    {
      Seccion: 'LIQUIDACION CAJA',
      Concepto: '(=) SALDO LIQUIDO FINAL DE LIQUIDACION',
      Detalle: 'Monto neto final resultante',
      Monto_PEN: res.saldoFinalLiquidacionCajaPen,
    },
    {
      Seccion: 'COBRANZA',
      Concepto: 'Total Cobrado / Abonado por Clientes',
      Detalle: 'Pagos registrados',
      Monto_PEN: res.totalCobradoClientesPen,
    },
    {
      Seccion: 'COBRANZA',
      Concepto: 'Total Pendiente por Cobrar',
      Detalle: 'Cuentas por cobrar activas',
      Monto_PEN: res.totalPendienteCobrarPen,
    },
  ];
  const wsResumen = XLSX.utils.json_to_sheet(resumenRows);
  wsResumen['!cols'] = [{ wch: 22 }, { wch: 42 }, { wch: 52 }, { wch: 18 }];
  XLSX.utils.book_append_sheet(wb, wsResumen, '1_Resumen_Liquidacion');

  // Hoja 2: Registro Completo de los 500+ Comprobantes (Formato Contable / SIRE)
  const ventasRows = res.comprobantes.map((c, i) => ({
    '#': i + 1,
    'Cod. Tipo': c.tipoComprobante,
    Tipo: c.tipoLabel,
    Serie: c.serie,
    Correlativo: c.numeroInt,
    'Comprobante SUNAT': c.serieNumero,
    'Fecha Emision': c.fechaEmision,
    'Mes Emision': c.mesEmision,
    'Fecha Servicio Real': c.tieneFechaServicioExplicita ? c.fechaServicio : '',
    'Mes Servicio': c.mesServicio,
    'RUC / DNI Cliente': c.docCliente,
    'Razon Social / Cliente': c.razonSocialCliente,
    Moneda: c.moneda,
    'Forma Pago': c.formaPago,
    'Tasa IGV (%)': c.tasaIgv,
    Unidades: c.unidadesConSigno,
    'Base Imponible (PEN)': c.basePenConSigno,
    'IGV (PEN)': c.igvPenConSigno,
    'Importe Total (PEN)': c.totalPenConSigno,
    'Total Moneda Orig.': c.signo * c.totalOrig,
    'Doc. Modificado (NC/ND)': c.docModificado || '',
    'Afectado por NC': c.afectadoPorNc || '',
    'Detraccion Est. (PEN)': c.montoDetraccionEstimada,
    'Descripcion / Glosa': c.descripcionResumen,
    'Archivo Origen': c.relativePath,
  }));
  const wsVentas = XLSX.utils.json_to_sheet(
    ventasRows.length ? ventasRows : [{ Info: 'Sin comprobantes cargados' }]
  );
  wsVentas['!cols'] = [
    { wch: 6 }, { wch: 9 }, { wch: 16 }, { wch: 8 }, { wch: 11 }, { wch: 16 },
    { wch: 13 }, { wch: 11 }, { wch: 16 }, { wch: 11 }, { wch: 14 }, { wch: 34 },
    { wch: 8 }, { wch: 11 }, { wch: 12 }, { wch: 10 }, { wch: 18 }, { wch: 14 },
    { wch: 18 }, { wch: 16 }, { wch: 18 }, { wch: 16 }, { wch: 16 }, { wch: 52 }, { wch: 36 },
  ];
  XLSX.utils.book_append_sheet(wb, wsVentas, '2_Registro_Ventas_500PDF');

  // Hoja 3: Cuentas por Cliente
  const cliRows = res.porCliente.map((c, idx) => ({
    '#': idx + 1,
    'RUC / Documento': c.docCliente,
    'Cliente / Razon Social': c.razonSocial,
    Facturas: c.facturasCount,
    Boletas: c.boletasCount,
    'Notas Credito': c.notasCreditoCount,
    'Total Docs': c.totalComprobantes,
    'Unidades Netas': c.unidadesNetas,
    'Ventas Brutas (PEN)': c.ventasBrutasPen,
    '(-) Notas Credito (PEN)': c.notasCreditoPen,
    'Subtotal sin IGV (PEN)': c.baseNetaPen,
    'IGV Neto (PEN)': c.igvNetoPen,
    'Total Neto Facturado (PEN)': c.totalNetoPen,
    '% Participacion': c.participacionPct,
    'Estado Cobranza': c.estadoCobranza,
    'Monto Cobrado (PEN)': c.montoCobradoPen,
    'Saldo por Cobrar (PEN)': c.saldoPorCobrarPen,
    'Nota Cobranza': c.notaCobro,
  }));
  const wsCli = XLSX.utils.json_to_sheet(cliRows.length ? cliRows : [{ Info: 'Sin clientes' }]);
  wsCli['!cols'] = [
    { wch: 5 }, { wch: 15 }, { wch: 36 }, { wch: 10 }, { wch: 10 }, { wch: 13 },
    { wch: 11 }, { wch: 14 }, { wch: 18 }, { wch: 18 }, { wch: 18 }, { wch: 15 },
    { wch: 22 }, { wch: 14 }, { wch: 15 }, { wch: 18 }, { wch: 18 }, { wch: 28 },
  ];
  XLSX.utils.book_append_sheet(wb, wsCli, '3_Cuentas_Por_Cliente');

  // Hoja 4: Por Mes de Emisión vs Mes de Servicio
  const periodoRows = [
    ...res.porMesEmision.map((m) => ({
      Criterio: 'POR FECHA DE EMISION SUNAT',
      Periodo: m.periodoLabel,
      Comprobantes: m.comprobantesCount,
      'Notas Credito': m.notasCreditoCount,
      Unidades: m.unidadesNetas,
      'Base sin IGV (PEN)': m.baseNetaPen,
      'IGV (PEN)': m.igvNetoPen,
      'Total Neto (PEN)': m.totalNetoPen,
    })),
    ...res.porMesServicio.map((m) => ({
      Criterio: 'POR MES REAL DE SERVICIO / CONSUMO',
      Periodo: m.periodoLabel,
      Comprobantes: m.comprobantesCount,
      'Notas Credito': m.notasCreditoCount,
      Unidades: m.unidadesNetas,
      'Base sin IGV (PEN)': m.baseNetaPen,
      'IGV (PEN)': m.igvNetoPen,
      'Total Neto (PEN)': m.totalNetoPen,
    })),
  ];
  const wsPer = XLSX.utils.json_to_sheet(periodoRows.length ? periodoRows : [{ Info: 'Sin periodos' }]);
  wsPer['!cols'] = [{ wch: 34 }, { wch: 28 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 18 }, { wch: 15 }, { wch: 18 }];
  XLSX.utils.book_append_sheet(wb, wsPer, '4_Por_Mes_Emision_Servicio');

  // Hoja 5: Unidades por Tarifa / Precio Unitario
  const tarRows = res.porTarifa.map((t, i) => ({
    '#': i + 1,
    'Precio Unitario con IGV (S/)': t.precioUnitarioConIgv,
    'Valor Unitario sin IGV': t.valorUnitarioSinIgv,
    'Tasa IGV (%)': t.tasaIgv,
    'Comprobantes donde aparece': t.comprobantesDondeAparece,
    'Unidades Netas Vendidas': t.unidadesNetas,
    'Total Acumulado (PEN)': t.totalEstimadoPen,
    'Ejemplo de Descripcion': t.ejemploDescripcion,
  }));
  const wsTar = XLSX.utils.json_to_sheet(tarRows.length ? tarRows : [{ Info: 'Sin tarifas' }]);
  wsTar['!cols'] = [{ wch: 5 }, { wch: 24 }, { wch: 22 }, { wch: 14 }, { wch: 24 }, { wch: 20 }, { wch: 20 }, { wch: 50 }];
  XLSX.utils.book_append_sheet(wb, wsTar, '5_Unidades_Por_Tarifa');

  // Hoja 6: Auditoría de Correlativos Faltantes, Duplicados y Descartados
  const auditRows: Array<Record<string, string | number>> = [];
  for (const s of res.auditoriaSeries) {
    auditRows.push({
      Categoria: 'RANGO SERIE',
      Referencia: `${s.tipoLabel} ${s.serie}`,
      Estado: s.totalFaltantes === 0 ? 'COMPLETO SIN HUECOS' : `FALTAN ${s.totalFaltantes} CORRELATIVO(S)`,
      Detalle: `Del ${s.serie}-${String(s.minNumero).padStart(6, '0')} al ${s.serie}-${String(s.maxNumero).padStart(6, '0')} (${s.presentesUnicos} presentes de ${s.esperadosEnRango}). ${s.faltantes.length ? `Faltan: ${s.faltantes.join(', ')}` : ''}`,
    });
  }
  for (const d of res.duplicadosDescartados) {
    auditRows.push({
      Categoria: 'DUPLICADO OMITIDO',
      Referencia: d.serieNumero || d.fileName,
      Estado: 'NO SUMADO DOBLE',
      Detalle: `${d.relativePath} -> ${d.detalle}`,
    });
  }
  for (const nc of res.archivosNoComprobante) {
    auditRows.push({
      Categoria: nc.motivo,
      Referencia: nc.fileName,
      Estado: 'EXCLUIDO',
      Detalle: `${nc.relativePath} -> ${nc.detalle}`,
    });
  }
  const wsAud = XLSX.utils.json_to_sheet(auditRows.length ? auditRows : [{ Estado: 'Todo limpio sin alertas' }]);
  wsAud['!cols'] = [{ wch: 20 }, { wch: 26 }, { wch: 28 }, { wch: 90 }];
  XLSX.utils.book_append_sheet(wb, wsAud, '6_Auditor_Correlativos_NC');

  // Hoja 7: Detalle de Líneas / Ítems individuales
  const itemRows: Array<Record<string, string | number>> = [];
  for (const c of res.comprobantes) {
    if (c.parsed.items.length > 0) {
      for (const it of c.parsed.items) {
        itemRows.push({
          Comprobante: c.serieNumero,
          Tipo: c.tipoLabel,
          'Fecha Emision': c.fechaEmision,
          'Fecha Servicio Item': it.fechaServicioItem || c.fechaServicio || '',
          Cliente: c.razonSocialCliente,
          Cantidad: c.signo * it.cantidad,
          Unidad: it.unidad,
          Descripcion: it.descripcion,
          'Valor Unitario sin IGV': it.valorUnitario,
          'Precio Unitario con IGV': it.precioUnitarioConIgv,
          'Total Linea Est. (S/)': roundSunat(c.signo * it.totalLineaEstimado, 2),
        });
      }
    }
  }
  const wsItems = XLSX.utils.json_to_sheet(
    itemRows.length ? itemRows : [{ Info: 'Los comprobantes no detallaron lineas individuales' }]
  );
  wsItems['!cols'] = [
    { wch: 16 }, { wch: 14 }, { wch: 13 }, { wch: 16 }, { wch: 32 },
    { wch: 10 }, { wch: 10 }, { wch: 54 }, { wch: 20 }, { wch: 20 }, { wch: 18 },
  ];
  XLSX.utils.book_append_sheet(wb, wsItems, '7_Detalle_Items_Lineas');

  return XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
}

export function downloadLiquidacionExcelMaestro(
  res: ResultadoLiquidacionGeneral,
  params: LiquidacionParams,
  config: EmpresaEmisoraConfig
): void {
  const buffer = buildLiquidacionExcelBuffer(res, params, config);
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const cleanDate = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `Liquidacion_Maestra_${res.comprobantesValidosCount}_Comprobantes_${cleanDate}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ============================================================================
// 6. EXPORTADOR 4: PAQUETE .ZIP ORDENADO Y RENOMBRADO SIN DUPLICADOS
// ============================================================================

export async function exportLiquidacionZipOrdenado(
  res: ResultadoLiquidacionGeneral,
  params: LiquidacionParams,
  config: EmpresaEmisoraConfig,
  modoCarpeta: 'POR_CLIENTE' | 'POR_MES_EMISION' | 'POR_MES_SERVICIO'
): Promise<void> {
  const zip = new JSZip();

  // Incluir automáticamente el Excel Maestro en la raíz del ZIP
  const excelBuf = buildLiquidacionExcelBuffer(res, params, config);
  zip.file(`00_LIQUIDACION_GENERAL_${res.comprobantesValidosCount}_DOCS.xlsx`, excelBuf);

  const safeSeg = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 55) || 'VARIOS';

  for (const c of res.comprobantes) {
    if (!c.file) continue;
    const ext = c.fileName.toLowerCase().endsWith('.xml') ? 'xml' : 'pdf';
    const cleanClient = safeSeg(c.razonSocialCliente).slice(0, 32);
    const cleanFileName = `${c.fechaEmision || 'SIN-FECHA'}_${c.serieNumero}_${cleanClient}_S-${Math.abs(c.totalOrig).toFixed(2)}.${ext}`;

    let folder = '';
    if (modoCarpeta === 'POR_CLIENTE') {
      folder = `Clientes/${safeSeg(`${c.docCliente}_${c.razonSocialCliente}`)}`;
    } else if (modoCarpeta === 'POR_MES_SERVICIO') {
      folder = `Por_Mes_Servicio/${safeSeg(c.mesServicio)}`;
    } else {
      folder = `Por_Mes_Emision/${safeSeg(c.mesEmision)}`;
    }

    const buf = await c.file.arrayBuffer();
    zip.file(`${folder}/${cleanFileName}`, buf);
  }

  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 5 } });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Archivo_Liquidacion_${modoCarpeta}_${res.comprobantesValidosCount}_PDFs.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ============================================================================
// 7. CONVERSOR OPCIONAL A BANDEJA GENERAL DEL SISTEMA
// ============================================================================

export function convertLiquidadosToBandejaRecords(
  comprobantes: ComprobanteLiquidado[]
): ComprobanteRecord[] {
  const now = new Date().toISOString();
  return comprobantes
    .filter((c) => c.tipoComprobante === '01' || c.tipoComprobante === '03')
    .map((c) => ({
      id: crypto.randomUUID(),
      notaInterna: c.serieNumero,
      tipoComprobante: c.tipoComprobante,
      fechaConsumo: c.fechaServicio || c.fechaEmision || now.slice(0, 10),
      fechaEmisionSunat: c.fechaEmision || now.slice(0, 10),
      serieSunat: c.serie,
      numeroSunat: c.numero.padStart(6, '0'),
      tipoDocCliente: c.docCliente.length === 11 ? '6' : c.docCliente.length === 8 ? '1' : '0',
      numeroDocCliente: c.docCliente === 'SIN-DOC' ? '' : c.docCliente,
      razonSocialCliente: c.razonSocialCliente,
      direccionCliente: '',
      emailCliente: '',
      moneda: c.moneda,
      tipoCambio: 3.75,
      modoCalculo: 'INCLUYE_IGV',
      tasaIgv: c.tasaIgv,
      recargoConsumoPct: 0,
      descuentoGlobal: 0,
      formaPago: c.formaPago,
      incluirRefFechaEnDesc: false,
      observaciones: c.afectadoPorNc ? `Afectado por NC ${c.afectadoPorNc}` : `Importado de PDF (${c.fileName})`,
      items:
        c.parsed.items.length > 0
          ? c.parsed.items.map((it) => ({
              id: crypto.randomUUID(),
              unidad: it.unidad === 'ZZ' ? 'ZZ' : 'NIU',
              descripcion: it.descripcion,
              cantidad: it.cantidad,
              montoIngresado: roundSunat(it.precioUnitarioConIgv, 2),
              esTotalLinea: false,
              afectacion: c.tasaIgv === 0 ? '20' : '10',
            }))
          : [
              {
                id: crypto.randomUUID(),
                unidad: 'ZZ',
                descripcion: c.descripcionResumen,
                cantidad: 1,
                montoIngresado: c.totalOrig,
                esTotalLinea: true,
                afectacion: c.tasaIgv === 0 ? '20' : '10',
              },
            ],
      estado: c.afectadoPorNc ? 'ANULADO' : 'ARCHIVADO',
      pdfAdjunto: {
        id: crypto.randomUUID(),
        fileName: c.fileName,
        size: c.file?.size || 0,
        uploadedAt: now,
        esOficialSunat: true,
        parsedSummary: {
          serieNumero: c.serieNumero,
          fechaEmision: c.fechaEmision,
          rucCliente: c.docCliente,
          razonSocial: c.razonSocialCliente,
          total: c.totalOrig,
          igv: c.igvOrig,
        },
      },
      creadoEn: now,
      actualizadoEn: now,
    }));
}
