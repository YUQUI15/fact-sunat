import type { AfectacionIGV, FormaPago, Moneda, TipoDocIdentidad } from './sunat';

export type ZonaSalon =
  | 'VIP_ESCENARIO'
  | 'SALON_PRINCIPAL'
  | 'TERRAZA'
  | 'BARRA'
  | 'AGENCIAS_GRUPOS';

export type EstadoMesa = 'LIBRE' | 'RESERVADA' | 'OCUPADA' | 'PRECUENTA';

export type CategoriaCartaPena =
  | 'ENTRADAS_COVER'
  | 'PAQUETES_SHOW'
  | 'PLATOS_CRIOLLOS'
  | 'PIQUEOS'
  | 'BAR_COCTELERIA'
  | 'EVENTOS_OTROS';

export type MedioPagoPena =
  | 'EFECTIVO_PEN'
  | 'EFECTIVO_USD'
  | 'TARJETA_POS'
  | 'YAPE_PLIN'
  | 'TRANSFERENCIA'
  | 'VOUCHER_AGENCIA';

export interface ProductoCartaPena {
  id: string;
  codigo: string;
  nombre: string;
  categoria: CategoriaCartaPena;
  unidad: 'ZZ' | 'NIU';
  precioPublico: number; // Con IGV incluido (S/)
  precioAgencia: number; // Tarifa confidencial para agencias turísticas (S/)
  afectacion: AfectacionIGV;
  activo: boolean;
}

export interface LineaComandaPena {
  id: string;
  productoId: string;
  codigo: string;
  nombre: string;
  unidad: 'ZZ' | 'NIU';
  cantidad: number;
  precioUnitario: number; // Con IGV incluido
  afectacion: AfectacionIGV;
  /** Destino al dividir cuenta: 'AGENCIA' (cubierto por voucher) o 'DIRECTO' (extra pagado por el cliente en mesa) */
  pagador: 'AGENCIA' | 'DIRECTO';
  notas?: string;
}

export interface MesaSalonPena {
  id: string;
  codigo: string; // ej. "VIP-01", "M-04", "G-01"
  nombre: string;
  zona: ZonaSalon;
  capacidad: number;
  estado: EstadoMesa;
  paxAdultos: number;
  paxExtranjeros: number;
  paxLiberados: number; // Tour Conductor / Guía liberado
  mozo: string;
  notaTalonario: string; // N° de comanda física opcional
  agenciaId?: string;
  reservaId?: string;
  usarTarifaAgencia: boolean;
  abiertaEn?: string;
  lineas: LineaComandaPena[];
  descuentoMonto: number;
  observaciones: string;
}

export interface AgenciaTuristica {
  id: string;
  ruc: string;
  razonSocial: string;
  nombreComercial: string;
  contactoGuia: string;
  telefono: string;
  email: string;
  direccion: string;
  tarifaCenaShowPax: number; // Tarifa pactada por pax (S/)
  condicionPago: FormaPago;
  diasCredito: number;
  comisionPct: number; // Control interno opcional
}

export interface ReservaShowPena {
  id: string;
  fechaFuncion: string; // YYYY-MM-DD
  turnoHora: string; // ej. "20:00"
  codigoFile: string; // ej. "FILE-CUS-204"
  nombreGrupo: string;
  agenciaId?: string;
  clienteDirectoNombre?: string;
  paxConfirmados: number;
  paxLiberadosTc: number;
  tarifaPorPax: number;
  mesaAsignadaId?: string;
  adelantoPagado: number;
  estado: 'CONFIRMADA' | 'EN_SALON' | 'LIQUIDADA' | 'CANCELADA';
  comprobanteId?: string;
  notas: string;
  creadoEn: string;
}

export interface TicketEmitidoPena {
  id: string;
  comprobanteId: string; // Vinculado al registro maestro de FactSunat Pro
  serieNumero: string;
  tipoComprobante: '01' | '03';
  fechaHora: string;
  mesaCodigo: string;
  zona: ZonaSalon;
  pax: number;
  mozo: string;
  clienteDoc: string;
  clienteNombre: string;
  moneda: Moneda;
  tasaIgv: number;
  recargoPct: number;
  opGravada: number;
  igv: number;
  recargoMonto: number;
  importeTotal: number;
  medioPago: MedioPagoPena;
  referenciaPago: string;
  modoDescripcion: 'DETALLADO' | 'POR_CONSUMO';
  agenciaId?: string;
}

export interface ConfigSeePena {
  nombreEstablecimiento: string;
  subtituloShow: string;
  serieFacturaSee: string; // ej. F001 o E001
  correlativoFacturaSee: number;
  serieBoletaSee: string; // ej. B001 o EB01
  correlativoBoletaSee: number;
  tasaIgvPena: number; // 10.5 (MYPE Ley 31556) o 18 (General)
  recargoConsumoPct: number; // ej. 0 o 10 (D.L. 25988)
  glosaPorConsumo: string;
  horarioFuncionDefecto: string;
  mozosDisponibles: string[];
}

export interface EmitirDesdeMesaParams {
  tipoComprobante: '01' | '03';
  tipoDocCliente: TipoDocIdentidad;
  numeroDocCliente: string;
  razonSocialCliente: string;
  direccionCliente?: string;
  medioPago: MedioPagoPena;
  formaPago: FormaPago;
  referenciaPago?: string;
  modoDescripcion: 'DETALLADO' | 'POR_CONSUMO';
}
