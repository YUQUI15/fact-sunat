import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Code2,
  CreditCard,
  FileSpreadsheet,
  Layers,
  Music,
  Plus,
  Printer,
  Receipt,
  Rocket,
  RotateCcw,
  Search,
  Settings2,
  Sparkles,
  Split,
  Trash2,
  Users,
  UtensilsCrossed,
  Wallet,
  Zap,
} from 'lucide-react';
import { AutomatizadorMasivoPena } from './AutomatizadorMasivoPena';
import type { ComprobanteRecord, EmpresaEmisoraConfig, TipoDocIdentidad } from '../types/sunat';
import type {
  AgenciaTuristica,
  CategoriaCartaPena,
  ConfigSeePena,
  LineaComandaPena,
  MedioPagoPena,
  MesaSalonPena,
  ProductoCartaPena,
  ReservaShowPena,
  TicketEmitidoPena,
  ZonaSalon,
} from '../types/penaShow';
import {
  buildComprobanteFromLineasPena,
  buildFacturaConsolidadaAgencia,
  calcularTotalesLineasPena,
  createInitialMesas,
  DEFAULT_CARTA_PENA,
  exportCierreFuncionPenaExcel,
  generateTicket80mmPdfBlob,
  MEDIOS_PAGO_META,
  penaStorage,
  splitAmountExactCentavos,
  ZONAS_SALON_META,
} from '../lib/penaShowEngine';
import { formatFixed, formatMoney, roundSunat } from '../lib/sunatMath';
import { getHoyPeruISO, validarDniPeru, validarRucPeru } from '../lib/sunatValidators';
import { generateUbl21Xml } from '../lib/sunatUblXml';
import { triggerDownload } from '../lib/exporters';

interface SeePenaShowProps {
  emisorGeneral: EmpresaEmisoraConfig;
  comprobantesGlobales: ComprobanteRecord[];
  onRegisterComprobantes: (nuevos: ComprobanteRecord[]) => void;
  onJumpToEmitSol: (comprobanteId: string) => void;
  onActiveTablesChange?: (count: number) => void;
  onNotify: (msg: string, tone?: 'success' | 'error' | 'info') => void;
}

type PenaSubTab = 'AUTOMATIZADOR' | 'SALON' | 'RESERVAS' | 'CARTA' | 'TICKETS' | 'CIERRE';

const CATEGORIAS_META: Record<CategoriaCartaPena, string> = {
  PAQUETES_SHOW: 'Paquetes Cena + Show',
  ENTRADAS_COVER: 'Entradas / Cover',
  PLATOS_CRIOLLOS: 'Platos Criollos',
  PIQUEOS: 'Piqueos & Rondas',
  BAR_COCTELERIA: 'Bar & Coctelería',
  EVENTOS_OTROS: 'Eventos / Otros',
};

export const SeePenaShow: React.FC<SeePenaShowProps> = ({
  emisorGeneral,
  comprobantesGlobales,
  onRegisterComprobantes,
  onJumpToEmitSol,
  onActiveTablesChange,
  onNotify,
}) => {
  const [subTab, setSubTab] = useState<PenaSubTab>('AUTOMATIZADOR');
  const [penaCfg, setPenaCfg] = useState<ConfigSeePena>(() => penaStorage.loadConfig());
  const [carta, setCarta] = useState<ProductoCartaPena[]>(() => penaStorage.loadCarta());
  const [mesas, setMesas] = useState<MesaSalonPena[]>(() => penaStorage.loadMesas());
  const [agencias, setAgencias] = useState<AgenciaTuristica[]>(() => penaStorage.loadAgencias());
  const [reservas, setReservas] = useState<ReservaShowPena[]>(() => penaStorage.loadReservas());
  const [tickets, setTickets] = useState<TicketEmitidoPena[]>(() => penaStorage.loadTickets());

  // Salón & POS state
  const [zonaFiltro, setZonaFiltro] = useState<ZonaSalon | 'TODAS'>('TODAS');
  const [selectedMesaId, setSelectedMesaId] = useState<string>(() => mesas[0]?.id || 'mesa-1');
  const [catActiva, setCatActiva] = useState<CategoriaCartaPena>('PAQUETES_SHOW');
  const [busquedaCarta, setBusquedaCarta] = useState<string>('');
  const [showCheckoutModal, setShowCheckoutModal] = useState<boolean>(false);
  const [showConfigModal, setShowConfigModal] = useState<boolean>(false);

  // Modal Checkout / Emisión SEE state
  const [modoLiquidacion, setModoLiquidacion] = useState<'UNICA' | 'PARTES_IGUALES' | 'AGENCIA_Y_EXTRAS'>('UNICA');
  const [partesSplit, setPartesSplit] = useState<number>(2);
  const [tipoComp, setTipoComp] = useState<'01' | '03'>('03');
  const [tipoDoc, setTipoDoc] = useState<TipoDocIdentidad>('0');
  const [numDoc, setNumDoc] = useState<string>('-');
  const [nombreCli, setNombreCli] = useState<string>('CLIENTES VARIOS');
  const [dirCli, setDirCli] = useState<string>('');
  const [medioPago, setMedioPago] = useState<MedioPagoPena>('TARJETA_POS');
  const [refPago, setRefPago] = useState<string>('');
  const [modoGlosa, setModoGlosa] = useState<'DETALLADO' | 'POR_CONSUMO'>('DETALLADO');
  const [lookupLoading, setLookupLoading] = useState<boolean>(false);

  // Reservas & Agencias form state
  const hoy = useMemo(() => getHoyPeruISO(), []);
  const [resFecha, setResFecha] = useState<string>(hoy);
  const [resHora, setResHora] = useState<string>('20:00');
  const [resFile, setResFile] = useState<string>('');
  const [resGrupo, setResGrupo] = useState<string>('');
  const [resAgenciaId, setResAgenciaId] = useState<string>('');
  const [resPax, setResPax] = useState<number>(6);
  const [resTc, setResTc] = useState<number>(1);
  const [resTarifa, setResTarifa] = useState<number>(90);
  const [resMesaId, setResMesaId] = useState<string>('');
  const [selectedVoucherIds, setSelectedVoucherIds] = useState<string[]>([]);

  // Nueva Agencia form
  const [agRuc, setAgRuc] = useState('');
  const [agRazon, setAgRazon] = useState('');
  const [agComercial, setAgComercial] = useState('');
  const [agTarifa, setAgTarifa] = useState('90');
  const [agCondicion, setAgCondicion] = useState<'CONTADO' | 'CREDITO'>('CREDITO');

  // Nuevo Producto Carta form
  const [pCodigo, setPCodigo] = useState('');
  const [pNombre, setPNombre] = useState('');
  const [pCat, setPCat] = useState<CategoriaCartaPena>('PLATOS_CRIOLLOS');
  const [pPub, setPPub] = useState('');
  const [pAg, setPAg] = useState('');

  // Persistencia automática
  useEffect(() => penaStorage.saveConfig(penaCfg), [penaCfg]);
  useEffect(() => penaStorage.saveCarta(carta), [carta]);
  useEffect(() => {
    penaStorage.saveMesas(mesas);
    const activas = mesas.filter((m) => m.estado === 'OCUPADA' || m.estado === 'PRECUENTA').length;
    onActiveTablesChange?.(activas);
  }, [mesas, onActiveTablesChange]);
  useEffect(() => penaStorage.saveAgencias(agencias), [agencias]);
  useEffect(() => penaStorage.saveReservas(reservas), [reservas]);
  useEffect(() => penaStorage.saveTickets(tickets), [tickets]);

  const mesaActiva = useMemo(
    () => mesas.find((m) => m.id === selectedMesaId) || mesas[0],
    [mesas, selectedMesaId]
  );

  const mesasFiltradas = useMemo(
    () => (zonaFiltro === 'TODAS' ? mesas : mesas.filter((m) => m.zona === zonaFiltro)),
    [mesas, zonaFiltro]
  );

  const calculoMesa = useMemo(() => {
    if (!mesaActiva) return null;
    return calcularTotalesLineasPena(
      mesaActiva.lineas,
      penaCfg.tasaIgvPena,
      penaCfg.recargoConsumoPct,
      mesaActiva.descuentoMonto
    );
  }, [mesaActiva, penaCfg.tasaIgvPena, penaCfg.recargoConsumoPct]);

  const productosFiltrados = useMemo(() => {
    const q = busquedaCarta.trim().toLowerCase();
    return carta.filter((p) => {
      if (!p.activo) return false;
      if (q) {
        return p.nombre.toLowerCase().includes(q) || p.codigo.toLowerCase().includes(q);
      }
      return p.categoria === catActiva;
    });
  }, [carta, catActiva, busquedaCarta]);

  const statsSalon = useMemo(() => {
    const ocupadas = mesas.filter((m) => m.estado === 'OCUPADA' || m.estado === 'PRECUENTA');
    const paxEnSalon = ocupadas.reduce((acc, m) => acc + (m.paxAdultos || 0), 0);
    const consumoEnCurso = ocupadas.reduce((acc, m) => {
      const c = calcularTotalesLineasPena(
        m.lineas,
        penaCfg.tasaIgvPena,
        penaCfg.recargoConsumoPct,
        m.descuentoMonto
      );
      return roundSunat(acc + c.importeTotal, 2);
    }, 0);
    return { ocupadas: ocupadas.length, libres: mesas.length - ocupadas.length, paxEnSalon, consumoEnCurso };
  }, [mesas, penaCfg.tasaIgvPena, penaCfg.recargoConsumoPct]);

  const updateMesa = (id: string, updater: (m: MesaSalonPena) => MesaSalonPena) => {
    setMesas((prev) => prev.map((m) => (m.id === id ? updater(m) : m)));
  };

  const handleAgregarProductoAMesa = (prod: ProductoCartaPena) => {
    if (!mesaActiva) return;
    const precioElegido = mesaActiva.usarTarifaAgencia ? prod.precioAgencia : prod.precioPublico;
    const pagadorDefecto: 'AGENCIA' | 'DIRECTO' =
      mesaActiva.agenciaId &&
      (prod.categoria === 'PAQUETES_SHOW' || prod.categoria === 'ENTRADAS_COVER')
        ? 'AGENCIA'
        : 'DIRECTO';

    updateMesa(mesaActiva.id, (m) => {
      const existing = m.lineas.find(
        (l) => l.productoId === prod.id && l.precioUnitario === precioElegido && l.pagador === pagadorDefecto
      );
      const nuevasLineas: LineaComandaPena[] = existing
        ? m.lineas.map((l) => (l.id === existing.id ? { ...l, cantidad: l.cantidad + 1 } : l))
        : [
            ...m.lineas,
            {
              id: crypto.randomUUID(),
              productoId: prod.id,
              codigo: prod.codigo,
              nombre: prod.nombre,
              unidad: prod.unidad,
              cantidad: 1,
              precioUnitario: precioElegido,
              afectacion: prod.afectacion,
              pagador: pagadorDefecto,
            },
          ];

      return {
        ...m,
        estado: m.estado === 'LIBRE' || m.estado === 'RESERVADA' ? 'OCUPADA' : m.estado,
        paxAdultos: m.paxAdultos > 0 ? m.paxAdultos : 2,
        abiertaEn: m.abiertaEn || new Date().toISOString(),
        lineas: nuevasLineas,
      };
    });
  };

  const handleAbrirModalCobro = () => {
    if (!mesaActiva || !mesaActiva.lineas.length) {
      onNotify('Agrega al menos un consumo a la mesa antes de emitir comprobante.', 'error');
      return;
    }
    const tieneLineasAgencia = mesaActiva.lineas.some((l) => l.pagador === 'AGENCIA');
    const tieneLineasDirecto = mesaActiva.lineas.some((l) => l.pagador === 'DIRECTO');

    if (mesaActiva.agenciaId && tieneLineasAgencia && tieneLineasDirecto) {
      setModoLiquidacion('AGENCIA_Y_EXTRAS');
    } else {
      setModoLiquidacion('UNICA');
    }

    if (mesaActiva.agenciaId && !tieneLineasDirecto) {
      const ag = agencias.find((a) => a.id === mesaActiva.agenciaId);
      if (ag) {
        setTipoComp('01');
        setTipoDoc('6');
        setNumDoc(ag.ruc);
        setNombreCli(ag.razonSocial);
        setDirCli(ag.direccion);
        setMedioPago(ag.condicionPago === 'CREDITO' ? 'VOUCHER_AGENCIA' : 'TRANSFERENCIA');
      }
    } else {
      setTipoComp('03');
      setTipoDoc('0');
      setNumDoc('-');
      setNombreCli('CLIENTES VARIOS');
      setDirCli('');
      setMedioPago('TARJETA_POS');
    }
    setRefPago('');
    setShowCheckoutModal(true);
  };

  const handleConsultarDocCheckout = async () => {
    const clean = numDoc.replace(/\D/g, '');
    if (tipoDoc === '6') {
      const v = validarRucPeru(clean);
      if (!v.valido) {
        onNotify(v.motivo || 'RUC inválido', 'error');
        return;
      }
    } else if (tipoDoc === '1') {
      const v = validarDniPeru(clean);
      if (!v.valido) {
        onNotify(v.motivo || 'DNI inválido', 'error');
        return;
      }
    } else {
      return;
    }

    const agMatch = agencias.find((a) => a.ruc === clean);
    if (agMatch) {
      setNombreCli(agMatch.razonSocial);
      setDirCli(agMatch.direccion);
      onNotify(`Agencia encontrada: ${agMatch.razonSocial}`, 'success');
      return;
    }

    setLookupLoading(true);
    try {
      const tipoParam = tipoDoc === '6' ? 'ruc' : 'dni';
      const resp = await fetch(`/api/consulta-doc?tipo=${tipoParam}&numero=${clean}`);
      const data = await resp.json();
      if (data.ok && data.razonSocial) {
        setNombreCli(data.razonSocial);
        if (data.direccion) setDirCli(data.direccion);
        onNotify(`Encontrado: ${data.razonSocial}`, 'success');
      } else {
        onNotify('Ingresa la razón social o nombre manualmente.', 'info');
      }
    } catch {
      onNotify('Documento validado localmente; ingresa el nombre manualmente.', 'info');
    } finally {
      setLookupLoading(false);
    }
  };

  const handleConfirmarEmisionSee = (autoImprimir80mm: boolean) => {
    if (!mesaActiva || !calculoMesa) return;

    const nuevosComprobantes: ComprobanteRecord[] = [];
    const nuevosTickets: TicketEmitidoPena[] = [];
    let nextF = penaCfg.correlativoFacturaSee;
    let nextB = penaCfg.correlativoBoletaSee;

    if (modoLiquidacion === 'UNICA') {
      // Validaciones SUNAT estrictas antes de emitir
      if (tipoComp === '01') {
        const vr = validarRucPeru(numDoc);
        if (!vr.valido) {
          onNotify(`RUC inválido para Factura: ${vr.motivo}`, 'error');
          return;
        }
        if (!nombreCli.trim() || nombreCli.trim().toUpperCase() === 'CLIENTES VARIOS') {
          onNotify('Ingresa la Razón Social de la empresa para emitir Factura.', 'error');
          return;
        }
      } else if (calculoMesa.importeTotal >= 700 && (tipoDoc === '0' || !numDoc.trim() || numDoc === '-')) {
        onNotify(
          'Norma SUNAT: Boleta igual o mayor a S/ 700.00 exige DNI, Pasaporte o Carnet de Extranjería del cliente.',
          'error'
        );
        return;
      }

      const corr = tipoComp === '01' ? nextF++ : nextB++;
      const built = buildComprobanteFromLineasPena({
        mesa: mesaActiva,
        lineas: mesaActiva.lineas,
        emision: {
          tipoComprobante: tipoComp,
          tipoDocCliente: tipoComp === '01' ? '6' : tipoDoc,
          numeroDocCliente: numDoc,
          razonSocialCliente: nombreCli,
          direccionCliente: dirCli,
          medioPago,
          formaPago: medioPago === 'VOUCHER_AGENCIA' ? 'CREDITO' : 'CONTADO',
          referenciaPago: refPago,
          modoDescripcion: modoGlosa,
        },
        penaConfig: penaCfg,
        emisorGeneral,
        correlativoAsignado: corr,
        descuentoMonto: mesaActiva.descuentoMonto,
      });
      nuevosComprobantes.push(built.comprobante);
      nuevosTickets.push(built.ticket);
    } else if (modoLiquidacion === 'PARTES_IGUALES') {
      const cuotas = splitAmountExactCentavos(calculoMesa.importeTotal, partesSplit);
      const anyOver700 = cuotas.some((c) => c >= 700);
      if (anyOver700 && (tipoDoc === '0' || numDoc === '-')) {
        onNotify('Cada sub-cuenta sigue siendo ≥ S/ 700. Aumenta el número de partes o identifica al cliente.', 'error');
        return;
      }
      cuotas.forEach((montoCuota, idx) => {
        const corr = nextB++;
        const built = buildComprobanteFromLineasPena({
          mesa: { ...mesaActiva, paxAdultos: idx === 0 ? mesaActiva.paxAdultos : 0 },
          lineas: mesaActiva.lineas,
          emision: {
            tipoComprobante: '03',
            tipoDocCliente: tipoDoc,
            numeroDocCliente: numDoc,
            razonSocialCliente: nombreCli,
            medioPago,
            formaPago: 'CONTADO',
            referenciaPago: refPago,
            modoDescripcion: 'POR_CONSUMO',
          },
          penaConfig: penaCfg,
          emisorGeneral,
          correlativoAsignado: corr,
          montoFijoSplit: montoCuota,
          etiquetaSplit: `Cuenta dividida ${idx + 1}/${cuotas.length}`,
        });
        nuevosComprobantes.push(built.comprobante);
        nuevosTickets.push(built.ticket);
      });
    } else if (modoLiquidacion === 'AGENCIA_Y_EXTRAS') {
      const ag = agencias.find((a) => a.id === mesaActiva.agenciaId);
      if (!ag) {
        onNotify('Asigna una Agencia Turística a la mesa para separar Voucher Agencia vs Extras.', 'error');
        return;
      }
      const lineasAg = mesaActiva.lineas.filter((l) => l.pagador === 'AGENCIA');
      const lineasEx = mesaActiva.lineas.filter((l) => l.pagador === 'DIRECTO');

      if (lineasAg.length > 0) {
        const builtAg = buildComprobanteFromLineasPena({
          mesa: mesaActiva,
          lineas: lineasAg,
          emision: {
            tipoComprobante: '01',
            tipoDocCliente: '6',
            numeroDocCliente: ag.ruc,
            razonSocialCliente: ag.razonSocial,
            direccionCliente: ag.direccion,
            medioPago: ag.condicionPago === 'CREDITO' ? 'VOUCHER_AGENCIA' : 'TRANSFERENCIA',
            formaPago: ag.condicionPago,
            referenciaPago: 'Voucher Agencia',
            modoDescripcion: 'DETALLADO',
          },
          penaConfig: penaCfg,
          emisorGeneral,
          correlativoAsignado: nextF++,
        });
        nuevosComprobantes.push(builtAg.comprobante);
        nuevosTickets.push(builtAg.ticket);
      }

      if (lineasEx.length > 0) {
        const calcEx = calcularTotalesLineasPena(lineasEx, penaCfg.tasaIgvPena, penaCfg.recargoConsumoPct, 0);
        if (calcEx.importeTotal >= 700 && (tipoDoc === '0' || numDoc === '-')) {
          onNotify('Los consumos extras superan S/ 700.00; ingresa DNI o Pasaporte del cliente.', 'error');
          return;
        }
        const builtEx = buildComprobanteFromLineasPena({
          mesa: { ...mesaActiva, paxAdultos: lineasAg.length > 0 ? 0 : mesaActiva.paxAdultos },
          lineas: lineasEx,
          emision: {
            tipoComprobante: '03',
            tipoDocCliente: tipoDoc,
            numeroDocCliente: numDoc,
            razonSocialCliente: nombreCli,
            medioPago,
            formaPago: 'CONTADO',
            referenciaPago: refPago || 'Extras Mesa',
            modoDescripcion: modoGlosa,
          },
          penaConfig: penaCfg,
          emisorGeneral,
          correlativoAsignado: nextB++,
        });
        nuevosComprobantes.push(builtEx.comprobante);
        nuevosTickets.push(builtEx.ticket);
      }
    }

    if (!nuevosComprobantes.length) return;

    // Actualizar correlativos, guardar tickets, sincronizar con Bandeja Global y liberar mesa
    setPenaCfg((prev) => ({
      ...prev,
      correlativoFacturaSee: nextF,
      correlativoBoletaSee: nextB,
    }));
    setTickets((prev) => [...nuevosTickets, ...prev]);
    onRegisterComprobantes(nuevosComprobantes);

    if (mesaActiva.reservaId) {
      setReservas((prev) =>
        prev.map((r) =>
          r.id === mesaActiva.reservaId
            ? { ...r, estado: 'LIQUIDADA', comprobanteId: nuevosComprobantes[0].id }
            : r
        )
      );
    }

    // Liberar la mesa
    updateMesa(mesaActiva.id, (m) => ({
      ...m,
      estado: 'LIBRE',
      paxAdultos: 0,
      paxExtranjeros: 0,
      paxLiberados: 0,
      notaTalonario: '',
      agenciaId: undefined,
      reservaId: undefined,
      usarTarifaAgencia: false,
      abiertaEn: undefined,
      lineas: [],
      descuentoMonto: 0,
      observaciones: '',
    }));

    if (autoImprimir80mm) {
      nuevosComprobantes.forEach((comp, i) => {
        const tk = nuevosTickets[i];
        const blob = generateTicket80mmPdfBlob(comp, penaCfg, emisorGeneral, tk);
        triggerDownload(blob, `Ticket_80mm_${tk.serieNumero}.pdf`);
      });
    }

    setShowCheckoutModal(false);
    onNotify(
      `Se emitieron ${nuevosTickets.length} comprobante(s) SEE (${nuevosTickets
        .map((t) => t.serieNumero)
        .join(', ')}) sincronizados con tu Bandeja y Reportes.`,
      'success'
    );
  };

  // Cargar Escenario Demo de una Noche de Función Real
  const handleCargarDemoNocheShow = () => {
    const base = createInitialMesas();
    const ag1 = agencias[0];
    base[0] = {
      ...base[0],
      estado: 'OCUPADA',
      paxAdultos: 4,
      paxExtranjeros: 4,
      mozo: 'Carlos M.',
      notaTalonario: 'C-104',
      abiertaEn: new Date().toISOString(),
      lineas: [
        {
          id: crypto.randomUUID(),
          productoId: 'prod-2',
          codigo: 'SHOW-002',
          nombre: 'Paquete Cena Show VIP Degustación (Escenario)',
          unidad: 'ZZ',
          cantidad: 4,
          precioUnitario: 165,
          afectacion: '10',
          pagador: 'DIRECTO',
        },
        {
          id: crypto.randomUUID(),
          productoId: 'prod-9',
          codigo: 'BAR-001',
          nombre: 'Pisco Sour Catedral',
          unidad: 'NIU',
          cantidad: 4,
          precioUnitario: 32,
          afectacion: '10',
          pagador: 'DIRECTO',
        },
      ],
    };

    if (ag1) {
      base[7] = {
        ...base[7],
        estado: 'PRECUENTA',
        paxAdultos: 10,
        paxExtranjeros: 10,
        paxLiberados: 1,
        mozo: 'Lucía R.',
        notaTalonario: 'C-108',
        agenciaId: ag1.id,
        usarTarifaAgencia: true,
        abiertaEn: new Date().toISOString(),
        lineas: [
          {
            id: crypto.randomUUID(),
            productoId: 'prod-1',
            codigo: 'SHOW-001',
            nombre: 'Paquete Cena + Show Folklórico Clásico',
            unidad: 'ZZ',
            cantidad: 10,
            precioUnitario: ag1.tarifaCenaShowPax,
            afectacion: '10',
            pagador: 'AGENCIA',
          },
          {
            id: crypto.randomUUID(),
            productoId: 'prod-10',
            codigo: 'BAR-002',
            nombre: 'Chilcano de Pisco Quebranta',
            unidad: 'NIU',
            cantidad: 5,
            precioUnitario: 26,
            afectacion: '10',
            pagador: 'DIRECTO',
          },
        ],
      };
    }

    base[3] = {
      ...base[3],
      estado: 'OCUPADA',
      paxAdultos: 3,
      paxExtranjeros: 0,
      mozo: 'Diego T.',
      notaTalonario: 'C-112',
      abiertaEn: new Date().toISOString(),
      lineas: [
        {
          id: crypto.randomUUID(),
          productoId: 'prod-3',
          codigo: 'COV-001',
          nombre: 'Entrada / Cover Espectáculo Folklórico',
          unidad: 'ZZ',
          cantidad: 3,
          precioUnitario: 50,
          afectacion: '10',
          pagador: 'DIRECTO',
        },
        {
          id: crypto.randomUUID(),
          productoId: 'prod-7',
          codigo: 'PIQ-001',
          nombre: 'Ronda Criolla para Compartir (Anticuchos, Tequeños, Causa)',
          unidad: 'NIU',
          cantidad: 1,
          precioUnitario: 85,
          afectacion: '10',
          pagador: 'DIRECTO',
        },
        {
          id: crypto.randomUUID(),
          productoId: 'prod-11',
          codigo: 'BAR-003',
          nombre: 'Jarra de Chicha Morada Natural (1 L)',
          unidad: 'NIU',
          cantidad: 1,
          precioUnitario: 25,
          afectacion: '10',
          pagador: 'DIRECTO',
        },
      ],
    };

    setMesas(base);
    setSelectedMesaId(base[7].id);
    if (ag1 && reservas.length === 0) {
      setReservas([
        {
          id: 'res-demo-1',
          fechaFuncion: hoy,
          turnoHora: '20:00',
          codigoFile: 'FILE-CUS-891',
          nombreGrupo: 'Grupo Francés Andes 12p',
          agenciaId: ag1.id,
          paxConfirmados: 12,
          paxLiberadosTc: 1,
          tarifaPorPax: ag1.tarifaCenaShowPax,
          mesaAsignadaId: 'mesa-9',
          adelantoPagado: 0,
          estado: 'CONFIRMADA',
          notas: '1 vegetariano sin lácteos',
          creadoEn: new Date().toISOString(),
        },
      ]);
    }
    onNotify('Función de demostración cargada (Mesa VIP, Grupo de Agencia con Extras y Salón).', 'success');
  };

  // Crear Reserva de Grupo / Voucher Agencia
  const handleCrearReserva = (e: React.FormEvent) => {
    e.preventDefault();
    if (!resGrupo.trim() || resPax <= 0) {
      onNotify('Ingresa el nombre del grupo/reserva y cantidad de Pax.', 'error');
      return;
    }
    const nueva: ReservaShowPena = {
      id: crypto.randomUUID(),
      fechaFuncion: resFecha,
      turnoHora: resHora,
      codigoFile: resFile.trim().toUpperCase() || `VOU-${reservas.length + 101}`,
      nombreGrupo: resGrupo.trim(),
      agenciaId: resAgenciaId || undefined,
      paxConfirmados: resPax,
      paxLiberadosTc: resTc,
      tarifaPorPax: resTarifa,
      mesaAsignadaId: resMesaId || undefined,
      adelantoPagado: 0,
      estado: 'CONFIRMADA',
      notas: '',
      creadoEn: new Date().toISOString(),
    };
    setReservas((prev) => [nueva, ...prev]);
    if (resMesaId) {
      updateMesa(resMesaId, (m) => ({
        ...m,
        estado: m.estado === 'LIBRE' ? 'RESERVADA' : m.estado,
        agenciaId: resAgenciaId || m.agenciaId,
        reservaId: nueva.id,
        paxAdultos: resPax,
        paxLiberados: resTc,
      }));
    }
    setResFile('');
    setResGrupo('');
    onNotify(`Reserva "${nueva.nombreGrupo}" (${nueva.codigoFile}) registrada.`, 'success');
  };

  const handleAbrirMesaDesdeReserva = (res: ReservaShowPena) => {
    const targetMesa =
      mesas.find((m) => m.id === res.mesaAsignadaId && m.estado !== 'OCUPADA') ||
      mesas.find((m) => m.estado === 'LIBRE');
    if (!targetMesa) {
      onNotify('No hay mesas libres disponibles en este momento.', 'error');
      return;
    }
    const paqueteBase = carta.find((p) => p.categoria === 'PAQUETES_SHOW') || DEFAULT_CARTA_PENA[0];
    updateMesa(targetMesa.id, (m) => ({
      ...m,
      estado: 'OCUPADA',
      paxAdultos: res.paxConfirmados,
      paxExtranjeros: res.agenciaId ? res.paxConfirmados : 0,
      paxLiberados: res.paxLiberadosTc,
      agenciaId: res.agenciaId,
      reservaId: res.id,
      usarTarifaAgencia: Boolean(res.agenciaId),
      notaTalonario: res.codigoFile,
      abiertaEn: new Date().toISOString(),
      lineas: [
        {
          id: crypto.randomUUID(),
          productoId: paqueteBase.id,
          codigo: paqueteBase.codigo,
          nombre: `${paqueteBase.nombre} (File ${res.codigoFile})`,
          unidad: 'ZZ',
          cantidad: res.paxConfirmados,
          precioUnitario: res.tarifaPorPax,
          afectacion: '10',
          pagador: res.agenciaId ? 'AGENCIA' : 'DIRECTO',
        },
      ],
    }));
    setReservas((prev) => prev.map((r) => (r.id === res.id ? { ...r, estado: 'EN_SALON', mesaAsignadaId: targetMesa.id } : r)));
    setSelectedMesaId(targetMesa.id);
    setSubTab('SALON');
    onNotify(`Grupo "${res.nombreGrupo}" ubicado en ${targetMesa.codigo} con paquete cargado.`, 'success');
  };

  const handleLiquidarVouchersSeleccionados = () => {
    const elegidas = reservas.filter((r) => selectedVoucherIds.includes(r.id));
    if (!elegidas.length) {
      onNotify('Selecciona uno o más vouchers de una misma agencia para consolidar.', 'info');
      return;
    }
    const agId = elegidas[0].agenciaId;
    if (!agId || elegidas.some((e) => e.agenciaId !== agId)) {
      onNotify('Todos los vouchers seleccionados deben pertenecer a la misma Agencia Turística.', 'error');
      return;
    }
    const agencia = agencias.find((a) => a.id === agId);
    if (!agencia) return;

    const corr = penaCfg.correlativoFacturaSee;
    const { comprobante, ticket } = buildFacturaConsolidadaAgencia({
      agencia,
      reservas: elegidas,
      penaConfig: penaCfg,
      correlativoFactura: corr,
    });

    setPenaCfg((prev) => ({ ...prev, correlativoFacturaSee: corr + 1 }));
    setTickets((prev) => [ticket, ...prev]);
    onRegisterComprobantes([comprobante]);
    setReservas((prev) =>
      prev.map((r) =>
        selectedVoucherIds.includes(r.id)
          ? { ...r, estado: 'LIQUIDADA', comprobanteId: comprobante.id }
          : r
      )
    );
    setSelectedVoucherIds([]);
    onNotify(
      `Factura consolidada ${ticket.serieNumero} por ${formatMoney(ticket.importeTotal)} generada para ${agencia.nombreComercial}.`,
      'success'
    );
  };

  const handleCrearAgencia = (e: React.FormEvent) => {
    e.preventDefault();
    const vr = validarRucPeru(agRuc);
    if (!vr.valido) {
      onNotify(vr.motivo || 'RUC inválido', 'error');
      return;
    }
    if (!agRazon.trim()) {
      onNotify('Ingresa la Razón Social de la agencia.', 'error');
      return;
    }
    const nueva: AgenciaTuristica = {
      id: crypto.randomUUID(),
      ruc: agRuc.replace(/\D/g, ''),
      razonSocial: agRazon.trim(),
      nombreComercial: agComercial.trim() || agRazon.trim().slice(0, 20),
      contactoGuia: '',
      telefono: '',
      email: '',
      direccion: '',
      tarifaCenaShowPax: parseFloat(agTarifa) || 90,
      condicionPago: agCondicion,
      diasCredito: agCondicion === 'CREDITO' ? 15 : 0,
      comisionPct: 0,
    };
    setAgencias((prev) => [nueva, ...prev]);
    setAgRuc('');
    setAgRazon('');
    setAgComercial('');
    onNotify(`Agencia "${nueva.nombreComercial}" registrada.`, 'success');
  };

  const handleCrearProductoCarta = (e: React.FormEvent) => {
    e.preventDefault();
    const pub = parseFloat(pPub);
    if (!pNombre.trim() || !Number.isFinite(pub) || pub <= 0) {
      onNotify('Ingresa nombre y precio público válido.', 'error');
      return;
    }
    const ag = parseFloat(pAg);
    const nuevo: ProductoCartaPena = {
      id: crypto.randomUUID(),
      codigo: pCodigo.trim().toUpperCase() || `ITEM-${carta.length + 1}`,
      nombre: pNombre.trim(),
      categoria: pCat,
      unidad: pCat === 'PAQUETES_SHOW' || pCat === 'ENTRADAS_COVER' || pCat === 'EVENTOS_OTROS' ? 'ZZ' : 'NIU',
      precioPublico: pub,
      precioAgencia: Number.isFinite(ag) && ag > 0 ? ag : pub,
      afectacion: '10',
      activo: true,
    };
    setCarta((prev) => [nuevo, ...prev]);
    setPCodigo('');
    setPNombre('');
    setPPub('');
    setPAg('');
    onNotify(`Producto "${nuevo.nombre}" añadido a la carta.`, 'success');
  };

  // Estadísticas de Cierre de Función & Arqueo
  const kpisCierre = useMemo(() => {
    let totalRecaudado = 0;
    let totalGravada = 0;
    let totalIgv = 0;
    let totalRecargo = 0;
    let totalPax = 0;
    let facturas = 0;
    let boletas = 0;
    const porMedio = new Map<MedioPagoPena, { count: number; total: number }>();

    for (const tk of tickets) {
      totalRecaudado = roundSunat(totalRecaudado + tk.importeTotal, 2);
      totalGravada = roundSunat(totalGravada + tk.opGravada, 2);
      totalIgv = roundSunat(totalIgv + tk.igv, 2);
      totalRecargo = roundSunat(totalRecargo + tk.recargoMonto, 2);
      totalPax += tk.pax || 0;
      if (tk.tipoComprobante === '01') facturas++;
      else boletas++;

      const cur = porMedio.get(tk.medioPago) || { count: 0, total: 0 };
      cur.count += 1;
      cur.total = roundSunat(cur.total + tk.importeTotal, 2);
      porMedio.set(tk.medioPago, cur);
    }

    const ticketPromedioPax = totalPax > 0 ? roundSunat(totalRecaudado / totalPax, 2) : 0;
    return {
      totalRecaudado,
      totalGravada,
      totalIgv,
      totalRecargo,
      totalPax,
      facturas,
      boletas,
      ticketPromedioPax,
      porMedio,
    };
  }, [tickets]);

  return (
    <div className="space-y-5">
      {/* Cabecera Exclusiva SEE Peña Show */}
      <div className="fs-card p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-2xl fs-pill-peach flex items-center justify-center shrink-0">
            <Music className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base sm:text-lg font-extrabold text-[var(--text-primary)]">
                {penaCfg.nombreEstablecimiento}
              </h2>
              <span className="text-[10px] font-extrabold px-2.5 py-0.5 rounded-full fs-pill-sage">
                SEE · IGV {penaCfg.tasaIgvPena}%{' '}
                {penaCfg.recargoConsumoPct > 0 ? `+ RC ${penaCfg.recargoConsumoPct}%` : ''}
              </span>
            </div>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">{penaCfg.subtituloShow}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="hidden xl:flex items-center gap-3 px-3.5 py-1.5 rounded-xl fs-inset text-xs">
            <span>
              Mesas activas: <strong style={{ color: 'var(--accent-text)' }}>{statsSalon.ocupadas}</strong>
            </span>
            <span className="text-[var(--border-strong)]">|</span>
            <span>
              Pax en salón: <strong>{statsSalon.paxEnSalon}</strong>
            </span>
            <span className="text-[var(--border-strong)]">|</span>
            <span>
              En consumo:{' '}
              <strong className="font-mono-num" style={{ color: 'var(--sage-text)' }}>
                S/ {formatFixed(statsSalon.consumoEnCurso)}
              </strong>
            </span>
          </div>

          {statsSalon.ocupadas === 0 && (
            <button
              type="button"
              onClick={handleCargarDemoNocheShow}
              className="cursor-pointer px-3 py-2 rounded-xl fs-pill-peach text-xs font-bold flex items-center gap-1.5"
            >
              <Sparkles className="w-3.5 h-3.5" />
              Simular Noche de Show
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowConfigModal((s) => !s)}
            className="fs-btn-soft px-3 py-2 text-xs flex items-center gap-1.5"
          >
            <Settings2 className="w-3.5 h-3.5" />
            Parámetros SEE
          </button>
        </div>
      </div>

      {/* Configuración Rápida Desplegable del SEE Peña Show */}
      {showConfigModal && (
        <div className="fs-card p-5 space-y-4 border-2" style={{ borderColor: 'var(--accent-border)' }}>
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-[var(--text-primary)]">
              Configuración Tributaria y Operativa del SEE Peña Show
            </h3>
            <button
              type="button"
              onClick={() => setShowConfigModal(false)}
              className="fs-btn-primary px-3 py-1 text-xs"
            >
              Listo
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 text-xs">
            <div className="lg:col-span-2">
              <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                Nombre del Establecimiento
              </label>
              <input
                type="text"
                value={penaCfg.nombreEstablecimiento}
                onChange={(e) => setPenaCfg({ ...penaCfg, nombreEstablecimiento: e.target.value })}
                className="fs-input w-full px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                Régimen IGV Peña
              </label>
              <select
                value={penaCfg.tasaIgvPena}
                onChange={(e) => setPenaCfg({ ...penaCfg, tasaIgvPena: parseFloat(e.target.value) })}
                className="fs-input w-full px-2.5 py-2 font-bold"
              >
                <option value={10.5}>10.5% · MYPE Ley 31556 (2026)</option>
                <option value={18}>18% · Régimen General</option>
                <option value={10}>10% · MYPE Anterior</option>
                <option value={0}>0% · Exonerado</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                Recargo Consumo (%)
              </label>
              <input
                type="number"
                min="0"
                max="13"
                step="1"
                value={penaCfg.recargoConsumoPct}
                onChange={(e) =>
                  setPenaCfg({ ...penaCfg, recargoConsumoPct: Math.max(0, parseFloat(e.target.value) || 0) })
                }
                className="fs-input w-full px-2.5 py-2 font-mono-num"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                Serie Factura / Próx.
              </label>
              <div className="flex gap-1">
                <input
                  type="text"
                  value={penaCfg.serieFacturaSee}
                  onChange={(e) => setPenaCfg({ ...penaCfg, serieFacturaSee: e.target.value.toUpperCase() })}
                  className="fs-input w-16 px-2 py-2 font-mono-num"
                />
                <input
                  type="number"
                  min="1"
                  value={penaCfg.correlativoFacturaSee}
                  onChange={(e) =>
                    setPenaCfg({ ...penaCfg, correlativoFacturaSee: Math.max(1, parseInt(e.target.value, 10) || 1) })
                  }
                  className="fs-input w-full px-2 py-2 font-mono-num"
                />
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                Serie Boleta / Próx.
              </label>
              <div className="flex gap-1">
                <input
                  type="text"
                  value={penaCfg.serieBoletaSee}
                  onChange={(e) => setPenaCfg({ ...penaCfg, serieBoletaSee: e.target.value.toUpperCase() })}
                  className="fs-input w-16 px-2 py-2 font-mono-num"
                />
                <input
                  type="number"
                  min="1"
                  value={penaCfg.correlativoBoletaSee}
                  onChange={(e) =>
                    setPenaCfg({ ...penaCfg, correlativoBoletaSee: Math.max(1, parseInt(e.target.value, 10) || 1) })
                  }
                  className="fs-input w-full px-2 py-2 font-mono-num"
                />
              </div>
            </div>
            <div className="lg:col-span-6">
              <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                Glosa estándar cuando el cliente solicita comprobante "Por Consumo":
              </label>
              <input
                type="text"
                value={penaCfg.glosaPorConsumo}
                onChange={(e) => setPenaCfg({ ...penaCfg, glosaPorConsumo: e.target.value })}
                className="fs-input w-full px-3 py-2"
              />
            </div>
          </div>
        </div>
      )}

      {/* Sub-navegación de los 6 Módulos del SEE Peña Show */}
      <div className="flex flex-wrap items-center gap-1.5 p-1.5 rounded-2xl bg-[var(--bg-card)] border border-[var(--border-soft)]">
        {(
          [
            { id: 'AUTOMATIZADOR', label: '⚡ 1. Emisión Masiva Cenas (Auto-Piloto)', icon: <Zap className="w-3.5 h-3.5" /> },
            { id: 'SALON', label: '2. Salón & Comandas POS', icon: <UtensilsCrossed className="w-3.5 h-3.5" />, badge: statsSalon.ocupadas },
            { id: 'RESERVAS', label: '3. Agencias & Vouchers', icon: <CalendarClock className="w-3.5 h-3.5" />, badge: reservas.filter((r) => r.estado === 'CONFIRMADA').length },
            { id: 'CARTA', label: '4. Carta & Tarifas', icon: <Music className="w-3.5 h-3.5" /> },
            { id: 'TICKETS', label: '5. Tickets 80mm & SEE', icon: <Receipt className="w-3.5 h-3.5" />, badge: tickets.length },
            { id: 'CIERRE', label: '6. Cierre & Caja', icon: <Wallet className="w-3.5 h-3.5" /> },
          ] as Array<{ id: PenaSubTab; label: string; icon: React.ReactNode; badge?: number }>
        ).map((t) => {
          const active = subTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`cursor-pointer px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition ${
                active ? 'fs-pill-accent shadow-xs' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              {t.icon}
              <span>{t.label}</span>
              {typeof t.badge === 'number' && t.badge > 0 && (
                <span className="text-[10px] px-1.5 py-0.2 rounded-full fs-pill-peach font-mono-num">
                  {t.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* =================================================================== */}
      {/* MÓDULO 0: AUTOMATIZADOR MASIVO DE CENAS (AUTO-PILOTO SUNAT SOL/API) */}
      {/* =================================================================== */}
      {subTab === 'AUTOMATIZADOR' && (
        <AutomatizadorMasivoPena
          emisorGeneral={emisorGeneral}
          onEmitBatchToBandeja={(nuevos) => {
            onRegisterComprobantes(nuevos);
          }}
          onNotify={onNotify}
        />
      )}

      {/* =================================================================== */}
      {/* MÓDULO 1: SALÓN, ZONAS, COMANDA EN VIVO Y EMISOR SEE                */}
      {/* =================================================================== */}
      {subTab === 'SALON' && mesaActiva && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          {/* Izquierda: Mapa de Mesas + Catálogo Rápido POS */}
          <div className="xl:col-span-7 space-y-5">
            {/* Mapa de Zonas y Mesas */}
            <div className="fs-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    onClick={() => setZonaFiltro('TODAS')}
                    className={`cursor-pointer px-2.5 py-1 rounded-lg text-xs font-bold ${
                      zonaFiltro === 'TODAS' ? 'fs-pill-accent' : 'fs-btn-soft'
                    }`}
                  >
                    Todas ({mesas.length})
                  </button>
                  {(Object.keys(ZONAS_SALON_META) as ZonaSalon[]).map((z) => (
                    <button
                      key={z}
                      type="button"
                      onClick={() => setZonaFiltro(z)}
                      className={`cursor-pointer px-2.5 py-1 rounded-lg text-xs font-bold ${
                        zonaFiltro === z ? 'fs-pill-accent' : 'fs-btn-soft'
                      }`}
                    >
                      {ZONAS_SALON_META[z].short}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                {mesasFiltradas.map((m) => {
                  const isSel = m.id === mesaActiva.id;
                  const calcM = calcularTotalesLineasPena(
                    m.lineas,
                    penaCfg.tasaIgvPena,
                    penaCfg.recargoConsumoPct,
                    m.descuentoMonto
                  );
                  const statePill =
                    m.estado === 'OCUPADA'
                      ? 'fs-pill-accent'
                      : m.estado === 'PRECUENTA'
                        ? 'fs-pill-peach'
                        : m.estado === 'RESERVADA'
                          ? 'fs-pill-sky'
                          : 'fs-pill-sage';

                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setSelectedMesaId(m.id)}
                      className={`cursor-pointer p-3 rounded-xl border text-left transition ${
                        isSel
                          ? 'border-2 border-[var(--accent-bg)] bg-[var(--bg-card)] shadow-sm'
                          : 'border-[var(--border-soft)] bg-[var(--bg-inset)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-mono-num font-extrabold text-xs text-[var(--text-primary)]">
                          {m.codigo}
                        </span>
                        <span className={`text-[9px] font-extrabold px-1.5 py-0.5 rounded-full ${statePill}`}>
                          {m.estado}
                        </span>
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)] truncate mt-1">
                        {m.nombre}
                      </div>
                      <div className="flex items-center justify-between mt-2 pt-1.5 border-t border-[var(--border-soft)] text-[11px] font-mono-num">
                        <span className="text-[var(--text-muted)]">
                          {m.paxAdultos > 0 ? `${m.paxAdultos} pax` : `Cap ${m.capacidad}`}
                        </span>
                        <strong style={{ color: calcM.importeTotal > 0 ? 'var(--sage-text)' : 'var(--text-muted)' }}>
                          S/ {formatFixed(calcM.importeTotal)}
                        </strong>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* POS Táctil de Carta Peña Show */}
            <div className="fs-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-extrabold uppercase tracking-wider text-[var(--text-secondary)]">
                  Agregar a {mesaActiva.codigo} ({mesaActiva.usarTarifaAgencia ? 'Tarifa Agencia Activa' : 'Precio Público'})
                </div>
                <div className="relative w-52">
                  <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={busquedaCarta}
                    onChange={(e) => setBusquedaCarta(e.target.value)}
                    placeholder="Buscar plato, bebida..."
                    className="fs-input w-full pl-8 pr-2.5 py-1.5 text-xs"
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {(Object.keys(CATEGORIAS_META) as CategoriaCartaPena[]).map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => {
                      setCatActiva(cat);
                      setBusquedaCarta('');
                    }}
                    className={`cursor-pointer px-3 py-1.5 rounded-xl text-xs font-bold transition ${
                      catActiva === cat && !busquedaCarta ? 'fs-pill-accent' : 'fs-btn-soft'
                    }`}
                  >
                    {CATEGORIAS_META[cat]}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2 max-h-72 overflow-y-auto pt-1">
                {productosFiltrados.map((prod) => {
                  const precioMostrar = mesaActiva.usarTarifaAgencia ? prod.precioAgencia : prod.precioPublico;
                  return (
                    <button
                      key={prod.id}
                      type="button"
                      onClick={() => handleAgregarProductoAMesa(prod)}
                      className="cursor-pointer p-3 rounded-xl fs-inset hover:bg-[var(--bg-hover)] text-left flex flex-col justify-between gap-2 transition"
                    >
                      <div>
                        <div className="text-[10px] font-mono-num text-[var(--text-muted)]">{prod.codigo}</div>
                        <div className="text-xs font-bold text-[var(--text-primary)] leading-snug mt-0.5">
                          {prod.nombre}
                        </div>
                      </div>
                      <div className="flex items-center justify-between w-full pt-1">
                        <span className="text-xs font-extrabold font-mono-num" style={{ color: 'var(--sage-text)' }}>
                          S/ {formatFixed(precioMostrar)}
                        </span>
                        <span className="text-[10px] px-2 py-0.5 rounded-lg fs-pill-accent font-bold">
                          + Agregar
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Derecha: Comanda en Vivo de la Mesa Seleccionada */}
          <div className="xl:col-span-5 fs-card p-5 space-y-4">
            <div className="flex items-start justify-between gap-2 pb-3 border-b border-[var(--border-soft)]">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-base font-extrabold text-[var(--text-primary)]">
                    {mesaActiva.codigo} · {mesaActiva.nombre}
                  </span>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full fs-pill-sky">
                    {ZONAS_SALON_META[mesaActiva.zona].label}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                  Capacidad {mesaActiva.capacidad} personas
                </div>
              </div>

              {mesaActiva.lineas.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    updateMesa(mesaActiva.id, (m) => ({
                      ...m,
                      estado: m.estado === 'PRECUENTA' ? 'OCUPADA' : 'PRECUENTA',
                    }))
                  }
                  className="cursor-pointer px-2.5 py-1 rounded-lg fs-pill-peach text-[11px] font-bold"
                >
                  {mesaActiva.estado === 'PRECUENTA' ? 'Reabrir Cuenta' : 'Marcar Pre-Cuenta'}
                </button>
              )}
            </div>

            {/* Metadatos de Mesa: Pax, Nota Física, Agencia y Tarifa */}
            <div className="grid grid-cols-3 gap-2 text-xs">
              <div>
                <label className="block text-[10px] font-semibold text-[var(--text-muted)] mb-1">Pax Mesa</label>
                <input
                  type="number"
                  min="0"
                  value={mesaActiva.paxAdultos}
                  onChange={(e) =>
                    updateMesa(mesaActiva.id, (m) => ({ ...m, paxAdultos: Math.max(0, parseInt(e.target.value, 10) || 0) }))
                  }
                  className="fs-input w-full px-2.5 py-1.5 font-mono-num text-center"
                />
              </div>
              <div>
                <label className="block text-[10px] font-semibold text-[var(--text-muted)] mb-1">N° Comanda Papel</label>
                <input
                  type="text"
                  value={mesaActiva.notaTalonario}
                  onChange={(e) => updateMesa(mesaActiva.id, (m) => ({ ...m, notaTalonario: e.target.value }))}
                  placeholder="Ej. C-105"
                  className="fs-input w-full px-2.5 py-1.5 font-mono-num"
                />
              </div>
              <div>
                <label className="block text-[10px] font-semibold text-[var(--text-muted)] mb-1">Anfitrión / Mozo</label>
                <input
                  type="text"
                  value={mesaActiva.mozo}
                  onChange={(e) => updateMesa(mesaActiva.id, (m) => ({ ...m, mozo: e.target.value }))}
                  className="fs-input w-full px-2.5 py-1.5"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center text-xs">
              <div className="sm:col-span-7">
                <select
                  value={mesaActiva.agenciaId || ''}
                  onChange={(e) => {
                    const agId = e.target.value || undefined;
                    updateMesa(mesaActiva.id, (m) => ({
                      ...m,
                      agenciaId: agId,
                      usarTarifaAgencia: Boolean(agId),
                    }));
                  }}
                  className="fs-input w-full px-2.5 py-1.5 text-xs"
                >
                  <option value="">Cliente Directo (Sin Agencia)</option>
                  {agencias.map((ag) => (
                    <option key={ag.id} value={ag.id}>
                      Agencia: {ag.nombreComercial} (S/ {ag.tarifaCenaShowPax}/pax)
                    </option>
                  ))}
                </select>
              </div>
              <label className="sm:col-span-5 flex items-center gap-1.5 cursor-pointer text-[11px] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={mesaActiva.usarTarifaAgencia}
                  onChange={(e) =>
                    updateMesa(mesaActiva.id, (m) => ({ ...m, usarTarifaAgencia: e.target.checked }))
                  }
                  className="accent-[var(--accent-bg)]"
                />
                Aplicar tarifa agencia
              </label>
            </div>

            {/* Líneas de Consumo de la Mesa */}
            <div className="space-y-2 max-h-72 overflow-y-auto">
              {mesaActiva.lineas.length === 0 ? (
                <div className="fs-inset p-6 text-center text-xs text-[var(--text-muted)]">
                  Mesa libre. Selecciona paquetes, entradas, platos o bebidas a la izquierda para abrir la comanda.
                </div>
              ) : (
                mesaActiva.lineas.map((lin) => (
                  <div key={lin.id} className="fs-inset p-2.5 space-y-1.5 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-bold text-[var(--text-primary)] leading-snug">{lin.nombre}</span>
                      <button
                        type="button"
                        onClick={() =>
                          updateMesa(mesaActiva.id, (m) => {
                            const rem = m.lineas.filter((x) => x.id !== lin.id);
                            return { ...m, lineas: rem, estado: rem.length ? m.estado : 'LIBRE' };
                          })
                        }
                        className="cursor-pointer p-1 rounded hover:bg-[var(--rose-soft)] shrink-0"
                        style={{ color: 'var(--rose-text)' }}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          min="1"
                          value={lin.cantidad}
                          onChange={(e) =>
                            updateMesa(mesaActiva.id, (m) => ({
                              ...m,
                              lineas: m.lineas.map((x) =>
                                x.id === lin.id ? { ...x, cantidad: Math.max(1, parseInt(e.target.value, 10) || 1) } : x
                              ),
                            }))
                          }
                          className="fs-input w-14 px-2 py-0.5 text-xs font-mono-num text-center"
                        />
                        <span className="text-[var(--text-muted)]">× S/</span>
                        <input
                          type="number"
                          step="0.5"
                          min="0"
                          value={lin.precioUnitario}
                          onChange={(e) =>
                            updateMesa(mesaActiva.id, (m) => ({
                              ...m,
                              lineas: m.lineas.map((x) =>
                                x.id === lin.id ? { ...x, precioUnitario: Math.max(0, parseFloat(e.target.value) || 0) } : x
                              ),
                            }))
                          }
                          className="fs-input w-20 px-2 py-0.5 text-xs font-mono-num text-right"
                        />
                      </div>

                      <div className="flex items-center gap-2">
                        {mesaActiva.agenciaId && (
                          <button
                            type="button"
                            onClick={() =>
                              updateMesa(mesaActiva.id, (m) => ({
                                ...m,
                                lineas: m.lineas.map((x) =>
                                  x.id === lin.id
                                    ? { ...x, pagador: x.pagador === 'AGENCIA' ? 'DIRECTO' : 'AGENCIA' }
                                    : x
                                ),
                              }))
                            }
                            className={`cursor-pointer text-[10px] px-2 py-0.5 rounded font-bold ${
                              lin.pagador === 'AGENCIA' ? 'fs-pill-sky' : 'fs-pill-peach'
                            }`}
                            title="Alternar quién paga este ítem al liquidar"
                          >
                            {lin.pagador === 'AGENCIA' ? 'Voucher Agencia' : 'Extra Directo'}
                          </button>
                        )}
                        <strong className="font-mono-num" style={{ color: 'var(--sage-text)' }}>
                          S/ {formatFixed(lin.cantidad * lin.precioUnitario)}
                        </strong>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Desglose Tributario de la Mesa + Botón Liquidar / Emitir SEE */}
            {calculoMesa && mesaActiva.lineas.length > 0 && (
              <div className="pt-3 border-t border-[var(--border-soft)] space-y-3">
                <div className="fs-inset p-3.5 space-y-1.5 text-xs">
                  <div className="flex justify-between text-[var(--text-secondary)]">
                    <span>Op. Gravada (Sin IGV):</span>
                    <span className="font-mono-num font-bold">S/ {formatFixed(calculoMesa.opGravada)}</span>
                  </div>
                  <div className="flex justify-between text-[var(--text-secondary)]">
                    <span>IGV ({penaCfg.tasaIgvPena}%):</span>
                    <span className="font-mono-num font-bold" style={{ color: 'var(--sky-text)' }}>
                      S/ {formatFixed(calculoMesa.igvTotal)}
                    </span>
                  </div>
                  {calculoMesa.recargoConsumoMonto > 0 && (
                    <div className="flex justify-between text-[var(--text-secondary)]">
                      <span>Recargo Consumo ({penaCfg.recargoConsumoPct}%):</span>
                      <span className="font-mono-num font-bold" style={{ color: 'var(--peach-text)' }}>
                        S/ {formatFixed(calculoMesa.recargoConsumoMonto)}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between pt-1">
                    <span className="text-[11px] text-[var(--text-muted)]">Descuento mesa (S/):</span>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={mesaActiva.descuentoMonto || ''}
                      onChange={(e) =>
                        updateMesa(mesaActiva.id, (m) => ({
                          ...m,
                          descuentoMonto: Math.max(0, parseFloat(e.target.value) || 0),
                        }))
                      }
                      placeholder="0.00"
                      className="fs-input w-24 px-2 py-0.5 text-xs font-mono-num text-right"
                    />
                  </div>
                  <div className="pt-2 border-t border-[var(--border-soft)] flex justify-between items-baseline">
                    <span className="font-extrabold text-[var(--text-primary)]">TOTAL CUENTA:</span>
                    <span className="text-xl font-extrabold font-mono-num" style={{ color: 'var(--sage-text)' }}>
                      S/ {formatFixed(calculoMesa.importeTotal)}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (confirm(`¿Limpiar y liberar ${mesaActiva.codigo} sin emitir comprobante?`)) {
                        updateMesa(mesaActiva.id, (m) => ({
                          ...m,
                          estado: 'LIBRE',
                          paxAdultos: 0,
                          lineas: [],
                          descuentoMonto: 0,
                          agenciaId: undefined,
                        }));
                      }
                    }}
                    className="cursor-pointer py-2.5 px-3 rounded-xl fs-pill-rose text-xs font-bold flex items-center justify-center gap-1"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Liberar
                  </button>
                  <button
                    type="button"
                    onClick={handleAbrirModalCobro}
                    className="col-span-2 fs-btn-sage py-3 px-4 text-xs sm:text-sm flex items-center justify-center gap-2 shadow-sm"
                  >
                    <CreditCard className="w-4 h-4" />
                    Cobrar y Emitir SEE →
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODAL DE LIQUIDACIÓN INTELIGENTE Y EMISIÓN SEE                      */}
      {/* =================================================================== */}
      {showCheckoutModal && mesaActiva && calculoMesa && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="fs-card w-full max-w-2xl p-6 space-y-5 my-8 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-[var(--border-soft)]">
              <div>
                <h3 className="text-base font-extrabold text-[var(--text-primary)]">
                  Emisión Electrónica SEE · {mesaActiva.codigo} (Total {formatMoney(calculoMesa.importeTotal)})
                </h3>
                <p className="text-xs text-[var(--text-muted)]">
                  IGV {penaCfg.tasaIgvPena}% exacto al céntimo · Sincronización directa con Bandeja SUNAT y Ticket 80mm
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCheckoutModal(false)}
                className="fs-btn-soft px-3 py-1.5 text-xs"
              >
                Cerrar
              </button>
            </div>

            {/* Selector de Modalidad de Liquidación */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => setModoLiquidacion('UNICA')}
                className={`cursor-pointer p-3 rounded-xl border text-left text-xs ${
                  modoLiquidacion === 'UNICA' ? 'fs-pill-accent' : 'fs-inset text-[var(--text-secondary)]'
                }`}
              >
                <div className="font-bold">1. Cuenta Única</div>
                <div className="text-[11px] opacity-80">1 Factura o 1 Boleta por todo</div>
              </button>
              <button
                type="button"
                onClick={() => setModoLiquidacion('PARTES_IGUALES')}
                className={`cursor-pointer p-3 rounded-xl border text-left text-xs ${
                  modoLiquidacion === 'PARTES_IGUALES' ? 'fs-pill-accent' : 'fs-inset text-[var(--text-secondary)]'
                }`}
              >
                <div className="font-bold flex items-center gap-1">
                  <Split className="w-3.5 h-3.5" /> 2. Dividir entre N
                </div>
                <div className="text-[11px] opacity-80">Varias boletas iguales exactas</div>
              </button>
              <button
                type="button"
                onClick={() => setModoLiquidacion('AGENCIA_Y_EXTRAS')}
                className={`cursor-pointer p-3 rounded-xl border text-left text-xs ${
                  modoLiquidacion === 'AGENCIA_Y_EXTRAS' ? 'fs-pill-accent' : 'fs-inset text-[var(--text-secondary)]'
                }`}
              >
                <div className="font-bold">3. Agencia + Extras</div>
                <div className="text-[11px] opacity-80">Factura Voucher + Boleta Extras</div>
              </button>
            </div>

            {modoLiquidacion === 'PARTES_IGUALES' && (
              <div className="p-3.5 rounded-xl fs-pill-sky flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-bold">Dividir en:</span>
                  <input
                    type="number"
                    min="2"
                    max="20"
                    value={partesSplit}
                    onChange={(e) => setPartesSplit(Math.max(2, Math.min(20, parseInt(e.target.value, 10) || 2)))}
                    className="fs-input w-16 px-2 py-1 font-mono-num text-center font-bold"
                  />
                  <span>boletas individuales</span>
                </div>
                <div className="font-mono-num font-bold">
                  Cuotas: {splitAmountExactCentavos(calculoMesa.importeTotal, partesSplit).map((c) => `S/ ${formatFixed(c)}`).join(' + ')}
                </div>
              </div>
            )}

            {modoLiquidacion === 'AGENCIA_Y_EXTRAS' && (
              <div className="p-3.5 rounded-xl fs-pill-peach text-xs space-y-1">
                <div className="font-bold">Liquidación Dual Automática:</div>
                <div>
                  • <strong>Factura Electrónica ({penaCfg.serieFacturaSee})</strong> a la Agencia asignada por los ítems marcados <em>Voucher Agencia</em>.
                </div>
                <div>
                  • <strong>Boleta de Venta ({penaCfg.serieBoletaSee})</strong> al cliente abajo indicado por las bebidas/consumos <em>Extra Directo</em>.
                </div>
              </div>
            )}

            {/* Datos del Receptor */}
            <div className="space-y-3 text-xs">
              {modoLiquidacion === 'UNICA' && (
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setTipoComp('03');
                      if (tipoDoc === '6') {
                        setTipoDoc('0');
                        setNumDoc('-');
                        setNombreCli('CLIENTES VARIOS');
                      }
                    }}
                    className={`cursor-pointer py-2.5 px-3 rounded-xl font-bold border ${
                      tipoComp === '03' ? 'fs-pill-sage' : 'fs-btn-soft'
                    }`}
                  >
                    Boleta de Venta ({penaCfg.serieBoletaSee})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTipoComp('01');
                      setTipoDoc('6');
                      if (numDoc === '-') setNumDoc('');
                      if (nombreCli === 'CLIENTES VARIOS') setNombreCli('');
                    }}
                    className={`cursor-pointer py-2.5 px-3 rounded-xl font-bold border ${
                      tipoComp === '01' ? 'fs-pill-sky' : 'fs-btn-soft'
                    }`}
                  >
                    Factura Electrónica ({penaCfg.serieFacturaSee})
                  </button>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                <div className="sm:col-span-4">
                  <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">Documento</label>
                  <select
                    value={tipoComp === '01' && modoLiquidacion === 'UNICA' ? '6' : tipoDoc}
                    disabled={tipoComp === '01' && modoLiquidacion === 'UNICA'}
                    onChange={(e) => {
                      const v = e.target.value as TipoDocIdentidad;
                      setTipoDoc(v);
                      if (v === '0') {
                        setNumDoc('-');
                        setNombreCli('CLIENTES VARIOS');
                      } else if (numDoc === '-') {
                        setNumDoc('');
                        setNombreCli('');
                      }
                    }}
                    className="fs-input w-full px-2.5 py-2"
                  >
                    <option value="0">Clientes Varios (&lt; S/ 700)</option>
                    <option value="1">DNI (8 dígitos)</option>
                    <option value="7">Pasaporte (Turista Ext.)</option>
                    <option value="4">Carnet Extranjería</option>
                    <option value="6">RUC (11 dígitos)</option>
                  </select>
                </div>
                <div className="sm:col-span-8">
                  <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                    Número RUC / DNI / Pasaporte
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={numDoc}
                      onChange={(e) => setNumDoc(e.target.value)}
                      className="fs-input w-full px-3 py-2 font-mono-num"
                    />
                    {(tipoDoc === '6' || tipoDoc === '1' || tipoComp === '01') && (
                      <button
                        type="button"
                        onClick={handleConsultarDocCheckout}
                        disabled={lookupLoading}
                        className="cursor-pointer px-3 py-2 rounded-xl fs-pill-sky font-bold shrink-0"
                      >
                        {lookupLoading ? '...' : 'Consultar'}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                    Razón Social / Nombre Cliente
                  </label>
                  <input
                    type="text"
                    value={nombreCli}
                    onChange={(e) => setNombreCli(e.target.value)}
                    className="fs-input w-full px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                    Glosa en Comprobante
                  </label>
                  <select
                    value={modoGlosa}
                    onChange={(e) => setModoGlosa(e.target.value as 'DETALLADO' | 'POR_CONSUMO')}
                    className="fs-input w-full px-3 py-2 font-semibold"
                  >
                    <option value="DETALLADO">Detallar cada plato, entrada y bebida</option>
                    <option value="POR_CONSUMO">Consolidar en 1 línea ("Por Consumo")</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">Medio de Pago</label>
                  <select
                    value={medioPago}
                    onChange={(e) => setMedioPago(e.target.value as MedioPagoPena)}
                    className="fs-input w-full px-3 py-2"
                  >
                    {(Object.keys(MEDIOS_PAGO_META) as MedioPagoPena[]).map((mp) => (
                      <option key={mp} value={mp}>
                        {MEDIOS_PAGO_META[mp]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-[var(--text-muted)] mb-1">
                    N° Operación POS / Yape / Voucher (Opcional)
                  </label>
                  <input
                    type="text"
                    value={refPago}
                    onChange={(e) => setRefPago(e.target.value)}
                    placeholder="Ej. OP-48291"
                    className="fs-input w-full px-3 py-2 font-mono-num"
                  />
                </div>
              </div>
            </div>

            {calculoMesa.importeTotal >= 700 && tipoComp === '03' && tipoDoc === '0' && modoLiquidacion === 'UNICA' && (
              <div className="p-3 rounded-xl fs-pill-rose text-xs flex items-center gap-2 font-semibold">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                Atención SUNAT: Para boletas ≥ S/ 700.00 es obligatorio ingresar DNI, Pasaporte o dividir la cuenta.
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-[var(--border-soft)]">
              <button
                type="button"
                onClick={() => handleConfirmarEmisionSee(false)}
                className="fs-btn-primary py-3 px-4 text-xs sm:text-sm flex items-center justify-center gap-2"
              >
                <CheckCircle2 className="w-4 h-4" />
                Registrar Comprobante SEE
              </button>
              <button
                type="button"
                onClick={() => handleConfirmarEmisionSee(true)}
                className="fs-btn-sage py-3 px-4 text-xs sm:text-sm flex items-center justify-center gap-2 shadow-sm"
              >
                <Printer className="w-4 h-4" />
                Emitir + Descargar Ticket 80mm PDF
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MÓDULO 2: RESERVAS DE GRUPOS Y AGENCIAS TURÍSTICAS                  */}
      {/* =================================================================== */}
      {subTab === 'RESERVAS' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Reservas / Vouchers */}
          <div className="lg:col-span-7 space-y-4">
            <form onSubmit={handleCrearReserva} className="fs-card p-5 space-y-3">
              <h3 className="text-sm font-bold text-[var(--text-primary)] flex items-center gap-2">
                <CalendarClock className="w-4 h-4" style={{ color: 'var(--accent-text)' }} />
                Nueva Reserva / Voucher de Grupo Show
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                <div>
                  <label className="block text-[11px] text-[var(--text-muted)] mb-1">Fecha Función</label>
                  <input
                    type="date"
                    value={resFecha}
                    onChange={(e) => setResFecha(e.target.value)}
                    className="fs-input w-full px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-[var(--text-muted)] mb-1">Hora</label>
                  <input
                    type="time"
                    value={resHora}
                    onChange={(e) => setResHora(e.target.value)}
                    className="fs-input w-full px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-[var(--text-muted)] mb-1">Código File / Voucher</label>
                  <input
                    type="text"
                    value={resFile}
                    onChange={(e) => setResFile(e.target.value)}
                    placeholder="FILE-402"
                    className="fs-input w-full px-2.5 py-1.5 font-mono-num"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-[var(--text-muted)] mb-1">Mesa Sugerida</label>
                  <select
                    value={resMesaId}
                    onChange={(e) => setResMesaId(e.target.value)}
                    className="fs-input w-full px-2.5 py-1.5"
                  >
                    <option value="">Automática</option>
                    {mesas.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.codigo} (Cap {m.capacidad})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 text-xs items-end">
                <div className="sm:col-span-4">
                  <label className="block text-[11px] text-[var(--text-muted)] mb-1">Agencia Turística</label>
                  <select
                    value={resAgenciaId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setResAgenciaId(id);
                      const ag = agencias.find((a) => a.id === id);
                      if (ag) setResTarifa(ag.tarifaCenaShowPax);
                    }}
                    className="fs-input w-full px-2.5 py-1.5"
                  >
                    <option value="">Reserva Directa</option>
                    {agencias.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.nombreComercial}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-4">
                  <label className="block text-[11px] text-[var(--text-muted)] mb-1">Nombre Grupo / Pasajero</label>
                  <input
                    type="text"
                    value={resGrupo}
                    onChange={(e) => setResGrupo(e.target.value)}
                    placeholder="Ej. Grupo Europa 10p"
                    className="fs-input w-full px-2.5 py-1.5"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-[11px] text-[var(--text-muted)] mb-1">Pax Pagantes</label>
                  <input
                    type="number"
                    min="1"
                    value={resPax}
                    onChange={(e) => setResPax(Math.max(1, parseInt(e.target.value, 10) || 1))}
                    className="fs-input w-full px-2 py-1.5 font-mono-num text-center"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-[11px] text-[var(--text-muted)] mb-1">S/ × Pax</label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={resTarifa}
                    onChange={(e) => setResTarifa(Math.max(0, parseFloat(e.target.value) || 0))}
                    className="fs-input w-full px-2 py-1.5 font-mono-num text-right"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between pt-1">
                <span className="text-xs text-[var(--text-muted)]">
                  Total estimado reserva:{' '}
                  <strong className="font-mono-num" style={{ color: 'var(--sage-text)' }}>
                    S/ {formatFixed(resPax * resTarifa)}
                  </strong>
                </span>
                <button type="submit" className="fs-btn-primary px-4 py-2 text-xs flex items-center gap-1.5">
                  <Plus className="w-3.5 h-3.5" /> Registrar Reserva
                </button>
              </div>
            </form>

            {/* Lista de Reservas + Liquidación Consolidada */}
            <div className="fs-card p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[var(--text-primary)]">
                  Vouchers y Reservas Programadas ({reservas.length})
                </h3>
                {selectedVoucherIds.length > 0 && (
                  <button
                    type="button"
                    onClick={handleLiquidarVouchersSeleccionados}
                    className="fs-btn-sage px-3.5 py-1.5 text-xs flex items-center gap-1.5"
                  >
                    <Layers className="w-3.5 h-3.5" />
                    Consolidar {selectedVoucherIds.length} Voucher(s) en 1 Factura
                  </button>
                )}
              </div>

              <div className="space-y-2">
                {reservas.length === 0 ? (
                  <p className="text-xs text-[var(--text-muted)] text-center py-6">
                    Sin reservas registradas. Crea una arriba o presiona "Simular Noche de Show".
                  </p>
                ) : (
                  reservas.map((r) => {
                    const ag = agencias.find((a) => a.id === r.agenciaId);
                    const checked = selectedVoucherIds.includes(r.id);
                    return (
                      <div key={r.id} className="fs-inset p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div className="flex items-start gap-2.5">
                          {r.agenciaId && r.estado !== 'LIQUIDADA' && (
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setSelectedVoucherIds((prev) =>
                                  prev.includes(r.id) ? prev.filter((x) => x !== r.id) : [...prev, r.id]
                                )
                              }
                              className="mt-1 accent-[var(--accent-bg)]"
                            />
                          )}
                          <div>
                            <div className="font-bold text-[var(--text-primary)]">
                              <span className="font-mono-num mr-1.5" style={{ color: 'var(--accent-text)' }}>
                                {r.codigoFile}
                              </span>
                              {r.nombreGrupo}
                            </div>
                            <div className="text-[11px] text-[var(--text-muted)]">
                              {r.fechaFuncion} {r.turnoHora} · {ag ? ag.nombreComercial : 'Directo'} ·{' '}
                              <strong>{r.paxConfirmados} pax</strong> × S/ {formatFixed(r.tarifaPorPax)} ={' '}
                              <strong style={{ color: 'var(--sage-text)' }}>
                                S/ {formatFixed(r.paxConfirmados * r.tarifaPorPax)}
                              </strong>
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2">
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                              r.estado === 'LIQUIDADA'
                                ? 'fs-pill-sage'
                                : r.estado === 'EN_SALON'
                                  ? 'fs-pill-accent'
                                  : 'fs-pill-sky'
                            }`}
                          >
                            {r.estado}
                          </span>
                          {r.estado === 'CONFIRMADA' && (
                            <button
                              type="button"
                              onClick={() => handleAbrirMesaDesdeReserva(r)}
                              className="fs-btn-primary px-2.5 py-1 text-[11px]"
                            >
                              Ingresar a Salón →
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          {/* Directorio de Agencias Turísticas */}
          <div className="lg:col-span-5 fs-card p-5 space-y-4">
            <h3 className="text-sm font-bold text-[var(--text-primary)] flex items-center gap-2">
              <Users className="w-4 h-4" style={{ color: 'var(--accent-text)' }} />
              Convenios con Agencias de Viajes ({agencias.length})
            </h3>

            <form onSubmit={handleCrearAgencia} className="fs-inset p-3.5 space-y-2.5 text-xs">
              <input
                type="text"
                value={agRuc}
                onChange={(e) => setAgRuc(e.target.value)}
                placeholder="RUC Agencia (11 dígitos)"
                className="fs-input w-full px-2.5 py-1.5 font-mono-num"
              />
              <input
                type="text"
                value={agRazon}
                onChange={(e) => setAgRazon(e.target.value)}
                placeholder="Razón Social Oficial"
                className="fs-input w-full px-2.5 py-1.5"
              />
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="text"
                  value={agComercial}
                  onChange={(e) => setAgComercial(e.target.value)}
                  placeholder="Alias corto"
                  className="fs-input px-2.5 py-1.5"
                />
                <input
                  type="number"
                  value={agTarifa}
                  onChange={(e) => setAgTarifa(e.target.value)}
                  placeholder="Tarifa S/"
                  className="fs-input px-2.5 py-1.5 font-mono-num"
                />
                <select
                  value={agCondicion}
                  onChange={(e) => setAgCondicion(e.target.value as 'CONTADO' | 'CREDITO')}
                  className="fs-input px-2 py-1.5"
                >
                  <option value="CREDITO">Crédito</option>
                  <option value="CONTADO">Contado</option>
                </select>
              </div>
              <button type="submit" className="fs-btn-primary w-full py-2 text-xs">
                + Guardar Agencia aliada
              </button>
            </form>

            <div className="space-y-2 max-h-80 overflow-y-auto">
              {agencias.map((ag) => (
                <div key={ag.id} className="fs-inset p-3 flex items-center justify-between gap-2 text-xs">
                  <div>
                    <div className="font-bold text-[var(--text-primary)]">{ag.nombreComercial}</div>
                    <div className="text-[11px] font-mono-num text-[var(--text-muted)]">
                      RUC {ag.ruc} · Pactado: <strong>S/ {formatFixed(ag.tarifaCenaShowPax)}/pax</strong> ({ag.condicionPago})
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAgencias((prev) => prev.filter((x) => x.id !== ag.id))}
                    className="cursor-pointer p-1.5 rounded hover:bg-[var(--rose-soft)]"
                    style={{ color: 'var(--rose-text)' }}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MÓDULO 3: CARTA Y DOBLE TARIFARIO (PÚBLICO VS AGENCIA)              */}
      {/* =================================================================== */}
      {subTab === 'CARTA' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <form onSubmit={handleCrearProductoCarta} className="lg:col-span-4 fs-card p-5 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-[var(--text-primary)]">Nuevo Plato / Paquete / Bebida</h3>
            <div>
              <label className="block text-[11px] text-[var(--text-muted)] mb-1">Categoría</label>
              <select
                value={pCat}
                onChange={(e) => setPCat(e.target.value as CategoriaCartaPena)}
                className="fs-input w-full px-3 py-2"
              >
                {(Object.keys(CATEGORIAS_META) as CategoriaCartaPena[]).map((c) => (
                  <option key={c} value={c}>
                    {CATEGORIAS_META[c]}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block text-[11px] text-[var(--text-muted)] mb-1">Código</label>
                <input
                  type="text"
                  value={pCodigo}
                  onChange={(e) => setPCodigo(e.target.value)}
                  placeholder="BAR-05"
                  className="fs-input w-full px-2.5 py-2 font-mono-num"
                />
              </div>
              <div className="col-span-2">
                <label className="block text-[11px] text-[var(--text-muted)] mb-1">Nombre en Comprobante</label>
                <input
                  type="text"
                  value={pNombre}
                  onChange={(e) => setPNombre(e.target.value)}
                  placeholder="Ej. Maracuyá Sour"
                  className="fs-input w-full px-2.5 py-2"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] font-bold text-[var(--text-secondary)] mb-1">
                  Precio Público c/IGV (S/)
                </label>
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  value={pPub}
                  onChange={(e) => setPPub(e.target.value)}
                  placeholder="32.00"
                  className="fs-input w-full px-2.5 py-2 font-mono-num"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold mb-1" style={{ color: 'var(--sky-text)' }}>
                  Tarifa Agencia c/IGV (S/)
                </label>
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  value={pAg}
                  onChange={(e) => setPAg(e.target.value)}
                  placeholder="28.00"
                  className="fs-input w-full px-2.5 py-2 font-mono-num"
                />
              </div>
            </div>
            <button type="submit" className="fs-btn-sage w-full py-2.5 text-xs">
              + Agregar a la Carta SEE
            </button>
          </form>

          <div className="lg:col-span-8 fs-card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-[var(--bg-inset)] text-[var(--text-muted)] uppercase border-b border-[var(--border-soft)]">
                  <tr>
                    <th className="p-3">Código</th>
                    <th className="p-3">Producto / Paquete</th>
                    <th className="p-3">Categoría</th>
                    <th className="p-3 text-right">P. Público</th>
                    <th className="p-3 text-right">Tarifa Agencia</th>
                    <th className="p-3 text-right">Acción</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-soft)]">
                  {carta.map((prod) => (
                    <tr key={prod.id} className="hover:bg-[var(--bg-hover)]">
                      <td className="p-3 font-mono-num text-[var(--text-muted)]">{prod.codigo}</td>
                      <td className="p-3 font-bold text-[var(--text-primary)]">{prod.nombre}</td>
                      <td className="p-3 text-[var(--text-secondary)]">{CATEGORIAS_META[prod.categoria]}</td>
                      <td className="p-3 text-right font-mono-num font-bold whitespace-nowrap" style={{ color: 'var(--sage-text)' }}>
                        S/ {formatFixed(prod.precioPublico)}
                      </td>
                      <td className="p-3 text-right font-mono-num font-bold whitespace-nowrap" style={{ color: 'var(--sky-text)' }}>
                        S/ {formatFixed(prod.precioAgencia)}
                      </td>
                      <td className="p-3 text-right">
                        <button
                          type="button"
                          onClick={() => setCarta((prev) => prev.filter((x) => x.id !== prod.id))}
                          className="cursor-pointer p-1.5 rounded hover:bg-[var(--rose-soft)]"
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

      {/* =================================================================== */}
      {/* MÓDULO 4: HISTORIAL DE TICKETS 80MM, QR SUNAT Y ENVÍO SEE-SOL       */}
      {/* =================================================================== */}
      {subTab === 'TICKETS' && (
        <div className="fs-card overflow-hidden">
          <div className="p-4 border-b border-[var(--border-soft)] flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-[var(--text-primary)]">
                Comprobantes Emitidos desde el SEE Peña Show ({tickets.length})
              </h3>
              <p className="text-xs text-[var(--text-muted)]">
                Reimprima Tickets Térmicos 80mm con QR SUNAT, descargue XML UBL 2.1 o abra en el asistente Portal SOL.
              </p>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[var(--bg-inset)] text-[var(--text-muted)] uppercase border-b border-[var(--border-soft)]">
                <tr>
                  <th className="p-3">Serie-Número</th>
                  <th className="p-3">Mesa / Pax</th>
                  <th className="p-3">Cliente</th>
                  <th className="p-3">Medio Pago</th>
                  <th className="p-3 text-right">Base / IGV</th>
                  <th className="p-3 text-right">Total</th>
                  <th className="p-3 text-right">Acciones SEE</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-soft)]">
                {tickets.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="p-8 text-center text-[var(--text-muted)]">
                      Aún no hay tickets emitidos en esta función. Liquide una mesa en <strong>1. Salón & Comandas POS</strong>.
                    </td>
                  </tr>
                ) : (
                  tickets.map((tk) => {
                    const compMatch = comprobantesGlobales.find((c) => c.id === tk.comprobanteId);
                    return (
                      <tr key={tk.id} className="hover:bg-[var(--bg-hover)]">
                        <td className="p-3 font-mono-num">
                          <div className="font-bold text-[var(--text-primary)]">{tk.serieNumero}</div>
                          <div className="text-[10px] text-[var(--text-muted)]">
                            {new Date(tk.fechaHora).toLocaleTimeString('es-PE', {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </div>
                        </td>
                        <td className="p-3">
                          <div className="font-bold">{tk.mesaCodigo}</div>
                          <div className="text-[10px] text-[var(--text-muted)]">{tk.pax} pax</div>
                        </td>
                        <td className="p-3 max-w-[200px]">
                          <div className="font-semibold truncate">{tk.clienteNombre}</div>
                          <div className="text-[11px] font-mono-num text-[var(--text-muted)]">{tk.clienteDoc}</div>
                        </td>
                        <td className="p-3 text-[11px]">{MEDIOS_PAGO_META[tk.medioPago]}</td>
                        <td className="p-3 text-right font-mono-num">
                          <div>B: {formatFixed(tk.opGravada)}</div>
                          <div className="text-[10px]" style={{ color: 'var(--sky-text)' }}>
                            I ({tk.tasaIgv}%): {formatFixed(tk.igv)}
                          </div>
                        </td>
                        <td className="p-3 text-right font-mono-num font-extrabold" style={{ color: 'var(--sage-text)' }}>
                          S/ {formatFixed(tk.importeTotal)}
                        </td>
                        <td className="p-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            {compMatch && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const blob = generateTicket80mmPdfBlob(compMatch, penaCfg, emisorGeneral, tk);
                                    triggerDownload(blob, `Ticket_80mm_${tk.serieNumero}.pdf`);
                                  }}
                                  className="cursor-pointer px-2.5 py-1.5 rounded-lg fs-pill-sage text-[11px] font-bold flex items-center gap-1"
                                  title="Descargar Ticket Térmico 80mm con QR SUNAT"
                                >
                                  <Printer className="w-3.5 h-3.5" /> 80mm
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const xml = generateUbl21Xml(compMatch, emisorGeneral);
                                    triggerDownload(
                                      new Blob([xml], { type: 'application/xml' }),
                                      `${tk.serieNumero}.xml`
                                    );
                                  }}
                                  className="cursor-pointer p-1.5 rounded-lg fs-pill-sky"
                                  title="Descargar XML UBL 2.1"
                                >
                                  <Code2 className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onJumpToEmitSol(compMatch.id)}
                                  className="cursor-pointer p-1.5 rounded-lg fs-pill-accent"
                                  title="Abrir en Asistente Portal SUNAT SOL"
                                >
                                  <Rocket className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MÓDULO 5: CIERRE DE FUNCIÓN, PAX Y ARQUEO DE CAJA                   */}
      {/* =================================================================== */}
      {subTab === 'CIERRE' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-extrabold text-[var(--text-primary)]">
                Cierre de Función y Arqueo de Caja SEE
              </h3>
              <p className="text-xs text-[var(--text-muted)]">
                Consolidado de ventas, medios de pago, liquidaciones de agencias e impuestos de la jornada.
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => exportCierreFuncionPenaExcel(tickets, agencias, penaCfg)}
                className="fs-btn-sage px-4 py-2 text-xs flex items-center gap-1.5"
              >
                <FileSpreadsheet className="w-4 h-4" />
                Exportar Cierre de Función (.xlsx)
              </button>
              {tickets.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    if (confirm('¿Iniciar nueva jornada limpiando el arqueo de tickets de esta función? (Los comprobantes ya registrados en tu Bandeja General se conservan).')) {
                      setTickets([]);
                    }
                  }}
                  className="cursor-pointer px-3 py-2 rounded-xl fs-pill-rose text-xs font-bold"
                >
                  Reiniciar Turno
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="p-4 rounded-2xl fs-pill-sage">
              <div className="text-[11px] font-bold uppercase">Total Venta Función</div>
              <div className="text-2xl font-extrabold font-mono-num mt-1">
                S/ {formatFixed(kpisCierre.totalRecaudado)}
              </div>
              <div className="text-[11px] mt-0.5">
                {kpisCierre.facturas} Facturas · {kpisCierre.boletas} Boletas
              </div>
            </div>

            <div className="fs-card p-4">
              <div className="text-[11px] font-bold uppercase text-[var(--text-muted)]">Asistencia & Ticket Prom.</div>
              <div className="text-2xl font-extrabold font-mono-num text-[var(--text-primary)] mt-1">
                {kpisCierre.totalPax} <span className="text-xs font-semibold">pax</span>
              </div>
              <div className="text-[11px] text-[var(--text-muted)] mt-0.5 font-mono-num">
                Promedio: S/ {formatFixed(kpisCierre.ticketPromedioPax)} / pax
              </div>
            </div>

            <div className="fs-card p-4">
              <div className="text-[11px] font-bold uppercase text-[var(--text-muted)]">Base Imponible Neta</div>
              <div className="text-2xl font-extrabold font-mono-num text-[var(--text-primary)] mt-1">
                S/ {formatFixed(kpisCierre.totalGravada)}
              </div>
              <div className="text-[11px] text-[var(--text-muted)] mt-0.5">Venta limpia sin impuestos</div>
            </div>

            <div className="p-4 rounded-2xl fs-pill-sky">
              <div className="text-[11px] font-bold uppercase">IGV + Recargo Función</div>
              <div className="text-2xl font-extrabold font-mono-num mt-1">
                S/ {formatFixed(kpisCierre.totalIgv)}
              </div>
              <div className="text-[11px] mt-0.5 font-mono-num">
                Recargo Consumo: S/ {formatFixed(kpisCierre.totalRecargo)}
              </div>
            </div>
          </div>

          {/* Tabla de Arqueo por Medio de Pago */}
          <div className="fs-card p-5 space-y-3">
            <h4 className="text-sm font-bold text-[var(--text-primary)]">
              Desglose de Arqueo por Medio de Pago
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {(Object.keys(MEDIOS_PAGO_META) as MedioPagoPena[]).map((mp) => {
                const row = kpisCierre.porMedio.get(mp) || { count: 0, total: 0 };
                return (
                  <div key={mp} className="fs-inset p-3.5 flex items-center justify-between">
                    <div>
                      <div className="text-xs font-bold text-[var(--text-primary)]">{MEDIOS_PAGO_META[mp]}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">{row.count} operación(es)</div>
                    </div>
                    <div className="text-base font-extrabold font-mono-num" style={{ color: 'var(--sage-text)' }}>
                      S/ {formatFixed(row.total)}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
