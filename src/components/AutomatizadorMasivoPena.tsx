import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ClipboardPaste,
  CloudLightning,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  Layers,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  Zap,
} from 'lucide-react';
import type { ComprobanteRecord, EmpresaEmisoraConfig } from '../types/sunat';
import {
  buildDescripcionCenaSunat,
  convertirLoteCenasAComprobantes,
  createSampleLoteQuenas,
  DEFAULT_BATCH_CENAS_CONFIG,
  descargarPdfRelacionCenas,
  importarExcelRelacionCenas,
  parsearTextoRelacionCenas,
  parseFechaCenaRobusta,
  recalcularFilaCena,
  type BatchCenasConfig,
  type EstrategiaEmisionLote,
  type RegistroCenaLote,
  type TipoComensalLote,
} from '../lib/penaBatchAutomatizador';
import { parseSunatPdfFile } from '../lib/sunatPdfParser';
import {
  downloadAutoPilotoQueueJson,
  downloadSunatSolExtensionZip,
} from '../lib/sunatSolExtensionBuilder';
import { buildNubefactPayload } from '../lib/sunatUblXml';
import { formatFixed, roundSunat } from '../lib/sunatMath';

interface AutomatizadorMasivoPenaProps {
  emisorGeneral: EmpresaEmisoraConfig;
  onEmitBatchToBandeja: (nuevos: ComprobanteRecord[]) => void;
  onNotify: (msg: string, tone?: 'success' | 'error' | 'info') => void;
}

const STORAGE_KEY_CFG = 'factsunat_batch_cenas_cfg_v1';
const STORAGE_KEY_ROWS = 'factsunat_batch_cenas_rows_v1';

export const AutomatizadorMasivoPena: React.FC<AutomatizadorMasivoPenaProps> = ({
  emisorGeneral,
  onEmitBatchToBandeja,
  onNotify,
}) => {
  const [cfg, setCfg] = useState<BatchCenasConfig>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_CFG);
      return saved ? { ...DEFAULT_BATCH_CENAS_CONFIG, ...JSON.parse(saved) } : DEFAULT_BATCH_CENAS_CONFIG;
    } catch {
      return DEFAULT_BATCH_CENAS_CONFIG;
    }
  });

  const [registros, setRegistros] = useState<RegistroCenaLote[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_ROWS);
      return saved ? (JSON.parse(saved) as RegistroCenaLote[]) : [];
    } catch {
      return [];
    }
  });

  const [estrategia, setEstrategia] = useState<EstrategiaEmisionLote>('UNA_POR_RECIBO');
  const [pasteBoxOpen, setPasteBoxOpen] = useState<boolean>(false);
  const [pasteText, setPasteText] = useState<string>('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [filterTipo, setFilterTipo] = useState<'TODOS' | 'PASAJERO' | 'GUIA' | 'ALERTAS'>('TODOS');
  const [apiProgress, setApiProgress] = useState<{ running: boolean; done: number; total: number; logs: string[] }>({
    running: false,
    done: 0,
    total: 0,
    logs: [],
  });

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY_CFG, JSON.stringify(cfg));
  }, [cfg]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY_ROWS, JSON.stringify(registros));
  }, [registros]);

  // Recalcular todas las filas instantáneamente cuando cambian tarifas, tasa IGV, decimales o prefijo G/C
  const handleUpdateCfgAndRecalc = (patch: Partial<BatchCenasConfig>) => {
    const nextCfg = { ...cfg, ...patch };
    setCfg(nextCfg);
    if (registros.length > 0) {
      setRegistros((prev) => prev.map((r) => recalcularFilaCena(r, nextCfg)));
    }
  };

  // Resumen ejecutivo idéntico al cuadro superior de su relación oficial
  const resumen = useMemo(() => {
    const pasaj = registros.filter((r) => r.tipo === 'PASAJERO');
    const guias = registros.filter((r) => r.tipo === 'GUIA');
    const cenasPasaj = pasaj.reduce((a, b) => a + b.cantidad, 0);
    const cenasGuias = guias.reduce((a, b) => a + b.cantidad, 0);
    const totalPasaj = roundSunat(pasaj.reduce((a, b) => a + b.total, 0), 2);
    const totalGuias = roundSunat(guias.reduce((a, b) => a + b.total, 0), 2);
    const totalGeneral = roundSunat(totalPasaj + totalGuias, 2);
    const baseGeneral = roundSunat(registros.reduce((a, b) => a + b.subtotalBase, 0), 2);
    const igvGeneral = roundSunat(totalGeneral - baseGeneral, 2);
    const alertasCount = registros.filter((r) => Boolean(r.alertaFecha)).length;

    const vuPasajero = (cfg.tarifaPasajero / (1 + cfg.tasaIgv / 100)).toFixed(cfg.decimalesValorUnitario);
    const vuGuia = (cfg.tarifaGuia / (1 + cfg.tasaIgv / 100)).toFixed(cfg.decimalesValorUnitario);

    const ajusteGuias =
      cfg.tarifaGuiaAnterior && cfg.tarifaGuiaAnterior > 0
        ? roundSunat((cfg.tarifaGuia - cfg.tarifaGuiaAnterior) * cenasGuias, 2)
        : 0;

    return {
      recibosPasaj: pasaj.length,
      recibosGuias: guias.length,
      cenasPasaj,
      cenasGuias,
      cenasTotal: cenasPasaj + cenasGuias,
      totalPasaj,
      totalGuias,
      totalGeneral,
      baseGeneral,
      igvGeneral,
      alertasCount,
      vuPasajero,
      vuGuia,
      ajusteGuias,
    };
  }, [registros, cfg]);

  const comprobantesPrevisualizados = useMemo(
    () => convertirLoteCenasAComprobantes(registros, cfg, estrategia),
    [registros, cfg, estrategia]
  );

  const registrosFiltrados = useMemo(() => {
    if (filterTipo === 'PASAJERO') return registros.filter((r) => r.tipo === 'PASAJERO');
    if (filterTipo === 'GUIA') return registros.filter((r) => r.tipo === 'GUIA');
    if (filterTipo === 'ALERTAS') return registros.filter((r) => Boolean(r.alertaFecha));
    return registros;
  }, [registros, filterTipo]);

  const handleUploadExcelOrPdf = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || !fileList.length) return;
    const files = Array.from(fileList);
    e.target.value = '';

    try {
      const accumulated: RegistroCenaLote[] = [];
      for (const file of files) {
        const lower = file.name.toLowerCase();
        if (lower.endsWith('.pdf') || lower.endsWith('.xml')) {
          const parsedPdf = await parseSunatPdfFile(file);
          const extractedRel = parsearTextoRelacionCenas(parsedPdf.fullText, cfg);
          if (extractedRel.length > 0) {
            accumulated.push(...extractedRel);
          } else if (parsedPdf.esOficialSunat && parsedPdf.total !== undefined) {
            // También soporta subir PDFs individuales de SUNAT aquí
            const f = parseFechaCenaRobusta(parsedPdf.fechaServicioDetectada || parsedPdf.fechaEmision || '');
            const desc =
              parsedPdf.items.map((i) => i.descripcion).join(', ') ||
              `COMPROBANTE ${parsedPdf.serieNumero || file.name}`;
            const esGuia = /\b(?:G\/C|CONDUCTOR|GU[IÍ]A)\b/i.test(desc);
            const cant =
              parsedPdf.unidadesServicioDetectadas ??
              parsedPdf.cantidadItemsFacturados ??
              1;
            accumulated.push(
              recalcularFilaCena(
                {
                  id: crypto.randomUUID(),
                  indice: accumulated.length + 1,
                  recibo: parsedPdf.numero?.padStart(6, '0') || '000001',
                  fechaRaw: f.fechaDisplay,
                  fechaISO: f.fechaISO,
                  fechaDisplay: f.fechaDisplay,
                  alertaFecha: f.alertaFecha,
                  tipo: esGuia ? 'GUIA' : 'PASAJERO',
                  prefijoGuia: /\bCONDUCTOR\b/i.test(desc) ? 'CONDUCTOR' : 'G/C',
                  cantidad: cant,
                  nombresPasajeros: desc
                    .replace(/\(\s*SERVICIO[\s\S]*$/i, '')
                    .replace(/^\d+\s+CENAS?\s+(?:G\/C\s+|CONDUCTOR\s+)?/i, '')
                    .trim(),
                  descripcionSunat: desc,
                  emitido: true,
                  serieNumeroEmitido: parsedPdf.serieNumero,
                },
                cfg
              )
            );
          }
        } else if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv')) {
          const extractedXls = await importarExcelRelacionCenas(file, cfg);
          accumulated.push(...extractedXls);
        }
      }

      if (!accumulated.length) {
        onNotify(
          'No se detectaron registros válidos en el archivo seleccionado. Verifica que sea un Excel (.xlsx/.csv) o PDF con registros.',
          'error'
        );
      } else {
        // Re-numerar índices correlativamente
        const reindexed = accumulated.map((r, idx) => ({ ...r, indice: idx + 1 }));
        setRegistros((prev) => (files.length > 1 && prev.length > 0 ? [...prev, ...reindexed] : reindexed));
        const sumUnits = reindexed.reduce((a, b) => a + b.cantidad, 0);
        const sumSoles = roundSunat(reindexed.reduce((a, b) => a + b.total, 0), 2);
        onNotify(
          `¡100% leído! ${reindexed.length} registros (${sumUnits} cenas · S/ ${formatFixed(sumSoles)}) extraídos sin recortes.`,
          'success'
        );
      }
    } catch {
      onNotify('Error al procesar el archivo seleccionado.', 'error');
    }
  };

  const handleConfirmPaste = () => {
    const extracted = parsearTextoRelacionCenas(pasteText, cfg);
    if (!extracted.length) {
      onNotify('No se reconocieron filas. Pega las celdas copiadas directo desde Excel.', 'error');
      return;
    }
    setRegistros((prev) => [...prev, ...extracted]);
    setPasteText('');
    setPasteBoxOpen(false);
    onNotify(`${extracted.length} registros añadidos al lote.`, 'success');
  };

  const handleEditRow = (
    id: string,
    patch: Partial<{ recibo: string; fechaDisplay: string; tipo: TipoComensalLote; cantidad: number; nombresPasajeros: string }>
  ) => {
    setRegistros((prev) =>
      prev.map((row) => {
        if (row.id !== id) return row;
        let nextFechaISO = row.fechaISO;
        let nextFechaDisp = row.fechaDisplay;
        let nextAlerta = row.alertaFecha;

        if (patch.fechaDisplay !== undefined) {
          const parsedF = parseFechaCenaRobusta(patch.fechaDisplay);
          nextFechaISO = parsedF.fechaISO;
          nextFechaDisp = parsedF.fechaDisplay;
          nextAlerta = parsedF.alertaFecha;
        }

        const merged = {
          ...row,
          ...patch,
          fechaISO: nextFechaISO,
          fechaDisplay: nextFechaDisp,
          alertaFecha: nextAlerta,
        };
        return recalcularFilaCena(merged, cfg);
      })
    );
  };

  const handleAddEmptyRow = () => {
    const nextIdx = registros.length + 1;
    const hoyDisp = new Date().toLocaleDateString('es-PE', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
    const parsedF = parseFechaCenaRobusta(hoyDisp);
    const nuevo = recalcularFilaCena(
      {
        id: crypto.randomUUID(),
        indice: nextIdx,
        recibo: String(600 + nextIdx).padStart(6, '0'),
        fechaRaw: hoyDisp,
        fechaISO: parsedF.fechaISO,
        fechaDisplay: parsedF.fechaDisplay,
        tipo: 'PASAJERO',
        prefijoGuia: cfg.estiloPrefijoGuia,
        cantidad: 2,
        nombresPasajeros: 'PASAJERO DEMO',
        descripcionSunat: '',
        emitido: false,
      },
      cfg
    );
    setRegistros((prev) => [...prev, nuevo]);
  };

  const handleDescargarAutoPilotoExtension = async () => {
    if (!comprobantesPrevisualizados.length) {
      onNotify('Primero carga tu Excel o PDF de registros.', 'error');
      return;
    }
    const count = await downloadSunatSolExtensionZip(comprobantesPrevisualizados);
    onNotify(
      `Extensión Auto-Piloto Chrome descargada con ${count} factura(s) precargadas listas para Portal SUNAT SOL.`,
      'success'
    );
  };

  const handleEnviarLoteABandeja = () => {
    if (!comprobantesPrevisualizados.length) return;
    onEmitBatchToBandeja(comprobantesPrevisualizados);
    onNotify(
      `Se enviaron ${comprobantesPrevisualizados.length} factura(s) calculadas a tu Bandeja y Cola de Emisión.`,
      'success'
    );
  };

  const handleEjecutarEmisionMasivaApi = async () => {
    if (!comprobantesPrevisualizados.length) return;
    const { apiConfig } = emisorGeneral;
    if (!apiConfig.modoSimulacion && (!apiConfig.endpointUrl || !apiConfig.token)) {
      onNotify(
        'Para emisión directa sin navegador configura tu URL y Token API en Configuración (o usa el Auto-Piloto Chrome para Portal SUNAT SOL).',
        'info'
      );
      return;
    }

    setApiProgress({
      running: true,
      done: 0,
      total: comprobantesPrevisualizados.length,
      logs: [
        `▶ Iniciando emisión automática de ${comprobantesPrevisualizados.length} factura(s) (${
          apiConfig.modoSimulacion ? 'SIMULACIÓN' : 'PRODUCCIÓN API'
        })...`,
      ],
    });

    const emitidosFinal: ComprobanteRecord[] = [];

    for (let i = 0; i < comprobantesPrevisualizados.length; i++) {
      const comp = comprobantesPrevisualizados[i];
      const corrNum = Number(comp.numeroSunat) || cfg.correlativoInicial + i;
      const payload = buildNubefactPayload(comp, emisorGeneral, corrNum);

      if (apiConfig.modoSimulacion) {
        await new Promise((r) => setTimeout(r, 80));
        emitidosFinal.push({
          ...comp,
          estado: 'EMITIDO',
          apiResponse: {
            provider: 'SEE Automático (Simulación)',
            codigoHash: `HASH-${Math.random().toString(36).slice(2, 9).toUpperCase()}`,
            aceptadaSunat: true,
            enviadoEn: new Date().toISOString(),
          },
        });
        setApiProgress((prev) => ({
          ...prev,
          done: i + 1,
          logs: [
            ...prev.logs.slice(-40),
            `✓ [${i + 1}/${comprobantesPrevisualizados.length}] ${comp.serieSunat}-${comp.numeroSunat} (${comp.notaInterna}) → S/ ${payload.total}`,
          ],
        }));
      } else {
        try {
          const resp = await fetch('/api/emit-sunat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              endpointUrl: apiConfig.endpointUrl,
              token: apiConfig.token,
              authHeaderName: apiConfig.authHeaderName,
              authPrefix: apiConfig.authPrefix,
              payload,
            }),
          });
          const resJson = await resp.json();
          if (resJson.ok && resJson.data && !resJson.data.errors) {
            emitidosFinal.push({
              ...comp,
              estado: 'EMITIDO',
              apiResponse: {
                provider: apiConfig.provider,
                enlacePdf: resJson.data.enlace_del_pdf,
                enlaceXml: resJson.data.enlace_del_xml,
                enlaceCdr: resJson.data.enlace_del_cdr,
                codigoHash: resJson.data.codigo_hash,
                aceptadaSunat: true,
                enviadoEn: new Date().toISOString(),
              },
            });
            setApiProgress((prev) => ({
              ...prev,
              done: i + 1,
              logs: [...prev.logs.slice(-40), `✓ [SUNAT] ${comp.serieSunat}-${comp.numeroSunat} Aceptada.`],
            }));
          } else {
            setApiProgress((prev) => ({
              ...prev,
              done: i + 1,
              logs: [
                ...prev.logs.slice(-40),
                `✗ [ERROR] ${comp.notaInterna}: ${JSON.stringify(resJson.data?.errors || resJson.error)}`,
              ],
            }));
          }
        } catch (err) {
          setApiProgress((prev) => ({
            ...prev,
            done: i + 1,
            logs: [...prev.logs.slice(-40), `✗ [RED] ${comp.notaInterna}: ${err instanceof Error ? err.message : 'Error'}`],
          }));
        }
      }
    }

    if (emitidosFinal.length > 0) {
      onEmitBatchToBandeja(emitidosFinal);
    }
    setApiProgress((prev) => ({
      ...prev,
      running: false,
      logs: [...prev.logs, `✔ Lote completado: ${emitidosFinal.length} factura(s) emitidas y enviadas a Bandeja.`],
    }));
    onNotify(`¡Emisión automática completada (${emitidosFinal.length} facturas)!`, 'success');
  };

  const copyQuick = async (key: string, val: string) => {
    await navigator.clipboard.writeText(val);
    setCopiedId(key);
    setTimeout(() => setCopiedId(null), 1300);
  };

  return (
    <div className="space-y-5">
      {/* CABECERA Y CARGA DE ARCHIVO EXCEL / PDF DE RELACIÓN DE CENAS */}
      <div className="fs-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-[11px] font-extrabold uppercase tracking-wider flex items-center gap-1.5" style={{ color: 'var(--accent-text)' }}>
              <Zap className="w-3.5 h-3.5" />
              Automatización Masiva de Relación de Cenas (Pasajeros y Guías/Conductores)
            </div>
            <h3 className="text-base sm:text-lg font-extrabold text-[var(--text-primary)] mt-0.5">
              De cientos de recibos en Excel/PDF a Emisión Automática SUNAT (Cero Uno-por-Uno)
            </h3>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5 max-w-3xl">
              Sube tu cuadro Excel o el PDF de relación de cenas: el motor clasifica solo <strong>Pasajeros vs Guías (G/C)</strong>, recalcula tarifas, arma las descripciones exactas <code>N CENAS ... (SERVICIO FECHA)</code>, detecta fechas erróneas (como <code>1900</code>) y automatiza la emisión.
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            {registros.length === 0 && (
              <button
                type="button"
                onClick={() => {
                  setRegistros(createSampleLoteQuenas(cfg));
                  onNotify('Ejemplo real cargado (incluye Pasajeros S/ 25, Guías S/ 15 y detección de fecha 1900).', 'success');
                }}
                className="cursor-pointer px-3 py-2 rounded-xl fs-pill-peach text-xs font-bold flex items-center gap-1.5"
              >
                <Sparkles className="w-3.5 h-3.5" />
                Probar con Lote Ejemplo
              </button>
            )}
            <label className="cursor-pointer fs-btn-primary px-4 py-2 text-xs flex items-center gap-1.5 shadow-sm">
              <Upload className="w-4 h-4" />
              Subir Excel (.xlsx/.csv) o PDF Completo
              <input
                type="file"
                multiple
                accept=".xlsx,.xls,.csv,.pdf,.xml"
                onChange={handleUploadExcelOrPdf}
                className="hidden"
              />
            </label>
            <button
              type="button"
              onClick={() => setPasteBoxOpen((o) => !o)}
              className="fs-btn-soft px-3 py-2 text-xs flex items-center gap-1.5"
            >
              <ClipboardPaste className="w-3.5 h-3.5" />
              Pegar Celdas Excel
            </button>
            {registros.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  if (confirm('¿Vaciar los registros cargados en este lote?')) setRegistros([]);
                }}
                className="cursor-pointer px-3 py-2 rounded-xl fs-pill-rose text-xs font-bold flex items-center gap-1"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Vaciar
              </button>
            )}
          </div>
        </div>

        {pasteBoxOpen && (
          <div className="fs-inset p-4 space-y-2.5">
            <div className="text-xs font-bold text-[var(--text-primary)]">
              Copia las columnas de tu Excel (<code>Recibo | Fecha | Tipo | Cant | Nombres</code>) y pégalas aquí:
            </div>
            <textarea
              rows={5}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder={`000605\t03/11/2026\tGuía\t4\tVICTOR RIVERO, HENRRY VALENCIA, ROY JORDAN, FELIPE CARCAMO\n000606\t03/11/2026\tPasajero\t2\tANGELA ZIMMER, DENNIFER HILTER`}
              className="fs-input w-full p-3 text-xs font-mono-num"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setPasteBoxOpen(false)} className="fs-btn-soft px-3 py-1.5 text-xs">
                Cancelar
              </button>
              <button type="button" onClick={handleConfirmPaste} className="fs-btn-sage px-4 py-1.5 text-xs">
                Procesar Filas Pegadas
              </button>
            </div>
          </div>
        )}

        {/* PARÁMETROS DEL EMISOR, AGENCIA CLIENTE Y TARIFAS (PASAJERO VS GUÍA/CONDUCTOR) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 pt-2 border-t border-[var(--border-soft)] text-xs">
          <div className="lg:col-span-2">
            <label className="block text-[11px] font-bold text-[var(--text-muted)] mb-1">
              Emisor (Peña / Restaurante) · RUC {cfg.rucEmisor}
            </label>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={cfg.rucEmisor}
                onChange={(e) => handleUpdateCfgAndRecalc({ rucEmisor: e.target.value })}
                placeholder="RUC Emisor"
                className="fs-input w-28 px-2.5 py-1.5 font-mono-num"
              />
              <input
                type="text"
                value={cfg.nombreComercialEmisor}
                onChange={(e) => handleUpdateCfgAndRecalc({ nombreComercialEmisor: e.target.value })}
                placeholder="Nombre Comercial"
                className="fs-input w-full px-2.5 py-1.5 font-bold"
              />
            </div>
          </div>

          <div className="lg:col-span-2">
            <label className="block text-[11px] font-bold mb-1" style={{ color: 'var(--sky-text)' }}>
              Agencia / Empresa Cliente a Facturar
            </label>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={cfg.rucCliente}
                onChange={(e) => handleUpdateCfgAndRecalc({ rucCliente: e.target.value })}
                placeholder="RUC Cliente"
                className="fs-input w-28 px-2.5 py-1.5 font-mono-num font-bold"
              />
              <input
                type="text"
                value={cfg.razonSocialCliente}
                onChange={(e) => handleUpdateCfgAndRecalc({ razonSocialCliente: e.target.value })}
                placeholder="Razón Social Cliente"
                className="fs-input w-full px-2.5 py-1.5 font-bold"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-bold mb-1" style={{ color: 'var(--sage-text)' }}>
              Tarifa Pasajero (S/)
            </label>
            <input
              type="number"
              step="0.5"
              min="0"
              value={cfg.tarifaPasajero}
              onChange={(e) =>
                handleUpdateCfgAndRecalc({ tarifaPasajero: Math.max(0, parseFloat(e.target.value) || 0) })
              }
              className="fs-input w-full px-2.5 py-1.5 font-mono-num font-extrabold text-right"
            />
            <div className="text-[10px] font-mono-num text-[var(--text-muted)] mt-0.5 text-right">
              V.U. SUNAT: {resumen.vuPasajero}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-bold mb-1" style={{ color: 'var(--peach-text)' }}>
              Tarifa Guía G/C (S/)
            </label>
            <input
              type="number"
              step="0.5"
              min="0"
              value={cfg.tarifaGuia}
              onChange={(e) =>
                handleUpdateCfgAndRecalc({ tarifaGuia: Math.max(0, parseFloat(e.target.value) || 0) })
              }
              className="fs-input w-full px-2.5 py-1.5 font-mono-num font-extrabold text-right"
            />
            <div className="text-[10px] font-mono-num text-[var(--text-muted)] mt-0.5 text-right">
              V.U. SUNAT: {resumen.vuGuia}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
          <div>
            <label className="block text-[10px] font-semibold text-[var(--text-muted)] mb-1">Tasa IGV (%)</label>
            <select
              value={cfg.tasaIgv}
              onChange={(e) => handleUpdateCfgAndRecalc({ tasaIgv: parseFloat(e.target.value) })}
              className="fs-input w-full px-2.5 py-1.5 font-bold"
            >
              <option value={10.5}>10.5% · MYPE Ley 31556</option>
              <option value={18}>18% · General</option>
              <option value={10}>10% · MYPE Ant.</option>
              <option value={0}>0% · Exonerado</option>
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-[var(--text-muted)] mb-1">Decimales V.U.</label>
            <select
              value={cfg.decimalesValorUnitario}
              onChange={(e) => handleUpdateCfgAndRecalc({ decimalesValorUnitario: parseInt(e.target.value, 10) })}
              className="fs-input w-full px-2.5 py-1.5 font-mono-num font-bold"
            >
              <option value={3}>3 dec. (ej. 13.575)</option>
              <option value={4}>4 dec. (ej. 13.5747)</option>
              <option value={6}>6 dec. (ej. 13.574661)</option>
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-[var(--text-muted)] mb-1">Prefijo Guías</label>
            <select
              value={cfg.estiloPrefijoGuia}
              onChange={(e) =>
                handleUpdateCfgAndRecalc({ estiloPrefijoGuia: e.target.value as 'G/C' | 'CONDUCTOR' })
              }
              className="fs-input w-full px-2.5 py-1.5"
            >
              <option value="G/C">G/C (ej. 2 CENAS G/C...)</option>
              <option value="CONDUCTOR">CONDUCTOR (ej. 1 CENA CONDUCTOR...)</option>
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-[var(--text-muted)] mb-1">Serie SUNAT</label>
            <input
              type="text"
              value={cfg.serieFactura}
              onChange={(e) => handleUpdateCfgAndRecalc({ serieFactura: e.target.value.toUpperCase() })}
              className="fs-input w-full px-2.5 py-1.5 font-mono-num"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-[var(--text-muted)] mb-1">Correlativo Inicial</label>
            <input
              type="number"
              min="1"
              value={cfg.correlativoInicial}
              onChange={(e) =>
                handleUpdateCfgAndRecalc({ correlativoInicial: Math.max(1, parseInt(e.target.value, 10) || 1) })
              }
              className="fs-input w-full px-2.5 py-1.5 font-mono-num"
            />
          </div>
        </div>
      </div>

      {/* PANEL DE AUTOMATIZACIÓN DE EMISIONES (LAS 3 FORMAS DE NO HACERLO UNO POR UNO) */}
      {registros.length > 0 && (
        <div className="fs-card p-5 space-y-4 border-2" style={{ borderColor: 'var(--accent-border)' }}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-extrabold text-[var(--text-primary)] flex items-center gap-2">
                <Bot className="w-4 h-4" style={{ color: 'var(--accent-text)' }} />
                Motor de Automatización SUNAT ({registros.length} recibos = {resumen.cenasTotal} cenas = S/{' '}
                {resumen.totalGeneral.toLocaleString('es-PE', { minimumFractionDigits: 2 })})
              </h4>
              <p className="text-xs text-[var(--text-secondary)]">
                Elige cómo agrupar tus comprobantes y dispara el <strong>Auto-Piloto Chrome SEE-SOL</strong> o la <strong>Emisión Masiva por API</strong>.
              </p>
            </div>

            <button
              type="button"
              onClick={() => descargarPdfRelacionCenas(registros, cfg)}
              className="fs-btn-soft px-3.5 py-2 text-xs flex items-center gap-1.5"
            >
              <FileText className="w-4 h-4" style={{ color: 'var(--accent-text)' }} />
              Descargar PDF Oficial de Relación ({registros.length} filas)
            </button>
          </div>

          {/* Selector de Estrategia (De 262 facturas a 1 factura, o 12 mensuales, o 262 automáticas!) */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-2.5 text-xs">
            {(
              [
                {
                  id: 'UNA_FACTURA_RESUMEN_2_LINEAS',
                  title: 'A. 1 Sola Factura Consolidada (2 líneas)',
                  desc: `Emite 1 única factura por S/ ${formatFixed(resumen.totalGeneral)} (${resumen.cenasPasaj} Pasajeros + ${resumen.cenasGuias} Guías) + adjunta el PDF de Relación. ¡Terminas en 30 segundos!`,
                  badge: 'Más Rápido',
                },
                {
                  id: 'AGRUPAR_POR_MES',
                  title: 'B. Agrupar 1 Factura por Mes',
                  desc: 'Agrupa todos los recibos de cada mes en 1 sola factura mensual detallada.',
                },
                {
                  id: 'UNA_FACTURA_DETALLADA',
                  title: 'C. Factura Multi-Ítem (Bloques de 100)',
                  desc: 'Mete hasta 100 recibos como líneas dentro de una misma factura SUNAT.',
                },
                {
                  id: 'UNA_POR_RECIBO',
                  title: `D. 1 Factura Individual por Recibo (${registros.length})`,
                  desc: `Genera las ${registros.length} facturas separadas (${cfg.serieFactura}-${cfg.correlativoInicial}...) para Auto-Piloto Chrome o API.`,
                },
              ] as Array<{ id: EstrategiaEmisionLote; title: string; desc: string; badge?: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setEstrategia(opt.id)}
                className={`cursor-pointer p-3.5 rounded-xl border text-left transition flex flex-col justify-between gap-2 ${
                  estrategia === opt.id
                    ? 'fs-pill-accent shadow-xs'
                    : 'fs-inset text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-extrabold text-xs">{opt.title}</span>
                    {opt.badge && (
                      <span className="text-[9px] px-1.5 py-0.5 rounded-full fs-pill-sage font-bold shrink-0">
                        {opt.badge}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] opacity-85 mt-1 leading-relaxed">{opt.desc}</p>
                </div>
              </button>
            ))}
          </div>

          {/* 3 Botones Ejecutivos de Automatización */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 pt-1">
            <button
              type="button"
              onClick={handleDescargarAutoPilotoExtension}
              className="fs-btn-primary py-3.5 px-4 text-xs sm:text-sm flex items-center justify-center gap-2 shadow-sm"
            >
              <Download className="w-4 h-4 shrink-0" />
              <span>
                1. Descargar Extensión Auto-Piloto SUNAT SOL ({comprobantesPrevisualizados.length} Fact.)
              </span>
            </button>

            <button
              type="button"
              onClick={handleEjecutarEmisionMasivaApi}
              disabled={apiProgress.running}
              className="fs-btn-sage py-3.5 px-4 text-xs sm:text-sm flex items-center justify-center gap-2 shadow-sm"
            >
              <CloudLightning className="w-4 h-4 shrink-0" />
              <span>
                {apiProgress.running
                  ? `Emitiendo ${apiProgress.done}/${apiProgress.total}...`
                  : `2. Emitir Lote Automático API (${comprobantesPrevisualizados.length} Fact.)`}
              </span>
            </button>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleEnviarLoteABandeja}
                className="flex-1 fs-btn-soft py-3.5 px-3 text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <Layers className="w-4 h-4" style={{ color: 'var(--accent-text)' }} />
                Enviar a Bandeja ({comprobantesPrevisualizados.length})
              </button>
              <button
                type="button"
                onClick={() => downloadAutoPilotoQueueJson(comprobantesPrevisualizados)}
                className="fs-btn-soft py-3.5 px-3 text-xs font-bold"
                title="Descargar solo el archivo .json de cola para recargar en la extensión"
              >
                .JSON
              </button>
            </div>
          </div>

          {apiProgress.logs.length > 0 && (
            <div className="fs-inset p-3.5 font-mono-num text-[11px] max-h-44 overflow-y-auto space-y-0.5">
              {apiProgress.logs.map((l, idx) => (
                <div
                  key={idx}
                  style={{
                    color: l.startsWith('✓')
                      ? 'var(--sage-text)'
                      : l.startsWith('✗')
                        ? 'var(--rose-text)'
                        : 'var(--text-secondary)',
                  }}
                >
                  {l}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* CUADRO RESUMEN SUPERIOR + TABLA EDITABLE DE RECIBOS Y DESCRIPCIONES SUNAT */}
      {registros.length > 0 && (
        <div className="space-y-4">
          {/* Cuadro Resumen idéntico a la Relación de Cenas */}
          <div className="fs-card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-[var(--bg-inset)] text-[var(--text-muted)] uppercase border-b border-[var(--border-soft)]">
                  <tr>
                    <th className="p-3">Concepto</th>
                    <th className="p-3 text-center">Registros</th>
                    <th className="p-3 text-center">Total Cenas</th>
                    <th className="p-3 text-right">Tarifa Aplicada</th>
                    <th className="p-3 text-right">V.U. SUNAT (Sin IGV)</th>
                    <th className="p-3 text-right">Importe Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-soft)] font-mono-num">
                  <tr>
                    <td className="p-3 font-sans font-bold text-[var(--text-primary)]">Cenas de Pasajeros</td>
                    <td className="p-3 text-center">{resumen.recibosPasaj}</td>
                    <td className="p-3 text-center font-bold">{resumen.cenasPasaj}</td>
                    <td className="p-3 text-right">S/ {formatFixed(cfg.tarifaPasajero)}</td>
                    <td className="p-3 text-right font-bold" style={{ color: 'var(--accent-text)' }}>
                      {resumen.vuPasajero}
                    </td>
                    <td className="p-3 text-right font-bold">
                      S/ {resumen.totalPasaj.toLocaleString('es-PE', { minimumFractionDigits: 2 })}
                    </td>
                  </tr>
                  <tr>
                    <td className="p-3 font-sans font-bold text-[var(--text-primary)]">
                      Cenas de Guías y Conductores
                      {resumen.ajusteGuias !== 0 && (
                        <span className="ml-2 text-[11px] font-normal text-[var(--text-muted)]">
                          (Ajuste vs S/ {formatFixed(cfg.tarifaGuiaAnterior || 0)}:{' '}
                          {resumen.ajusteGuias > 0 ? '+' : ''}S/ {formatFixed(resumen.ajusteGuias)})
                        </span>
                      )}
                    </td>
                    <td className="p-3 text-center">{resumen.recibosGuias}</td>
                    <td className="p-3 text-center font-bold">{resumen.cenasGuias}</td>
                    <td className="p-3 text-right">S/ {formatFixed(cfg.tarifaGuia)}</td>
                    <td className="p-3 text-right font-bold" style={{ color: 'var(--peach-text)' }}>
                      {resumen.vuGuia}
                    </td>
                    <td className="p-3 text-right font-bold">
                      S/ {resumen.totalGuias.toLocaleString('es-PE', { minimumFractionDigits: 2 })}
                    </td>
                  </tr>
                  <tr className="bg-[var(--bg-inset)] font-extrabold">
                    <td className="p-3 font-sans text-[var(--text-primary)]">
                      TOTAL GENERAL (Base S/ {formatFixed(resumen.baseGeneral)} + IGV {cfg.tasaIgv}% S/{' '}
                      {formatFixed(resumen.igvGeneral)})
                    </td>
                    <td className="p-3 text-center">{registros.length}</td>
                    <td className="p-3 text-center">{resumen.cenasTotal}</td>
                    <td className="p-3 text-right">—</td>
                    <td className="p-3 text-right">—</td>
                    <td className="p-3 text-right text-sm" style={{ color: 'var(--sage-text)' }}>
                      S/ {resumen.totalGeneral.toLocaleString('es-PE', { minimumFractionDigits: 2 })}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Alerta Amarilla si se detectaron fechas corruptas como 24/01/1900 */}
          {resumen.alertasCount > 0 && (
            <div className="p-3.5 rounded-xl fs-pill-peach flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 font-bold">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                Se detectaron {resumen.alertasCount} registro(s) con fecha sospechosa (ej. año 1900 por error de tipeo en Excel). Corrígelos directamente en la tabla antes de emitir.
              </div>
              <button
                type="button"
                onClick={() => setFilterTipo(filterTipo === 'ALERTAS' ? 'TODOS' : 'ALERTAS')}
                className="cursor-pointer px-3 py-1 rounded-lg bg-[var(--bg-card)] text-[var(--text-primary)] font-bold"
              >
                {filterTipo === 'ALERTAS' ? 'Ver Todos' : 'Filtrar solo Alertas'}
              </button>
            </div>
          )}

          {/* Barra de Filtros y Añadir Fila */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: 'TODOS', label: `Todos (${registros.length})` },
                  { id: 'PASAJERO', label: `Pasajeros (${resumen.recibosPasaj})` },
                  { id: 'GUIA', label: `Guías G/C (${resumen.recibosGuias})` },
                  { id: 'ALERTAS', label: `Alertas Fecha (${resumen.alertasCount})` },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFilterTipo(f.id)}
                  className={`cursor-pointer px-3 py-1.5 rounded-xl text-xs font-bold ${
                    filterTipo === f.id ? 'fs-pill-accent' : 'fs-btn-soft'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={handleAddEmptyRow}
              className="fs-btn-soft px-3 py-1.5 text-xs flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> Añadir Recibo Manual
            </button>
          </div>

          {/* Tabla Completa Editable */}
          <div className="fs-card overflow-hidden">
            <div className="overflow-x-auto max-h-[540px]">
              <table className="w-full text-xs text-left">
                <thead className="bg-[var(--bg-inset)] text-[var(--text-muted)] uppercase border-b border-[var(--border-soft)] sticky top-0 z-10">
                  <tr>
                    <th className="p-2.5 w-10">#</th>
                    <th className="p-2.5 w-24">Recibo</th>
                    <th className="p-2.5 w-28">Fecha</th>
                    <th className="p-2.5 w-28">Tipo</th>
                    <th className="p-2.5 w-16 text-center">Cant.</th>
                    <th className="p-2.5">Nombres → Descripción Automática SUNAT</th>
                    <th className="p-2.5 text-right w-24">V.U. SUNAT</th>
                    <th className="p-2.5 text-right w-24">Total</th>
                    <th className="p-2.5 text-right w-20">Acción</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-soft)]">
                  {registrosFiltrados.map((row, idx) => (
                    <tr
                      key={row.id}
                      className="hover:bg-[var(--bg-hover)]"
                      style={row.alertaFecha ? { backgroundColor: 'var(--peach-soft)' } : undefined}
                    >
                      <td className="p-2.5 font-mono-num text-[var(--text-muted)]">{idx + 1}</td>
                      <td className="p-2.5">
                        <input
                          type="text"
                          value={row.recibo}
                          onChange={(e) => handleEditRow(row.id, { recibo: e.target.value })}
                          className="fs-input w-20 px-2 py-1 font-mono-num font-bold text-xs"
                        />
                      </td>
                      <td className="p-2.5">
                        <input
                          type="text"
                          value={row.fechaDisplay}
                          onChange={(e) => handleEditRow(row.id, { fechaDisplay: e.target.value })}
                          className="fs-input w-24 px-2 py-1 font-mono-num text-xs"
                          title={row.alertaFecha || 'DD/MM/YYYY'}
                        />
                      </td>
                      <td className="p-2.5">
                        <select
                          value={row.tipo}
                          onChange={(e) => handleEditRow(row.id, { tipo: e.target.value as TipoComensalLote })}
                          className={`fs-input px-2 py-1 text-xs font-bold ${
                            row.tipo === 'GUIA' ? 'fs-pill-peach' : ''
                          }`}
                        >
                          <option value="PASAJERO">Pasajero</option>
                          <option value="GUIA">Guía G/C</option>
                        </select>
                      </td>
                      <td className="p-2.5 text-center">
                        <input
                          type="number"
                          min="1"
                          value={row.cantidad}
                          onChange={(e) =>
                            handleEditRow(row.id, { cantidad: Math.max(1, parseInt(e.target.value, 10) || 1) })
                          }
                          className="fs-input w-14 px-1.5 py-1 font-mono-num font-bold text-center text-xs"
                        />
                      </td>
                      <td className="p-2.5 min-w-[290px]">
                        <input
                          type="text"
                          value={row.nombresPasajeros}
                          onChange={(e) => handleEditRow(row.id, { nombresPasajeros: e.target.value })}
                          placeholder="Nombres de pasajeros o guías"
                          className="fs-input w-full px-2.5 py-1 text-xs mb-1"
                        />
                        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)] font-mono-num">
                          <span className="truncate" title={row.descripcionSunat}>
                            {row.descripcionSunat}
                          </span>
                          <button
                            type="button"
                            onClick={() => copyQuick(`d_${row.id}`, row.descripcionSunat)}
                            className="cursor-pointer px-1.5 py-0.5 rounded fs-btn-soft text-[10px] font-sans shrink-0"
                          >
                            {copiedId === `d_${row.id}` ? '✓' : 'Copiar'}
                          </button>
                        </div>
                      </td>
                      <td className="p-2.5 text-right font-mono-num whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => copyQuick(`vu_${row.id}`, row.valorUnitarioSunat)}
                          className="cursor-pointer font-bold hover:underline"
                          style={{ color: 'var(--accent-text)' }}
                          title="Clic para copiar Valor Unitario exacto sin IGV"
                        >
                          {copiedId === `vu_${row.id}` ? '✓ Copiado' : row.valorUnitarioSunat}
                        </button>
                      </td>
                      <td
                        className="p-2.5 text-right font-mono-num font-extrabold whitespace-nowrap"
                        style={{ color: 'var(--sage-text)' }}
                      >
                        S/ {formatFixed(row.total)}
                      </td>
                      <td className="p-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => setRegistros((prev) => prev.filter((x) => x.id !== row.id))}
                          className="cursor-pointer p-1 rounded hover:bg-[var(--rose-soft)]"
                          style={{ color: 'var(--rose-text)' }}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
