import fs from 'node:fs';
import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import {
  calculateComprobante,
  evaluateSafeMathExpr,
  numeroALetrasSunat,
  roundSunat,
  simulateSunatDecimals,
} from '../src/lib/sunatMath';
import {
  validarComprobanteSunat,
  validarDniPeru,
  validarRucPeru,
} from '../src/lib/sunatValidators';
import { parseSunatText } from '../src/lib/sunatPdfParser';
import { auditSunatPdfBatch, buildCorrectedComprobanteFromAudit } from '../src/lib/pdfAuditor';
import {
  buildComprobanteFromLineasPena,
  buildFacturaConsolidadaAgencia,
  createInitialMesas,
  DEFAULT_AGENCIAS_PENA,
  DEFAULT_CONFIG_PENA,
  splitAmountExactCentavos,
} from '../src/lib/penaShowEngine';
import {
  convertirLoteCenasAComprobantes,
  DEFAULT_BATCH_CENAS_CONFIG,
  importarExcelRelacionCenas,
  parsearTextoRelacionCenas,
} from '../src/lib/penaBatchAutomatizador';
import { readAllSheetsNormalized } from '../src/lib/universalSpreadsheetParser';
import { buildAutoPilotoQueue } from '../src/lib/sunatSolExtensionBuilder';
import {
  buildLiquidacionExcelBuffer,
  computeLiquidacionGeneral,
  type LiquidacionParams,
  type LiquidacionRawEntry,
} from '../src/lib/pdfLiquidacionEngine';
import {
  buildCleanPdfFileName,
  getFechaJerarquia,
  resolveFolderPaths,
} from '../src/lib/folderOrganizer';
import { parseBulkLines } from '../src/lib/bulkParser';
import { generateUbl21Xml } from '../src/lib/sunatUblXml';
import { DEFAULT_CONFIG } from '../src/lib/storage';
import type { ComprobanteRecord } from '../src/types/sunat';

function makeBaseRec(overrides: Partial<ComprobanteRecord> = {}): ComprobanteRecord {
  return {
    id: 'test-1',
    notaInterna: 'N-001',
    tipoComprobante: '01',
    fechaConsumo: '2026-11-18',
    fechaEmisionSunat: '2026-11-22',
    serieSunat: 'E001',
    numeroSunat: '000045',
    tipoDocCliente: '6',
    numeroDocCliente: '20100047218',
    razonSocialCliente: 'PERU TOURS S.A.C.',
    direccionCliente: 'Lima',
    emailCliente: '',
    moneda: 'PEN',
    tipoCambio: 3.75,
    modoCalculo: 'INCLUYE_IGV',
    tasaIgv: 18,
    recargoConsumoPct: 0,
    descuentoGlobal: 0,
    formaPago: 'CONTADO',
    incluirRefFechaEnDesc: true,
    observaciones: '',
    items: [
      {
        id: 'i1',
        unidad: 'ZZ',
        descripcion: 'Servicio Profesional',
        cantidad: 1,
        montoIngresado: 100,
        esTotalLinea: true,
        afectacion: '10',
      },
    ],
    estado: 'PENDIENTE',
    creadoEn: '2026-11-22T00:00:00Z',
    actualizadoEn: '2026-11-22T00:00:00Z',
    ...overrides,
  };
}

describe('Motor Matemático SUNAT Perú (sunatMath)', () => {
  it('resuelve el clásico redondeo trampa de S/ 100.00 al 18% en Portal SUNAT SOL sin descuadre de S/ 0.01', () => {
    const calc = calculateComprobante(makeBaseRec({ tasaIgv: 18 }));
    expect(calc.opGravada).toBe(84.75);
    expect(calc.igvTotal).toBe(15.25);
    expect(calc.importeTotal).toBe(100.0);
    expect(calc.cuadreExacto).toBe(true);

    // Verificar que el Valor Unitario entregado para Portal SOL realmente da 100.00 y NO 100.01
    const vuNum = parseFloat(calc.items[0].valorUnitarioSunatStr);
    expect(roundSunat(vuNum, 2)).toBe(84.75);
    expect(roundSunat(vuNum * 0.18, 2)).toBe(15.25);
    expect(roundSunat(roundSunat(vuNum, 2) + roundSunat(vuNum * 0.18, 2), 2)).toBe(100.0);
  });

  it('calcula exactamente tasa MYPE Restaurantes 2026 (10.5% — Ley 31556) manteniendo el total de S/ 250.00', () => {
    const rec = makeBaseRec({
      tasaIgv: 10.5,
      modoCalculo: 'INCLUYE_IGV',
      items: [
        {
          id: 'i1',
          unidad: 'ZZ',
          descripcion: 'Consumo General',
          cantidad: 1,
          montoIngresado: 250,
          esTotalLinea: true,
          afectacion: '10',
        },
      ],
    });
    const calc = calculateComprobante(rec);
    expect(calc.opGravada).toBe(226.24);
    expect(calc.igvTotal).toBe(23.76);
    expect(calc.importeTotal).toBe(250.0);
    expect(calc.cuadreExacto).toBe(true);
  });

  it('soporta modo Monto Neto (+ Sumar 18% IGV encima)', () => {
    const rec = makeBaseRec({
      modoCalculo: 'MAS_IGV',
      tasaIgv: 18,
      items: [
        {
          id: 'i1',
          unidad: 'ZZ',
          descripcion: 'Reserva Privada',
          cantidad: 1,
          montoIngresado: 1200,
          esTotalLinea: true,
          afectacion: '10',
        },
      ],
    });
    const calc = calculateComprobante(rec);
    expect(calc.opGravada).toBe(1200.0);
    expect(calc.igvTotal).toBe(216.0);
    expect(calc.importeTotal).toBe(1416.0);
  });

  it('calcula Recargo al Consumo (Ley 25988) sin gravarlo con IGV', () => {
    const rec = makeBaseRec({
      modoCalculo: 'MAS_IGV',
      tasaIgv: 18,
      recargoConsumoPct: 10,
      items: [
        {
          id: 'i1',
          unidad: 'ZZ',
          descripcion: 'Cena',
          cantidad: 1,
          montoIngresado: 200,
          esTotalLinea: true,
          afectacion: '10',
        },
      ],
    });
    const calc = calculateComprobante(rec);
    expect(calc.opGravada).toBe(200);
    expect(calc.igvTotal).toBe(36);
    expect(calc.recargoConsumoMonto).toBe(20);
    expect(calc.importeTotal).toBe(256);
  });

  it('convierte montos a letras en formato SUNAT', () => {
    expect(numeroALetrasSunat(100, 'PEN')).toBe('SON: CIEN Y 00/100 SOLES');
    expect(numeroALetrasSunat(250.5, 'PEN')).toBe('SON: DOSCIENTOS CINCUENTA Y 50/100 SOLES');
    expect(numeroALetrasSunat(1000, 'USD')).toBe('SON: MIL Y 00/100 DÓLARES AMERICANOS');
  });

  it('evalúa expresiones matemáticas de calculadora y simula cuadre con 2, 3, 4 y 6 decimales', () => {
    expect(evaluateSafeMathExpr('120 + 85 + 45')).toBe(250);
    expect(evaluateSafeMathExpr('3 * 80 + 25')).toBe(265);
    expect(evaluateSafeMathExpr('(50 + 30) * 2')).toBe(160);

    const vu100 = 100 / 1.18;
    const chk2 = simulateSunatDecimals(vu100, 1, 0.18, 100, 2);
    const chk3 = simulateSunatDecimals(vu100, 1, 0.18, 100, 3);
    const chk4 = simulateSunatDecimals(vu100, 1, 0.18, 100, 4);
    const chk6 = simulateSunatDecimals(vu100, 1, 0.18, 100, 6);

    expect(chk2.cuadraExacto).toBe(false);
    expect(chk2.totalSunat).toBe(100.01);
    expect(chk3.vuStr).toBe('84.746');
    expect(chk3.cuadraExacto).toBe(true);
    expect(chk4.vuStr).toBe('84.7458');
    expect(chk4.cuadraExacto).toBe(true);
    expect(chk6.vuStr).toBe('84.745763');
    expect(chk6.cuadraExacto).toBe(true);
  });
});

describe('Validadores Tributarios SUNAT Perú (sunatValidators)', () => {
  it('valida RUC oficial Módulo 11 y rechaza dígitos alterados', () => {
    expect(validarRucPeru('20100047218').valido).toBe(true);
    expect(validarRucPeru('20131312955').valido).toBe(true);
    expect(validarRucPeru('20100047219').valido).toBe(false);
    expect(validarRucPeru('99100047218').valido).toBe(false);
    expect(validarDniPeru('45891234').valido).toBe(true);
    expect(validarDniPeru('1234').valido).toBe(false);
  });

  it('detecta Boleta >= S/ 700 sin identificación del cliente (Regla SUNAT)', () => {
    const boletaAltaSinDoc = makeBaseRec({
      tipoComprobante: '03',
      tipoDocCliente: '0',
      numeroDocCliente: '-',
      razonSocialCliente: 'CLIENTES VARIOS',
      items: [
        {
          id: 'i1',
          unidad: 'ZZ',
          descripcion: 'Cena',
          cantidad: 1,
          montoIngresado: 750,
          esTotalLinea: true,
          afectacion: '10',
        },
      ],
    });
    const alertas = validarComprobanteSunat(boletaAltaSinDoc, [boletaAltaSinDoc], '2026-11-22');
    expect(alertas.some((a) => a.codigo === 'BOLETA_MAYOR_700')).toBe(true);
  });

  it('advierte cuando la Fecha de Emisión SUNAT supera los 2 días calendario de Portal SOL', () => {
    const antigua = makeBaseRec({ fechaEmisionSunat: '2026-11-10' });
    const alertas = validarComprobanteSunat(antigua, [antigua], '2026-11-22');
    expect(alertas.some((a) => a.codigo === 'FECHA_SOL_FUERA_DE_PLAZO')).toBe(true);
  });
});

describe('Lector de PDFs SUNAT, Carpetas Multi-Nivel, Bulk y UBL XML', () => {
  it('extrae Serie, Fecha, RUC, Cliente y Totales desde texto de PDF Portal SUNAT SOL', () => {
    const samplePdfText = `
      CORPORACION COMERCIAL DEMO S.A.C.
      RUC: 20601234561
      FACTURA ELECTRÓNICA
      E001-000142
      Fecha de Emisión : 18/11/2026
      Señor(es) : SERVICIOS LOGISTICOS ANDINOS S.A.C.
      RUC : 20131312955
      Tipo de Moneda : SOLES
      Sub Total Ventas : S/ 381.36
      IGV : S/ 68.64
      Importe Total : S/ 450.00
    `;
    const parsed = parseSunatText(samplePdfText, 'PDF-FACTURA-E001-142.pdf');
    expect(parsed.tipoComprobante).toBe('01');
    expect(parsed.serie).toBe('E001');
    expect(parsed.numero).toBe('142');
    expect(parsed.fechaEmision).toBe('2026-11-18');
    expect(parsed.docCliente).toBe('20131312955');
    expect(parsed.razonSocialCliente).toBe('SERVICIOS LOGISTICOS ANDINOS S.A.C.');
    expect(parsed.total).toBe(450);
    expect(parsed.igv).toBe(68.64);
    expect(parsed.esOficialSunat).toBe(true);
  });

  it('genera jerarquías completas Año/Mes/Semana/Día, Por Empresa y Súper Archivo Dual', () => {
    const rec = makeBaseRec({ fechaConsumo: '2026-11-18' });
    const jer = getFechaJerarquia('2026-11-18');
    expect(jer.anio).toBe('2026');
    expect(jer.mesCarpeta).toBe('11_Noviembre');
    expect(jer.semanaNumero).toBe(47);
    expect(jer.diaCarpeta).toBe('2026-11-18_Miercoles');

    const dualPaths = resolveFolderPaths(rec, 'SUPER_DUAL', 'CONSUMO');
    expect(dualPaths).toHaveLength(3);
    expect(dualPaths[0]).toContain('01_Por_Fecha/2026/11_Noviembre/Semana_47_');
    expect(dualPaths[1]).toContain('02_Por_Empresa/PERU_TOURS_S.A.C_(20100047218)/2026/11_Noviembre');
    expect(dualPaths[2]).toBe('03_Por_Tipo/Facturas/2026/11_Noviembre');

    const cleanName = buildCleanPdfFileName(rec, 'CONSUMO');
    expect(cleanName).toBe('E001-000045_2026-11-18_PERU_TOURS_S.A.C_S100.00.pdf');
  });

  it('parsea pegado masivo y genera XML UBL 2.1 válido', () => {
    const rows = parseBulkLines(
      '05/11/2026 | N-10 | B | VARIOS | CLIENTES VARIOS | Cena Show | 180\n06/11/2026 | N-11 | F | 20100047218 | BCP CORP | Evento | 500',
      DEFAULT_CONFIG
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].monto).toBe(180);
    expect(rows[1].tipoComprobante).toBe('01');

    const xml = generateUbl21Xml(makeBaseRec(), DEFAULT_CONFIG);
    expect(xml).toContain('<cbc:UBLVersionID>2.1</cbc:UBLVersionID>');
    expect(xml).toContain('<cbc:PayableAmount currencyID="PEN">100.00</cbc:PayableAmount>');
  });

  it('audita PDFs SUNAT para detectar facturas a S/ 5.00/und vs S/ 25.00/und y genera reemplazos corregidos', () => {
    const pdfMaloText = `
      MI EMPRESA S.A.C.
      RUC: 20601234561
      FACTURA ELECTRÓNICA
      E001-145
      Fecha de Emisión : 22/11/2026
      Señor(es) : CORPORACION COMERCIAL DEL PERU S.A.C.
      RUC : 20100047218
      Tipo de Moneda : SOLES
      Cantidad Unidad Medida Descripción Valor Unitario
      10.00 UNIDAD SERVICIO DE ATENCION GENERAL 4.2373
      Sub Total Ventas : S/ 42.37
      IGV : S/ 7.63
      Importe Total : S/ 50.00
    `;
    const pdfBuenoText = `
      MI EMPRESA S.A.C.
      RUC: 20601234561
      FACTURA ELECTRÓNICA
      E001-146
      Fecha de Emisión : 22/11/2026
      Señor(es) : SERVICIOS LOGISTICOS ANDINOS S.A.C.
      RUC : 20131312955
      Tipo de Moneda : SOLES
      Cantidad Unidad Medida Descripción Valor Unitario
      10.00 UNIDAD SERVICIO DE ATENCION GENERAL 21.1864
      Sub Total Ventas : S/ 211.86
      IGV : S/ 38.14
      Importe Total : S/ 250.00
    `;

    const parsedMalo = parseSunatText(pdfMaloText, 'PDF-FACTURA-E001-145.pdf');
    const parsedBueno = parseSunatText(pdfBuenoText, 'PDF-FACTURA-E001-146.pdf');

    expect(parsedMalo.items).toHaveLength(1);
    expect(parsedMalo.items[0].cantidad).toBe(10);
    expect(parsedMalo.items[0].precioUnitarioConIgv).toBeCloseTo(5.0, 2);

    const rules = {
      modoPrecio: 'CERCANO_A' as const,
      precioErroneoObjetivo: 5,
      tolerancia: 0.35,
      precioMinimo: 20,
      precioMaximo: 5000,
      precioCorrectoReemplazo: 25,
      precioCorrectoIncluyeIgv: true,
      palabraClaveFiltro: '',
      verificarReglasSunat: true,
    };

    const audit = auditSunatPdfBatch(
      [
        { id: '1', parsed: parsedMalo },
        { id: '2', parsed: parsedBueno },
      ],
      rules
    );

    expect(audit[0].tieneError).toBe(true);
    expect(audit[0].parsed.serieNumero).toBe('E001-000145');
    expect(audit[0].correccion?.nuevoValorUnitarioExacto).toBe('21.1864');
    expect(audit[0].correccion?.nuevoTotal).toBe(250);
    expect(audit[0].correccion?.diferenciaTotal).toBe(200);
    expect(audit[1].tieneError).toBe(false);

    const replacement = buildCorrectedComprobanteFromAudit(audit[0], DEFAULT_CONFIG, rules);
    expect(replacement.numeroDocCliente).toBe('20100047218');
    expect(replacement.items[0].cantidad).toBe(10);
    expect(replacement.items[0].montoIngresado).toBe(25);
  });
});

describe('SEE Exclusivo Peña Show (penaShowEngine)', () => {
  it('divide cuentas grupales en N partes iguales sin perder ni sobrar ni 1 céntimo', () => {
    const cuotas3 = splitAmountExactCentavos(100, 3);
    expect(cuotas3).toEqual([33.33, 33.33, 33.34]);
    expect(roundSunat(cuotas3.reduce((a, b) => a + b, 0), 2)).toBe(100.0);

    const cuotas6 = splitAmountExactCentavos(550, 6);
    expect(cuotas6).toHaveLength(6);
    expect(roundSunat(cuotas6.reduce((a, b) => a + b, 0), 2)).toBe(550.0);
  });

  it('emite comprobante SEE desde mesa con tasa MYPE 10.5% tanto Detallado como Por Consumo', () => {
    const mesa = createInitialMesas()[0];
    mesa.paxAdultos = 4;
    mesa.lineas = [
      {
        id: 'l1',
        productoId: 'p1',
        codigo: 'SHOW-001',
        nombre: 'Paquete Cena + Show',
        unidad: 'ZZ',
        cantidad: 4,
        precioUnitario: 120,
        afectacion: '10',
        pagador: 'DIRECTO',
      },
      {
        id: 'l2',
        productoId: 'p2',
        codigo: 'BAR-001',
        nombre: 'Pisco Sour Catedral',
        unidad: 'NIU',
        cantidad: 2,
        precioUnitario: 32,
        afectacion: '10',
        pagador: 'DIRECTO',
      },
    ];

    const resPorConsumo = buildComprobanteFromLineasPena({
      mesa,
      lineas: mesa.lineas,
      emision: {
        tipoComprobante: '03',
        tipoDocCliente: '7',
        numeroDocCliente: 'US994021',
        razonSocialCliente: 'TOURIST GROUP',
        medioPago: 'TARJETA_POS',
        formaPago: 'CONTADO',
        modoDescripcion: 'POR_CONSUMO',
      },
      penaConfig: DEFAULT_CONFIG_PENA,
      emisorGeneral: DEFAULT_CONFIG,
      correlativoAsignado: 15,
    });

    expect(resPorConsumo.ticket.serieNumero).toBe('EB01-000015');
    expect(resPorConsumo.ticket.importeTotal).toBe(544);
    expect(roundSunat(resPorConsumo.ticket.opGravada + resPorConsumo.ticket.igv, 2)).toBe(544);
    expect(resPorConsumo.comprobante.items).toHaveLength(1);
  });

  it('consolida múltiples vouchers de Agencia Turística en 1 sola Factura Electrónica', () => {
    const agencia = DEFAULT_AGENCIAS_PENA[0];
    const { comprobante, ticket } = buildFacturaConsolidadaAgencia({
      agencia,
      reservas: [
        {
          id: 'r1',
          fechaFuncion: '2026-11-10',
          turnoHora: '20:00',
          codigoFile: 'FILE-101',
          nombreGrupo: 'Grupo A',
          agenciaId: agencia.id,
          paxConfirmados: 8,
          paxLiberadosTc: 1,
          tarifaPorPax: 90,
          adelantoPagado: 0,
          estado: 'CONFIRMADA',
          notas: '',
          creadoEn: '2026-11-10T00:00:00Z',
        },
        {
          id: 'r2',
          fechaFuncion: '2026-11-18',
          turnoHora: '20:00',
          codigoFile: 'FILE-108',
          nombreGrupo: 'Grupo B',
          agenciaId: agencia.id,
          paxConfirmados: 6,
          paxLiberadosTc: 0,
          tarifaPorPax: 90,
          adelantoPagado: 0,
          estado: 'CONFIRMADA',
          notas: '',
          creadoEn: '2026-11-18T00:00:00Z',
        },
      ],
      penaConfig: DEFAULT_CONFIG_PENA,
      correlativoFactura: 42,
    });

    expect(comprobante.tipoComprobante).toBe('01');
    expect(comprobante.numeroDocCliente).toBe(agencia.ruc);
    expect(comprobante.items).toHaveLength(2);
    expect(ticket.pax).toBe(14);
    expect(ticket.importeTotal).toBe(1260);
  });

  it('procesa Relación Masiva de Cenas (Pasajeros S/ 25 y Guías S/ 15 al 10.5% IGV), detecta fecha 1900 y arma cola Auto-Piloto SOL', () => {
    const rawPdfAndExcelSample = [
      '1 000605 03/01/2024 Guía 4 4 CENAS G/C VICTOR RIVERO, HENRRY VALENCIA, ROY JORDAN, FELIPE CARCAMO(SERVICIO 3 DE ENERO DEL 2024) S/ 60.00',
      '2 000606 03/01/2024 Pasajero 2 2 CENAS ANGELA ZIMMER, DENNIFER HILTER(SERVICIO 3 DE ENERO DEL 2024) S/ 50.00',
      '248 000421 24/01/1900* Pasajero 2 2 CENAS CELINE SCHMUZIGER, NADINE HEINZELMAN(SERVICIO 24 DE ENERO DEL 1900) S/ 50.00',
    ].join('\n');

    const rows = parsearTextoRelacionCenas(rawPdfAndExcelSample, DEFAULT_BATCH_CENAS_CONFIG);
    expect(rows).toHaveLength(3);

    // Guía: 4 cenas × S/ 15 = S/ 60.00, V.U. al 10.5% = 13.5747
    expect(rows[0].tipo).toBe('GUIA');
    expect(rows[0].cantidad).toBe(4);
    expect(rows[0].total).toBe(60);
    expect(rows[0].valorUnitarioSunat).toBe('13.5747');
    expect(rows[0].descripcionSunat).toContain('4 CENAS G/C VICTOR RIVERO');

    // Pasajero: 2 cenas × S/ 25 = S/ 50.00, V.U. al 10.5% = 22.6244
    expect(rows[1].tipo).toBe('PASAJERO');
    expect(rows[1].total).toBe(50);
    expect(rows[1].valorUnitarioSunat).toBe('22.6244');

    // Alerta automática por año 1900 en recibo 000421
    expect(rows[2].recibo).toBe('000421');
    expect(rows[2].alertaFecha).toBeTruthy();

    // Consolidación en 1 factura de 2 líneas vs 3 facturas individuales + cola Auto-Piloto
    const consolidada = convertirLoteCenasAComprobantes(
      rows,
      DEFAULT_BATCH_CENAS_CONFIG,
      'UNA_FACTURA_RESUMEN_2_LINEAS'
    );
    expect(consolidada).toHaveLength(1);
    expect(consolidada[0].items).toHaveLength(2);
    expect(calculateComprobante(consolidada[0]).importeTotal).toBe(160);

    const individuales = convertirLoteCenasAComprobantes(
      rows,
      DEFAULT_BATCH_CENAS_CONFIG,
      'UNA_POR_RECIBO'
    );
    expect(individuales).toHaveLength(3);
    const queue = buildAutoPilotoQueue(individuales);
    expect(queue).toHaveLength(3);
    expect(queue[0].rucDniCliente).toBe('20272990086');
    expect(queue[0].items[0].tipoItem).toBe('BIEN'); // NIU = UNIDAD
  });
});

describe('Liquidación Masiva de 500+ PDFs SUNAT (pdfLiquidacionEngine)', () => {
  it('reconstruye ítems multilínea de PDF real SUNAT SEE-SOL (E001-1509) y extrae fecha real del servicio', () => {
    const realPdfOcr = [
      'QUENAS PEÑA SHOW RESTAURANT',
      'ROCA SANCA ESTHER ROSARIO',
      'FACTURA ELECTRONICA',
      'RUC: 10459037336',
      'E001-1509',
      'Fecha de Emisión : 26/11/2026 Forma de pago: Contado',
      'Señor(es) : COLONIAL TOURS SRL',
      'RUC : 20272990086',
      'Cantidad Unidad Medida Descripción Valor Unitario ICBPER',
      '1.00 UNIDAD 1 CENA CONDUCTOR FRANCISCO CASANI(SERVICIO 24 13.574 0.00',
      'DE OCTUBRE DEL 2026)',
      'Valor de Venta de Operaciones Gratuitas : S/ 0.00',
      'Sub Total Ventas : S/ 13.57',
      'IGV : S/ 1.43',
      'Importe Total : S/ 15.00',
    ].join('\n');

    const parsed = parseSunatText(realPdfOcr, 'PDF-DOC-E001-150910459037336.pdf');
    expect(parsed.serieNumero).toBe('E001-001509');
    expect(parsed.rucEmisor).toBe('10459037336');
    expect(parsed.docCliente).toBe('20272990086');
    expect(parsed.razonSocialCliente).toBe('COLONIAL TOURS SRL');
    expect(parsed.total).toBe(15);
    expect(parsed.tasaIgvDetectada).toBe(10.5);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].descripcion).toBe(
      '1 CENA CONDUCTOR FRANCISCO CASANI(SERVICIO 24 DE OCTUBRE DEL 2026)'
    );
    expect(parsed.fechaServicioDetectada).toBe('2026-10-24');
  });

  it('liquida lote masivo de 550 PDFs descontando Notas de Crédito, omitiendo duplicados y detectando huecos de serie', () => {
    const entries: LiquidacionRawEntry[] = [];

    // 550 facturas únicas (correlativos 1001..1551 saltando intencionalmente el 1250)
    for (let idx = 0; idx < 550; idx++) {
      const correlativo = idx >= 249 ? 1001 + idx + 1 : 1001 + idx; // salta 1250
      const esColonial = idx % 2 === 0;
      const rucCli = esColonial ? '20272990086' : '20454089123';
      const nomCli = esColonial ? 'COLONIAL TOURS SRL' : 'COLCA TREK SAC';
      const txt = [
        'FACTURA ELECTRONICA',
        'RUC: 10459037336',
        `E001-${correlativo}`,
        'Fecha de Emisión : 26/11/2026',
        `Señor(es) : ${nomCli}`,
        `RUC : ${rucCli}`,
        '2.00 UNIDAD 2 CENAS PASAJEROS(SERVICIO 15 DE OCTUBRE DEL 2026) 22.6244 0.00',
        'Sub Total Ventas : S/ 45.25',
        'IGV : S/ 4.75',
        'Importe Total : S/ 50.00',
      ].join('\n');
      const fn = `PDF-DOC-E001-${correlativo}10459037336.pdf`;
      entries.push({
        id: `f_${correlativo}`,
        fileName: fn,
        relativePath: `Noviembre/${fn}`,
        parsed: parseSunatText(txt, fn, `Noviembre/${fn}`),
      });
    }

    // Agregar 3 duplicados exactos en otra subcarpeta (NO deben sumarse doble)
    for (const dupCorr of [1001, 1002, 1003]) {
      const fn = `PDF-DOC-E001-${dupCorr}10459037336 (1).pdf`;
      entries.push({
        id: `dup_${dupCorr}`,
        fileName: fn,
        relativePath: `Noviembre/Copia/${fn}`,
        parsed: entries.find((e) => e.id === `f_${dupCorr}`)!.parsed,
      });
    }

    // Agregar 2 Notas de Crédito de S/ 50.00 cada una (anulan E001-1005 y E001-1010)
    [1005, 1010].forEach((modCorr, i) => {
      const ncNum = i + 1;
      const ncTxt = [
        'NOTA DE CREDITO ELECTRONICA',
        'RUC: 10459037336',
        `E001-${ncNum}`,
        'Fecha de Emisión : 28/11/2026',
        'Señor(es) : COLONIAL TOURS SRL',
        'RUC : 20272990086',
        `Factura Electrónica : E001-${modCorr}`,
        'Sub Total Ventas : S/ 45.25',
        'IGV : S/ 4.75',
        'Importe Total : S/ 50.00',
      ].join('\n');
      const fn = `PDF-NC-E001-${ncNum}10459037336.pdf`;
      entries.push({
        id: `nc_${ncNum}`,
        fileName: fn,
        relativePath: `Noviembre/NC/${fn}`,
        parsed: parseSunatText(ncTxt, fn, `Noviembre/NC/${fn}`),
      });
    });

    // Agregar 1 PDF informativo no-comprobante (relación) en la misma carpeta
    entries.push({
      id: 'rel_1',
      fileName: 'Descripciones_para_Facturacion.pdf',
      relativePath: 'Noviembre/Descripciones_para_Facturacion.pdf',
      parsed: parseSunatText('DESCRIPCIONES PARA FACTURACION SUNAT - LISTADO INTERNO', 'Descripciones_para_Facturacion.pdf'),
    });

    const params: LiquidacionParams = {
      tituloLiquidacion: 'LIQUIDACION NOVIEMBRE',
      periodoReferencia: '2026-11',
      tipoCambioUsd: 3.75,
      regimen: 'MYPE_10',
      coeficientePersonalizado: 1.5,
      comprasFactura18ConIgv: 1180, // IGV compras = 180.00
      comprasFactura105ConIgv: 0,
      igvComprasAdicionalDirecto: 0,
      saldoFavorIgvAnterior: 0,
      descontarImpuestosEnCaja: true,
      tasaDetraccionSpot: 0,
      umbralDetraccionPen: 700,
      gastosDeducciones: [{ id: 'g1', concepto: 'Honorarios contables', categoria: 'HONORARIOS', monto: 300 }],
      pagosPorCliente: {
        '20272990086': { montoCobrado: 5000, estadoManual: 'AUTO' },
      },
    };

    const res = computeLiquidacionGeneral(entries, params);

    // 550 Facturas + 2 Notas de Crédito = 552 comprobantes únicos válidos
    expect(res.facturasCount).toBe(550);
    expect(res.notasCreditoCount).toBe(2);
    expect(res.comprobantesValidosCount).toBe(552);
    expect(res.duplicadosDescartados).toHaveLength(3);
    expect(res.archivosNoComprobante).toHaveLength(1);

    // Ventas brutas: 550 * 50 = 27,500.00 | NC: 2 * 50 = 100.00 | Venta Neta = 27,400.00
    expect(res.ventasBrutasPen).toBe(27500);
    expect(res.descuentoNotasCreditoPen).toBe(100);
    expect(res.ventaNetaTotalPen).toBe(27400);
    expect(res.unidadesTotalesNetas).toBe(1096); // (550 - 2) * 2 cenas

    // Serie E001 de Facturas debe detectar exactamente 1 correlativo faltante: E001-001250
    const serieFact = res.auditoriaSeries.find((s) => s.tipoComprobante === '01' && s.serie === 'E001');
    expect(serieFact?.totalFaltantes).toBe(1);
    expect(serieFact?.faltantes).toEqual(['E001-001250']);

    // Factura E001-001005 debe figurar marcada como afectada por NC E001-000001
    const f1005 = res.comprobantes.find((c) => c.tipoComprobante === '01' && c.serieNumero === 'E001-001005');
    expect(f1005?.afectadoPorNc).toBe('E001-000001');

    // Crédito fiscal compras S/ 1,180 al 18% = S/ 180.00
    expect(res.igvCompras18Pen).toBe(180);

    // Excel Maestro de 7 hojas genera buffer binario válido
    const xlsxBuf = buildLiquidacionExcelBuffer(res, params, DEFAULT_CONFIG);
    expect(xlsxBuf.byteLength).toBeGreaterThan(5000);
  });

  it('lee el 100% de hojas y columnas desordenadas en Excel (.xlsx) con doble columna Pasajeros/Guías y omite fila TOTAL', async () => {
    const wb = XLSX.utils.book_new();

    // Hoja 1 (con margen vacío en Col A, títulos arriba, doble columna Pasajeros/Guías y fila TOTAL abajo)
    const sheetEnero = XLSX.utils.aoa_to_sheet([
      ['', 'CUADRO DE ATENCIONES ENERO 2026'],
      ['', ''],
      ['', 'FECHA', 'N° RECIBO', 'NOMBRES / DETALLE', 'PASAJEROS', 'GUIAS', 'TOTAL S/'],
      ['', '03/01/2026', '000605', 'VICTOR RIVERO, HENRRY VALENCIA', 0, 4, 60],
      ['', '04/01/2026', '000606', 'FAMILIA ZIMMER', 4, 1, 115], // 4 Pasajeros + 1 Guía en la misma fila!
      ['', 'TOTAL GENERAL', '', '', 4, 5, 175], // Fila TOTAL que NO debe duplicarse!
    ]);
    XLSX.utils.book_append_sheet(wb, sheetEnero, 'Enero');

    // Hoja 2 (orden distinto de columnas: Recibo | Fecha Serial Excel | Cant | Tipo | Nombres)
    const sheetFebrero = XLSX.utils.aoa_to_sheet([
      ['RECIBO', 'FECHA', 'CANT.', 'TIPO', 'COMENSALES', 'IMPORTE'],
      ['000710', 45332, 3, 'Pasajero', 'GRUPO FRANCES', 'S/ 75.00'],
      ['000711', 45333, 2, 'Guía', 'RAUL HUILLCA, JOSE MAMANI', 'S/ 30.00'],
      ['SUBTOTAL', '', 5, '', '', 'S/ 105.00'],
    ]);
    XLSX.utils.book_append_sheet(wb, sheetFebrero, 'Febrero');

    const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
    const mockFile = new File([buf], 'Cenas_MultiHoja_2026.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });

    const { rows, sheetsProcessed } = await readAllSheetsNormalized(mockFile);
    expect(sheetsProcessed).toEqual(['Enero', 'Febrero']);
    // Fila 000605 (1) + Fila 000606 desdoblada en Pasajero y Guía (2) + 2 filas de Febrero = 5 registros exactos
    expect(rows).toHaveLength(5);

    const cenas = await importarExcelRelacionCenas(mockFile, DEFAULT_BATCH_CENAS_CONFIG);
    expect(cenas).toHaveLength(5);
    const totalUnidades = cenas.reduce((a, b) => a + b.cantidad, 0);
    const totalSoles = cenas.reduce((a, b) => a + b.total, 0);
    expect(totalUnidades).toBe(14); // (0 + 4 + 3 = 7 Pasajeros) + (4 + 1 + 2 = 7 Guías) = 14 cenas
    expect(totalSoles).toBe(280); // 7 * 25 (175) + 7 * 15 (105) = 280.00 exactos!
  });

  it('detecta unidades reales cuando Cantidad=1.00 pero la descripción dice "4 CENAS ..." y soporta tablas PSE con Código', () => {
    // Caso 1: Factura emitida con Cantidad = 1.00 pero glosa "4 CENAS G/C ..." por S/ 60.00
    const bundledPdf = [
      'FACTURA ELECTRONICA',
      'RUC: 10459037336',
      'E001-1600',
      'Fecha de Emisión : 28/11/2026',
      'Señor(es) : COLONIAL TOURS SRL',
      'RUC : 20272990086',
      'Cantidad Unidad Medida Descripción Valor Unitario ICBPER',
      '1.00 UNIDAD 4 CENAS G/C VICTOR RIVERO, ROY JORDAN(SERVICIO 3 DE ENERO DEL 2026) 54.2986 0.00',
      'Sub Total Ventas : S/ 54.30',
      'IGV : S/ 5.70',
      'Importe Total : S/ 60.00',
    ].join('\n');

    const p1 = parseSunatText(bundledPdf, 'PDF-DOC-E001-160010459037336.pdf');
    expect(p1.cantidadItemsFacturados).toBe(1);
    expect(p1.unidadesServicioDetectadas).toBe(4);

    // Caso 2: Tabla PSE con Código al inicio y Precio con IGV + Total
    const psePdf = [
      'FACTURA ELECTRONICA F001-000245',
      'RUC: 20601948271',
      'Fecha de Emisión: 28/11/2026',
      'Cliente: CORPORACION SUR SAC',
      'RUC: 20100047218',
      'CODIGO CANT. UNID. DESCRIPCION P.UNIT IMPORTE',
      'SRV-01 6.00 NIU SERVICIO CORPORATIVO DE ALIMENTACION S/ 25.00 S/ 150.00',
      'Op. Gravada: S/ 127.12',
      'IGV: S/ 22.88',
      'Total a Pagar: S/ 150.00',
    ].join('\n');

    const p2 = parseSunatText(psePdf, 'F001-245.pdf');
    expect(p2.serieNumero).toBe('F001-000245');
    expect(p2.total).toBe(150);
    expect(p2.items).toHaveLength(1);
    expect(p2.items[0].cantidad).toBe(6);
    expect(p2.items[0].precioUnitarioConIgv).toBe(25);
  });

  it('extrae el 100% de las 14 páginas (262 registros, 0 descripciones cortadas) del PDF real subido si está disponible localmente', async () => {
    const real14PagePath =
      'C:/Users/cf039/.gemini/antigravity/brain/d2580ec3-f310-4b7e-ae41-0e2beb4ed180/.user_uploaded/media_1796082707685_1a1c51d5.pdf';
    if (!fs.existsSync(real14PagePath)) return;

    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const data = new Uint8Array(fs.readFileSync(real14PagePath));
    const doc = await pdfjs.getDocument({ data }).promise;
    expect(doc.numPages).toBe(14);

    const visualLines: string[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const pos = tc.items
        .filter((it) => 'str' in it && it.str.trim())
        .map((it) => {
          const item = it as { str: string; transform: number[] };
          return { str: item.str.trim(), x: item.transform[4], y: item.transform[5] };
        });
      pos.sort((a, b) => b.y - a.y || a.x - b.x);
      const rows: Array<{ y: number; cells: Array<{ x: number; str: string }> }> = [];
      for (const tok of pos) {
        const ex = rows.find((r) => Math.abs(r.y - tok.y) <= 3.5);
        if (ex) ex.cells.push({ x: tok.x, str: tok.str });
        else rows.push({ y: tok.y, cells: [{ x: tok.x, str: tok.str }] });
      }
      for (const r of rows) {
        r.cells.sort((a, b) => a.x - b.x);
        visualLines.push(r.cells.map((c) => c.str).join(' '));
      }
    }
    await doc.destroy();

    const fullText = visualLines.join('\n');
    const registros = parsearTextoRelacionCenas(fullText, DEFAULT_BATCH_CENAS_CONFIG);

    // Deben estar ABSOLUTAMENTE LOS 262 REGISTROS de las 14 páginas (177 Pasajeros + 85 Guías)
    expect(registros).toHaveLength(262);
    expect(registros.filter((r) => r.tipo === 'PASAJERO')).toHaveLength(177);
    expect(registros.filter((r) => r.tipo === 'GUIA')).toHaveLength(85);

    // Ninguna descripción debe quedar truncada ni con doble "(SERVICIO"
    const truncadas = registros.filter(
      (r) => !r.descripcionSunat.endsWith(')') || (r.descripcionSunat.match(/\(SERVICIO/g) || []).length !== 1
    );
    expect(truncadas).toHaveLength(0);

    // Suma exacta de las 262 filas del documento: 579 cenas pasajeros + 149 cenas guías = 728 cenas = S/ 16,710.00
    expect(registros.reduce((a, b) => a + b.cantidad, 0)).toBe(728);
    expect(roundSunat(registros.reduce((a, b) => a + b.total, 0), 2)).toBe(16710);
  });
});
