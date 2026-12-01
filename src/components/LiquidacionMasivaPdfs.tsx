import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Building2,
  CalendarRange,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  FolderUp,
  Inbox,
  Layers,
  Plus,
  Receipt,
  RotateCcw,
  Scale,
  Search,
  ShieldCheck,
  Sparkles,
  Tag,
  Trash2,
  UploadCloud,
  Wallet,
} from 'lucide-react';
import type { ComprobanteRecord, EmpresaEmisoraConfig } from '../types/sunat';
import { parseSunatText } from '../lib/sunatPdfParser';
import {
  computeLiquidacionGeneral,
  convertLiquidadosToBandejaRecords,
  downloadLiquidacionExcelMaestro,
  exportEstadoCuentaClientePdf,
  exportLiquidacionEjecutivaPdf,
  exportLiquidacionZipOrdenado,
  extractFilesFromDataTransfer,
  ingestMassiveSunatFiles,
  type ArchivoDescartadoInfo,
  type ClienteLiquidacionRow,
  type GastoDeduccionItem,
  type LiquidacionParams,
  type LiquidacionRawEntry,
  type RegimenTributarioLiquidacion,
} from '../lib/pdfLiquidacionEngine';
import { formatFixed, roundSunat } from '../lib/sunatMath';

interface LiquidacionMasivaPdfsProps {
  config: EmpresaEmisoraConfig;
  onImportToBandeja: (nuevos: ComprobanteRecord[]) => void;
  onNotify: (msg: string, tone?: 'success' | 'error' | 'info') => void;
}

type SubViewTab =
  | 'RESUMEN_CAJA'
  | 'POR_CLIENTE'
  | 'POR_PERIODO'
  | 'POR_TARIFA'
  | 'AUDITORIA_SERIES'
  | 'PADRON_500';

const PARAMS_STORAGE_KEY = 'fs_liquidacion_params_v1';

function createDefaultParams(config: EmpresaEmisoraConfig): LiquidacionParams {
  const defaultRegimen: RegimenTributarioLiquidacion =
    config.tasaIgvDefecto === 10.5 ? 'MYPE_10' : 'MYPE_10';
  const ym = new Date().toISOString().slice(0, 7);
  return {
    tituloLiquidacion: 'LIQUIDACIÓN GENERAL Y CIERRE CONTABLE DE COMPROBANTES SUNAT',
    periodoReferencia: `Cierre General (${ym})`,
    tipoCambioUsd: 3.75,
    regimen: defaultRegimen,
    coeficientePersonalizado: 1.5,
    comprasFactura18ConIgv: 0,
    comprasFactura105ConIgv: 0,
    igvComprasAdicionalDirecto: 0,
    saldoFavorIgvAnterior: 0,
    descontarImpuestosEnCaja: true,
    tasaDetraccionSpot: 0,
    umbralDetraccionPen: 700,
    gastosDeducciones: [],
    pagosPorCliente: {},
  };
}

function loadSavedParams(config: EmpresaEmisoraConfig): LiquidacionParams {
  try {
    const raw = localStorage.getItem(PARAMS_STORAGE_KEY);
    if (!raw) return createDefaultParams(config);
    const parsed = JSON.parse(raw) as Partial<LiquidacionParams>;
    return { ...createDefaultParams(config), ...parsed };
  } catch {
    return createDefaultParams(config);
  }
}

/**
 * Genera un lote demostrativo realista de 120 comprobantes electrónicos (con agencias,
 * distintas tarifas, fechas de servicio de varios meses, 2 Notas de Crédito y 1 hueco de serie)
 * para probar todos los reportes al instante sin afectar archivos reales.
 */
function buildDemoBatch120(config: EmpresaEmisoraConfig): LiquidacionRawEntry[] {
  const clientesDemo = [
    { ruc: '20272990086', nombre: 'COLONIAL TOURS SRL' },
    { ruc: '20454089123', nombre: 'COLCA TREK EXPEDICIONES SAC' },
    { ruc: '20558129034', nombre: 'CONDOR TRAVEL PERU S.A.' },
    { ruc: '20601948271', nombre: 'CORPORACION TURISTICA SUR EIRL' },
  ];
  const mesesServicio = [
    { txt: '12 DE AGOSTO DEL 2026', emi: '25/11/2026' },
    { txt: '19 DE SETIEMBRE DEL 2026', emi: '25/11/2026' },
    { txt: '24 DE OCTUBRE DEL 2026', emi: '26/11/2026' },
    { txt: '15 DE NOVIEMBRE DEL 2026', emi: '28/11/2026' },
  ];

  const entries: LiquidacionRawEntry[] = [];
  const rucEmisor = config.ruc || '10459037336';
  const razonEmisor = config.razonSocial || 'EMPRESA EMISORA DEMO';
  const tasa = config.tasaIgvDefecto === 10.5 ? 10.5 : 18;
  const factor = 1 + tasa / 100;

  for (let i = 1; i <= 118; i++) {
    // Dejar intencionalmente libre el correlativo 1455 para demostrar el detector de faltantes
    const num = i >= 55 ? 1400 + i + 1 : 1400 + i;
    const cli = clientesDemo[i % clientesDemo.length];
    const mInfo = mesesServicio[i % mesesServicio.length];
    const esTarifaReducida = i % 3 === 0;
    const precioConIgv = esTarifaReducida ? 15 : 25;
    const cant = esTarifaReducida ? 1 : (i % 6) + 2;
    const total = roundSunat(precioConIgv * cant, 2);
    const sub = roundSunat(total / factor, 2);
    const igv = roundSunat(total - sub, 2);
    const vu = (precioConIgv / factor).toFixed(4);

    const mockText = [
      razonEmisor,
      'FACTURA ELECTRONICA',
      `RUC: ${rucEmisor}`,
      `E001-${num}`,
      `Fecha de Emisión : ${mInfo.emi}`,
      `Señor(es) : ${cli.nombre}`,
      `RUC : ${cli.ruc}`,
      'Tipo de Moneda : SOLES',
      'Forma de pago: Contado',
      'Cantidad Unidad Medida Descripción Valor Unitario ICBPER',
      `${cant.toFixed(2)} UNIDAD ${cant} SERVICIO CORPORATIVO ATENCION(SERVICIO ${mInfo.txt}) ${vu} 0.00`,
      `Sub Total Ventas : S/ ${sub.toFixed(2)}`,
      `IGV : S/ ${igv.toFixed(2)}`,
      `Importe Total : S/ ${total.toFixed(2)}`,
    ].join('\n');

    const fileName = `PDF-DOC-E001-${num}${rucEmisor}.pdf`;
    entries.push({
      id: `demo_${i}`,
      fileName,
      relativePath: `Carpeta_Demo_Noviembre/${fileName}`,
      parsed: parseSunatText(mockText, fileName, `Carpeta_Demo_Noviembre/${fileName}`),
    });
  }

  // Agregar 2 Notas de Crédito que anulan E001-1402 y E001-1405
  [1402, 1405].forEach((targetNum, idx) => {
    const ncNum = 20 + idx;
    const refEntry = entries.find((e) => e.parsed.numero === String(targetNum));
    const total = refEntry?.parsed.total || 50;
    const sub = refEntry?.parsed.opGravada || roundSunat(total / factor, 2);
    const igv = refEntry?.parsed.igv || roundSunat(total - sub, 2);

    const ncText = [
      razonEmisor,
      'NOTA DE CREDITO ELECTRONICA',
      `RUC: ${rucEmisor}`,
      `E001-${ncNum}`,
      'Fecha de Emisión : 29/11/2026',
      `Señor(es) : ${refEntry?.parsed.razonSocialCliente || 'COLONIAL TOURS SRL'}`,
      `RUC : ${refEntry?.parsed.docCliente || '20272990086'}`,
      `Factura Electrónica : E001-${targetNum}`,
      'Motivo de emisión : Anulación de la operación',
      `Sub Total Ventas : S/ ${sub.toFixed(2)}`,
      `IGV : S/ ${igv.toFixed(2)}`,
      `Importe Total : S/ ${total.toFixed(2)}`,
    ].join('\n');

    const fn = `PDF-NC-E001-${ncNum}${rucEmisor}.pdf`;
    entries.push({
      id: `demo_nc_${ncNum}`,
      fileName: fn,
      relativePath: `Carpeta_Demo_Noviembre/Notas_Credito/${fn}`,
      parsed: parseSunatText(ncText, fn, `Carpeta_Demo_Noviembre/Notas_Credito/${fn}`),
    });
  });

  return entries;
}

export const LiquidacionMasivaPdfs: React.FC<LiquidacionMasivaPdfsProps> = ({
  config,
  onImportToBandeja,
  onNotify,
}) => {
  const [rawEntries, setRawEntries] = useState<LiquidacionRawEntry[]>([]);
  const [extraSkipped, setExtraSkipped] = useState<ArchivoDescartadoInfo[]>([]);
  const [params, setParams] = useState<LiquidacionParams>(() => loadSavedParams(config));

  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0, currentFile: '', sumaParcial: 0 });
  const [dragActive, setDragActive] = useState(false);
  const [activeSubTab, setActiveSubTab] = useState<SubViewTab>('RESUMEN_CAJA');

  // Formulario nuevo gasto/deducción
  const [nuevoConcepto, setNuevoConcepto] = useState('');
  const [nuevaCategoria, setNuevaCategoria] = useState<GastoDeduccionItem['categoria']>('OPERATIVO');
  const [nuevoMonto, setNuevoMonto] = useState('');

  // Configuración ZIP y filtros de padrón
  const [zipModo, setZipModo] = useState<'POR_CLIENTE' | 'POR_MES_EMISION' | 'POR_MES_SERVICIO'>('POR_CLIENTE');
  const [zipGenerating, setZipGenerating] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [padronFilter, setPadronFilter] = useState<'TODOS' | '01' | '03' | '07' | 'AFECTADO_NC' | 'DETRACCION'>('TODOS');
  const [pageIdx, setPageIdx] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(PARAMS_STORAGE_KEY, JSON.stringify(params));
    } catch {
      // ignore quota errors
    }
  }, [params]);

  const liquidacion = useMemo(
    () => computeLiquidacionGeneral(rawEntries, params, extraSkipped),
    [rawEntries, params, extraSkipped]
  );

  const processIncomingBatch = async (items: Array<{ file: File; relativePath: string }>) => {
    if (!items.length) {
      onNotify('No se encontraron archivos dentro de la selección.', 'error');
      return;
    }

    setIsProcessing(true);
    setProgress({ done: 0, total: items.length, currentFile: items[0].file.name, sumaParcial: 0 });

    try {
      const { entries, skippedCdr } = await ingestMassiveSunatFiles(
        items,
        (info) => {
          setProgress(info);
        },
        config.tasaIgvDefecto
      );

      if (!entries.length && !skippedCdr.length) {
        onNotify(
          'No se encontraron archivos .PDF, .XLSX, .CSV, .XML ni .ZIP válidos en la selección.',
          'error'
        );
        setIsProcessing(false);
        return;
      }

      setRawEntries((prev) => [...prev, ...entries]);
      if (skippedCdr.length) {
        setExtraSkipped((prev) => [...prev, ...skippedCdr]);
      }
      setPageIdx(0);
      onNotify(
        `Lectura 100% completada: ${entries.length} registro(s) extraídos y sumados con precisión.`,
        'success'
      );
    } catch {
      onNotify('Ocurrió un inconveniente al leer algunos archivos del lote.', 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleFolderSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = e.target.files;
    if (!list || !list.length) return;
    const mapped = Array.from(list).map((f) => ({
      file: f,
      relativePath: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
    }));
    e.target.value = '';
    await processIncomingBatch(mapped);
  };

  const handleFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = e.target.files;
    if (!list || !list.length) return;
    const mapped = Array.from(list).map((f) => ({
      file: f,
      relativePath: f.name,
    }));
    e.target.value = '';
    await processIncomingBatch(mapped);
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    const extracted = await extractFilesFromDataTransfer(e.dataTransfer);
    await processIncomingBatch(extracted);
  };

  const handleAddGasto = () => {
    const montoNum = parseFloat(nuevoMonto);
    if (!nuevoConcepto.trim() || !Number.isFinite(montoNum) || montoNum <= 0) {
      onNotify('Ingresa un concepto y un monto válido mayor a 0.', 'error');
      return;
    }
    const item: GastoDeduccionItem = {
      id: `gd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      concepto: nuevoConcepto.trim(),
      categoria: nuevaCategoria,
      monto: roundSunat(montoNum, 2),
    };
    setParams((prev) => ({
      ...prev,
      gastosDeducciones: [...prev.gastosDeducciones, item],
    }));
    setNuevoConcepto('');
    setNuevoMonto('');
  };

  const handleUpdatePagoCliente = (
    clienteKey: string,
    patch: Partial<LiquidacionParams['pagosPorCliente'][string]>
  ) => {
    setParams((prev) => {
      const current = prev.pagosPorCliente[clienteKey] || { montoCobrado: 0, estadoManual: 'AUTO' };
      return {
        ...prev,
        pagosPorCliente: {
          ...prev.pagosPorCliente,
          [clienteKey]: { ...current, ...patch },
        },
      };
    });
  };

  const handleMarkAllClientsPaid = (paid: boolean) => {
    setParams((prev) => {
      const next: LiquidacionParams['pagosPorCliente'] = { ...prev.pagosPorCliente };
      for (const c of liquidacion.porCliente) {
        next[c.clienteKey] = {
          montoCobrado: paid ? Math.max(0, c.totalNetoPen) : 0,
          estadoManual: paid ? 'PAGADO' : 'PENDIENTE',
          notaCobro: next[c.clienteKey]?.notaCobro || '',
        };
      }
      return { ...prev, pagosPorCliente: next };
    });
    onNotify(
      paid
        ? 'Todos los clientes fueron marcados como cobrados al 100%.'
        : 'Se restablecieron los estados de cobranza a Pendiente.',
      'info'
    );
  };

  const handleToggleExcludeEntry = (entryId: string) => {
    setRawEntries((prev) =>
      prev.map((e) => (e.id === entryId ? { ...e, excluidoManual: !e.excluidoManual } : e))
    );
  };

  const handleCopyText = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const handleExportZip = async () => {
    if (!liquidacion.comprobantes.some((c) => Boolean(c.file))) {
      onNotify('Carga archivos PDF reales desde tu carpeta para empaquetar el .ZIP.', 'error');
      return;
    }
    setZipGenerating(true);
    try {
      await exportLiquidacionZipOrdenado(liquidacion, params, config, zipModo);
      onNotify('Archivo .ZIP ordenado (con Excel Maestro incluido) descargado con éxito.', 'success');
    } catch {
      onNotify('No se pudo generar el archivo .ZIP.', 'error');
    } finally {
      setZipGenerating(false);
    }
  };

  // Filtrado y paginación del padrón de 500+ comprobantes
  const filteredPadron = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return liquidacion.comprobantes.filter((c) => {
      if (padronFilter === '01' && c.tipoComprobante !== '01') return false;
      if (padronFilter === '03' && c.tipoComprobante !== '03') return false;
      if (padronFilter === '07' && c.tipoComprobante !== '07') return false;
      if (padronFilter === 'AFECTADO_NC' && !c.afectadoPorNc) return false;
      if (padronFilter === 'DETRACCION' && !c.sujetoDetraccion) return false;

      if (!q) return true;
      return (
        c.serieNumero.toLowerCase().includes(q) ||
        c.docCliente.toLowerCase().includes(q) ||
        c.razonSocialCliente.toLowerCase().includes(q) ||
        c.descripcionResumen.toLowerCase().includes(q) ||
        c.fechaEmision.includes(q) ||
        c.fechaServicio.includes(q)
      );
    });
  }, [liquidacion.comprobantes, searchQuery, padronFilter]);

  const PAGE_SIZE = 50;
  const totalPages = Math.max(1, Math.ceil(filteredPadron.length / PAGE_SIZE));
  const safePage = Math.min(pageIdx, totalPages - 1);
  const pageItems = filteredPadron.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const totalHuecosSeries = liquidacion.auditoriaSeries.reduce((acc, s) => acc + s.totalFaltantes, 0);

  return (
    <div className="space-y-6">
      {/* Input oculto para subir carpeta entera con subcarpetas */}
      <input
        ref={folderInputRef}
        type="file"
        multiple
        onChange={handleFolderSelected}
        className="hidden"
        {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
      />
      {/* Input oculto para subir 500+ PDFs sueltos, Relaciones PDF, Excel, XMLs o un .ZIP */}
      <input
        ref={filesInputRef}
        type="file"
        accept=".pdf,.xml,.zip,.xlsx,.xls,.csv"
        multiple
        onChange={handleFilesSelected}
        className="hidden"
      />

      {/* 1. CABECERA Y ZONA DE CARGA MASIVA (500 A 2,500+ PDFS / CARPETAS / ZIP) */}
      <section className="fs-card p-5 sm:p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full fs-pill-accent text-[11px] font-bold">
              <Scale className="w-3.5 h-3.5" />
              Módulo de Liquidación Masiva · 500 a 2,500+ Comprobantes SUNAT
            </div>
            <h2 className="text-lg sm:text-xl font-extrabold tracking-tight text-[var(--text-primary)]">
              Cuentas Generales, Liquidación Ejecutiva y Procesos Post-Facturación
            </h2>
            <p className="text-xs sm:text-sm text-[var(--text-secondary)] max-w-3xl">
              Sube una <strong>carpeta completa (incluyendo subcarpetas)</strong>, selecciona <strong>500+ archivos PDF/XML</strong> o un <strong>.ZIP</strong>. El sistema consolida ventas, descuenta Notas de Crédito, descarta PDFs repetidos, calcula impuestos SUNAT (IGV + Renta), gestiona cobranzas por cliente y genera los informes oficiales listos para Administración y Contabilidad.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {rawEntries.length === 0 && (
              <button
                type="button"
                onClick={() => {
                  setRawEntries(buildDemoBatch120(config));
                  onNotify('Lote demostrativo de 120 comprobantes (con Notas de Crédito y agencias) cargado.', 'info');
                }}
                className="cursor-pointer px-3.5 py-2 rounded-xl fs-pill-peach text-xs font-bold flex items-center gap-1.5 hover:opacity-90 transition"
              >
                <Sparkles className="w-3.5 h-3.5" />
                Probar con 120 PDFs Demo
              </button>
            )}
            {rawEntries.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setRawEntries([]);
                  setExtraSkipped([]);
                  setPageIdx(0);
                  onNotify('Bandeja de liquidación limpiada. Lista para subir nueva carpeta.', 'info');
                }}
                className="cursor-pointer px-3.5 py-2 rounded-xl fs-pill-rose text-xs font-bold flex items-center gap-1.5 hover:opacity-90 transition"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Vaciar Lote ({rawEntries.length})
              </button>
            )}
          </div>
        </div>

        {/* Dropzone de Alto Rendimiento */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragActive(true);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragActive(false);
          }}
          onDrop={handleDrop}
          className={`rounded-2xl border-2 border-dashed p-6 sm:p-7 text-center transition ${
            dragActive
              ? 'border-[var(--accent-bg)] bg-[var(--accent-soft)]'
              : 'border-[var(--border-strong)] bg-[var(--bg-inset)] hover:border-[var(--accent-border)]'
          }`}
        >
          <div className="max-w-2xl mx-auto space-y-4">
            <div className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center fs-pill-accent">
              <UploadCloud className="w-6 h-6" />
            </div>
            <div className="space-y-1">
              <p className="text-sm sm:text-base font-extrabold text-[var(--text-primary)]">
                Arrastra aquí tu Carpeta Completa de PDFs SUNAT (o tus 500+ archivos / .ZIP)
              </p>
              <p className="text-xs text-[var(--text-muted)]">
                Lee automáticamente carpetas anidadas por fechas o empresas · Descarta duplicados · Soporta Facturas, Boletas, Notas de Crédito y XML UBL 2.1
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
              <button
                type="button"
                disabled={isProcessing}
                onClick={() => folderInputRef.current?.click()}
                className="cursor-pointer px-4 py-2.5 rounded-xl fs-btn-primary text-xs sm:text-sm font-bold flex items-center gap-2 shadow-xs disabled:opacity-50"
              >
                <FolderUp className="w-4 h-4" />
                {rawEntries.length > 0 ? 'Agregar Otra Carpeta Completa' : 'Subir Carpeta Completa (500+ PDFs)'}
              </button>

              <button
                type="button"
                disabled={isProcessing}
                onClick={() => filesInputRef.current?.click()}
                className="cursor-pointer px-4 py-2.5 rounded-xl fs-btn-soft text-xs sm:text-sm font-bold flex items-center gap-2 disabled:opacity-50"
              >
                <FileText className="w-4 h-4" style={{ color: 'var(--accent-text)' }} />
                Seleccionar Archivos PDF / Excel / XML / .ZIP
              </button>
            </div>
          </div>

          {/* Barra de progreso en tiempo real durante la lectura de cientos de PDFs */}
          {isProcessing && (
            <div className="mt-5 max-w-xl mx-auto fs-card p-4 text-left space-y-2">
              <div className="flex items-center justify-between text-xs font-bold">
                <span className="text-[var(--text-primary)]">
                  Procesando lote: {progress.done} de {progress.total} documentos (
                  {progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0}%)
                </span>
                <span className="font-mono-num" style={{ color: 'var(--sage-text)' }}>
                  Suma parcial: S/ {formatFixed(progress.sumaParcial)}
                </span>
              </div>
              <div className="w-full h-2.5 rounded-full bg-[var(--bg-inset)] overflow-hidden">
                <div
                  className="h-full rounded-full transition-all duration-150"
                  style={{
                    width: `${progress.total > 0 ? Math.min(100, (progress.done / progress.total) * 100) : 5}%`,
                    backgroundColor: 'var(--accent-bg)',
                  }}
                />
              </div>
              <p className="text-[11px] text-[var(--text-muted)] truncate">
                Analizando: {progress.currentFile}
              </p>
            </div>
          )}
        </div>
      </section>

      {/* CONTENIDO PRINCIPAL CUANDO HAY ARCHIVOS O COMPROBANTES CARGADOS */}
      {(liquidacion.comprobantesValidosCount > 0 || rawEntries.length > 0 || extraSkipped.length > 0) && (
        <>
          {/* 2. BARRA EJECUTIVA DE ENTREGABLES Y PROCESOS EN 1 CLIC */}
          <section className="fs-card p-4 sm:p-5 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
            <div className="space-y-0.5">
              <div className="text-xs font-extrabold uppercase tracking-wider text-[var(--text-muted)]">
                Entregables Oficiales listos para Gerencia, Administración y Contabilidad
              </div>
              <div className="text-xs text-[var(--text-secondary)]">
                <strong>{liquidacion.comprobantesValidosCount}</strong> comprobantes válidos únicos ·{' '}
                {liquidacion.duplicadosDescartados.length > 0 && (
                  <span style={{ color: 'var(--peach-text)' }}>
                    {liquidacion.duplicadosDescartados.length} duplicado(s) omitido(s) ·{' '}
                  </span>
                )}
                Período emisión: <span className="font-mono-num">{liquidacion.fechaEmisionMin || '-'}</span> a{' '}
                <span className="font-mono-num">{liquidacion.fechaEmisionMax || '-'}</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  exportLiquidacionEjecutivaPdf(liquidacion, params, config);
                  onNotify('Informe Ejecutivo de Liquidación General en PDF descargado.', 'success');
                }}
                className="cursor-pointer px-3.5 py-2.5 rounded-xl fs-btn-primary text-xs font-bold flex items-center gap-2"
              >
                <Download className="w-4 h-4" />
                Informe Liquidación (PDF Ejecutivo)
              </button>

              <button
                type="button"
                onClick={() => {
                  downloadLiquidacionExcelMaestro(liquidacion, params, config);
                  onNotify('Excel Maestro de 7 Hojas (.xlsx) descargado.', 'success');
                }}
                className="cursor-pointer px-3.5 py-2.5 rounded-xl fs-pill-sage text-xs font-bold flex items-center gap-2 hover:opacity-90 transition"
              >
                <FileSpreadsheet className="w-4 h-4" />
                Excel Maestro Contable (7 Hojas)
              </button>

              <div className="flex items-center rounded-xl border border-[var(--border-soft)] bg-[var(--bg-inset)] p-1 gap-1">
                <select
                  value={zipModo}
                  onChange={(e) => setZipModo(e.target.value as typeof zipModo)}
                  className="text-[11px] font-semibold bg-transparent px-2 py-1 text-[var(--text-primary)] focus:outline-none"
                  title="Criterio de carpetas dentro del .ZIP"
                >
                  <option value="POR_CLIENTE">ZIP por Cliente</option>
                  <option value="POR_MES_SERVICIO">ZIP por Mes Servicio</option>
                  <option value="POR_MES_EMISION">ZIP por Mes Emisión</option>
                </select>
                <button
                  type="button"
                  disabled={zipGenerating}
                  onClick={handleExportZip}
                  className="cursor-pointer px-2.5 py-1.5 rounded-lg fs-pill-sky text-[11px] font-bold flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Archive className="w-3.5 h-3.5" />
                  {zipGenerating ? 'Empaquetando...' : 'Descargar .ZIP'}
                </button>
              </div>

              <button
                type="button"
                onClick={() => {
                  const recs = convertLiquidadosToBandejaRecords(liquidacion.comprobantes);
                  if (!recs.length) return;
                  onImportToBandeja(recs);
                  onNotify(`Se sincronizaron ${recs.length} comprobante(s) con la Bandeja General.`, 'success');
                }}
                className="cursor-pointer px-3 py-2.5 rounded-xl fs-btn-soft text-xs font-bold flex items-center gap-1.5"
                title="Guardar también estos comprobantes en la Bandeja local del sistema"
              >
                <Inbox className="w-3.5 h-3.5" />
                Enviar a Bandeja
              </button>
            </div>
          </section>

          {/* 3. TARJETAS KPI DE CUENTAS GENERALES AL CÉNTIMO */}
          <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {/* KPI 1: Venta Neta Total */}
            <div className="fs-card p-4 sm:p-5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  Total Venta Neta (Con IGV)
                </span>
                <span className="px-2 py-0.5 rounded-full fs-pill-sage text-[10px] font-mono-num font-bold">
                  {liquidacion.comprobantesValidosCount} Docs
                </span>
              </div>
              <div className="text-2xl font-extrabold font-mono-num" style={{ color: 'var(--sage-text)' }}>
                S/ {formatFixed(liquidacion.ventaNetaTotalPen)}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)] space-y-0.5">
                <div className="flex justify-between">
                  <span>Ventas Brutas ({liquidacion.facturasCount}F / {liquidacion.boletasCount}B):</span>
                  <span className="font-mono-num font-semibold">S/ {formatFixed(liquidacion.ventasBrutasPen)}</span>
                </div>
                <div className="flex justify-between" style={{ color: liquidacion.notasCreditoCount > 0 ? 'var(--rose-text)' : undefined }}>
                  <span>(-) Notas Crédito ({liquidacion.notasCreditoCount}):</span>
                  <span className="font-mono-num font-semibold">- S/ {formatFixed(liquidacion.descuentoNotasCreditoPen)}</span>
                </div>
              </div>
            </div>

            {/* KPI 2: Valor Venta / Base Imponible sin IGV */}
            <div className="fs-card p-4 sm:p-5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  Ingreso Base Neto (Sin IGV)
                </span>
                <span className="px-2 py-0.5 rounded-full fs-pill-sky text-[10px] font-mono-num font-bold">
                  {formatFixed(liquidacion.unidadesTotalesNetas)} Unid.
                </span>
              </div>
              <div className="text-2xl font-extrabold font-mono-num text-[var(--text-primary)]">
                S/ {formatFixed(liquidacion.baseImponibleNetaPen + liquidacion.exoInafectaNetaPen)}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)] space-y-0.5">
                <div className="flex justify-between">
                  <span>Op. Gravada Neta:</span>
                  <span className="font-mono-num font-semibold">S/ {formatFixed(liquidacion.baseImponibleNetaPen)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Exonerada / Inafecta:</span>
                  <span className="font-mono-num font-semibold">S/ {formatFixed(liquidacion.exoInafectaNetaPen)}</span>
                </div>
              </div>
            </div>

            {/* KPI 3: IGV Débito Fiscal + Impuestos SUNAT */}
            <div className="fs-card p-4 sm:p-5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  IGV Facturado & Tributo SUNAT
                </span>
                <span className="px-2 py-0.5 rounded-full fs-pill-peach text-[10px] font-mono-num font-bold">
                  Renta {liquidacion.tasaRentaAplicadaPct}%
                </span>
              </div>
              <div className="text-2xl font-extrabold font-mono-num" style={{ color: 'var(--peach-text)' }}>
                S/ {formatFixed(liquidacion.totalImpuestosSunatPen)}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)] space-y-0.5">
                <div className="flex justify-between">
                  <span>IGV Ventas (10.5% / 18%):</span>
                  <span className="font-mono-num font-semibold">S/ {formatFixed(liquidacion.igvDebitoFiscalPen)}</span>
                </div>
                <div className="flex justify-between">
                  <span>IGV Neto + Renta a Pagar:</span>
                  <span className="font-mono-num font-semibold">
                    S/ {formatFixed(liquidacion.igvNetoPagarSunatPen)} + S/ {formatFixed(liquidacion.pagoCuentaRentaPen + liquidacion.cuotaNrusPen)}
                  </span>
                </div>
              </div>
            </div>

            {/* KPI 4: Saldo Líquido Final y Cobranza */}
            <div className="fs-card p-4 sm:p-5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  Saldo Líquido de Liquidación
                </span>
                <span className="px-2 py-0.5 rounded-full fs-pill-accent text-[10px] font-mono-num font-bold">
                  {liquidacion.porCliente.length} Clientes
                </span>
              </div>
              <div className="text-2xl font-extrabold font-mono-num" style={{ color: 'var(--accent-text)' }}>
                S/ {formatFixed(liquidacion.saldoFinalLiquidacionCajaPen)}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)] space-y-0.5">
                <div className="flex justify-between">
                  <span>Cobrado a clientes:</span>
                  <span className="font-mono-num font-semibold" style={{ color: 'var(--sage-text)' }}>
                    S/ {formatFixed(liquidacion.totalCobradoClientesPen)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Pendiente por cobrar:</span>
                  <span className="font-mono-num font-semibold" style={{ color: 'var(--peach-text)' }}>
                    S/ {formatFixed(liquidacion.totalPendienteCobrarPen)}
                  </span>
                </div>
              </div>
            </div>
          </section>

          {/* Alerta automática si faltan correlativos en el rango de los 500+ PDFs */}
          {totalHuecosSeries > 0 && (
            <div className="rounded-2xl p-3.5 fs-pill-peach flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2.5">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>
                  <strong>Auditoría de secuencia:</strong> se detectaron <strong>{totalHuecosSeries}</strong> número(s) correlativo(s) faltante(s) dentro del rango de tu carpeta (posibles PDFs pendientes de descargar o anulados sin PDF).
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveSubTab('AUDITORIA_SERIES')}
                className="cursor-pointer px-3 py-1.5 rounded-xl bg-[var(--bg-card)] text-[var(--text-primary)] font-bold shrink-0 border border-[var(--border-soft)]"
              >
                Ver Correlativos Faltantes
              </button>
            </div>
          )}

          {/* 4. NAVEGACIÓN DE SUB-SECCIONES (PROCESOS QUE SIGUEN) */}
          <div className="flex flex-wrap gap-2 border-b border-[var(--border-soft)] pb-3">
            {[
              {
                id: 'RESUMEN_CAJA' as const,
                label: '1. Liquidación, Impuestos & Caja',
                icon: <Wallet className="w-3.5 h-3.5" />,
              },
              {
                id: 'POR_CLIENTE' as const,
                label: `2. Cuentas por Cliente & Cobranza (${liquidacion.porCliente.length})`,
                icon: <Building2 className="w-3.5 h-3.5" />,
              },
              {
                id: 'POR_PERIODO' as const,
                label: '3. Por Mes Emisión vs Servicio',
                icon: <CalendarRange className="w-3.5 h-3.5" />,
              },
              {
                id: 'POR_TARIFA' as const,
                label: `4. Unidades por Tarifa (${liquidacion.porTarifa.length})`,
                icon: <Tag className="w-3.5 h-3.5" />,
              },
              {
                id: 'AUDITORIA_SERIES' as const,
                label: `5. Correlativos, NC & Duplicados`,
                icon: <ShieldCheck className="w-3.5 h-3.5" />,
                badge: totalHuecosSeries + liquidacion.duplicadosDescartados.length,
              },
              {
                id: 'PADRON_500' as const,
                label: `6. Padrón Completo (${liquidacion.comprobantesValidosCount})`,
                icon: <Layers className="w-3.5 h-3.5" />,
              },
            ].map((tab) => {
              const active = activeSubTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveSubTab(tab.id)}
                  className={`cursor-pointer px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-2 transition ${
                    active ? 'fs-pill-accent shadow-xs' : 'fs-btn-soft'
                  }`}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {typeof tab.badge === 'number' && tab.badge > 0 && (
                    <span className="px-1.5 py-0.5 rounded-full fs-pill-peach text-[10px] font-mono-num">
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* =================================================================== */}
          {/* PESTAÑA 1: SIMULADOR TRIBUTARIO SUNAT + HOJA DE LIQUIDACIÓN DE CAJA */}
          {/* =================================================================== */}
          {activeSubTab === 'RESUMEN_CAJA' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* Panel Izquierdo: Simulador Tributario PDT 621 / Declara Fácil */}
              <div className="fs-card p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-extrabold text-[var(--text-primary)] flex items-center gap-2">
                      <Receipt className="w-4 h-4" style={{ color: 'var(--peach-text)' }} />
                      A. Liquidación Tributaria SUNAT (Declara Fácil / PDT 621)
                    </h3>
                    <p className="text-xs text-[var(--text-muted)] mt-0.5">
                      Calcula IGV Neto a pagar (descontando tus facturas de compras) y Pago a Cuenta de Renta mensual.
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                      Régimen Tributario SUNAT
                    </label>
                    <select
                      value={params.regimen}
                      onChange={(e) =>
                        setParams((prev) => ({
                          ...prev,
                          regimen: e.target.value as RegimenTributarioLiquidacion,
                        }))
                      }
                      className="w-full fs-input text-xs"
                    >
                      <option value="MYPE_10">Régimen MYPE Tributario (Renta 1.0%)</option>
                      <option value="MYPE_15">RMT &gt; 300 UIT (Renta 1.5%)</option>
                      <option value="RER_15">Régimen Especial RER (Renta 1.5%)</option>
                      <option value="GENERAL_COEF">Régimen General (Coeficiente %)</option>
                      <option value="NRUS">Nuevo RUS (Cuota Fija S/ 20 - S/ 50)</option>
                    </select>
                  </div>

                  {params.regimen === 'GENERAL_COEF' ? (
                    <div>
                      <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                        Coeficiente Renta Mensual (%)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={params.coeficientePersonalizado}
                        onChange={(e) =>
                          setParams((prev) => ({
                            ...prev,
                            coeficientePersonalizado: parseFloat(e.target.value) || 0,
                          }))
                        }
                        className="w-full fs-input text-xs font-mono-num"
                      />
                    </div>
                  ) : (
                    <div>
                      <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                        Detracción SPOT Referencial (%)
                      </label>
                      <select
                        value={params.tasaDetraccionSpot}
                        onChange={(e) =>
                          setParams((prev) => ({
                            ...prev,
                            tasaDetraccionSpot: parseFloat(e.target.value) || 0,
                          }))
                        }
                        className="w-full fs-input text-xs"
                      >
                        <option value={0}>No aplica detracción (0%)</option>
                        <option value={10}>Servicios 10% (&gt; S/ 700)</option>
                        <option value={12}>Otros Servicios Empresariales 12% (&gt; S/ 700)</option>
                        <option value={4}>Transporte / Recursos 4%</option>
                      </select>
                    </div>
                  )}

                  <div>
                    <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                      Compras del Mes con Factura al 18% (Total con IGV)
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="0.00"
                      value={params.comprasFactura18ConIgv || ''}
                      onChange={(e) =>
                        setParams((prev) => ({
                          ...prev,
                          comprasFactura18ConIgv: parseFloat(e.target.value) || 0,
                        }))
                      }
                      className="w-full fs-input text-xs font-mono-num"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                      Compras con Factura al 10.5% (Total con IGV)
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="0.00"
                      value={params.comprasFactura105ConIgv || ''}
                      onChange={(e) =>
                        setParams((prev) => ({
                          ...prev,
                          comprasFactura105ConIgv: parseFloat(e.target.value) || 0,
                        }))
                      }
                      className="w-full fs-input text-xs font-mono-num"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                      Saldo a Favor IGV Mes Anterior (S/)
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="0.00"
                      value={params.saldoFavorIgvAnterior || ''}
                      onChange={(e) =>
                        setParams((prev) => ({
                          ...prev,
                          saldoFavorIgvAnterior: parseFloat(e.target.value) || 0,
                        }))
                      }
                      className="w-full fs-input text-xs font-mono-num"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                      IGV Crédito Fiscal Extra Directo (S/)
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="0.00"
                      value={params.igvComprasAdicionalDirecto || ''}
                      onChange={(e) =>
                        setParams((prev) => ({
                          ...prev,
                          igvComprasAdicionalDirecto: parseFloat(e.target.value) || 0,
                        }))
                      }
                      className="w-full fs-input text-xs font-mono-num"
                    />
                  </div>
                </div>

                {/* Cuadro Resultado Tributario */}
                <div className="fs-inset p-4 space-y-2 text-xs">
                  <div className="flex justify-between">
                    <span className="text-[var(--text-secondary)]">IGV Ventas (Débito Fiscal Facturado):</span>
                    <strong className="font-mono-num">S/ {formatFixed(liquidacion.igvDebitoFiscalPen)}</strong>
                  </div>
                  <div className="flex justify-between text-[11px] text-[var(--text-muted)] pl-3">
                    <span>• Proveniente de tasa 10.5% MYPE / 18% General:</span>
                    <span className="font-mono-num">
                      S/ {formatFixed(liquidacion.igvTasa105Pen)} / S/ {formatFixed(liquidacion.igvTasa18Pen)}
                    </span>
                  </div>
                  <div className="flex justify-between" style={{ color: 'var(--sage-text)' }}>
                    <span>(-) Crédito Fiscal Compras + Saldo Anterior:</span>
                    <strong className="font-mono-num">
                      - S/ {formatFixed(liquidacion.creditoFiscalTotalPen + (params.saldoFavorIgvAnterior || 0))}
                    </strong>
                  </div>
                  <div className="border-t border-[var(--border-soft)] pt-2 flex justify-between">
                    <span className="font-bold text-[var(--text-primary)]">IGV Neto Estimado a Pagar SUNAT:</span>
                    <strong className="font-mono-num text-sm" style={{ color: 'var(--peach-text)' }}>
                      S/ {formatFixed(liquidacion.igvNetoPagarSunatPen)}
                    </strong>
                  </div>
                  {liquidacion.saldoFavorIgvSiguientePen > 0 && (
                    <div className="flex justify-between text-[11px]" style={{ color: 'var(--sage-text)' }}>
                      <span>Saldo a Favor IGV para el siguiente mes:</span>
                      <strong className="font-mono-num">S/ {formatFixed(liquidacion.saldoFavorIgvSiguientePen)}</strong>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="font-bold text-[var(--text-primary)]">
                      Pago a Cuenta Renta ({liquidacion.tasaRentaAplicadaPct}% sobre S/ {formatFixed(liquidacion.baseImponibleNetaPen + liquidacion.exoInafectaNetaPen)}):
                    </span>
                    <strong className="font-mono-num text-sm" style={{ color: 'var(--peach-text)' }}>
                      S/ {formatFixed(liquidacion.pagoCuentaRentaPen + liquidacion.cuotaNrusPen)}
                    </strong>
                  </div>
                  <div className="border-t border-[var(--border-strong)] pt-2.5 flex justify-between items-center">
                    <span className="font-extrabold text-[var(--text-primary)]">
                      TOTAL IMPUESTOS SUNAT DEL PERÍODO:
                    </span>
                    <span className="px-2.5 py-1 rounded-lg fs-pill-peach font-mono-num font-extrabold text-sm">
                      S/ {formatFixed(liquidacion.totalImpuestosSunatPen)}
                    </span>
                  </div>
                  {liquidacion.comprobantesSujetosDetraccionCount > 0 && (
                    <div className="pt-1 text-[11px] text-[var(--text-muted)] flex justify-between">
                      <span>
                        Detracción SPOT referencial ({liquidacion.comprobantesSujetosDetraccionCount} facturas &gt; S/ {params.umbralDetraccionPen}):
                      </span>
                      <strong className="font-mono-num">S/ {formatFixed(liquidacion.detraccionTotalEstimadaPen)}</strong>
                    </div>
                  )}
                </div>
              </div>

              {/* Panel Derecho: Liquidación Financiera / Deducciones y Cuadre Final */}
              <div className="fs-card p-5 space-y-4">
                <div>
                  <h3 className="text-sm font-extrabold text-[var(--text-primary)] flex items-center gap-2">
                    <Scale className="w-4 h-4" style={{ color: 'var(--accent-text)' }} />
                    B. Hoja de Liquidación Ejecutiva, Gastos y Saldo Neto
                  </h3>
                  <p className="text-xs text-[var(--text-muted)] mt-0.5">
                    Personaliza el encabezado del informe y registra comisiones, gastos o retenciones para obtener el saldo líquido final.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                      Título del Informe Ejecutivo
                    </label>
                    <input
                      type="text"
                      value={params.tituloLiquidacion}
                      onChange={(e) => setParams((prev) => ({ ...prev, tituloLiquidacion: e.target.value }))}
                      className="w-full fs-input text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                      Período / Referencia de Cierre
                    </label>
                    <input
                      type="text"
                      value={params.periodoReferencia}
                      onChange={(e) => setParams((prev) => ({ ...prev, periodoReferencia: e.target.value }))}
                      className="w-full fs-input text-xs"
                    />
                  </div>
                </div>

                {/* Agregar partida de gasto / deducción */}
                <div className="fs-inset p-3.5 space-y-2.5">
                  <div className="text-[11px] font-bold text-[var(--text-secondary)]">
                    Agregar Deducción, Comisión, Honorario o Gasto Operativo
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      placeholder="Ej. Servicio contable / Insumos / Comisión agencia..."
                      value={nuevoConcepto}
                      onChange={(e) => setNuevoConcepto(e.target.value)}
                      className="flex-1 fs-input text-xs"
                    />
                    <select
                      value={nuevaCategoria}
                      onChange={(e) => setNuevaCategoria(e.target.value as GastoDeduccionItem['categoria'])}
                      className="sm:w-36 fs-input text-xs"
                    >
                      <option value="OPERATIVO">Operativo</option>
                      <option value="PERSONAL">Personal / Staff</option>
                      <option value="COMISION">Comisión</option>
                      <option value="HONORARIOS">Honorarios</option>
                      <option value="DETRACCION">Retención / Banco</option>
                      <option value="OTRO">Otro</option>
                    </select>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="Monto S/"
                      value={nuevoMonto}
                      onChange={(e) => setNuevoMonto(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && handleAddGasto()}
                      className="sm:w-28 fs-input text-xs font-mono-num"
                    />
                    <button
                      type="button"
                      onClick={handleAddGasto}
                      className="cursor-pointer px-3 py-2 rounded-xl fs-btn-primary text-xs font-bold flex items-center justify-center gap-1 shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Sumar
                    </button>
                  </div>

                  {params.gastosDeducciones.length > 0 && (
                    <div className="space-y-1.5 pt-1 max-h-36 overflow-y-auto">
                      {params.gastosDeducciones.map((g) => (
                        <div
                          key={g.id}
                          className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-[var(--bg-card)] border border-[var(--border-soft)] text-xs"
                        >
                          <div className="min-w-0 truncate">
                            <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded fs-pill-sky mr-2">
                              {g.categoria}
                            </span>
                            <span className="font-semibold text-[var(--text-primary)]">{g.concepto}</span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="font-mono-num font-bold" style={{ color: 'var(--rose-text)' }}>
                              - S/ {formatFixed(g.monto)}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setParams((prev) => ({
                                  ...prev,
                                  gastosDeducciones: prev.gastosDeducciones.filter((x) => x.id !== g.id),
                                }))
                              }
                              className="cursor-pointer p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)]"
                              title="Quitar partida"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={params.descontarImpuestosEnCaja}
                    onChange={(e) =>
                      setParams((prev) => ({ ...prev, descontarImpuestosEnCaja: e.target.checked }))
                    }
                    className="rounded"
                  />
                  <span>Descontar los impuestos estimados SUNAT en el Saldo Líquido Final</span>
                </label>

                {/* Cascada Final de Liquidación */}
                <div className="fs-inset p-4 space-y-2 text-xs">
                  <div className="flex justify-between">
                    <span className="text-[var(--text-secondary)]">(+) Venta Neta Total Facturada:</span>
                    <strong className="font-mono-num">S/ {formatFixed(liquidacion.ventaNetaTotalPen)}</strong>
                  </div>
                  {params.descontarImpuestosEnCaja && (
                    <div className="flex justify-between" style={{ color: 'var(--peach-text)' }}>
                      <span>(-) Provisión Impuestos SUNAT (IGV Neto + Renta):</span>
                      <strong className="font-mono-num">- S/ {formatFixed(liquidacion.totalImpuestosSunatPen)}</strong>
                    </div>
                  )}
                  <div className="flex justify-between" style={{ color: 'var(--rose-text)' }}>
                    <span>(-) Gastos / Deducciones Registradas ({params.gastosDeducciones.length}):</span>
                    <strong className="font-mono-num">- S/ {formatFixed(liquidacion.totalGastosDeduccionesPen)}</strong>
                  </div>
                  <div className="border-t border-[var(--border-strong)] pt-2.5 flex justify-between items-center">
                    <span className="font-extrabold text-[var(--text-primary)]">
                      (=) SALDO LÍQUIDO FINAL A LIQUIDAR:
                    </span>
                    <span className="px-3 py-1 rounded-xl fs-pill-sage font-mono-num font-extrabold text-base">
                      S/ {formatFixed(liquidacion.saldoFinalLiquidacionCajaPen)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* =================================================================== */}
          {/* PESTAÑA 2: CUENTAS POR CLIENTE / AGENCIA & CONTROL DE COBRANZA       */}
          {/* =================================================================== */}
          {activeSubTab === 'POR_CLIENTE' && (
            <section className="fs-card p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-extrabold text-[var(--text-primary)]">
                    Liquidación de Cuentas por Cliente / Agencia y Control de Cobranza
                  </h3>
                  <p className="text-xs text-[var(--text-muted)]">
                    Descarga el <strong>Estado de Cuenta en PDF</strong> individual de cada cliente con el detalle exacto de sus facturas emitidas y gestiona cuánto ya abonó o falta cobrar.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleMarkAllClientsPaid(true)}
                    className="cursor-pointer px-3 py-1.5 rounded-xl fs-pill-sage text-xs font-bold"
                  >
                    Marcar Todo Pagado
                  </button>
                  <button
                    type="button"
                    onClick={() => handleMarkAllClientsPaid(false)}
                    className="cursor-pointer px-3 py-1.5 rounded-xl fs-btn-soft text-xs font-bold"
                  >
                    Restablecer Pendientes
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--border-soft)] text-left text-[11px] uppercase text-[var(--text-muted)]">
                      <th className="py-2.5 px-2">Cliente / Razón Social</th>
                      <th className="py-2.5 px-2 text-center">Docs</th>
                      <th className="py-2.5 px-2 text-right">Unid.</th>
                      <th className="py-2.5 px-2 text-right">Subtotal</th>
                      <th className="py-2.5 px-2 text-right">IGV</th>
                      <th className="py-2.5 px-2 text-right">Total Neto</th>
                      <th className="py-2.5 px-2 text-center">Cobranza / Abono (S/)</th>
                      <th className="py-2.5 px-2 text-right">Por Cobrar</th>
                      <th className="py-2.5 px-2 text-right">Estado Cuenta</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-soft)]">
                    {liquidacion.porCliente.map((cli: ClienteLiquidacionRow) => (
                      <tr key={cli.clienteKey} className="hover:bg-[var(--bg-hover)]/60">
                        <td className="py-2.5 px-2">
                          <div className="font-bold text-[var(--text-primary)]">{cli.razonSocial}</div>
                          <div className="text-[11px] text-[var(--text-muted)] font-mono-num">
                            {cli.docCliente} · {cli.participacionPct}% del total
                          </div>
                        </td>
                        <td className="py-2.5 px-2 text-center font-mono-num">
                          <span className="font-bold">{cli.totalComprobantes}</span>
                          {cli.notasCreditoCount > 0 && (
                            <span className="block text-[10px]" style={{ color: 'var(--rose-text)' }}>
                              ({cli.notasCreditoCount} NC)
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono-num">{formatFixed(cli.unidadesNetas)}</td>
                        <td className="py-2.5 px-2 text-right font-mono-num">S/ {formatFixed(cli.baseNetaPen)}</td>
                        <td className="py-2.5 px-2 text-right font-mono-num">S/ {formatFixed(cli.igvNetoPen)}</td>
                        <td className="py-2.5 px-2 text-right font-mono-num font-extrabold text-[var(--text-primary)]">
                          S/ {formatFixed(cli.totalNetoPen)}
                        </td>
                        <td className="py-2.5 px-2">
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                handleUpdatePagoCliente(
                                  cli.clienteKey,
                                  cli.estadoCobranza === 'PAGADO'
                                    ? { estadoManual: 'PENDIENTE', montoCobrado: 0 }
                                    : { estadoManual: 'PAGADO', montoCobrado: Math.max(0, cli.totalNetoPen) }
                                )
                              }
                              className={`cursor-pointer px-2 py-1 rounded-lg text-[10px] font-bold ${
                                cli.estadoCobranza === 'PAGADO'
                                  ? 'fs-pill-sage'
                                  : cli.estadoCobranza === 'PARCIAL'
                                    ? 'fs-pill-sky'
                                    : 'fs-pill-peach'
                              }`}
                            >
                              {cli.estadoCobranza}
                            </button>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              placeholder="Abono"
                              value={cli.montoCobradoPen || ''}
                              onChange={(e) =>
                                handleUpdatePagoCliente(cli.clienteKey, {
                                  estadoManual: 'AUTO',
                                  montoCobrado: parseFloat(e.target.value) || 0,
                                })
                              }
                              className="w-24 fs-input py-1! px-2! text-xs font-mono-num text-right"
                              title="Registrar monto abonado por este cliente"
                            />
                          </div>
                        </td>
                        <td
                          className="py-2.5 px-2 text-right font-mono-num font-bold"
                          style={{
                            color: cli.saldoPorCobrarPen > 0.01 ? 'var(--peach-text)' : 'var(--sage-text)',
                          }}
                        >
                          S/ {formatFixed(cli.saldoPorCobrarPen)}
                        </td>
                        <td className="py-2.5 px-2 text-right">
                          <button
                            type="button"
                            onClick={() => {
                              exportEstadoCuentaClientePdf(cli, liquidacion, config);
                              onNotify(`Estado de Cuenta PDF generado para ${cli.razonSocial}.`, 'success');
                            }}
                            className="cursor-pointer px-2.5 py-1.5 rounded-lg fs-btn-soft text-[11px] font-bold inline-flex items-center gap-1"
                          >
                            <Download className="w-3 h-3" />
                            PDF Cobro
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* =================================================================== */}
          {/* PESTAÑA 3: POR MES DE EMISIÓN SUNAT VS MES REAL DE SERVICIO          */}
          {/* =================================================================== */}
          {activeSubTab === 'POR_PERIODO' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* Por Mes de Servicio Real */}
              <div className="fs-card p-5 space-y-4">
                <div>
                  <h3 className="text-sm font-extrabold text-[var(--text-primary)]">
                    A. Liquidación por Mes Real del Servicio / Consumo
                  </h3>
                  <p className="text-xs text-[var(--text-muted)]">
                    Extraído automáticamente de las descripciones (ej. <em>SERVICIO 24 DE OCTUBRE</em>), ideal cuando se emiten varios meses juntos a fin de mes.
                  </p>
                </div>
                <div className="space-y-2.5">
                  {liquidacion.porMesServicio.map((m) => {
                    const ratio =
                      liquidacion.ventaNetaTotalPen > 0
                        ? Math.max(2, Math.min(100, (m.totalNetoPen / liquidacion.ventaNetaTotalPen) * 100))
                        : 0;
                    return (
                      <div key={m.periodo} className="fs-inset p-3 space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-[var(--text-primary)]">{m.periodoLabel}</span>
                          <span className="font-mono-num font-extrabold" style={{ color: 'var(--sage-text)' }}>
                            S/ {formatFixed(m.totalNetoPen)}
                          </span>
                        </div>
                        <div className="w-full h-2 rounded-full bg-[var(--bg-card)] overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{ width: `${ratio}%`, backgroundColor: 'var(--sage-bg)' }}
                          />
                        </div>
                        <div className="flex justify-between text-[11px] text-[var(--text-muted)] font-mono-num">
                          <span>{m.comprobantesCount} comprobantes · {formatFixed(m.unidadesNetas)} unid.</span>
                          <span>Base: S/ {formatFixed(m.baseNetaPen)} · IGV: S/ {formatFixed(m.igvNetoPen)}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Por Mes de Emisión Oficial SUNAT */}
              <div className="fs-card p-5 space-y-4">
                <div>
                  <h3 className="text-sm font-extrabold text-[var(--text-primary)]">
                    B. Liquidación por Mes Oficial de Emisión SUNAT
                  </h3>
                  <p className="text-xs text-[var(--text-muted)]">
                    Agrupado según la <strong>Fecha de Emisión</strong> impresa en cada comprobante electrónico (base para declaración mensual PDT 621 / SIRE).
                  </p>
                </div>
                <div className="space-y-2.5">
                  {liquidacion.porMesEmision.map((m) => {
                    const ratio =
                      liquidacion.ventaNetaTotalPen > 0
                        ? Math.max(2, Math.min(100, (m.totalNetoPen / liquidacion.ventaNetaTotalPen) * 100))
                        : 0;
                    return (
                      <div key={m.periodo} className="fs-inset p-3 space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-[var(--text-primary)]">{m.periodoLabel}</span>
                          <span className="font-mono-num font-extrabold" style={{ color: 'var(--accent-text)' }}>
                            S/ {formatFixed(m.totalNetoPen)}
                          </span>
                        </div>
                        <div className="w-full h-2 rounded-full bg-[var(--bg-card)] overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{ width: `${ratio}%`, backgroundColor: 'var(--accent-bg)' }}
                          />
                        </div>
                        <div className="flex justify-between text-[11px] text-[var(--text-muted)] font-mono-num">
                          <span>{m.comprobantesCount} comprobantes · {formatFixed(m.unidadesNetas)} unid.</span>
                          <span>Base: S/ {formatFixed(m.baseNetaPen)} · IGV: S/ {formatFixed(m.igvNetoPen)}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* =================================================================== */}
          {/* PESTAÑA 4: UNIDADES Y MONTOS POR TARIFA / PRECIO UNITARIO            */}
          {/* =================================================================== */}
          {activeSubTab === 'POR_TARIFA' && (
            <section className="fs-card p-5 space-y-4">
              <div>
                <h3 className="text-sm font-extrabold text-[var(--text-primary)]">
                  Cuentas Agrupadas por Precio Unitario / Tarifa Facturada
                </h3>
                <p className="text-xs text-[var(--text-muted)]">
                  Muestra cuántas unidades totales se facturaron a cada tarifa (ej. S/ 25.00, S/ 15.00, etc.) y permite detectar de inmediato cualquier tarifa inusual en el bloque de 500+ PDFs.
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--border-soft)] text-left text-[11px] uppercase text-[var(--text-muted)]">
                      <th className="py-2.5 px-2">Precio Unitario (Con IGV)</th>
                      <th className="py-2.5 px-2 text-right">Valor Unitario (Sin IGV)</th>
                      <th className="py-2.5 px-2 text-center">Tasa IGV</th>
                      <th className="py-2.5 px-2 text-center">Comprobantes</th>
                      <th className="py-2.5 px-2 text-right">Unidades Netas</th>
                      <th className="py-2.5 px-2 text-right">Total Acumulado</th>
                      <th className="py-2.5 px-2">Ejemplo de Concepto Detectado</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-soft)]">
                    {liquidacion.porTarifa.map((t) => (
                      <tr key={t.claveTarifa} className="hover:bg-[var(--bg-hover)]/60">
                        <td className="py-2.5 px-2 font-mono-num font-extrabold text-[var(--text-primary)]">
                          S/ {formatFixed(t.precioUnitarioConIgv)}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono-num text-[var(--text-secondary)]">
                          {formatFixed(t.valorUnitarioSinIgv, 4)}
                        </td>
                        <td className="py-2.5 px-2 text-center font-mono-num">{t.tasaIgv}%</td>
                        <td className="py-2.5 px-2 text-center font-mono-num">{t.comprobantesDondeAparece}</td>
                        <td className="py-2.5 px-2 text-right font-mono-num font-bold">
                          {formatFixed(t.unidadesNetas)}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono-num font-extrabold" style={{ color: 'var(--sage-text)' }}>
                          S/ {formatFixed(t.totalEstimadoPen)}
                        </td>
                        <td className="py-2.5 px-2 text-[var(--text-secondary)] truncate max-w-xs">
                          {t.ejemploDescripcion}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* =================================================================== */}
          {/* PESTAÑA 5: AUDITORÍA DE CORRELATIVOS, NOTAS DE CRÉDITO Y DUPLICADOS  */}
          {/* =================================================================== */}
          {activeSubTab === 'AUDITORIA_SERIES' && (
            <div className="space-y-5">
              {/* Control de rangos y huecos de numeración */}
              <section className="fs-card p-5 space-y-4">
                <div>
                  <h3 className="text-sm font-extrabold text-[var(--text-primary)]">
                    Control de Secuencia Correlativa por Serie SUNAT
                  </h3>
                  <p className="text-xs text-[var(--text-muted)]">
                    Verifica automáticamente si entre el primer y último PDF de cada serie falta descargar algún comprobante en tu carpeta.
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {liquidacion.auditoriaSeries.map((s) => (
                    <div key={`${s.tipoComprobante}-${s.serie}`} className="fs-inset p-4 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <div>
                          <span className="text-xs font-extrabold text-[var(--text-primary)]">
                            {s.tipoLabel} · Serie {s.serie}
                          </span>
                          <div className="text-[11px] text-[var(--text-muted)] font-mono-num">
                            Del {s.serie}-{String(s.minNumero).padStart(6, '0')} al {s.serie}-{String(s.maxNumero).padStart(6, '0')}
                          </div>
                        </div>
                        {s.totalFaltantes === 0 ? (
                          <span className="px-2.5 py-1 rounded-full fs-pill-sage text-[11px] font-bold flex items-center gap-1">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Secuencia Completa ({s.presentesUnicos})
                          </span>
                        ) : (
                          <span className="px-2.5 py-1 rounded-full fs-pill-peach text-[11px] font-bold">
                            Faltan {s.totalFaltantes} de {s.esperadosEnRango}
                          </span>
                        )}
                      </div>

                      {s.faltantes.length > 0 && (
                        <div className="space-y-1.5 pt-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="font-semibold text-[var(--text-secondary)]">
                              Correlativos no encontrados en la carpeta:
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopyText(s.faltantes.join(', '), `falt_${s.serie}`)}
                              className="cursor-pointer text-[11px] font-bold inline-flex items-center gap-1"
                              style={{ color: 'var(--accent-text)' }}
                            >
                              {copiedId === `falt_${s.serie}` ? (
                                <>
                                  <Check className="w-3 h-3" /> Copiado
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3 h-3" /> Copiar faltantes
                                </>
                              )}
                            </button>
                          </div>
                          <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                            {s.faltantes.map((code) => (
                              <span
                                key={code}
                                className="px-2 py-0.5 rounded bg-[var(--bg-card)] border border-[var(--border-soft)] font-mono-num text-[11px]"
                              >
                                {code}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>

              {/* Duplicados omitidos y Archivos no comprobante */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <section className="fs-card p-5 space-y-3">
                  <h4 className="text-xs font-extrabold uppercase tracking-wider text-[var(--text-muted)]">
                    Archivos Duplicados Omitidos ({liquidacion.duplicadosDescartados.length})
                  </h4>
                  {liquidacion.duplicadosDescartados.length === 0 ? (
                    <p className="text-xs text-[var(--text-secondary)] flex items-center gap-2">
                      <FileCheck2 className="w-4 h-4" style={{ color: 'var(--sage-text)' }} />
                      No hubo archivos PDF repetidos en las carpetas cargadas.
                    </p>
                  ) : (
                    <div className="space-y-1.5 max-h-56 overflow-y-auto text-xs">
                      {liquidacion.duplicadosDescartados.map((d) => (
                        <div key={d.entryId} className="fs-inset px-3 py-2">
                          <div className="font-bold text-[var(--text-primary)]">{d.fileName}</div>
                          <div className="text-[11px] text-[var(--text-muted)]">{d.detalle}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section className="fs-card p-5 space-y-3">
                  <h4 className="text-xs font-extrabold uppercase tracking-wider text-[var(--text-muted)]">
                    Otros Archivos Excluidos / No-SUNAT ({liquidacion.archivosNoComprobante.length})
                  </h4>
                  {liquidacion.archivosNoComprobante.length === 0 ? (
                    <p className="text-xs text-[var(--text-secondary)] flex items-center gap-2">
                      <FileCheck2 className="w-4 h-4" style={{ color: 'var(--sage-text)' }} />
                      Todos los archivos subidos fueron comprobantes electrónicos válidos.
                    </p>
                  ) : (
                    <div className="space-y-1.5 max-h-56 overflow-y-auto text-xs">
                      {liquidacion.archivosNoComprobante.map((nc) => (
                        <div key={nc.entryId} className="fs-inset px-3 py-2 flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-bold text-[var(--text-primary)] truncate">{nc.fileName}</div>
                            <div className="text-[11px] text-[var(--text-muted)]">{nc.detalle}</div>
                          </div>
                          {nc.motivo === 'EXCLUIDO_MANUAL' && (
                            <button
                              type="button"
                              onClick={() => handleToggleExcludeEntry(nc.entryId)}
                              className="cursor-pointer px-2 py-1 rounded fs-pill-sky text-[10px] font-bold shrink-0"
                            >
                              Restaurar
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            </div>
          )}

          {/* =================================================================== */}
          {/* PESTAÑA 6: PADRÓN COMPLETO BUSCABLE DE LOS 500+ COMPROBANTES         */}
          {/* =================================================================== */}
          {activeSubTab === 'PADRON_500' && (
            <section className="fs-card p-5 space-y-4">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div className="relative flex-1 max-w-md">
                  <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    placeholder="Buscar por E001-1509, RUC, cliente, descripción o fecha..."
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setPageIdx(0);
                    }}
                    className="w-full fs-input pl-9! text-xs"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {[
                    { id: 'TODOS' as const, label: 'Todos' },
                    { id: '01' as const, label: `Facturas (${liquidacion.facturasCount})` },
                    { id: '03' as const, label: `Boletas (${liquidacion.boletasCount})` },
                    { id: '07' as const, label: `Notas Crédito (${liquidacion.notasCreditoCount})` },
                    { id: 'AFECTADO_NC' as const, label: 'Afectados por NC' },
                  ].map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => {
                        setPadronFilter(f.id);
                        setPageIdx(0);
                      }}
                      className={`cursor-pointer px-2.5 py-1.5 rounded-lg text-[11px] font-bold ${
                        padronFilter === f.id ? 'fs-pill-accent' : 'fs-btn-soft'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--border-soft)] text-left text-[11px] uppercase text-[var(--text-muted)]">
                      <th className="py-2 px-2">Comprobante</th>
                      <th className="py-2 px-2">F. Emisión</th>
                      <th className="py-2 px-2">F. Servicio</th>
                      <th className="py-2 px-2">Cliente</th>
                      <th className="py-2 px-2">Descripción</th>
                      <th className="py-2 px-2 text-right">Subtotal</th>
                      <th className="py-2 px-2 text-right">IGV</th>
                      <th className="py-2 px-2 text-right">Total Neto</th>
                      <th className="py-2 px-2 text-center">Acción</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-soft)]">
                    {pageItems.map((c) => (
                      <tr key={c.docKey} className="hover:bg-[var(--bg-hover)]/60">
                        <td className="py-2 px-2 whitespace-nowrap">
                          <div className="font-mono-num font-bold text-[var(--text-primary)]">{c.serieNumero}</div>
                          <div className="flex items-center gap-1 mt-0.5">
                            <span
                              className={`text-[10px] px-1.5 py-0.2 rounded font-bold ${
                                c.tipoComprobante === '07'
                                  ? 'fs-pill-rose'
                                  : c.tipoComprobante === '03'
                                    ? 'fs-pill-sky'
                                    : 'fs-pill-sage'
                              }`}
                            >
                              {c.tipoLabel}
                            </span>
                            {c.afectadoPorNc && (
                              <span className="text-[10px] px-1.5 rounded fs-pill-peach font-mono-num">
                                NC: {c.afectadoPorNc}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-2 px-2 font-mono-num whitespace-nowrap">{c.fechaEmision || '-'}</td>
                        <td className="py-2 px-2 font-mono-num whitespace-nowrap">
                          {c.tieneFechaServicioExplicita ? c.fechaServicio : '-'}
                        </td>
                        <td className="py-2 px-2 max-w-[180px]">
                          <div className="font-semibold truncate text-[var(--text-primary)]">
                            {c.razonSocialCliente}
                          </div>
                          <div className="text-[10px] font-mono-num text-[var(--text-muted)]">{c.docCliente}</div>
                        </td>
                        <td className="py-2 px-2 max-w-[240px] truncate text-[var(--text-secondary)]" title={c.descripcionResumen}>
                          {c.descripcionResumen}
                        </td>
                        <td className="py-2 px-2 text-right font-mono-num whitespace-nowrap">
                          S/ {formatFixed(c.basePenConSigno)}
                        </td>
                        <td className="py-2 px-2 text-right font-mono-num whitespace-nowrap">
                          S/ {formatFixed(c.igvPenConSigno)}
                        </td>
                        <td
                          className="py-2 px-2 text-right font-mono-num font-extrabold whitespace-nowrap"
                          style={{ color: c.signo === -1 ? 'var(--rose-text)' : 'var(--sage-text)' }}
                        >
                          S/ {formatFixed(c.totalPenConSigno)}
                        </td>
                        <td className="py-2 px-2 text-center">
                          <button
                            type="button"
                            onClick={() => handleToggleExcludeEntry(c.entryId)}
                            className="cursor-pointer px-2 py-1 rounded fs-btn-soft text-[10px] font-bold"
                            title="Excluir este comprobante del cálculo general"
                          >
                            Excluir
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Paginación ligera para lotes de 500 a 2,500+ PDFs */}
              {totalPages > 1 && (
                <div className="flex items-center justify-between pt-2 text-xs">
                  <span className="text-[var(--text-muted)]">
                    Mostrando {safePage * PAGE_SIZE + 1}–{Math.min((safePage + 1) * PAGE_SIZE, filteredPadron.length)} de{' '}
                    <strong>{filteredPadron.length}</strong> comprobantes
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={safePage === 0}
                      onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
                      className="cursor-pointer px-3 py-1.5 rounded-lg fs-btn-soft font-bold disabled:opacity-40"
                    >
                      Anterior
                    </button>
                    <span className="font-mono-num font-bold">
                      Pág. {safePage + 1} / {totalPages}
                    </span>
                    <button
                      type="button"
                      disabled={safePage >= totalPages - 1}
                      onClick={() => setPageIdx((p) => Math.min(totalPages - 1, p + 1))}
                      className="cursor-pointer px-3 py-1.5 rounded-lg fs-btn-soft font-bold disabled:opacity-40"
                    >
                      Siguiente
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
};
