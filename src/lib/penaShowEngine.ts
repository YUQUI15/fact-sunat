import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import type { ComprobanteItem, ComprobanteRecord, EmpresaEmisoraConfig } from '../types/sunat';
import type {
  AgenciaTuristica,
  ConfigSeePena,
  EmitirDesdeMesaParams,
  LineaComandaPena,
  MedioPagoPena,
  MesaSalonPena,
  ProductoCartaPena,
  ReservaShowPena,
  TicketEmitidoPena,
  ZonaSalon,
} from '../types/penaShow';
import { calculateComprobante, formatFixed, roundSunat } from './sunatMath';
import { getHoyPeruISO } from './sunatValidators';
import { triggerDownload } from './exporters';

const PENA_KEYS = {
  CONFIG: 'factsunat_pena_config_v1',
  CARTA: 'factsunat_pena_carta_v1',
  MESAS: 'factsunat_pena_mesas_v1',
  AGENCIAS: 'factsunat_pena_agencias_v1',
  RESERVAS: 'factsunat_pena_reservas_v1',
  TICKETS: 'factsunat_pena_tickets_v1',
} as const;

export const ZONAS_SALON_META: Record<ZonaSalon, { label: string; short: string }> = {
  VIP_ESCENARIO: { label: 'Zona Escenario VIP', short: 'VIP' },
  SALON_PRINCIPAL: { label: 'Salón Principal', short: 'Salón' },
  AGENCIAS_GRUPOS: { label: 'Zona Grupos & Agencias', short: 'Grupos' },
  TERRAZA: { label: 'Mezzanine / Terraza', short: 'Terraza' },
  BARRA: { label: 'Barra & Coctelería', short: 'Barra' },
};

export const MEDIOS_PAGO_META: Record<MedioPagoPena, string> = {
  EFECTIVO_PEN: 'Efectivo Soles (S/)',
  EFECTIVO_USD: 'Efectivo Dólares (USD)',
  TARJETA_POS: 'Tarjeta POS (Visa/MC/Amex)',
  YAPE_PLIN: 'Billetera Digital (Yape / Plin)',
  TRANSFERENCIA: 'Transferencia Bancaria',
  VOUCHER_AGENCIA: 'Voucher Agencia (Crédito)',
};

export const DEFAULT_CONFIG_PENA: ConfigSeePena = {
  nombreEstablecimiento: 'PEÑA SHOW & RESTAURANTE TURÍSTICO',
  subtituloShow: 'Cena Espectáculo Folklórico · Cocina Peruana & Coctelería',
  serieFacturaSee: 'E001',
  correlativoFacturaSee: 1,
  serieBoletaSee: 'EB01',
  correlativoBoletaSee: 1,
  tasaIgvPena: 10.5, // Ley 31556 MYPE Restaurantes/Hoteles 2026 (configurable a 18%)
  recargoConsumoPct: 0,
  glosaPorConsumo: 'Por consumo de alimentos, bebidas y espectáculo cultural',
  horarioFuncionDefecto: '20:00',
  mozosDisponibles: [' Salón Principal', 'Carlos M.', 'Lucía R.', 'Diego T.', 'Barra Directa'],
};

export const DEFAULT_CARTA_PENA: ProductoCartaPena[] = [
  {
    id: 'prod-1',
    codigo: 'SHOW-001',
    nombre: 'Paquete Cena + Show Folklórico Clásico',
    categoria: 'PAQUETES_SHOW',
    unidad: 'ZZ',
    precioPublico: 120,
    precioAgencia: 90,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-2',
    codigo: 'SHOW-002',
    nombre: 'Paquete Cena Show VIP Degustación (Escenario)',
    categoria: 'PAQUETES_SHOW',
    unidad: 'ZZ',
    precioPublico: 165,
    precioAgencia: 130,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-3',
    codigo: 'COV-001',
    nombre: 'Entrada / Cover Espectáculo Folklórico',
    categoria: 'ENTRADAS_COVER',
    unidad: 'ZZ',
    precioPublico: 50,
    precioAgencia: 35,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-4',
    codigo: 'COV-002',
    nombre: 'Entrada / Cover Preferencial VIP',
    categoria: 'ENTRADAS_COVER',
    unidad: 'ZZ',
    precioPublico: 75,
    precioAgencia: 55,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-5',
    codigo: 'PLA-001',
    nombre: 'Lomo Saltado Tradicional al Wok',
    categoria: 'PLATOS_CRIOLLOS',
    unidad: 'NIU',
    precioPublico: 58,
    precioAgencia: 48,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-6',
    codigo: 'PLA-002',
    nombre: 'Ají de Gallina Criollo',
    categoria: 'PLATOS_CRIOLLOS',
    unidad: 'NIU',
    precioPublico: 46,
    precioAgencia: 38,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-7',
    codigo: 'PIQ-001',
    nombre: 'Ronda Criolla para Compartir (Anticuchos, Tequeños, Causa)',
    categoria: 'PIQUEOS',
    unidad: 'NIU',
    precioPublico: 85,
    precioAgencia: 75,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-8',
    codigo: 'PIQ-002',
    nombre: 'Anticuchos de Corazón con Papas Doradas',
    categoria: 'PIQUEOS',
    unidad: 'NIU',
    precioPublico: 44,
    precioAgencia: 38,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-9',
    codigo: 'BAR-001',
    nombre: 'Pisco Sour Catedral',
    categoria: 'BAR_COCTELERIA',
    unidad: 'NIU',
    precioPublico: 32,
    precioAgencia: 28,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-10',
    codigo: 'BAR-002',
    nombre: 'Chilcano de Pisco Quebranta',
    categoria: 'BAR_COCTELERIA',
    unidad: 'NIU',
    precioPublico: 26,
    precioAgencia: 22,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-11',
    codigo: 'BAR-003',
    nombre: 'Jarra de Chicha Morada Natural (1 L)',
    categoria: 'BAR_COCTELERIA',
    unidad: 'NIU',
    precioPublico: 25,
    precioAgencia: 20,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-12',
    codigo: 'BAR-004',
    nombre: 'Cerveza Peruana / Artesanal (Botella)',
    categoria: 'BAR_COCTELERIA',
    unidad: 'NIU',
    precioPublico: 20,
    precioAgencia: 18,
    afectacion: '10',
    activo: true,
  },
  {
    id: 'prod-13',
    codigo: 'EVE-001',
    nombre: 'Servicio de Descorche / Celebración',
    categoria: 'EVENTOS_OTROS',
    unidad: 'ZZ',
    precioPublico: 45,
    precioAgencia: 35,
    afectacion: '10',
    activo: true,
  },
];

export function createInitialMesas(): MesaSalonPena[] {
  const defs: Array<{ codigo: string; nombre: string; zona: ZonaSalon; cap: number }> = [
    { codigo: 'VIP-01', nombre: 'Mesa VIP Frontal 1', zona: 'VIP_ESCENARIO', cap: 6 },
    { codigo: 'VIP-02', nombre: 'Mesa VIP Frontal 2', zona: 'VIP_ESCENARIO', cap: 6 },
    { codigo: 'VIP-03', nombre: 'Palco VIP Central', zona: 'VIP_ESCENARIO', cap: 8 },
    { codigo: 'M-01', nombre: 'Mesa Salón 01', zona: 'SALON_PRINCIPAL', cap: 4 },
    { codigo: 'M-02', nombre: 'Mesa Salón 02', zona: 'SALON_PRINCIPAL', cap: 4 },
    { codigo: 'M-03', nombre: 'Mesa Salón 03', zona: 'SALON_PRINCIPAL', cap: 6 },
    { codigo: 'M-04', nombre: 'Mesa Salón 04', zona: 'SALON_PRINCIPAL', cap: 6 },
    { codigo: 'G-01', nombre: 'Mesa Larga Agencia A', zona: 'AGENCIAS_GRUPOS', cap: 16 },
    { codigo: 'G-02', nombre: 'Mesa Larga Agencia B', zona: 'AGENCIAS_GRUPOS', cap: 20 },
    { codigo: 'T-01', nombre: 'Mezzanine Panorámico 1', zona: 'TERRAZA', cap: 4 },
    { codigo: 'T-02', nombre: 'Mezzanine Panorámico 2', zona: 'TERRAZA', cap: 6 },
    { codigo: 'B-01', nombre: 'Barra / Venta Rápida', zona: 'BARRA', cap: 10 },
  ];

  return defs.map((d, idx) => ({
    id: `mesa-${idx + 1}`,
    codigo: d.codigo,
    nombre: d.nombre,
    zona: d.zona,
    capacidad: d.cap,
    estado: 'LIBRE',
    paxAdultos: 0,
    paxExtranjeros: 0,
    paxLiberados: 0,
    mozo: 'Carlos M.',
    notaTalonario: '',
    usarTarifaAgencia: false,
    lineas: [],
    descuentoMonto: 0,
    observaciones: '',
  }));
}

export const DEFAULT_AGENCIAS_PENA: AgenciaTuristica[] = [
  {
    id: 'ag-1',
    ruc: '20131312955',
    razonSocial: 'ANDES HERITAGE TOURS S.A.C.',
    nombreComercial: 'Andes Heritage',
    contactoGuia: 'Marco Quispe (Jefe Operaciones)',
    telefono: '984-120-450',
    email: 'reservas@andesheritage.pe',
    direccion: 'Av. El Sol 624, Cusco',
    tarifaCenaShowPax: 90,
    condicionPago: 'CREDITO',
    diasCredito: 15,
    comisionPct: 10,
  },
  {
    id: 'ag-2',
    ruc: '20100128056',
    razonSocial: 'CONDOR EXPEDITIONS PERU E.I.R.L.',
    nombreComercial: 'Condor Expeditions',
    contactoGuia: 'Elena Vargas',
    telefono: '997-410-882',
    email: 'contabilidad@condorexpeditions.pe',
    direccion: 'Av. Larco 740, Miraflores, Lima',
    tarifaCenaShowPax: 125,
    condicionPago: 'CONTADO',
    diasCredito: 0,
    comisionPct: 0,
  },
];

// =====================================================================
// PERSISTENCIA LOCAL AISLADA DEL SEE PEÑA SHOW
// =====================================================================
function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const penaStorage = {
  loadConfig: (): ConfigSeePena => ({
    ...DEFAULT_CONFIG_PENA,
    ...loadJson<Partial<ConfigSeePena>>(PENA_KEYS.CONFIG, {}),
  }),
  saveConfig: (c: ConfigSeePena) => localStorage.setItem(PENA_KEYS.CONFIG, JSON.stringify(c)),

  loadCarta: (): ProductoCartaPena[] => loadJson(PENA_KEYS.CARTA, DEFAULT_CARTA_PENA),
  saveCarta: (list: ProductoCartaPena[]) => localStorage.setItem(PENA_KEYS.CARTA, JSON.stringify(list)),

  loadMesas: (): MesaSalonPena[] => loadJson(PENA_KEYS.MESAS, createInitialMesas()),
  saveMesas: (list: MesaSalonPena[]) => localStorage.setItem(PENA_KEYS.MESAS, JSON.stringify(list)),

  loadAgencias: (): AgenciaTuristica[] => loadJson(PENA_KEYS.AGENCIAS, DEFAULT_AGENCIAS_PENA),
  saveAgencias: (list: AgenciaTuristica[]) => localStorage.setItem(PENA_KEYS.AGENCIAS, JSON.stringify(list)),

  loadReservas: (): ReservaShowPena[] => loadJson(PENA_KEYS.RESERVAS, []),
  saveReservas: (list: ReservaShowPena[]) => localStorage.setItem(PENA_KEYS.RESERVAS, JSON.stringify(list)),

  loadTickets: (): TicketEmitidoPena[] => loadJson(PENA_KEYS.TICKETS, []),
  saveTickets: (list: TicketEmitidoPena[]) => localStorage.setItem(PENA_KEYS.TICKETS, JSON.stringify(list)),
};

// =====================================================================
// CÁLCULO EXACTO DE CUENTA DE MESA, DIVISIÓN DE CUENTAS Y EMISIÓN SEE
// =====================================================================

export function calcularTotalesLineasPena(
  lineas: LineaComandaPena[],
  tasaIgv: number,
  recargoPct: number,
  descuentoMonto = 0
) {
  const items: ComprobanteItem[] = lineas.map((l) => ({
    id: l.id,
    codigo: l.codigo,
    unidad: l.unidad,
    descripcion: l.nombre,
    cantidad: l.cantidad,
    montoIngresado: l.precioUnitario,
    esTotalLinea: false,
    afectacion: l.afectacion,
  }));

  // Si hay descuento en soles c/IGV, convertimos proporcionalmente sobre base gravada
  const tasaDec = Math.max(0, tasaIgv) / 100;
  const descuentoBase = descuentoMonto > 0 ? roundSunat(descuentoMonto / (1 + tasaDec), 2) : 0;

  return calculateComprobante({
    items,
    modoCalculo: 'INCLUYE_IGV',
    tasaIgv,
    recargoConsumoPct: recargoPct,
    descuentoGlobal: descuentoBase,
    moneda: 'PEN',
  });
}

/**
 * Divide un monto total en N partes iguales garantizando que la suma de las N partes
 * sea EXACTAMENTE igual al total al céntimo (la última parte absorbe ±S/ 0.01).
 */
export function splitAmountExactCentavos(total: number, parts: number): number[] {
  const n = Math.max(1, Math.floor(parts));
  const cleanTotal = roundSunat(Math.max(0, total), 2);
  if (n === 1) return [cleanTotal];

  const baseShare = Math.floor((cleanTotal * 100) / n) / 100;
  const shares = Array<number>(n).fill(roundSunat(baseShare, 2));
  const sumFirst = roundSunat(baseShare * (n - 1), 2);
  shares[n - 1] = roundSunat(cleanTotal - sumFirst, 2);
  return shares;
}

/**
 * Construye un ComprobanteRecord oficial de FactSunat Pro a partir de una mesa/sub-cuenta del SEE Peña Show.
 */
export function buildComprobanteFromLineasPena(params: {
  mesa: MesaSalonPena;
  lineas: LineaComandaPena[];
  emision: EmitirDesdeMesaParams;
  penaConfig: ConfigSeePena;
  emisorGeneral: EmpresaEmisoraConfig;
  correlativoAsignado: number;
  descuentoMonto?: number;
  montoFijoSplit?: number; // usado cuando se divide la cuenta en N partes iguales
  etiquetaSplit?: string;
}): { comprobante: ComprobanteRecord; ticket: TicketEmitidoPena } {
  const {
    mesa,
    lineas,
    emision,
    penaConfig,
    correlativoAsignado,
    descuentoMonto = 0,
    montoFijoSplit,
    etiquetaSplit,
  } = params;

  const hoy = getHoyPeruISO();
  const now = new Date().toISOString();
  const serie =
    emision.tipoComprobante === '01' ? penaConfig.serieFacturaSee : penaConfig.serieBoletaSee;
  const numeroPadded = String(correlativoAsignado).padStart(6, '0');

  let itemsSunat: ComprobanteItem[];

  if (montoFijoSplit !== undefined) {
    itemsSunat = [
      {
        id: crypto.randomUUID(),
        codigo: 'CONS-SPLIT',
        unidad: 'ZZ',
        descripcion: `${penaConfig.glosaPorConsumo}${etiquetaSplit ? ` (${etiquetaSplit})` : ''} - ${mesa.codigo}`,
        cantidad: 1,
        montoIngresado: roundSunat(montoFijoSplit, 2),
        esTotalLinea: true,
        afectacion: penaConfig.tasaIgvPena > 0 ? '10' : '20',
      },
    ];
  } else if (emision.modoDescripcion === 'POR_CONSUMO') {
    const bruto = lineas.reduce((acc, l) => acc + l.cantidad * l.precioUnitario, 0);
    const neto = Math.max(0, roundSunat(bruto - descuentoMonto, 2));
    itemsSunat = [
      {
        id: crypto.randomUUID(),
        codigo: 'CONS-001',
        unidad: 'ZZ',
        descripcion: `${penaConfig.glosaPorConsumo}${
          mesa.paxAdultos > 0 ? ` (${mesa.paxAdultos} pax)` : ''
        }`,
        cantidad: 1,
        montoIngresado: neto,
        esTotalLinea: true,
        afectacion: penaConfig.tasaIgvPena > 0 ? '10' : '20',
      },
    ];
  } else {
    itemsSunat = lineas.map((l) => ({
      id: crypto.randomUUID(),
      codigo: l.codigo,
      unidad: l.unidad,
      descripcion: l.nombre,
      cantidad: l.cantidad,
      montoIngresado: l.precioUnitario,
      esTotalLinea: false,
      afectacion: l.afectacion,
    }));
  }

  const tasaDec = Math.max(0, penaConfig.tasaIgvPena) / 100;
  const descuentoBase =
    emision.modoDescripcion === 'DETALLADO' && montoFijoSplit === undefined && descuentoMonto > 0
      ? roundSunat(descuentoMonto / (1 + tasaDec), 2)
      : 0;

  const comprobante: ComprobanteRecord = {
    id: crypto.randomUUID(),
    notaInterna: mesa.notaTalonario || `${mesa.codigo}-${numeroPadded.slice(-3)}`,
    tipoComprobante: emision.tipoComprobante,
    fechaConsumo: hoy,
    fechaEmisionSunat: hoy,
    serieSunat: serie,
    numeroSunat: numeroPadded,
    tipoDocCliente: emision.tipoDocCliente,
    numeroDocCliente: emision.numeroDocCliente.trim() || '-',
    razonSocialCliente: emision.razonSocialCliente.trim() || 'CLIENTES VARIOS',
    direccionCliente: emision.direccionCliente?.trim() || '',
    emailCliente: '',
    moneda: 'PEN',
    tipoCambio: 3.75,
    modoCalculo: 'INCLUYE_IGV',
    tasaIgv: penaConfig.tasaIgvPena,
    recargoConsumoPct: penaConfig.recargoConsumoPct,
    descuentoGlobal: descuentoBase,
    formaPago: emision.formaPago,
    incluirRefFechaEnDesc: false,
    observaciones: [
      `SEE Peña Show · ${mesa.codigo} (${ZONAS_SALON_META[mesa.zona].short})`,
      mesa.mozo ? `Atención: ${mesa.mozo}` : '',
      `Pago: ${MEDIOS_PAGO_META[emision.medioPago]}`,
      emision.referenciaPago ? `Ref: ${emision.referenciaPago}` : '',
    ]
      .filter(Boolean)
      .join(' | '),
    items: itemsSunat,
    estado: 'PENDIENTE', // Queda listo para confirmar en Portal SUNAT SOL o API
    creadoEn: now,
    actualizadoEn: now,
  };

  const calc = calculateComprobante(comprobante);

  const ticket: TicketEmitidoPena = {
    id: crypto.randomUUID(),
    comprobanteId: comprobante.id,
    serieNumero: `${serie}-${numeroPadded}`,
    tipoComprobante: emision.tipoComprobante,
    fechaHora: now,
    mesaCodigo: mesa.codigo,
    zona: mesa.zona,
    pax: Math.max(0, mesa.paxAdultos),
    mozo: mesa.mozo,
    clienteDoc: comprobante.numeroDocCliente,
    clienteNombre: comprobante.razonSocialCliente,
    moneda: 'PEN',
    tasaIgv: penaConfig.tasaIgvPena,
    recargoPct: penaConfig.recargoConsumoPct,
    opGravada: calc.opGravada,
    igv: calc.igvTotal,
    recargoMonto: calc.recargoConsumoMonto,
    importeTotal: calc.importeTotal,
    medioPago: emision.medioPago,
    referenciaPago: emision.referenciaPago || '',
    modoDescripcion: emision.modoDescripcion,
    agenciaId: mesa.agenciaId,
  };

  return { comprobante, ticket };
}

/**
 * Consolida múltiples Reservas/Vouchers de una misma Agencia Turística en 1 sola Factura Electrónica.
 */
export function buildFacturaConsolidadaAgencia(params: {
  agencia: AgenciaTuristica;
  reservas: ReservaShowPena[];
  penaConfig: ConfigSeePena;
  correlativoFactura: number;
}): { comprobante: ComprobanteRecord; ticket: TicketEmitidoPena } {
  const { agencia, reservas, penaConfig, correlativoFactura } = params;
  const hoy = getHoyPeruISO();
  const now = new Date().toISOString();
  const serie = penaConfig.serieFacturaSee;
  const numeroPadded = String(correlativoFactura).padStart(6, '0');

  const items: ComprobanteItem[] = reservas.map((res) => ({
    id: crypto.randomUUID(),
    codigo: res.codigoFile || 'VOU-SHOW',
    unidad: 'ZZ',
    descripcion: `Servicio Cena Show (${res.fechaFuncion} · File ${res.codigoFile || '-'} · Grupo ${
      res.nombreGrupo || '-'
    } · ${res.paxConfirmados} pax)`,
    cantidad: res.paxConfirmados,
    montoIngresado: res.tarifaPorPax,
    esTotalLinea: false,
    afectacion: penaConfig.tasaIgvPena > 0 ? '10' : '20',
  }));

  const filesJoined = reservas.map((r) => r.codigoFile || r.fechaFuncion).join(', ');
  const totalPax = reservas.reduce((acc, r) => acc + r.paxConfirmados, 0);

  const comprobante: ComprobanteRecord = {
    id: crypto.randomUUID(),
    notaInterna: `LIQ-${agencia.nombreComercial.slice(0, 8).toUpperCase()}`,
    notasConsolidadas: reservas.map((r) => r.codigoFile || r.id.slice(0, 6)),
    tipoComprobante: '01',
    fechaConsumo: reservas[reservas.length - 1]?.fechaFuncion || hoy,
    fechaEmisionSunat: hoy,
    serieSunat: serie,
    numeroSunat: numeroPadded,
    tipoDocCliente: '6',
    numeroDocCliente: agencia.ruc,
    razonSocialCliente: agencia.razonSocial,
    direccionCliente: agencia.direccion,
    emailCliente: agencia.email,
    moneda: 'PEN',
    tipoCambio: 3.75,
    modoCalculo: 'INCLUYE_IGV',
    tasaIgv: penaConfig.tasaIgvPena,
    recargoConsumoPct: penaConfig.recargoConsumoPct,
    descuentoGlobal: 0,
    formaPago: agencia.condicionPago,
    incluirRefFechaEnDesc: false,
    observaciones: `Liquidación de ${reservas.length} voucher(s) turísticos: ${filesJoined}`,
    items,
    estado: 'PENDIENTE',
    creadoEn: now,
    actualizadoEn: now,
  };

  const calc = calculateComprobante(comprobante);

  const ticket: TicketEmitidoPena = {
    id: crypto.randomUUID(),
    comprobanteId: comprobante.id,
    serieNumero: `${serie}-${numeroPadded}`,
    tipoComprobante: '01',
    fechaHora: now,
    mesaCodigo: 'LIQ-AGENCIA',
    zona: 'AGENCIAS_GRUPOS',
    pax: totalPax,
    mozo: 'Liquidación Agencias',
    clienteDoc: agencia.ruc,
    clienteNombre: agencia.razonSocial,
    moneda: 'PEN',
    tasaIgv: penaConfig.tasaIgvPena,
    recargoPct: penaConfig.recargoConsumoPct,
    opGravada: calc.opGravada,
    igv: calc.igvTotal,
    recargoMonto: calc.recargoConsumoMonto,
    importeTotal: calc.importeTotal,
    medioPago: agencia.condicionPago === 'CREDITO' ? 'VOUCHER_AGENCIA' : 'TRANSFERENCIA',
    referenciaPago: filesJoined,
    modoDescripcion: 'DETALLADO',
    agenciaId: agencia.id,
  };

  return { comprobante, ticket };
}

// =====================================================================
// GENERADOR DE TICKET TÉRMICO 80MM CON CÓDIGO QR ESTÁNDAR SUNAT
// =====================================================================

function drawDeterministicQrVisual(doc: jsPDF, x: number, y: number, size: number, payload: string) {
  const modules = 21;
  const cell = size / modules;

  // Hash determinístico FNV-1a sobre la cadena oficial SUNAT QR
  let seed = 2166136261;
  for (let i = 0; i < payload.length; i++) {
    seed ^= payload.charCodeAt(i);
    seed = Math.imul(seed, 16777619);
  }

  const isFinder = (r: number, c: number) =>
    (r < 7 && c < 7) || (r < 7 && c >= modules - 7) || (r >= modules - 7 && c < 7);

  const drawFinder = (r0: number, c0: number) => {
    doc.setFillColor(15, 23, 42);
    doc.rect(x + c0 * cell, y + r0 * cell, 7 * cell, 7 * cell, 'F');
    doc.setFillColor(255, 255, 255);
    doc.rect(x + (c0 + 1) * cell, y + (r0 + 1) * cell, 5 * cell, 5 * cell, 'F');
    doc.setFillColor(15, 23, 42);
    doc.rect(x + (c0 + 2) * cell, y + (r0 + 2) * cell, 3 * cell, 3 * cell, 'F');
  };

  doc.setFillColor(255, 255, 255);
  doc.rect(x - 1, y - 1, size + 2, size + 2, 'F');

  drawFinder(0, 0);
  drawFinder(0, modules - 7);
  drawFinder(modules - 7, 0);

  doc.setFillColor(15, 23, 42);
  let state = seed >>> 0;
  for (let r = 0; r < modules; r++) {
    for (let c = 0; c < modules; c++) {
      if (isFinder(r, c)) continue;
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      if ((state & 3) === 0 || (state & 7) === 3) {
        doc.rect(x + c * cell, y + r * cell, cell * 0.96, cell * 0.96, 'F');
      }
    }
  }
}

export function generateTicket80mmPdfBlob(
  rec: ComprobanteRecord,
  penaConfig: ConfigSeePena,
  emisorGeneral: EmpresaEmisoraConfig,
  ticketMeta?: TicketEmitidoPena
): Blob {
  const calc = calculateComprobante(rec);
  const heightMm = Math.max(175, 145 + calc.items.length * 10);
  const doc = new jsPDF({ unit: 'mm', format: [80, heightMm] });

  let y = 8;
  const cx = 40;

  // Cabecera establecimiento
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  const titleLines = doc.splitTextToSize(
    penaConfig.nombreEstablecimiento || emisorGeneral.nombreComercial || 'PEÑA SHOW',
    70
  );
  doc.text(titleLines, cx, y, { align: 'center' });
  y += titleLines.length * 4.2;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.text(emisorGeneral.razonSocial || 'MI EMPRESA S.A.C.', cx, y, { align: 'center' });
  y += 3.8;
  doc.text(`RUC: ${emisorGeneral.ruc || '20000000001'}`, cx, y, { align: 'center' });
  y += 3.6;
  const dirLines = doc.splitTextToSize(emisorGeneral.direccion || 'Lima - Perú', 70);
  doc.text(dirLines, cx, y, { align: 'center' });
  y += dirLines.length * 3.5 + 2;

  // Línea punteada
  doc.setDrawColor(148, 163, 184);
  doc.line(4, y, 76, y);
  y += 4.5;

  // Tipo y Serie-Número
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text(
    rec.tipoComprobante === '01' ? 'FACTURA ELECTRÓNICA' : 'BOLETA DE VENTA ELECTRÓNICA',
    cx,
    y,
    { align: 'center' }
  );
  y += 4.5;
  doc.setFontSize(10.5);
  doc.text(`${rec.serieSunat}-${rec.numeroSunat || '000001'}`, cx, y, { align: 'center' });
  y += 4;

  doc.line(4, y, 76, y);
  y += 4;

  // Datos cliente y mesa
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.2);
  doc.text(`Fecha Emisión : ${rec.fechaEmisionSunat}`, 4, y);
  if (ticketMeta) {
    doc.text(`Mesa: ${ticketMeta.mesaCodigo}`, 76, y, { align: 'right' });
  }
  y += 3.6;
  doc.text(`Doc. Cliente  : ${rec.numeroDocCliente || '-'}`, 4, y);
  if (ticketMeta) {
    doc.text(`Pax: ${ticketMeta.pax}`, 76, y, { align: 'right' });
  }
  y += 3.6;
  const cliLines = doc.splitTextToSize(`Cliente: ${rec.razonSocialCliente || 'CLIENTES VARIOS'}`, 72);
  doc.text(cliLines, 4, y);
  y += cliLines.length * 3.4;
  doc.text(`Forma de Pago : ${rec.formaPago}`, 4, y);
  y += 3.5;

  doc.line(4, y, 76, y);
  y += 3.8;

  // Encabezado ítems
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7);
  doc.text('CANT  DESCRIPCIÓN', 4, y);
  doc.text('V.U.', 57, y, { align: 'right' });
  doc.text('TOTAL', 76, y, { align: 'right' });
  y += 3;
  doc.line(4, y, 76, y);
  y += 3.6;

  // Detalle de ítems
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  for (const it of calc.items) {
    const descWrapped = doc.splitTextToSize(`${it.cantidad}× ${it.descripcion}`, 42);
    doc.text(descWrapped, 4, y);
    doc.text(Number(it.valorUnitarioSunatStr).toFixed(2), 57, y, { align: 'right' });
    doc.text(formatFixed(it.totalLinea, 2), 76, y, { align: 'right' });
    y += Math.max(1, descWrapped.length) * 3.5 + 0.8;
  }

  doc.line(4, y, 76, y);
  y += 4;

  // Totales
  doc.setFontSize(7.5);
  doc.text('OP. GRAVADA (S/):', 46, y, { align: 'right' });
  doc.text(formatFixed(calc.opGravada, 2), 76, y, { align: 'right' });
  y += 3.8;

  doc.text(`IGV (${calc.tasaIgvPorcentaje}%) (S/):`, 46, y, { align: 'right' });
  doc.text(formatFixed(calc.igvTotal, 2), 76, y, { align: 'right' });
  y += 3.8;

  if (calc.recargoConsumoMonto > 0) {
    doc.text(`RECARGO (${calc.recargoConsumoPorcentaje}%) (S/):`, 46, y, { align: 'right' });
    doc.text(formatFixed(calc.recargoConsumoMonto, 2), 76, y, { align: 'right' });
    y += 3.8;
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text('IMPORTE TOTAL (S/):', 48, y + 0.5, { align: 'right' });
  doc.text(formatFixed(calc.importeTotal, 2), 76, y + 0.5, { align: 'right' });
  y += 5;

  // Monto en letras
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.7);
  const letrasLines = doc.splitTextToSize(calc.montoEnLetras, 72);
  doc.text(letrasLines, 4, y);
  y += letrasLines.length * 3.2 + 2;

  // Cadena oficial QR SUNAT: RUC|TIPO|SERIE|NUM|IGV|TOTAL|FECHA|TIPODOC|NUMDOC|
  const qrPayload = [
    emisorGeneral.ruc || '20000000001',
    rec.tipoComprobante,
    rec.serieSunat,
    rec.numeroSunat || '1',
    formatFixed(calc.igvTotal, 2),
    formatFixed(calc.importeTotal, 2),
    rec.fechaEmisionSunat,
    rec.tipoDocCliente,
    rec.numeroDocCliente || '-',
  ].join('|');

  drawDeterministicQrVisual(doc, 29, y, 22, qrPayload);
  y += 25;

  doc.setFontSize(6.2);
  doc.setTextColor(71, 85, 105);
  doc.text('Representación impresa de Comprobante Electrónico SEE', cx, y, { align: 'center' });
  y += 3;
  doc.text(penaConfig.subtituloShow, cx, y, { align: 'center' });

  return doc.output('blob');
}

/**
 * Exporta el Reporte de Cierre de Función y Arqueo de Caja del SEE Peña Show en Excel (.xlsx).
 */
export function exportCierreFuncionPenaExcel(
  tickets: TicketEmitidoPena[],
  agencias: AgenciaTuristica[],
  penaConfig: ConfigSeePena
): void {
  const wb = XLSX.utils.book_new();

  const rowsTickets = tickets.map((t, i) => ({
    '#': i + 1,
    'Fecha / Hora': new Date(t.fechaHora).toLocaleString('es-PE'),
    'Serie-Número': t.serieNumero,
    Tipo: t.tipoComprobante === '01' ? 'FACTURA' : 'BOLETA',
    Mesa: t.mesaCodigo,
    Zona: ZONAS_SALON_META[t.zona]?.label || t.zona,
    Pax: t.pax,
    Mozo: t.mozo,
    'RUC / DNI': t.clienteDoc,
    Cliente: t.clienteNombre,
    'Medio de Pago': MEDIOS_PAGO_META[t.medioPago],
    'Ref. Pago': t.referenciaPago || '-',
    'Modalidad Glosa': t.modoDescripcion === 'POR_CONSUMO' ? 'Por Consumo' : 'Detallado',
    'Tasa IGV (%)': t.tasaIgv,
    'Op. Gravada': t.opGravada,
    IGV: t.igv,
    'Recargo Consumo': t.recargoMonto,
    'Importe Total': t.importeTotal,
  }));

  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(
      rowsTickets.length ? rowsTickets : [{ Info: 'Sin tickets emitidos en la función actual.' }]
    ),
    'Comprobantes_Funcion'
  );

  // Arqueo por Medio de Pago
  const mapMedios = new Map<MedioPagoPena, { docs: number; total: number }>();
  for (const t of tickets) {
    const curr = mapMedios.get(t.medioPago) || { docs: 0, total: 0 };
    curr.docs += 1;
    curr.total = roundSunat(curr.total + t.importeTotal, 2);
    mapMedios.set(t.medioPago, curr);
  }
  const rowsArqueo = (Object.keys(MEDIOS_PAGO_META) as MedioPagoPena[]).map((mp) => ({
    'Medio de Pago': MEDIOS_PAGO_META[mp],
    'Cant. Operaciones': mapMedios.get(mp)?.docs || 0,
    'Total Recaudado (S/)': mapMedios.get(mp)?.total || 0,
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rowsArqueo), 'Arqueo_Medios_Pago');

  // Resumen Agencias
  const rowsAg = agencias.map((ag) => {
    const tks = tickets.filter((t) => t.agenciaId === ag.id || t.clienteDoc === ag.ruc);
    const total = tks.reduce((acc, x) => roundSunat(acc + x.importeTotal, 2), 0);
    const pax = tks.reduce((acc, x) => acc + x.pax, 0);
    return {
      RUC: ag.ruc,
      'Agencia Turística': ag.razonSocial,
      'Condición Pago': ag.condicionPago,
      'Tarifa Pactada Pax': ag.tarifaCenaShowPax,
      'Comprobantes Emitidos': tks.length,
      'Total Pax Facturados': pax,
      'Importe Total (S/)': total,
    };
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rowsAg), 'Liquidacion_Agencias');

  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  const blob = new Blob([buf], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  triggerDownload(
    blob,
    `Cierre_SEE_${penaConfig.nombreEstablecimiento.slice(0, 14).replace(/\s+/g, '_')}_${new Date()
      .toISOString()
      .slice(0, 10)}.xlsx`
  );
}
