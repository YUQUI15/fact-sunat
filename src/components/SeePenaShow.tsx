import React, { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  Download,
  ExternalLink,
  FileCheck2,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FileWarning,
  FolderUp,
  KeyRound,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Unlock,
  Upload,
  Wand2,
} from 'lucide-react';
import type { ComprobanteRecord, EmpresaEmisoraConfig } from '../types/sunat';
import {
  construirReporteAuditoriaLote,
  convertirLoteCenasAComprobantes,
  corregirAnioEnAlertasLote,
  createSampleLoteQuenas,
  DEFAULT_BATCH_CENAS_CONFIG,
  descargarExcelPlantillaAdaptada,
  descargarPdfRelacionCenas,
  descargarPlantillaModeloVaciaExcel,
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
import { extractFilesFromDataTransfer } from '../lib/pdfLiquidacionEngine';
import {
  buildCanonicalUnsignedUbl21,
  buildCanonicalVoidedDocumentsXml,
  generateOfficialElectronicInvoicePdfBlob,
  generateSelfSignedBetaCertificate,
  parseSunatCdrZipBase64,
  signUblXmlAndPackZip,
  SUNAT_SOAP_ENDPOINTS,
  unlockPkcs12Certificate,
  validarVentanaFechaEmisionSunat,
  type CertificateMetadata,
  type SunatEnvironment,
} from '../lib/sunatP12Signer';
import { downloadSunatSolExtensionZip } from '../lib/sunatSolExtensionBuilder';
import { calculateComprobante, formatFixed, roundSunat } from '../lib/sunatMath';
import { getHoyPeruISO } from '../lib/sunatValidators';
import { triggerDownload } from '../lib/exporters';

interface SeePenaShowProps {
  emisorGeneral: EmpresaEmisoraConfig;
  comprobantesGlobales?: ComprobanteRecord[];
  onRegisterComprobantes: (nuevos: ComprobanteRecord[]) => void;
  onJumpToEmitSol?: (comprobanteId: string) => void;
  onActiveTablesChange?: (count: number) => void;
  onNotify: (msg: string, tone?: 'success' | 'error' | 'info') => void;
}

type SeeTab = 'PLANTILLA_ADAPTADOR' | 'MOTOR_SENDBILL' | 'ANULACION_BAJA';

export interface EmisionDirectaItemResult {
  comprobanteId: string;
  docId: string; // ej. F001-00000001
  notaRef: string;
  environment: SunatEnvironment;
  status: 'ACEPTADA' | 'RECHAZADA' | 'ERROR';
  responseCode: string;
  description: string;
  notes: string[];
  digestValue: string;
  qrText: string;
  signedXml: string;
  xmlFileName: string;
  cdrZipBase64?: string;
  importeTotal: number;
  igvTotal: number;
  fechaEmision: string;
  rucCliente: string;
  razonSocialCliente: string;
  recordSnapshot: ComprobanteRecord;
  timestamp: string;
}

interface BajaTicketRecord {
  id: string;
  docId: string; // RA-YYYYMMDD-1
  environment: SunatEnvironment;
  ticket: string;
  comprobantesAfectados: string[];
  estado: 'TICKET_RECIBIDO' | 'ACEPTADA_CDR' | 'RECHAZADA';
  mensaje: string;
  signedXml: string;
  cdrZipBase64?: string;
  creadoEn: string;
}

const STORAGE_KEY_CFG = 'factsunat_see_direct_cfg_v2';
const STORAGE_KEY_ROWS = 'factsunat_see_direct_rows_v2';
const STORAGE_KEY_HISTORY = 'factsunat_see_direct_hist_v2';
const STORAGE_KEY_BAJAS = 'factsunat_see_direct_bajas_v2';

export const SeePenaShow: React.FC<SeePenaShowProps> = ({
  emisorGeneral,
  onRegisterComprobantes,
  onNotify,
}) => {
  const [activeTab, setActiveTab] = useState<SeeTab>('PLANTILLA_ADAPTADOR');
  const hoyPeru = useMemo(() => getHoyPeruISO(), []);

  // 1. Configuración de Plantilla, Emisor, Cliente y Tarifas (Pasajero vs Guía G/C)
  const [cfg, setCfg] = useState<BatchCenasConfig>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_CFG);
      if (saved) {
        const parsed = JSON.parse(saved) as Partial<BatchCenasConfig>;
        return { ...DEFAULT_BATCH_CENAS_CONFIG, ...parsed };
      }
    } catch {
      // ignore
    }
    // Si hoy es 1, 2 o 3 del mes, sugerir automáticamente cierre fin de mes anterior (ej. 30/11/2026)
    const vCheck = validarVentanaFechaEmisionSunat(hoyPeru, hoyPeru);
    return {
      ...DEFAULT_BATCH_CENAS_CONFIG,
      fechaEmisionLegalSunat: vCheck.fechaSugeridaCierre || hoyPeru,
    };
  });

  const [registros, setRegistros] = useState<RegistroCenaLote[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_ROWS);
      return saved ? (JSON.parse(saved) as RegistroCenaLote[]) : [];
    } catch {
      return [];
    }
  });

  const [archivosLeidos, setArchivosLeidos] = useState<string[]>([]);
  const [estrategia, setEstrategia] = useState<EstrategiaEmisionLote>('UNA_POR_RECIBO');
  const [filterTipo, setFilterTipo] = useState<'TODOS' | 'PASAJERO' | 'GUIA' | 'ALERTAS'>('TODOS');
  const [searchRow, setSearchRow] = useState('');
  const [rowPage, setRowPage] = useState(0);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [anioCorreccionAlertas, setAnioCorreccionAlertas] = useState<number>(() =>
    parseInt(hoyPeru.slice(0, 4), 10) || 2026
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // 2. Estado del Certificado Digital .p12 y Credenciales SUNAT (BETA por defecto estricto!)
  const [environment, setEnvironment] = useState<SunatEnvironment>('BETA');
  const [prodUnlockedConfirm, setProdUnlockedConfirm] = useState(false);
  const [p12FileName, setP12FileName] = useState<string>('');
  const [p12RawBytes, setP12RawBytes] = useState<Uint8Array | null>(null);
  const [p12Password, setP12Password] = useState<string>('');
  const [certMeta, setCertMeta] = useState<CertificateMetadata | null>(null);
  const [certError, setCertError] = useState<string>('');

  const [usuarioSolSecundario, setUsuarioSolSecundario] = useState<string>('APISUNAT');
  const [claveSolSecundaria, setClaveSolSecundaria] = useState<string>('');
  const [pausaMsCola, setPausaMsCola] = useState<number>(450);

  // 3. Cola Secuencial y Resultados CDR / XML / PDF
  const [emisionResults, setEmisionResults] = useState<EmisionDirectaItemResult[]>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_HISTORY);
      return raw ? (JSON.parse(raw) as EmisionDirectaItemResult[]) : [];
    } catch {
      return [];
    }
  });
  const [canaryVerifiedProd, setCanaryVerifiedProd] = useState<boolean>(false);
  const [queueRunning, setQueueRunning] = useState<boolean>(false);
  const [queueProgress, setQueueProgress] = useState<{ done: number; total: number; currentDoc: string }>({
    done: 0,
    total: 0,
    currentDoc: '',
  });
  const stopQueueRef = useRef<boolean>(false);

  // 4. Anulación (Nota de Crédito 07 y Comunicación de Baja RA)
  const [ncSerie, setNcSerie] = useState<string>('FC01');
  const [ncCorrelativo, setNcCorrelativo] = useState<number>(1);
  const [ncTargetDocId, setNcTargetDocId] = useState<string>('');
  const [ncMotivoCod, setNcMotivoCod] = useState<'01' | '02' | '03' | '06' | '07'>('01');
  const [ncSustento, setNcSustento] = useState<string>('Anulacion de la operacion por error en datos');
  const [bajaCorrelativo, setBajaCorrelativo] = useState<number>(1);
  const [bajaMotivo, setBajaMotivo] = useState<string>('Error en emision de comprobante');
  const [bajasList, setBajasList] = useState<BajaTicketRecord[]>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_BAJAS);
      return raw ? (JSON.parse(raw) as BajaTicketRecord[]) : [];
    } catch {
      return [];
    }
  });
  const [processingAnulacion, setProcessingAnulacion] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const p12InputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_CFG, JSON.stringify(cfg));
    } catch {
      // ignore
    }
  }, [cfg]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_ROWS, JSON.stringify(registros));
    } catch {
      // ignore
    }
  }, [registros]);

  useEffect(() => {
    try {
      // Guardar últimos 300 resultados livianos
      localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(emisionResults.slice(0, 300)));
    } catch {
      // ignore
    }
  }, [emisionResults]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_BAJAS, JSON.stringify(bajasList.slice(0, 100)));
    } catch {
      // ignore
    }
  }, [bajasList]);

  const emisorEfectivo: EmpresaEmisoraConfig = useMemo(
    () => ({
      ...emisorGeneral,
      ruc: cfg.rucEmisor || emisorGeneral.ruc,
      razonSocial: cfg.razonSocialEmisor || emisorGeneral.razonSocial,
      nombreComercial: cfg.nombreComercialEmisor || emisorGeneral.nombreComercial,
      direccion: cfg.direccionEmisor || emisorGeneral.direccion,
      serieFacturaSol: cfg.serieFactura || 'F001',
      tasaIgvDefecto: cfg.tasaIgv,
    }),
    [emisorGeneral, cfg]
  );

  const updateCfgAndRecalc = (patch: Partial<BatchCenasConfig>) => {
    const next = { ...cfg, ...patch };
    setCfg(next);
    if (registros.length > 0) {
      setRegistros((prev) => prev.map((r) => recalcularFilaCena(r, next)));
    }
  };

  // Auditoría en vivo y totales exactos
  const auditoria = useMemo(
    () => construirReporteAuditoriaLote(registros, cfg, archivosLeidos),
    [registros, cfg, archivosLeidos]
  );

  const validacionFechaLegal = useMemo(
    () => validarVentanaFechaEmisionSunat(cfg.fechaEmisionLegalSunat || hoyPeru, hoyPeru),
    [cfg.fechaEmisionLegalSunat, hoyPeru]
  );

  const comprobantesCola = useMemo(
    () => convertirLoteCenasAComprobantes(registros, cfg, estrategia),
    [registros, cfg, estrategia]
  );

  // Serie válida para Web Service sendBill (SUNAT exige que Factura empiece con F, ej. F001)
  const serieValidaSendBill = /^F[A-Z0-9]{3}$/i.test(cfg.serieFactura.trim());

  // =========================================================================
  // CARGA, AUDITORÍA Y ADAPTACIÓN DE CUALQUIER EXCEL O PDF DESORDENADO
  // =========================================================================

  const processUploadedSourceFiles = async (files: File[]) => {
    if (!files.length) return;
    try {
      const accumulated: RegistroCenaLote[] = [];
      const namesRead: string[] = [];

      for (const file of files) {
        const lower = file.name.toLowerCase();
        if (lower.endsWith('.p12') || lower.endsWith('.pfx')) {
          // Si subieron su certificado .p12 aquí por comodidad, cargarlo directo al módulo de firma!
          const bytes = new Uint8Array(await file.arrayBuffer());
          setP12RawBytes(bytes);
          setP12FileName(file.name);
          setActiveTab('MOTOR_SENDBILL');
          onNotify(`Certificado "${file.name}" cargado. Ingresa su contraseña para desbloquear la firma digital.`, 'info');
          continue;
        }

        if (lower.endsWith('.pdf') || lower.endsWith('.xml')) {
          const parsedPdf = await parseSunatPdfFile(file);
          const relRows = parsearTextoRelacionCenas(parsedPdf.fullText, cfg);
          if (relRows.length > 0) {
            accumulated.push(...relRows);
            namesRead.push(file.name);
          } else if (parsedPdf.esOficialSunat && parsedPdf.total !== undefined) {
            const f = parseFechaCenaRobusta(parsedPdf.fechaServicioDetectada || parsedPdf.fechaEmision || '');
            const desc =
              parsedPdf.items.map((i) => i.descripcion).join(', ') ||
              `SERVICIO ${parsedPdf.serieNumero || file.name}`;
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
                  emitido: false,
                },
                cfg
              )
            );
            namesRead.push(file.name);
          }
        } else if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv')) {
          const xlsRows = await importarExcelRelacionCenas(file, cfg);
          if (xlsRows.length > 0) {
            accumulated.push(...xlsRows);
            namesRead.push(file.name);
          }
        } else if (lower.endsWith('.txt')) {
          const txt = await file.text();
          const txtRows = parsearTextoRelacionCenas(txt, cfg);
          if (txtRows.length > 0) {
            accumulated.push(...txtRows);
            namesRead.push(file.name);
          }
        }
      }

      if (!accumulated.length) {
        if (!files.some((f) => /\.(p12|pfx)$/i.test(f.name))) {
          onNotify('No se encontraron filas de facturación reconocibles en el archivo subido.', 'error');
        }
        return;
      }

      const reindexed = accumulated.map((r, idx) => ({ ...r, indice: idx + 1 }));
      setRegistros(reindexed);
      setArchivosLeidos(namesRead);
      setRowPage(0);

      const totalUnid = reindexed.reduce((a, b) => a + b.cantidad, 0);
      const totalSol = roundSunat(reindexed.reduce((a, b) => a + b.total, 0), 2);
      onNotify(
        `Archivo auditado y adaptado al 100%: ${reindexed.length} registros (${totalUnid} cenas · S/ ${formatFixed(totalSol)}).`,
        'success'
      );
    } catch {
      onNotify('Ocurrió un error al auditar el archivo seleccionado.', 'error');
    }
  };

  const handleEditRow = (
    id: string,
    patch: Partial<{ recibo: string; fechaDisplay: string; tipo: TipoComensalLote; cantidad: number; nombresPasajeros: string }>
  ) => {
    setRegistros((prev) =>
      prev.map((row) => {
        if (row.id !== id) return row;
        let nextISO = row.fechaISO;
        let nextDisp = row.fechaDisplay;
        let nextAlerta = row.alertaFecha;

        if (patch.fechaDisplay !== undefined) {
          const pf = parseFechaCenaRobusta(patch.fechaDisplay);
          nextISO = pf.fechaISO;
          nextDisp = pf.fechaDisplay;
          nextAlerta = pf.alertaFecha;
        }
        return recalcularFilaCena(
          {
            ...row,
            ...patch,
            fechaISO: nextISO,
            fechaDisplay: nextDisp,
            alertaFecha: nextAlerta,
          },
          cfg
        );
      })
    );
  };

  const handleAddManualRow = () => {
    const nextIdx = registros.length + 1;
    const hoyDisp = hoyPeru.split('-').reverse().join('/');
    const pf = parseFechaCenaRobusta(hoyDisp);
    const nuevo = recalcularFilaCena(
      {
        id: crypto.randomUUID(),
        indice: nextIdx,
        recibo: String(600 + nextIdx).padStart(6, '0'),
        fechaRaw: hoyDisp,
        fechaISO: pf.fechaISO,
        fechaDisplay: pf.fechaDisplay,
        tipo: 'PASAJERO',
        prefijoGuia: cfg.estiloPrefijoGuia,
        cantidad: 2,
        nombresPasajeros: 'NOMBRE PASAJERO',
        descripcionSunat: '',
        emitido: false,
      },
      cfg
    );
    setRegistros((prev) => [nuevo, ...prev]);
  };

  const handlePreviewSampleInvoicePdf = async () => {
    if (!comprobantesCola.length) {
      onNotify('Primero carga registros para previsualizar el PDF de Factura SUNAT.', 'error');
      return;
    }
    const sampleComp = comprobantesCola[0];
    const calc = calculateComprobante(sampleComp);
    const docId = `${sampleComp.serieSunat}-${sampleComp.numeroSunat}`;
    const qr = `${emisorEfectivo.ruc}|01|${sampleComp.serieSunat}|${sampleComp.numeroSunat}|${formatFixed(calc.igvTotal)}|${formatFixed(calc.importeTotal)}|${sampleComp.fechaEmisionSunat}|6|${sampleComp.numeroDocCliente}|VISTA_PREVIA_HASH|`;
    const blob = await generateOfficialElectronicInvoicePdfBlob({
      rec: sampleComp,
      emisor: emisorEfectivo,
      docId,
      digestValue: 'PREVISUALIZACION-PLANTILLA-OFICIAL-SUNAT',
      qrText: qr,
      environment: 'BETA',
      cdrDescription: 'Vista previa de validación de formato (Idéntico a Factura SUNAT)',
    });
    triggerDownload(blob, `Vista_Previa_Factura_${docId}.pdf`);
    onNotify(`PDF de Factura ${docId} descargado para verificar formato, descripción e IGV ${cfg.tasaIgv}%.`, 'success');
  };

  // =========================================================================
  // CERTIFICADO DIGITAL .P12 Y ENVÍO SECUENCIAL SOAP SENDBILL (BETA / PROD)
  // =========================================================================

  const handleSelectP12File = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    setP12RawBytes(bytes);
    setP12FileName(file.name);
    setCertError('');
    setCertMeta(null);
    e.target.value = '';
    onNotify(`Archivo "${file.name}" seleccionado. Ingresa su contraseña y pulsa "Desbloquear Certificado .p12".`, 'info');
  };

  const handleUnlockP12 = () => {
    if (!p12RawBytes) {
      onNotify('Primero selecciona tu archivo certificado.p12.', 'error');
      return;
    }
    try {
      const meta = unlockPkcs12Certificate(p12RawBytes, p12Password);
      setCertMeta(meta);
      setCertError('');
      if (meta.rucDetected && meta.rucDetected !== cfg.rucEmisor) {
        updateCfgAndRecalc({ rucEmisor: meta.rucDetected });
      }
      onNotify(`¡Certificado Digital verificado! Titular: ${meta.subjectCN} (vence ${meta.validTo}).`, 'success');
    } catch (err) {
      setCertMeta(null);
      const msg = err instanceof Error ? err.message : 'Contraseña incorrecta o archivo .p12 inválido.';
      setCertError(msg);
      onNotify('No se pudo abrir el .p12. Verifica la contraseña del certificado.', 'error');
    }
  };

  const handleActivateDemoBetaCert = () => {
    const demoMeta = generateSelfSignedBetaCertificate(
      cfg.rucEmisor || '10459037336',
      cfg.razonSocialEmisor || 'ROCA SANCA ESTHER ROSARIO'
    );
    setCertMeta(demoMeta);
    setCertError('');
    setEnvironment('BETA');
    onNotify('Certificado temporal para Pruebas BETA activado. Puedes probar el envío a SUNAT Beta ahora mismo.', 'success');
  };

  /**
   * Ejecuta la firma XMLDSig + empaquetado ZIP + envío SOAP sendBill secuencialmente (1 por 1, jamás Promise.all!).
   * Si soloCanario = true, procesa únicamente la primera factura del lote.
   */
  const ejecutarColaSecuencialSendBill = async (soloCanario: boolean) => {
    if (!comprobantesCola.length) {
      onNotify('No hay facturas preparadas en la cola. Carga primero tu Excel o PDF en el Paso 1.', 'error');
      return;
    }
    if (!certMeta) {
      onNotify('Primero desbloquea tu Certificado Digital .p12 (o activa el Certificado Demo si estás en BETA).', 'error');
      return;
    }
    if (certMeta.isExpired && environment === 'PRODUCCION') {
      onNotify(`Tu certificado .p12 venció el ${certMeta.validTo}. Renuévalo antes de emitir en Producción.`, 'error');
      return;
    }
    if (!serieValidaSendBill) {
      onNotify(
        `En envío directo con Certificado Digital (sendBill), la serie de Factura debe iniciar con "F" (ej. F001, no ${cfg.serieFactura}). Corrígela arriba.`,
        'error'
      );
      return;
    }

    // Regla Obligatoria #3: En Producción bloquear si la Fecha de Emisión está fuera de la ventana legal SUNAT
    if (environment === 'PRODUCCION' && !validacionFechaLegal.valida) {
      onNotify(validacionFechaLegal.mensaje, 'error');
      return;
    }

    // Regla Obligatoria #2: En Producción exigir primero el Vuelo Canario antes de lanzar un lote masivo
    if (environment === 'PRODUCCION' && !soloCanario && !canaryVerifiedProd && comprobantesCola.length > 1) {
      onNotify(
        'Seguridad obligatoria: Antes de emitir el lote completo en PRODUCCIÓN, ejecuta primero el "Vuelo Canario (1 sola factura)" y verifica ResponseCode = 0.',
        'error'
      );
      return;
    }

    if (environment === 'PRODUCCION' && !prodUnlockedConfirm) {
      onNotify('Marca la casilla de confirmación de Entorno REAL de Producción antes de transmitir.', 'error');
      return;
    }

    const targets = soloCanario ? [comprobantesCola[0]] : comprobantesCola;
    stopQueueRef.current = false;
    setQueueRunning(true);
    setQueueProgress({ done: 0, total: targets.length, currentDoc: `${targets[0].serieSunat}-${targets[0].numeroSunat}` });

    const nuevosAceptadosParaBandeja: ComprobanteRecord[] = [];
    let aceptadasCount = 0;
    let rechazadasCount = 0;

    // REGLA OBLIGATORIA #1: COLA SECUENCIAL ESTRICTA (for...of 1 por 1 con pausa controlada entre envíos)
    for (let i = 0; i < targets.length; i++) {
      if (stopQueueRef.current) {
        onNotify(`Cola pausada manualmente en el comprobante ${i} de ${targets.length}.`, 'info');
        break;
      }

      const comp = targets[i];
      const corrInt = parseInt(comp.numeroSunat, 10) || cfg.correlativoInicial + i;
      const calc = calculateComprobante(comp);

      try {
        // 1. Construir XML UBL 2.1 canónico
        const ubl = buildCanonicalUnsignedUbl21({
          rec: comp,
          emisor: emisorEfectivo,
          serieOverride: cfg.serieFactura,
          correlativoOverride: corrInt,
        });

        setQueueProgress({ done: i, total: targets.length, currentDoc: ubl.docId });

        const [seriePart, numPart] = ubl.docId.split('-');
        const fileBaseName = `${ubl.rucEmisor}-${ubl.tipoDoc}-${ubl.docId}`;

        // 2. Firmar digitalmente con el Certificado .p12 (Exclusive C14N + RSA-SHA256) y comprimir .ZIP
        const signedPkg = await signUblXmlAndPackZip({
          unsignedBodyC14n: ubl.unsignedBodyC14n,
          fileBaseName,
          docId: ubl.docId,
          certMeta,
          qrMeta: {
            rucEmisor: ubl.rucEmisor,
            tipoDoc: ubl.tipoDoc,
            serie: seriePart,
            numero: numPart,
            igvStr: ubl.igvTotalStr,
            totalStr: ubl.importeTotalStr,
            fechaISO: comp.fechaEmisionSunat,
            tipoDocCliente: comp.tipoDocCliente,
            docCliente: comp.numeroDocCliente,
          },
        });

        // 3. Transmitir a SUNAT vía SOAP sendBill (1 petición a la vez)
        const resp = await fetch('/api/sunat-direct', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            environment,
            method: 'sendBill',
            ruc: ubl.rucEmisor,
            usuarioSol: environment === 'BETA' ? 'MODDATOS' : usuarioSolSecundario,
            claveSol: environment === 'BETA' ? 'moddatos' : claveSolSecundaria,
            zipFileName: signedPkg.zipFileName,
            zipBase64: signedPkg.zipBase64,
          }),
        });

        const data = (await resp.json()) as {
          ok: boolean;
          cdrZipBase64?: string;
          faultCode?: string;
          faultString?: string;
          error?: string;
        };

        if (data.ok && data.cdrZipBase64) {
          const cdr = await parseSunatCdrZipBase64(data.cdrZipBase64);
          const itemRes: EmisionDirectaItemResult = {
            comprobanteId: comp.id,
            docId: ubl.docId,
            notaRef: comp.notaInterna,
            environment,
            status: cdr.accepted ? 'ACEPTADA' : 'RECHAZADA',
            responseCode: cdr.responseCode,
            description: cdr.description,
            notes: cdr.notes,
            digestValue: signedPkg.digestValue,
            qrText: signedPkg.qrText,
            signedXml: signedPkg.signedXml,
            xmlFileName: signedPkg.xmlFileName,
            cdrZipBase64: data.cdrZipBase64,
            importeTotal: calc.importeTotal,
            igvTotal: calc.igvTotal,
            fechaEmision: comp.fechaEmisionSunat,
            rucCliente: comp.numeroDocCliente,
            razonSocialCliente: comp.razonSocialCliente,
            recordSnapshot: { ...comp, serieSunat: seriePart, numeroSunat: numPart },
            timestamp: new Date().toISOString(),
          };

          setEmisionResults((prev) => [itemRes, ...prev.filter((x) => !(x.docId === ubl.docId && x.environment === environment))]);

          if (cdr.accepted) {
            aceptadasCount++;
            if (environment === 'PRODUCCION' && soloCanario) {
              setCanaryVerifiedProd(true);
            }
            if (environment === 'PRODUCCION') {
              nuevosAceptadosParaBandeja.push({
                ...comp,
                serieSunat: seriePart,
                numeroSunat: numPart,
                estado: 'EMITIDO',
                apiResponse: {
                  provider: 'SUNAT Directo (.p12)',
                  codigoHash: signedPkg.digestValue,
                  aceptadaSunat: true,
                  enviadoEn: new Date().toISOString(),
                },
              });
            }
          } else {
            rechazadasCount++;
          }
        } else {
          rechazadasCount++;
          const errDesc = data.faultString || data.error || 'Error SOAP devuelto por SUNAT';
          const failRes: EmisionDirectaItemResult = {
            comprobanteId: comp.id,
            docId: ubl.docId,
            notaRef: comp.notaInterna,
            environment,
            status: 'RECHAZADA',
            responseCode: data.faultCode || 'SOAP_ERR',
            description: errDesc,
            notes: [],
            digestValue: signedPkg.digestValue,
            qrText: signedPkg.qrText,
            signedXml: signedPkg.signedXml,
            xmlFileName: signedPkg.xmlFileName,
            importeTotal: calc.importeTotal,
            igvTotal: calc.igvTotal,
            fechaEmision: comp.fechaEmisionSunat,
            rucCliente: comp.numeroDocCliente,
            razonSocialCliente: comp.razonSocialCliente,
            recordSnapshot: { ...comp, serieSunat: seriePart, numeroSunat: numPart },
            timestamp: new Date().toISOString(),
          };
          setEmisionResults((prev) => [failRes, ...prev]);
        }
      } catch (err) {
        rechazadasCount++;
        const msg = err instanceof Error ? err.message : 'Fallo local al firmar/enviar';
        onNotify(`Error en ${comp.notaInterna}: ${msg}`, 'error');
      }

      setQueueProgress({ done: i + 1, total: targets.length, currentDoc: `${comp.serieSunat}-${comp.numeroSunat}` });

      // Pausa secuencial obligatoria entre envíos (300–1000 ms) para proteger correlativos y conexión SOAP SUNAT
      if (i < targets.length - 1 && !stopQueueRef.current) {
        await new Promise((r) => setTimeout(r, Math.max(300, pausaMsCola)));
      }
    }

    if (nuevosAceptadosParaBandeja.length > 0) {
      onRegisterComprobantes(nuevosAceptadosParaBandeja);
      // Avanzar correlativo inicial automáticamente en Producción para no repetir numeración
      updateCfgAndRecalc({ correlativoInicial: cfg.correlativoInicial + nuevosAceptadosParaBandeja.length });
    }

    setQueueRunning(false);
    onNotify(
      `Proceso [${environment}] finalizado: ${aceptadasCount} aceptada(s) con CDR 0 y ${rechazadasCount} observada(s).`,
      aceptadasCount > 0 && rechazadasCount === 0 ? 'success' : 'info'
    );
  };

  // Descargar paquete completo .ZIP de XMLs firmados + CDRs SUNAT + PDFs con QR
  const handleDownloadFullResultsBundleZip = async () => {
    const list = emisionResults.filter((r) => r.environment === environment);
    if (!list.length) {
      onNotify(`No hay comprobantes emitidos en ${environment} para empaquetar.`, 'error');
      return;
    }

    const zip = new JSZip();
    for (const item of list) {
      zip.file(`01_XML_Firmados/${item.xmlFileName}`, item.signedXml);
      if (item.cdrZipBase64) {
        zip.file(`02_CDR_SUNAT/R-${item.xmlFileName.replace(/\.xml$/i, '.zip')}`, item.cdrZipBase64, {
          base64: true,
        });
      }
      const pdfBlob = await generateOfficialElectronicInvoicePdfBlob({
        rec: item.recordSnapshot,
        emisor: emisorEfectivo,
        docId: item.docId,
        digestValue: item.digestValue,
        qrText: item.qrText,
        environment: item.environment,
        cdrDescription: item.description,
      });
      zip.file(`03_PDF_Representacion_QR/${item.docId}_${item.notaRef}.pdf`, await pdfBlob.arrayBuffer());
    }

    const outBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    triggerDownload(outBlob, `SUNAT_${environment}_XML_CDR_PDF_${list.length}_Docs.zip`);
    onNotify(`Paquete .ZIP con XMLs firmados, CDRs y PDFs con QR descargado (${list.length} comprobantes).`, 'success');
  };

  // =========================================================================
  // REGLA OBLIGATORIA #4: NOTA DE CRÉDITO (07) Y COMUNICACIÓN DE BAJA (RA)
  // =========================================================================

  const handleEmitirNotaCreditoDirecta = async (sourceItem: EmisionDirectaItemResult) => {
    if (!certMeta) {
      onNotify('Desbloquea primero tu Certificado Digital .p12 en la Pestaña 2.', 'error');
      return;
    }
    setProcessingAnulacion(true);
    try {
      const ncRecord: ComprobanteRecord = {
        ...sourceItem.recordSnapshot,
        id: crypto.randomUUID(),
        tipoComprobante: '07',
        fechaEmisionSunat: hoyPeru,
      };

      const ubl = buildCanonicalUnsignedUbl21({
        rec: ncRecord,
        emisor: emisorEfectivo,
        serieOverride: ncSerie,
        correlativoOverride: ncCorrelativo,
        notaCreditoRef: {
          serieNumeroModificado: sourceItem.docId,
          tipoDocModificado: '01',
          codMotivo: ncMotivoCod,
          sustento: ncSustento,
        },
      });

      const [sPart, nPart] = ubl.docId.split('-');
      const fileBaseName = `${ubl.rucEmisor}-07-${ubl.docId}`;
      const signedPkg = await signUblXmlAndPackZip({
        unsignedBodyC14n: ubl.unsignedBodyC14n,
        fileBaseName,
        docId: ubl.docId,
        certMeta,
        qrMeta: {
          rucEmisor: ubl.rucEmisor,
          tipoDoc: '07',
          serie: sPart,
          numero: nPart,
          igvStr: ubl.igvTotalStr,
          totalStr: ubl.importeTotalStr,
          fechaISO: hoyPeru,
          tipoDocCliente: ncRecord.tipoDocCliente,
          docCliente: ncRecord.numeroDocCliente,
        },
      });

      const resp = await fetch('/api/sunat-direct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          environment: sourceItem.environment,
          method: 'sendBill',
          ruc: ubl.rucEmisor,
          usuarioSol: sourceItem.environment === 'BETA' ? 'MODDATOS' : usuarioSolSecundario,
          claveSol: sourceItem.environment === 'BETA' ? 'moddatos' : claveSolSecundaria,
          zipFileName: signedPkg.zipFileName,
          zipBase64: signedPkg.zipBase64,
        }),
      });
      const data = (await resp.json()) as { ok: boolean; cdrZipBase64?: string; faultString?: string; error?: string };

      if (data.ok && data.cdrZipBase64) {
        const cdr = await parseSunatCdrZipBase64(data.cdrZipBase64);
        const resNc: EmisionDirectaItemResult = {
          comprobanteId: ncRecord.id,
          docId: ubl.docId,
          notaRef: `NC->${sourceItem.docId}`,
          environment: sourceItem.environment,
          status: cdr.accepted ? 'ACEPTADA' : 'RECHAZADA',
          responseCode: cdr.responseCode,
          description: `${cdr.description} (Anula ${sourceItem.docId})`,
          notes: cdr.notes,
          digestValue: signedPkg.digestValue,
          qrText: signedPkg.qrText,
          signedXml: signedPkg.signedXml,
          xmlFileName: signedPkg.xmlFileName,
          cdrZipBase64: data.cdrZipBase64,
          importeTotal: sourceItem.importeTotal,
          igvTotal: sourceItem.igvTotal,
          fechaEmision: hoyPeru,
          rucCliente: sourceItem.rucCliente,
          razonSocialCliente: sourceItem.razonSocialCliente,
          recordSnapshot: { ...ncRecord, serieSunat: sPart, numeroSunat: nPart },
          timestamp: new Date().toISOString(),
        };
        setEmisionResults((prev) => [resNc, ...prev]);
        setNcCorrelativo((c) => c + 1);
        onNotify(`Nota de Crédito ${ubl.docId} procesada (${cdr.description}).`, cdr.accepted ? 'success' : 'error');
      } else {
        onNotify(`Rechazo en Nota de Crédito: ${data.faultString || data.error || 'Error SOAP'}`, 'error');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Error generando Nota de Crédito.', 'error');
    } finally {
      setProcessingAnulacion(false);
    }
  };

  const handleEnviarComunicacionBaja = async (sourceItem: EmisionDirectaItemResult) => {
    if (!certMeta) {
      onNotify('Desbloquea primero tu Certificado Digital .p12 en la Pestaña 2.', 'error');
      return;
    }
    setProcessingAnulacion(true);
    try {
      const [serie, numero] = sourceItem.docId.split('-');
      const voided = buildCanonicalVoidedDocumentsXml({
        emisor: emisorEfectivo,
        fechaEmisionComprobantes: sourceItem.fechaEmision,
        fechaGeneracionBaja: hoyPeru,
        correlativoBaja: bajaCorrelativo,
        itemsBaja: [
          {
            tipoDoc: '01',
            serie,
            numero,
            motivo: bajaMotivo,
          },
        ],
      });

      const fileBaseName = `${voided.rucEmisor}-${voided.docId}`;
      const signedPkg = await signUblXmlAndPackZip({
        unsignedBodyC14n: voided.unsignedBodyC14n,
        fileBaseName,
        docId: voided.docId,
        certMeta,
      });

      const resp = await fetch('/api/sunat-direct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          environment: sourceItem.environment,
          method: 'sendSummary',
          ruc: voided.rucEmisor,
          usuarioSol: sourceItem.environment === 'BETA' ? 'MODDATOS' : usuarioSolSecundario,
          claveSol: sourceItem.environment === 'BETA' ? 'moddatos' : claveSolSecundaria,
          zipFileName: signedPkg.zipFileName,
          zipBase64: signedPkg.zipBase64,
        }),
      });

      const data = (await resp.json()) as { ok: boolean; ticket?: string; faultString?: string; error?: string };
      if (data.ok && data.ticket) {
        const nuevoTicket: BajaTicketRecord = {
          id: crypto.randomUUID(),
          docId: voided.docId,
          environment: sourceItem.environment,
          ticket: data.ticket,
          comprobantesAfectados: [sourceItem.docId],
          estado: 'TICKET_RECIBIDO',
          mensaje: `Ticket SUNAT ${data.ticket} recibido. Pulsa "Consultar Ticket" para recoger el CDR.`,
          signedXml: signedPkg.signedXml,
          creadoEn: new Date().toISOString(),
        };
        setBajasList((prev) => [nuevoTicket, ...prev]);
        setBajaCorrelativo((c) => c + 1);
        onNotify(`Comunicación de Baja ${voided.docId} enviada. Ticket: ${data.ticket}`, 'success');
      } else {
        onNotify(`Error en Comunicación de Baja: ${data.faultString || data.error || 'Sin ticket'}`, 'error');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Error enviando Comunicación de Baja.', 'error');
    } finally {
      setProcessingAnulacion(false);
    }
  };

  const handleConsultarTicketBaja = async (baja: BajaTicketRecord) => {
    setProcessingAnulacion(true);
    try {
      const resp = await fetch('/api/sunat-direct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          environment: baja.environment,
          method: 'getStatus',
          ruc: emisorEfectivo.ruc,
          usuarioSol: baja.environment === 'BETA' ? 'MODDATOS' : usuarioSolSecundario,
          claveSol: baja.environment === 'BETA' ? 'moddatos' : claveSolSecundaria,
          ticket: baja.ticket,
        }),
      });
      const data = (await resp.json()) as {
        ok: boolean;
        statusCode?: string;
        cdrZipBase64?: string;
        faultString?: string;
      };
      if (data.cdrZipBase64) {
        const cdr = await parseSunatCdrZipBase64(data.cdrZipBase64);
        setBajasList((prev) =>
          prev.map((x) =>
            x.id === baja.id
              ? {
                  ...x,
                  estado: cdr.accepted ? 'ACEPTADA_CDR' : 'RECHAZADA',
                  mensaje: cdr.description,
                  cdrZipBase64: data.cdrZipBase64,
                }
              : x
          )
        );
        onNotify(`Estado Baja ${baja.docId}: ${cdr.description}`, cdr.accepted ? 'success' : 'error');
      } else {
        onNotify(`SUNAT respondió código ${data.statusCode || '-'} (${data.faultString || 'En proceso'}).`, 'info');
      }
    } catch {
      onNotify('Error consultando el ticket en SUNAT.', 'error');
    } finally {
      setProcessingAnulacion(false);
    }
  };

  // Filtrado y paginación ligera de registros en Paso 1
  const registrosFiltrados = useMemo(() => {
    const q = searchRow.trim().toLowerCase();
    return registros.filter((r) => {
      if (filterTipo === 'PASAJERO' && r.tipo !== 'PASAJERO') return false;
      if (filterTipo === 'GUIA' && r.tipo !== 'GUIA') return false;
      if (filterTipo === 'ALERTAS' && !r.alertaFecha) return false;
      if (!q) return true;
      return (
        r.recibo.toLowerCase().includes(q) ||
        r.nombresPasajeros.toLowerCase().includes(q) ||
        r.descripcionSunat.toLowerCase().includes(q) ||
        r.fechaDisplay.includes(q)
      );
    });
  }, [registros, filterTipo, searchRow]);

  const PAGE_SIZE = 80;
  const totalPages = Math.max(1, Math.ceil(registrosFiltrados.length / PAGE_SIZE));
  const safePage = Math.min(rowPage, totalPages - 1);
  const pageRows = registrosFiltrados.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const copyQuick = (key: string, val: string) => {
    navigator.clipboard.writeText(val);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1400);
  };

  const resultsCurrentEnv = emisionResults.filter((r) => r.environment === environment);

  return (
    <div className="space-y-6">
      {/* Inputs ocultos */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".xlsx,.xls,.csv,.pdf,.xml,.txt,.p12,.pfx"
        onChange={(e) => {
          const list = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = '';
          processUploadedSourceFiles(list);
        }}
        className="hidden"
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        onChange={(e) => {
          const list = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = '';
          processUploadedSourceFiles(list);
        }}
        className="hidden"
        {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
      />
      <input
        ref={p12InputRef}
        type="file"
        accept=".p12,.pfx"
        onChange={handleSelectP12File}
        className="hidden"
      />

      {/* BARRA SUPERIOR DE FLUJO SEE DEL CONTRIBUYENTE (SIN MESAS / 100% FACTURACIÓN) */}
      <div className="fs-card p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`px-2.5 py-0.5 rounded-full text-[11px] font-extrabold uppercase ${
                environment === 'BETA' ? 'fs-pill-sky' : 'fs-pill-rose'
              }`}
            >
              {environment === 'BETA'
                ? '🧪 MODO PRUEBAS BETA SUNAT (Cero Efecto Real)'
                : '🏛️ MODO PRODUCCIÓN REAL SUNAT'}
            </span>
            {certMeta ? (
              <span className="px-2.5 py-0.5 rounded-full fs-pill-sage text-[11px] font-bold flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Certificado Activo: {certMeta.subjectCN.slice(0, 32)}
              </span>
            ) : (
              <span className="px-2.5 py-0.5 rounded-full fs-pill-peach text-[11px] font-bold">
                Certificado .p12 pendiente de desbloquear
              </span>
            )}
          </div>
          <h2 className="text-base sm:text-lg font-extrabold text-[var(--text-primary)] mt-1.5">
            SEE Directo SUNAT: Adaptador de Plantilla, Firma Digital .p12 y Cola Secuencial sendBill
          </h2>
        </div>

        <div className="flex flex-wrap gap-2">
          {[
            {
              id: 'PLANTILLA_ADAPTADOR' as const,
              label: `1. Adaptar Excel/PDF (${registros.length})`,
              icon: <Wand2 className="w-3.5 h-3.5" />,
            },
            {
              id: 'MOTOR_SENDBILL' as const,
              label: `2. Firma .p12 & Envío (${comprobantesCola.length})`,
              icon: <KeyRound className="w-3.5 h-3.5" />,
            },
            {
              id: 'ANULACION_BAJA' as const,
              label: `3. Notas Crédito & Bajas RA`,
              icon: <ShieldAlert className="w-3.5 h-3.5" />,
            },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={`cursor-pointer px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition ${
                activeTab === t.id ? 'fs-pill-accent shadow-xs' : 'fs-btn-soft'
              }`}
            >
              {t.icon}
              <span>{t.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* ======================================================================== */}
      {/* PASO 1: AUDITOR, CORRECTOR Y ADAPTADOR DE EXCEL/PDF A PLANTILLA OFICIAL   */}
      {/* ======================================================================== */}
      {activeTab === 'PLANTILLA_ADAPTADOR' && (
        <div className="space-y-5">
          {/* Dropzone Universal + Parámetros de Plantilla Oficial */}
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={async (e) => {
              e.preventDefault();
              const extracted = await extractFilesFromDataTransfer(e.dataTransfer);
              await processUploadedSourceFiles(extracted.map((x) => x.file));
            }}
            className="fs-card p-5 space-y-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1 max-w-2xl">
                <div className="text-xs font-extrabold uppercase tracking-wider flex items-center gap-1.5" style={{ color: 'var(--accent-text)' }}>
                  <Wand2 className="w-3.5 h-3.5" />
                  Paso 1 · Sube cualquier Excel o PDF (incluso desordenado) y conviértelo en Plantilla Perfecta
                </div>
                <p className="text-xs text-[var(--text-secondary)]">
                  Lee todas las hojas y páginas sin recortes, clasifica <strong>Pasajeros (S/ {formatFixed(cfg.tarifaPasajero)})</strong> vs <strong>Guías/Conductores G/C (S/ {formatFixed(cfg.tarifaGuia)})</strong>, adapta las descripciones exactamente como tu factura modelo <code>N CENA(S) [G/C | CONDUCTOR] NOMBRES(SERVICIO FECHA)</code> y genera el <strong>Excel y PDF corregidos</strong>.
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="cursor-pointer fs-btn-primary px-4 py-2.5 text-xs font-bold flex items-center gap-1.5 shadow-xs"
                >
                  <Upload className="w-4 h-4" />
                  Subir Excel / PDF a Auditar y Adaptar
                </button>
                <button
                  type="button"
                  onClick={() => folderInputRef.current?.click()}
                  className="cursor-pointer fs-btn-soft px-3.5 py-2.5 text-xs font-bold flex items-center gap-1.5"
                >
                  <FolderUp className="w-4 h-4" style={{ color: 'var(--accent-text)' }} />
                  Subir Carpeta
                </button>
                <button
                  type="button"
                  onClick={() => descargarPlantillaModeloVaciaExcel(cfg)}
                  className="cursor-pointer fs-btn-soft px-3 py-2.5 text-xs font-bold flex items-center gap-1.5"
                  title="Descargar plantilla Excel vacía limpia"
                >
                  <FileSpreadsheet className="w-4 h-4" style={{ color: 'var(--sage-text)' }} />
                  Plantilla Vacía
                </button>
                <button
                  type="button"
                  onClick={() => setPasteOpen((o) => !o)}
                  className="cursor-pointer fs-btn-soft px-3 py-2.5 text-xs font-bold flex items-center gap-1.5"
                >
                  <ClipboardPaste className="w-3.5 h-3.5" />
                  Pegar Texto/Celdas
                </button>
                {registros.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setRegistros(createSampleLoteQuenas(cfg));
                      setArchivosLeidos(['Ejemplo_Demostrativo']);
                      onNotify('Lote de prueba cargado (incluye Pasajeros, Guías G/C, Conductor y alerta 1900).', 'info');
                    }}
                    className="cursor-pointer px-3 py-2.5 rounded-xl fs-pill-peach text-xs font-bold flex items-center gap-1.5"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Cargar Ejemplo
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setRegistros([]);
                      setArchivosLeidos([]);
                    }}
                    className="cursor-pointer px-3 py-2.5 rounded-xl fs-pill-rose text-xs font-bold flex items-center gap-1"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Vaciar
                  </button>
                )}
              </div>
            </div>

            {pasteOpen && (
              <div className="fs-inset p-4 space-y-2.5">
                <div className="text-xs font-bold text-[var(--text-primary)]">
                  Pega aquí celdas de Excel o líneas desordenadas de cualquier documento:
                </div>
                <textarea
                  rows={5}
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder={`000605\t03/11/2026\tGuía\t4\tVICTOR RIVERO, HENRRY VALENCIA, ROY JORDAN, FELIPE CARCAMO\n000606\t03/11/2026\tPasajero\t2\tANGELA ZIMMER, DENNIFER HILTER`}
                  className="fs-input w-full p-3 text-xs font-mono-num"
                />
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setPasteOpen(false)} className="fs-btn-soft px-3 py-1.5 text-xs">
                    Cancelar
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const rows = parsearTextoRelacionCenas(pasteText, cfg);
                      if (!rows.length) {
                        onNotify('No se detectaron registros en el texto pegado.', 'error');
                        return;
                      }
                      setRegistros((prev) => [...prev, ...rows].map((r, i) => ({ ...r, indice: i + 1 })));
                      setPasteText('');
                      setPasteOpen(false);
                      onNotify(`${rows.length} registros auditados y añadidos.`, 'success');
                    }}
                    className="fs-btn-sage px-4 py-1.5 text-xs font-bold"
                  >
                    Auditar y Adaptar Texto
                  </button>
                </div>
              </div>
            )}

            {/* Parámetros Exactos de la Factura Modelo */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 pt-3 border-t border-[var(--border-soft)] text-xs">
              <div className="lg:col-span-2">
                <label className="block text-[11px] font-bold text-[var(--text-muted)] mb-1">
                  Emisor (RUC y Nombre Comercial)
                </label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={cfg.rucEmisor}
                    onChange={(e) => updateCfgAndRecalc({ rucEmisor: e.target.value.trim() })}
                    className="fs-input w-32 px-2.5 py-1.5 font-mono-num font-bold"
                  />
                  <input
                    type="text"
                    value={cfg.nombreComercialEmisor}
                    onChange={(e) => updateCfgAndRecalc({ nombreComercialEmisor: e.target.value })}
                    className="fs-input w-full px-2.5 py-1.5 font-bold"
                  />
                </div>
              </div>

              <div className="lg:col-span-2">
                <label className="block text-[11px] font-bold mb-1" style={{ color: 'var(--sky-text)' }}>
                  Cliente Receptor (RUC y Razón Social)
                </label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={cfg.rucCliente}
                    onChange={(e) => updateCfgAndRecalc({ rucCliente: e.target.value.trim() })}
                    className="fs-input w-32 px-2.5 py-1.5 font-mono-num font-bold"
                  />
                  <input
                    type="text"
                    value={cfg.razonSocialCliente}
                    onChange={(e) => updateCfgAndRecalc({ razonSocialCliente: e.target.value })}
                    className="fs-input w-full px-2.5 py-1.5 font-bold"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold mb-1" style={{ color: 'var(--sage-text)' }}>
                  Pasajero c/IGV (S/)
                </label>
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  value={cfg.tarifaPasajero}
                  onChange={(e) => updateCfgAndRecalc({ tarifaPasajero: Math.max(0, parseFloat(e.target.value) || 0) })}
                  className="fs-input w-full px-2.5 py-1.5 font-mono-num font-extrabold text-right"
                />
                <div className="text-[10px] font-mono-num text-[var(--text-muted)] text-right mt-0.5">
                  V.U.: {(cfg.tarifaPasajero / (1 + cfg.tasaIgv / 100)).toFixed(cfg.decimalesValorUnitario)}
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold mb-1" style={{ color: 'var(--peach-text)' }}>
                  Guía / G/C c/IGV (S/)
                </label>
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  value={cfg.tarifaGuia}
                  onChange={(e) => updateCfgAndRecalc({ tarifaGuia: Math.max(0, parseFloat(e.target.value) || 0) })}
                  className="fs-input w-full px-2.5 py-1.5 font-mono-num font-extrabold text-right"
                />
                <div className="text-[10px] font-mono-num text-[var(--text-muted)] text-right mt-0.5">
                  V.U.: {(cfg.tarifaGuia / (1 + cfg.tasaIgv / 100)).toFixed(cfg.decimalesValorUnitario)}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
              <div>
                <label className="block text-[10px] font-bold text-[var(--text-muted)] mb-1">
                  Serie Factura (F001 para API/.p12)
                </label>
                <input
                  type="text"
                  value={cfg.serieFactura}
                  onChange={(e) => updateCfgAndRecalc({ serieFactura: e.target.value.toUpperCase().trim() })}
                  className="fs-input w-full px-2.5 py-1.5 font-mono-num font-bold"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-[var(--text-muted)] mb-1">
                  Correlativo Inicial
                </label>
                <input
                  type="number"
                  min="1"
                  value={cfg.correlativoInicial}
                  onChange={(e) =>
                    updateCfgAndRecalc({ correlativoInicial: Math.max(1, parseInt(e.target.value, 10) || 1) })
                  }
                  className="fs-input w-full px-2.5 py-1.5 font-mono-num font-bold"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-[var(--text-muted)] mb-1">
                  Fecha Emisión Legal SUNAT
                </label>
                <input
                  type="date"
                  value={cfg.fechaEmisionLegalSunat || hoyPeru}
                  onChange={(e) => updateCfgAndRecalc({ fechaEmisionLegalSunat: e.target.value })}
                  className="fs-input w-full px-2.5 py-1.5 font-mono-num font-bold"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-[var(--text-muted)] mb-1">Tasa IGV (%)</label>
                <select
                  value={cfg.tasaIgv}
                  onChange={(e) => updateCfgAndRecalc({ tasaIgv: parseFloat(e.target.value) })}
                  className="fs-input w-full px-2.5 py-1.5 font-bold"
                >
                  <option value={10.5}>10.5% · MYPE Ley 31556</option>
                  <option value={18}>18% · General</option>
                  <option value={0}>0% · Exonerado</option>
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-bold text-[var(--text-muted)] mb-1">Prefijo Guías</label>
                <select
                  value={cfg.estiloPrefijoGuia}
                  onChange={(e) => updateCfgAndRecalc({ estiloPrefijoGuia: e.target.value as 'G/C' | 'CONDUCTOR' })}
                  className="fs-input w-full px-2.5 py-1.5 font-bold"
                >
                  <option value="G/C">G/C (ej. 2 CENAS G/C...)</option>
                  <option value="CONDUCTOR">CONDUCTOR (ej. 1 CENA CONDUCTOR...)</option>
                </select>
              </div>
            </div>
          </div>

          {/* RESULTADO DE AUDITORÍA + CONVERSIÓN A EXCEL Y PDF PERFECTOS */}
          {registros.length > 0 && (
            <>
              <div className="fs-card p-5 space-y-4 border-2" style={{ borderColor: 'var(--sage-border)' }}>
                <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="text-xs font-extrabold uppercase tracking-wider flex items-center gap-1.5" style={{ color: 'var(--sage-text)' }}>
                      <FileCheck2 className="w-4 h-4" />
                      Archivo Auditado, Corregido y Adaptado a Plantilla Oficial SUNAT
                    </div>
                    <div className="text-sm font-extrabold text-[var(--text-primary)]">
                      {auditoria.totalRegistrosExtraidos} recibos · {auditoria.cenasTotales} cenas totales ({auditoria.cenasPasajeros} Pasajeros + {auditoria.cenasGuias} Guías G/C) ={' '}
                      <span className="font-mono-num" style={{ color: 'var(--sage-text)' }}>
                        S/ {formatFixed(auditoria.importeTotal)}
                      </span>{' '}
                      <span className="text-xs font-normal text-[var(--text-muted)]">
                        (Sub Total S/ {formatFixed(auditoria.subtotalSinIgv)} + IGV {cfg.tasaIgv}% S/ {formatFixed(auditoria.igvTotal)})
                      </span>
                    </div>
                  </div>

                  {/* Botones de Conversión a Excel Corregido, PDF Corregido, Vista Previa Factura y Paso 2 */}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        descargarExcelPlantillaAdaptada(registros, cfg);
                        onNotify('Excel Oficial Corregido (.xlsx de 3 hojas) descargado.', 'success');
                      }}
                      className="cursor-pointer px-3.5 py-2.5 rounded-xl fs-pill-sage text-xs font-bold flex items-center gap-1.5"
                    >
                      <FileSpreadsheet className="w-4 h-4" />
                      Descargar Excel Corregido (.xlsx)
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        descargarPdfRelacionCenas(registros, cfg);
                        onNotify('PDF Oficial de Relación Corregida descargado.', 'success');
                      }}
                      className="cursor-pointer px-3.5 py-2.5 rounded-xl fs-btn-soft text-xs font-bold flex items-center gap-1.5"
                    >
                      <FileText className="w-4 h-4" style={{ color: 'var(--accent-text)' }} />
                      Descargar PDF Relación Corregida
                    </button>

                    <button
                      type="button"
                      onClick={handlePreviewSampleInvoicePdf}
                      className="cursor-pointer px-3.5 py-2.5 rounded-xl fs-btn-soft text-xs font-bold flex items-center gap-1.5"
                      title="Ver cómo saldrá impresa la Factura Electrónica con QR e IGV 10.5%"
                    >
                      <Download className="w-4 h-4" />
                      Ver Factura Modelo PDF (QR)
                    </button>

                    <button
                      type="button"
                      onClick={() => setActiveTab('MOTOR_SENDBILL')}
                      className="cursor-pointer fs-btn-primary px-4 py-2.5 text-xs font-bold flex items-center gap-1.5"
                    >
                      <KeyRound className="w-4 h-4" />
                      Ir a Firma .p12 y Pruebas BETA →
                    </button>
                  </div>
                </div>

                {/* Lista de mejoras automáticas realizadas sobre el archivo desordenado */}
                <div className="fs-inset p-3.5 grid grid-cols-1 md:grid-cols-2 gap-1.5 text-[11px] text-[var(--text-secondary)]">
                  {auditoria.mejorasAplicadas.map((m, i) => (
                    <div key={i} className="flex items-start gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: 'var(--sage-text)' }} />
                      <span>{m}</span>
                    </div>
                  ))}
                </div>

                {/* Corrector Masivo en 1 Clic si había fechas con año 1900 en el archivo subido */}
                {auditoria.fechasConAlerta > 0 && (
                  <div className="p-3.5 rounded-xl fs-pill-peach flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div className="flex items-center gap-2 font-bold">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      <span>
                        Se detectaron <strong>{auditoria.fechasConAlerta}</strong> fila(s) con año erróneo en tu archivo original (ej. <code>1900</code>). Puedes corregirlas en la tabla o reparar el año con 1 clic:
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min="2020"
                        max="2030"
                        value={anioCorreccionAlertas}
                        onChange={(e) => setAnioCorreccionAlertas(parseInt(e.target.value, 10) || 2026)}
                        className="fs-input w-20 px-2 py-1 text-xs font-mono-num font-bold text-center bg-[var(--bg-card)]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setRegistros((prev) => corregirAnioEnAlertasLote(prev, anioCorreccionAlertas, cfg));
                          onNotify(`Año corregido a ${anioCorreccionAlertas} en las filas observadas.`, 'success');
                        }}
                        className="cursor-pointer px-3 py-1.5 rounded-lg bg-[var(--bg-card)] text-[var(--text-primary)] font-bold border border-[var(--border-soft)]"
                      >
                        Reparar Año en Alertas
                      </button>
                      <button
                        type="button"
                        onClick={() => setFilterTipo(filterTipo === 'ALERTAS' ? 'TODOS' : 'ALERTAS')}
                        className="cursor-pointer px-3 py-1.5 rounded-lg bg-[var(--bg-card)] text-[var(--text-primary)] font-bold border border-[var(--border-soft)]"
                      >
                        {filterTipo === 'ALERTAS' ? 'Ver Todas' : 'Filtrar Alertas'}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Estrategia de Emisión */}
              <div className="fs-card p-4 space-y-3">
                <div className="text-xs font-extrabold text-[var(--text-primary)]">
                  Modo de Agrupación de Facturas a Generar ({comprobantesCola.length} factura(s) en cola):
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5 text-xs">
                  {(
                    [
                      {
                        id: 'UNA_POR_RECIBO',
                        title: `1 Factura por Recibo (${registros.length})`,
                        desc: `Genera ${registros.length} facturas individuales (${cfg.serieFactura}-${String(cfg.correlativoInicial).padStart(8, '0')}...), exactas al PDF modelo enviado.`,
                      },
                      {
                        id: 'UNA_FACTURA_RESUMEN_2_LINEAS',
                        title: '1 Sola Factura Consolidada (2 líneas)',
                        desc: `Agrupa ${auditoria.cenasPasajeros} Pasajeros + ${auditoria.cenasGuias} Guías en 1 única factura por S/ ${formatFixed(auditoria.importeTotal)}.`,
                      },
                      {
                        id: 'AGRUPAR_POR_MES',
                        title: '1 Factura Consolidada por Mes',
                        desc: 'Agrupa todos los recibos del mismo mes de servicio en 1 factura mensual.',
                      },
                      {
                        id: 'UNA_FACTURA_DETALLADA',
                        title: 'Bloques Multi-Ítem (100 líneas)',
                        desc: 'Agrupa hasta 100 recibos detallados dentro de una misma factura.',
                      },
                    ] as Array<{ id: EstrategiaEmisionLote; title: string; desc: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setEstrategia(opt.id)}
                      className={`cursor-pointer p-3 rounded-xl border text-left transition ${
                        estrategia === opt.id
                          ? 'fs-pill-accent shadow-xs'
                          : 'fs-inset text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <div className="font-extrabold text-xs">{opt.title}</div>
                      <p className="text-[11px] opacity-85 mt-1">{opt.desc}</p>
                    </button>
                  ))}
                </div>
              </div>

              {/* Buscador, Filtros y Tabla Editable */}
              <div className="fs-card p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: 'TODOS', label: `Todos (${registros.length})` },
                        { id: 'PASAJERO', label: `Pasajeros (${auditoria.pasajerosCount})` },
                        { id: 'GUIA', label: `Guías G/C (${auditoria.guiasCount})` },
                        { id: 'ALERTAS', label: `Alertas (${auditoria.fechasConAlerta})` },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => {
                          setFilterTipo(f.id);
                          setRowPage(0);
                        }}
                        className={`cursor-pointer px-3 py-1.5 rounded-xl text-xs font-bold ${
                          filterTipo === f.id ? 'fs-pill-accent' : 'fs-btn-soft'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      placeholder="Buscar recibo, nombre o fecha..."
                      value={searchRow}
                      onChange={(e) => {
                        setSearchRow(e.target.value);
                        setRowPage(0);
                      }}
                      className="fs-input px-3 py-1.5 text-xs w-56"
                    />
                    <button
                      type="button"
                      onClick={handleAddManualRow}
                      className="cursor-pointer fs-btn-soft px-3 py-1.5 text-xs font-bold flex items-center gap-1"
                    >
                      <Plus className="w-3.5 h-3.5" /> Añadir Fila
                    </button>
                  </div>
                </div>

                <div className="overflow-x-auto max-h-[520px] border border-[var(--border-soft)] rounded-xl">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-[var(--bg-inset)] text-[var(--text-muted)] uppercase sticky top-0 z-10">
                      <tr>
                        <th className="p-2.5 w-10">#</th>
                        <th className="p-2.5 w-24">Recibo</th>
                        <th className="p-2.5 w-28">F. Servicio</th>
                        <th className="p-2.5 w-28">Tipo</th>
                        <th className="p-2.5 w-16 text-center">Cant.</th>
                        <th className="p-2.5">Nombres → Descripción Oficial SUNAT</th>
                        <th className="p-2.5 text-right w-24">V.U. s/IGV</th>
                        <th className="p-2.5 text-right w-24">Total</th>
                        <th className="p-2.5 text-center w-12"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-soft)]">
                      {pageRows.map((row) => (
                        <tr
                          key={row.id}
                          className="hover:bg-[var(--bg-hover)]"
                          style={row.alertaFecha ? { backgroundColor: 'var(--peach-soft)' } : undefined}
                        >
                          <td className="p-2 font-mono-num text-[var(--text-muted)]">{row.indice}</td>
                          <td className="p-2">
                            <input
                              type="text"
                              value={row.recibo}
                              onChange={(e) => handleEditRow(row.id, { recibo: e.target.value })}
                              className="fs-input w-20 px-2 py-1 font-mono-num font-bold text-xs"
                            />
                          </td>
                          <td className="p-2">
                            <input
                              type="text"
                              value={row.fechaDisplay}
                              onChange={(e) => handleEditRow(row.id, { fechaDisplay: e.target.value })}
                              className="fs-input w-24 px-2 py-1 font-mono-num text-xs"
                              title={row.alertaFecha || 'Fecha del servicio'}
                            />
                          </td>
                          <td className="p-2">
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
                          <td className="p-2 text-center">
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
                          <td className="p-2 min-w-[290px]">
                            <input
                              type="text"
                              value={row.nombresPasajeros}
                              onChange={(e) => handleEditRow(row.id, { nombresPasajeros: e.target.value })}
                              className="fs-input w-full px-2.5 py-1 text-xs mb-1"
                            />
                            <div className="flex items-center justify-between gap-2 text-[11px] font-mono-num text-[var(--text-secondary)]">
                              <span className="truncate" title={row.descripcionSunat}>
                                {row.descripcionSunat}
                              </span>
                              <button
                                type="button"
                                onClick={() => copyQuick(`desc_${row.id}`, row.descripcionSunat)}
                                className="cursor-pointer px-1.5 py-0.5 rounded fs-btn-soft text-[10px] font-sans shrink-0"
                              >
                                {copiedKey === `desc_${row.id}` ? '✓' : 'Copiar'}
                              </button>
                            </div>
                          </td>
                          <td className="p-2 text-right font-mono-num font-bold" style={{ color: 'var(--accent-text)' }}>
                            {row.valorUnitarioSunat}
                          </td>
                          <td className="p-2 text-right font-mono-num font-extrabold" style={{ color: 'var(--sage-text)' }}>
                            S/ {formatFixed(row.total)}
                          </td>
                          <td className="p-2 text-center">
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

                {totalPages > 1 && (
                  <div className="flex items-center justify-between text-xs pt-1">
                    <span className="text-[var(--text-muted)]">
                      Mostrando {safePage * PAGE_SIZE + 1}–{Math.min((safePage + 1) * PAGE_SIZE, registrosFiltrados.length)} de{' '}
                      <strong>{registrosFiltrados.length}</strong> registros
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={safePage === 0}
                        onClick={() => setRowPage((p) => Math.max(0, p - 1))}
                        className="cursor-pointer px-3 py-1 rounded-lg fs-btn-soft font-bold disabled:opacity-40"
                      >
                        Anterior
                      </button>
                      <span className="font-mono-num font-bold">
                        Pág. {safePage + 1} / {totalPages}
                      </span>
                      <button
                        type="button"
                        disabled={safePage >= totalPages - 1}
                        onClick={() => setRowPage((p) => Math.min(totalPages - 1, p + 1))}
                        className="cursor-pointer px-3 py-1 rounded-lg fs-btn-soft font-bold disabled:opacity-40"
                      >
                        Siguiente
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ======================================================================== */}
      {/* PASO 2: CERTIFICADO DIGITAL .P12, PRUEBAS BETA Y COLA SECUENCIAL SENDBILL */}
      {/* ======================================================================== */}
      {activeTab === 'MOTOR_SENDBILL' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Panel A: Certificado Digital .p12 y Selección BETA vs PRODUCCIÓN */}
            <div className="fs-card p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-extrabold text-[var(--text-primary)] flex items-center gap-2">
                  <KeyRound className="w-4 h-4" style={{ color: 'var(--accent-text)' }} />
                  A. Certificado Digital Tributario (.p12) y Entorno SUNAT
                </h3>
                <button
                  type="button"
                  onClick={handleActivateDemoBetaCert}
                  className="cursor-pointer px-2.5 py-1 rounded-lg fs-pill-sky text-[11px] font-bold"
                >
                  Usar Cert. Demo (Solo BETA)
                </button>
              </div>

              <div className="fs-inset p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs">
                    <span className="font-bold text-[var(--text-primary)]">Archivo .p12 / .pfx: </span>
                    <span className="font-mono-num text-[var(--text-secondary)]">
                      {p12FileName || 'Selecciona tu archivo certificado.p12'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => p12InputRef.current?.click()}
                    className="cursor-pointer px-3 py-1.5 rounded-xl fs-btn-primary text-xs font-bold flex items-center gap-1.5"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Cargar certificado.p12
                  </button>
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="password"
                    placeholder="Contraseña de tu certificado .p12"
                    value={p12Password}
                    onChange={(e) => setP12Password(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleUnlockP12()}
                    className="flex-1 fs-input text-xs"
                  />
                  <button
                    type="button"
                    onClick={handleUnlockP12}
                    className="cursor-pointer px-4 py-2 rounded-xl fs-btn-sage text-xs font-bold flex items-center justify-center gap-1.5 shrink-0"
                  >
                    <Unlock className="w-3.5 h-3.5" />
                    Desbloquear .p12
                  </button>
                </div>

                {certError && (
                  <div className="p-2.5 rounded-lg fs-pill-rose text-xs font-semibold">{certError}</div>
                )}

                {certMeta && (
                  <div className="p-3 rounded-xl fs-pill-sage text-xs space-y-1">
                    <div className="font-extrabold flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4" />
                      Certificado Listo para Firmar UBL 2.1 (RSA-SHA256)
                    </div>
                    <div>
                      <strong>Titular:</strong> {certMeta.subjectCN}
                    </div>
                    <div className="font-mono-num text-[11px]">
                      Emisor CA: {certMeta.issuerCN} · Vigencia: {certMeta.validFrom} al {certMeta.validTo} ({certMeta.daysRemaining} días)
                    </div>
                  </div>
                )}
              </div>

              {/* Selector de Entorno BETA vs PRODUCCIÓN */}
              <div className="space-y-2.5 pt-1">
                <div className="text-xs font-bold text-[var(--text-secondary)]">
                  Selecciona el Servidor SOAP de Destino:
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setEnvironment('BETA')}
                    className={`cursor-pointer p-3 rounded-xl border text-left transition ${
                      environment === 'BETA' ? 'fs-pill-sky shadow-xs' : 'fs-inset text-[var(--text-secondary)]'
                    }`}
                  >
                    <div className="text-xs font-extrabold">🧪 1. SUNAT BETA (Pruebas)</div>
                    <div className="text-[11px] opacity-85 mt-0.5">
                      Usa <code>MODDATOS</code> automático. Valida XML, firma .p12 y devuelve CDR real sin valor fiscal.
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setEnvironment('PRODUCCION')}
                    className={`cursor-pointer p-3 rounded-xl border text-left transition ${
                      environment === 'PRODUCCION' ? 'fs-pill-rose shadow-xs' : 'fs-inset text-[var(--text-secondary)]'
                    }`}
                  >
                    <div className="text-xs font-extrabold">🏛️ 2. SUNAT PRODUCCIÓN (Real)</div>
                    <div className="text-[11px] opacity-85 mt-0.5">
                      Emisión real legal con tu Usuario Secundario SOL y Vuelo Canario previo obligatorio.
                    </div>
                  </button>
                </div>

                <div className="text-[11px] font-mono-num text-[var(--text-muted)] truncate">
                  Endpoint activo: {SUNAT_SOAP_ENDPOINTS[environment]}
                </div>

                {environment === 'PRODUCCION' && (
                  <div className="fs-inset p-3.5 space-y-3 border border-[var(--rose-border)]">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                      <div>
                        <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                          Usuario SOL Secundario (sin RUC)
                        </label>
                        <input
                          type="text"
                          placeholder="Ej. APISUNAT"
                          value={usuarioSolSecundario}
                          onChange={(e) => setUsuarioSolSecundario(e.target.value.trim().toUpperCase())}
                          className="w-full fs-input text-xs font-mono-num font-bold"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                          Clave SOL Secundaria
                        </label>
                        <input
                          type="password"
                          placeholder="Clave de tu usuario secundario"
                          value={claveSolSecundaria}
                          onChange={(e) => setClaveSolSecundaria(e.target.value)}
                          className="w-full fs-input text-xs"
                        />
                      </div>
                    </div>

                    <label className="flex items-start gap-2 text-xs font-bold cursor-pointer select-none" style={{ color: 'var(--rose-text)' }}>
                      <input
                        type="checkbox"
                        checked={prodUnlockedConfirm}
                        onChange={(e) => setProdUnlockedConfirm(e.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        Confirmo que ya verifiqué mis pruebas en BETA y deseo transmitir comprobantes REALES a SUNAT Producción.
                      </span>
                    </label>
                  </div>
                )}
              </div>
            </div>

            {/* Panel B: Las 4 Reglas Obligatorias + Controles de Vuelo Canario y Cola Secuencial */}
            <div className="fs-card p-5 space-y-4">
              <h3 className="text-sm font-extrabold text-[var(--text-primary)] flex items-center gap-2">
                <ShieldCheck className="w-4 h-4" style={{ color: 'var(--sage-text)' }} />
                B. Checklist de las 4 Reglas Obligatorias y Disparo Secuencial
              </h3>

              <div className="space-y-2 text-xs">
                {/* Regla 1: Cola Secuencial */}
                <div className="fs-inset p-3 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-bold text-[var(--text-primary)]">
                      1. Cola Secuencial 1 por 1 (Cero peticiones paralelas)
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Protege el orden de correlativos ({cfg.serieFactura}-{String(cfg.correlativoInicial).padStart(8, '0')}...) y evita bloqueos SOAP.
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[11px] text-[var(--text-muted)]">Pausa:</span>
                    <select
                      value={pausaMsCola}
                      onChange={(e) => setPausaMsCola(parseInt(e.target.value, 10))}
                      className="fs-input py-1! px-2! text-xs font-mono-num font-bold"
                    >
                      <option value={350}>350 ms</option>
                      <option value={450}>450 ms</option>
                      <option value={650}>650 ms</option>
                      <option value={1000}>1000 ms</option>
                    </select>
                  </div>
                </div>

                {/* Regla 2: Serie F001 + Vuelo Canario */}
                <div className={`p-3 rounded-xl flex items-center justify-between gap-2 ${serieValidaSendBill ? 'fs-inset' : 'fs-pill-rose'}`}>
                  <div>
                    <div className="font-bold">
                      2. Vuelo Canario de 1 Sola Factura Primero ({cfg.serieFactura}-{String(cfg.correlativoInicial).padStart(8, '0')})
                    </div>
                    <div className="text-[11px] opacity-85">
                      {!serieValidaSendBill
                        ? `¡Atención! Cambia la serie "${cfg.serieFactura}" a "F001" en Paso 1 (SUNAT sendBill exige serie F para Facturas).`
                        : environment === 'PRODUCCION' && !canaryVerifiedProd
                          ? 'Obligatorio ejecutar primero el Vuelo Canario antes de habilitar el lote completo en Producción.'
                          : 'Verifica ResponseCode = 0, IGV 10.5% y QR antes de lanzar todo el bloque.'}
                    </div>
                  </div>
                  {canaryVerifiedProd && (
                    <span className="px-2 py-0.5 rounded-full fs-pill-sage text-[10px] font-bold shrink-0">
                      Canario OK
                    </span>
                  )}
                </div>

                {/* Regla 3: Ventana Legal de Fecha de Emisión */}
                <div
                  className={`p-3 rounded-xl flex flex-wrap items-center justify-between gap-2 ${
                    validacionFechaLegal.valida ? 'fs-pill-sage' : 'fs-pill-peach'
                  }`}
                >
                  <div className="space-y-0.5">
                    <div className="font-bold">
                      3. Ventana Legal de Fecha de Emisión: <span className="font-mono-num">{cfg.fechaEmisionLegalSunat}</span>
                    </div>
                    <div className="text-[11px]">{validacionFechaLegal.mensaje}</div>
                  </div>
                  {!validacionFechaLegal.valida && (
                    <button
                      type="button"
                      onClick={() => updateCfgAndRecalc({ fechaEmisionLegalSunat: validacionFechaLegal.fechaSugeridaCierre })}
                      className="cursor-pointer px-2.5 py-1 rounded-lg bg-[var(--bg-card)] text-[var(--text-primary)] text-[11px] font-bold border border-[var(--border-soft)]"
                    >
                      Usar {validacionFechaLegal.fechaSugeridaCierre}
                    </button>
                  )}
                </div>

                {/* Regla 4: Anulación lista */}
                <div className="fs-inset p-3 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-bold text-[var(--text-primary)]">
                      4. Anulación Lista (Nota de Crédito 07 y Comunicación de Baja RA)
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Integrada en la Pestaña 3 y en cada fila emitida para revertir cualquier error de inmediato.
                    </div>
                  </div>
                  <CheckCircle2 className="w-4 h-4 shrink-0" style={{ color: 'var(--sage-text)' }} />
                </div>
              </div>

              {/* Botones de Acción: Vuelo Canario y Lote Secuencial */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <button
                  type="button"
                  disabled={queueRunning || !comprobantesCola.length}
                  onClick={() => ejecutarColaSecuencialSendBill(true)}
                  className="cursor-pointer py-3 px-4 rounded-xl fs-btn-primary text-xs font-extrabold flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  <Play className="w-4 h-4 shrink-0" />
                  1. Vuelo Canario (Emitir SOLO 1ra Factura en {environment})
                </button>

                {queueRunning ? (
                  <button
                    type="button"
                    onClick={() => {
                      stopQueueRef.current = true;
                    }}
                    className="cursor-pointer py-3 px-4 rounded-xl fs-pill-rose text-xs font-extrabold flex items-center justify-center gap-2"
                  >
                    <Pause className="w-4 h-4 shrink-0" />
                    Detener Cola ({queueProgress.done}/{queueProgress.total})
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={
                      !comprobantesCola.length ||
                      (environment === 'PRODUCCION' && !canaryVerifiedProd && comprobantesCola.length > 1)
                    }
                    onClick={() => ejecutarColaSecuencialSendBill(false)}
                    className="cursor-pointer py-3 px-4 rounded-xl fs-btn-sage text-xs font-extrabold flex items-center justify-center gap-2 disabled:opacity-45"
                  >
                    {environment === 'PRODUCCION' && !canaryVerifiedProd && comprobantesCola.length > 1 ? (
                      <Lock className="w-4 h-4 shrink-0" />
                    ) : (
                      <Send className="w-4 h-4 shrink-0" />
                    )}
                    2. Emitir Lote Secuencial ({comprobantesCola.length} Fact. en {environment})
                  </button>
                )}
              </div>

              {queueRunning && (
                <div className="fs-inset p-3.5 space-y-2">
                  <div className="flex justify-between text-xs font-bold">
                    <span>Firmando y enviando {queueProgress.currentDoc}...</span>
                    <span className="font-mono-num">
                      {queueProgress.done} / {queueProgress.total}
                    </span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-[var(--bg-card)] overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all"
                      style={{
                        width: `${queueProgress.total > 0 ? (queueProgress.done / queueProgress.total) * 100 : 10}%`,
                        backgroundColor: 'var(--sage-bg)',
                      }}
                    />
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-[var(--text-muted)]">
                <a
                  href="https://e-consulta.sunat.gob.pe/ol-ti-itconsvalicpe/ConsValiCpe.htm"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-bold hover:underline"
                  style={{ color: 'var(--accent-text)' }}
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Abrir Consulta Oficial de Validez CPE SUNAT
                </a>

                <button
                  type="button"
                  onClick={() => downloadSunatSolExtensionZip(comprobantesCola)}
                  className="cursor-pointer hover:underline font-semibold"
                >
                  Alternativa sin API: Descargar Extensión Portal SOL (.zip)
                </button>
              </div>
            </div>
          </div>

          {/* BANDEJA DE RESULTADOS XML + CDR + PDF CON QR */}
          <div className="fs-card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-extrabold text-[var(--text-primary)]">
                  Comprobantes Procesados en {environment} ({resultsCurrentEnv.length})
                </h3>
                <p className="text-xs text-[var(--text-muted)]">
                  Cada comprobante conserva su <strong>XML UBL 2.1 firmado</strong>, su <strong>CDR oficial de respuesta SUNAT (ResponseCode)</strong> y su <strong>PDF con QR</strong>.
                </p>
              </div>

              {resultsCurrentEnv.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handleDownloadFullResultsBundleZip}
                    className="cursor-pointer px-3.5 py-2 rounded-xl fs-pill-sage text-xs font-bold flex items-center gap-1.5"
                  >
                    <Archive className="w-4 h-4" />
                    Descargar Todo (XML + CDR + PDF QR en .ZIP)
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setEmisionResults((prev) => prev.filter((x) => x.environment !== environment))
                    }
                    className="cursor-pointer px-3 py-2 rounded-xl fs-btn-soft text-xs font-bold"
                  >
                    Limpiar Historial {environment}
                  </button>
                </div>
              )}
            </div>

            {resultsCurrentEnv.length === 0 ? (
              <div className="fs-inset p-6 text-center text-xs text-[var(--text-muted)]">
                Aún no se han enviado comprobantes en modo <strong>{environment}</strong>. Pulsa <strong>"1. Vuelo Canario"</strong> arriba para probar tu primera factura firmada y verificar <code>ResponseCode = 0</code>.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-[460px]">
                <table className="w-full text-xs text-left">
                  <thead className="bg-[var(--bg-inset)] text-[var(--text-muted)] uppercase sticky top-0">
                    <tr>
                      <th className="p-2.5">Comprobante</th>
                      <th className="p-2.5">Entorno</th>
                      <th className="p-2.5">Estado CDR SUNAT</th>
                      <th className="p-2.5 text-right">IGV</th>
                      <th className="p-2.5 text-right">Total</th>
                      <th className="p-2.5 text-center">Descargas Oficiales</th>
                      <th className="p-2.5 text-right">Anular</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-soft)]">
                    {resultsCurrentEnv.map((r) => (
                      <tr key={`${r.environment}_${r.docId}_${r.timestamp}`} className="hover:bg-[var(--bg-hover)]/60">
                        <td className="p-2.5 font-mono-num">
                          <div className="font-extrabold text-[var(--text-primary)]">{r.docId}</div>
                          <div className="text-[10px] text-[var(--text-muted)]">{r.notaRef} · {r.fechaEmision}</div>
                        </td>
                        <td className="p-2.5">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${r.environment === 'BETA' ? 'fs-pill-sky' : 'fs-pill-rose'}`}>
                            {r.environment}
                          </span>
                        </td>
                        <td className="p-2.5 max-w-xs">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`px-2 py-0.5 rounded font-mono-num text-[10px] font-bold ${
                                r.status === 'ACEPTADA' ? 'fs-pill-sage' : 'fs-pill-rose'
                              }`}
                            >
                              Cod: {r.responseCode}
                            </span>
                            <span className="font-semibold truncate" title={r.description}>
                              {r.description}
                            </span>
                          </div>
                        </td>
                        <td className="p-2.5 text-right font-mono-num">S/ {formatFixed(r.igvTotal)}</td>
                        <td className="p-2.5 text-right font-mono-num font-extrabold">S/ {formatFixed(r.importeTotal)}</td>
                        <td className="p-2.5">
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                triggerDownload(
                                  new Blob([r.signedXml], { type: 'application/xml' }),
                                  r.xmlFileName
                                )
                              }
                              className="cursor-pointer px-2 py-1 rounded fs-btn-soft text-[10px] font-bold inline-flex items-center gap-1"
                              title="Descargar XML UBL 2.1 Firmado"
                            >
                              <FileCode2 className="w-3 h-3" /> XML
                            </button>

                            {r.cdrZipBase64 && (
                              <button
                                type="button"
                                onClick={() => {
                                  const bin = atob(r.cdrZipBase64!);
                                  const arr = new Uint8Array(bin.length);
                                  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                                  triggerDownload(
                                    new Blob([arr], { type: 'application/zip' }),
                                    `R-${r.xmlFileName.replace(/\.xml$/i, '.zip')}`
                                  );
                                }}
                                className="cursor-pointer px-2 py-1 rounded fs-pill-sage text-[10px] font-bold"
                                title="Descargar Constancia de Recepción CDR oficial SUNAT"
                              >
                                CDR
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={async () => {
                                const blob = await generateOfficialElectronicInvoicePdfBlob({
                                  rec: r.recordSnapshot,
                                  emisor: emisorEfectivo,
                                  docId: r.docId,
                                  digestValue: r.digestValue,
                                  qrText: r.qrText,
                                  environment: r.environment,
                                  cdrDescription: r.description,
                                });
                                triggerDownload(blob, `PDF-${r.docId}.pdf`);
                              }}
                              className="cursor-pointer px-2 py-1 rounded fs-pill-sky text-[10px] font-bold"
                              title="Descargar PDF de Factura Electrónica con Código QR"
                            >
                              PDF QR
                            </button>
                          </div>
                        </td>
                        <td className="p-2.5 text-right">
                          {!r.docId.startsWith('FC') && r.status === 'ACEPTADA' && (
                            <button
                              type="button"
                              onClick={() => {
                                setNcTargetDocId(r.docId);
                                setActiveTab('ANULACION_BAJA');
                              }}
                              className="cursor-pointer px-2.5 py-1 rounded fs-pill-peach text-[10px] font-bold"
                            >
                              NC / Baja
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ======================================================================== */}
      {/* PASO 3: ANULACIÓN RÁPIDA — NOTA DE CRÉDITO (07) Y COMUNICACIÓN DE BAJA RA */}
      {/* ======================================================================== */}
      {activeTab === 'ANULACION_BAJA' && (
        <div className="space-y-5">
          <div className="fs-card p-5 space-y-4">
            <div>
              <h3 className="text-sm font-extrabold text-[var(--text-primary)] flex items-center gap-2">
                <FileWarning className="w-4 h-4" style={{ color: 'var(--peach-text)' }} />
                Módulo de Reversión Inmediata: Nota de Crédito Electrónica (07) y Comunicación de Baja (RA)
              </h3>
              <p className="text-xs text-[var(--text-muted)] mt-0.5">
                Una factura aceptada por SUNAT nunca se borra ni sobreescribe: anúlala en 1 clic emitiendo una <strong>Nota de Crédito (Serie FC01)</strong> vía <code>sendBill</code> o una <strong>Comunicación de Baja (RA)</strong> vía <code>sendSummary</code>.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
              <div>
                <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                  Serie Nota Crédito
                </label>
                <input
                  type="text"
                  value={ncSerie}
                  onChange={(e) => setNcSerie(e.target.value.toUpperCase().trim())}
                  className="w-full fs-input font-mono-num font-bold"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                  Siguiente Correlativo NC
                </label>
                <input
                  type="number"
                  min="1"
                  value={ncCorrelativo}
                  onChange={(e) => setNcCorrelativo(Math.max(1, parseInt(e.target.value, 10) || 1))}
                  className="w-full fs-input font-mono-num font-bold"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                  Tipo de Nota de Crédito (Cat. 09)
                </label>
                <select
                  value={ncMotivoCod}
                  onChange={(e) => setNcMotivoCod(e.target.value as typeof ncMotivoCod)}
                  className="w-full fs-input"
                >
                  <option value="01">01 - Anulación de la operación</option>
                  <option value="02">02 - Anulación por error en el RUC</option>
                  <option value="03">03 - Corrección por error en la descripción</option>
                  <option value="06">06 - Devolución total</option>
                  <option value="07">07 - Devolución por ítem</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                  Sustento / Motivo Oficial
                </label>
                <input
                  type="text"
                  value={ncSustento}
                  onChange={(e) => setNcSustento(e.target.value)}
                  className="w-full fs-input"
                />
              </div>
            </div>

            {/* Listado de facturas aceptadas listas para anular en 1 clic */}
            <div className="overflow-x-auto border border-[var(--border-soft)] rounded-xl">
              <table className="w-full text-xs text-left">
                <thead className="bg-[var(--bg-inset)] text-[var(--text-muted)] uppercase">
                  <tr>
                    <th className="p-2.5">Factura Emitida</th>
                    <th className="p-2.5">Entorno</th>
                    <th className="p-2.5">Cliente</th>
                    <th className="p-2.5 text-right">Importe</th>
                    <th className="p-2.5 text-right">Acciones de Anulación SUNAT</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-soft)]">
                  {emisionResults
                    .filter((r) => r.status === 'ACEPTADA' && !r.docId.startsWith('FC'))
                    .map((item) => {
                      const highlighted = ncTargetDocId === item.docId;
                      return (
                        <tr
                          key={`an_${item.environment}_${item.docId}`}
                          style={highlighted ? { backgroundColor: 'var(--peach-soft)' } : undefined}
                        >
                          <td className="p-2.5 font-mono-num font-bold">{item.docId}</td>
                          <td className="p-2.5">
                            <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${item.environment === 'BETA' ? 'fs-pill-sky' : 'fs-pill-rose'}`}>
                              {item.environment}
                            </span>
                          </td>
                          <td className="p-2.5">{item.razonSocialCliente} ({item.rucCliente})</td>
                          <td className="p-2.5 text-right font-mono-num font-bold">S/ {formatFixed(item.importeTotal)}</td>
                          <td className="p-2.5 text-right">
                            <div className="inline-flex flex-wrap justify-end gap-2">
                              <button
                                type="button"
                                disabled={processingAnulacion}
                                onClick={() => handleEmitirNotaCreditoDirecta(item)}
                                className="cursor-pointer px-3 py-1.5 rounded-lg fs-btn-primary text-[11px] font-bold disabled:opacity-50"
                              >
                                Emitir Nota Crédito ({ncSerie}-{ncCorrelativo})
                              </button>
                              <button
                                type="button"
                                disabled={processingAnulacion}
                                onClick={() => handleEnviarComunicacionBaja(item)}
                                className="cursor-pointer px-3 py-1.5 rounded-lg fs-pill-rose text-[11px] font-bold disabled:opacity-50"
                              >
                                Comunicación de Baja (RA)
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  {emisionResults.filter((r) => r.status === 'ACEPTADA' && !r.docId.startsWith('FC')).length === 0 && (
                    <tr>
                      <td colSpan={5} className="p-5 text-center text-[var(--text-muted)]">
                        Cuando emitas facturas (en BETA o Producción), aparecerán aquí listas para generar Nota de Crédito (07) o Comunicación de Baja (RA) en 1 clic.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Tickets de Comunicación de Baja RA */}
          {bajasList.length > 0 && (
            <div className="fs-card p-5 space-y-3">
              <h4 className="text-xs font-extrabold uppercase tracking-wider text-[var(--text-muted)]">
                Comunicaciones de Baja Enviadas (RA · Consulta de Ticket)
              </h4>
              <div className="space-y-2">
                {bajasList.map((b) => (
                  <div key={b.id} className="fs-inset p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div>
                      <div className="font-bold text-[var(--text-primary)] font-mono-num">
                        {b.docId} · Ticket: {b.ticket} ({b.environment})
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        Comprobante(s): {b.comprobantesAfectados.join(', ')} — {b.mensaje}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={processingAnulacion}
                        onClick={() => handleConsultarTicketBaja(b)}
                        className="cursor-pointer px-3 py-1.5 rounded-lg fs-pill-sky text-[11px] font-bold flex items-center gap-1"
                      >
                        <RefreshCw className="w-3 h-3" />
                        Consultar Ticket SUNAT
                      </button>
                      {b.cdrZipBase64 && (
                        <button
                          type="button"
                          onClick={() => {
                            const bin = atob(b.cdrZipBase64!);
                            const arr = new Uint8Array(bin.length);
                            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                            triggerDownload(new Blob([arr], { type: 'application/zip' }), `R-${b.docId}.zip`);
                          }}
                          className="cursor-pointer px-2.5 py-1.5 rounded-lg fs-pill-sage text-[11px] font-bold"
                        >
                          Descargar CDR Baja
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
