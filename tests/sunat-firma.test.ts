import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { SignedXml } from 'xml-crypto';
import { DOMParser } from '@xmldom/xmldom';
import {
  buildCanonicalUnsignedUbl21,
  buildCanonicalVoidedDocumentsXml,
  generateSelfSignedBetaCertificate,
  parseSunatCdrZipBase64,
  signUblXmlAndPackZip,
  validarVentanaFechaEmisionSunat,
} from '../src/lib/sunatP12Signer';
import {
  convertirLoteCenasAComprobantes,
  DEFAULT_BATCH_CENAS_CONFIG,
  parsearTextoRelacionCenas,
} from '../src/lib/penaBatchAutomatizador';
import { calculateComprobante } from '../src/lib/sunatMath';
import type { EmpresaEmisoraConfig } from '../src/types/sunat';

const EMISOR = {
  ruc: '10459037336',
  razonSocial: 'ROCA SANCA ESTHER ROSARIO',
  nombreComercial: 'QUENAS PEÑA SHOW RESTAURANT',
  direccion: 'CAL. FRANCISCO BOLOGNESI 1026',
  distrito: 'CHIVAY',
  tasaIgvDefecto: 10.5,
} as unknown as EmpresaEmisoraConfig;

const CFG = {
  ...DEFAULT_BATCH_CENAS_CONFIG,
  serieFactura: 'F001',
  correlativoInicial: 1,
  fechaEmisionLegalSunat: '2026-11-30',
};

const FILAS = [
  '1 000605 03/11/2026 Guía 4 4 CENAS G/C VICTOR RIVERO, HENRRY VALENCIA, ROY JORDAN, FELIPE CARCAMO(SERVICIO 3 DE NOVIEMBRE DEL 2026) S/ 60.00',
  '2 000606 03/11/2026 Pasajero 2 2 CENAS ANGELA ZIMMER, DENNIFER HILTER(SERVICIO 3 DE NOVIEMBRE DEL 2026) S/ 50.00',
  '3 000614 12/11/2026 Guía 1 1 CENA CONDUCTOR FRANCISCO CASANI(SERVICIO 12 DE NOVIEMBRE DEL 2026) S/ 15.00',
].join('\n');

function verifySignature(signedXml: string, certBase64Der: string): boolean {
  const doc = new DOMParser().parseFromString(signedXml, 'text/xml');
  const sigNode = doc.getElementsByTagNameNS('http://www.w3.org/2000/09/xmldsig#', 'Signature')[0];
  const pem = `-----BEGIN CERTIFICATE-----\n${certBase64Der.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----`;
  const verifier = new SignedXml({ publicCert: pem });
  verifier.loadSignature(sigNode as unknown as Node);
  return verifier.checkSignature(signedXml);
}

describe('Firma digital XMLDSig + UBL 2.1 SUNAT (certificado de prueba BETA)', () => {
  const cert = generateSelfSignedBetaCertificate(EMISOR.ruc, EMISOR.razonSocial);

  it('la firma de una Factura es válida según un verificador XMLDSig independiente y los montos cuadran', async () => {
    const registros = parsearTextoRelacionCenas(FILAS, CFG);
    expect(registros).toHaveLength(3);
    const comps = convertirLoteCenasAComprobantes(registros, CFG, 'UNA_POR_RECIBO');
    expect(comps).toHaveLength(3);

    const comp = comps[0]; // 4 CENAS G/C = S/ 60.00 al 10.5%
    const calc = calculateComprobante(comp);
    expect(calc.importeTotal).toBe(60);

    const ubl = buildCanonicalUnsignedUbl21({ rec: comp, emisor: EMISOR, serieOverride: 'F001', correlativoOverride: 1 });
    expect(ubl.docId).toBe('F001-00000001');
    expect(ubl.importeTotalStr).toBe('60.00');
    expect(ubl.unsignedBodyC14n).toContain('<cbc:InvoicedQuantity unitCode="NIU"');
    expect(ubl.unsignedBodyC14n).toContain(
      '4 CENAS G/C VICTOR RIVERO, HENRRY VALENCIA, ROY JORDAN, FELIPE CARCAMO(SERVICIO 3 DE NOVIEMBRE DEL 2026)'
    );

    const pkg = await signUblXmlAndPackZip({
      unsignedBodyC14n: ubl.unsignedBodyC14n,
      fileBaseName: `${ubl.rucEmisor}-01-${ubl.docId}`,
      docId: ubl.docId,
      certMeta: cert,
    });

    expect(pkg.zipFileName).toBe('10459037336-01-F001-00000001.zip');
    expect(verifySignature(pkg.signedXml, cert.certBase64Der)).toBe(true);

    // Un solo byte alterado después de firmar debe invalidar la firma (integridad real)
    const tampered = pkg.signedXml.replace('60.00', '600.00');
    expect(() => verifySignature(tampered, cert.certBase64Der)).not.toBe(true);
    let tamperedOk = true;
    try {
      tamperedOk = verifySignature(tampered, cert.certBase64Der);
    } catch {
      tamperedOk = false;
    }
    expect(tamperedOk).toBe(false);

    // El ZIP contiene exactamente 1 XML con el nombre oficial
    const zip = await JSZip.loadAsync(pkg.zipBase64, { base64: true });
    expect(Object.keys(zip.files)).toEqual(['10459037336-01-F001-00000001.xml']);
  }, 60_000);

  it('la Nota de Crédito 07 referencia la factura anulada y su firma es válida', async () => {
    const comp = convertirLoteCenasAComprobantes(parsearTextoRelacionCenas(FILAS, CFG), CFG, 'UNA_POR_RECIBO')[1];
    const ubl = buildCanonicalUnsignedUbl21({
      rec: { ...comp, tipoComprobante: '07' },
      emisor: EMISOR,
      serieOverride: 'FC01',
      correlativoOverride: 1,
      notaCreditoRef: {
        serieNumeroModificado: 'F001-00000002',
        tipoDocModificado: '01',
        codMotivo: '01',
        sustento: 'Anulacion de la operacion',
      },
    });
    expect(ubl.docId).toBe('FC01-00000001');
    expect(ubl.tipoDoc).toBe('07');
    expect(ubl.unsignedBodyC14n).toContain('<CreditNote');
    expect(ubl.unsignedBodyC14n).toContain('<cbc:ReferenceID>F001-00000002</cbc:ReferenceID>');
    expect(ubl.unsignedBodyC14n).toContain('<cbc:CreditedQuantity');

    const pkg = await signUblXmlAndPackZip({
      unsignedBodyC14n: ubl.unsignedBodyC14n,
      fileBaseName: `${ubl.rucEmisor}-07-${ubl.docId}`,
      docId: ubl.docId,
      certMeta: cert,
    });
    expect(verifySignature(pkg.signedXml, cert.certBase64Der)).toBe(true);
  }, 60_000);

  it('la Comunicación de Baja RA se arma y firma correctamente', async () => {
    const v = buildCanonicalVoidedDocumentsXml({
      emisor: EMISOR,
      fechaEmisionComprobantes: '2026-11-30',
      fechaGeneracionBaja: '2026-12-01',
      correlativoBaja: 1,
      itemsBaja: [{ tipoDoc: '01', serie: 'F001', numero: '00000002', motivo: 'Error en emision' }],
    });
    expect(v.docId).toBe('RA-20261201-1');
    expect(v.unsignedBodyC14n).toContain('<sac:DocumentNumberID>2</sac:DocumentNumberID>');
    const pkg = await signUblXmlAndPackZip({
      unsignedBodyC14n: v.unsignedBodyC14n,
      fileBaseName: `${v.rucEmisor}-${v.docId}`,
      docId: v.docId,
      certMeta: cert,
    });
    expect(verifySignature(pkg.signedXml, cert.certBase64Der)).toBe(true);
  }, 60_000);

  it('el texto de las descripciones con comillas o & no rompe la firma', async () => {
    const comp = convertirLoteCenasAComprobantes(parsearTextoRelacionCenas(FILAS, CFG), CFG, 'UNA_POR_RECIBO')[2];
    comp.items[0].descripcion = `1 CENA CONDUCTOR "D'ANGELO" & HNOS <TEST>(SERVICIO 12 DE NOVIEMBRE DEL 2026)`;
    const ubl = buildCanonicalUnsignedUbl21({ rec: comp, emisor: EMISOR, serieOverride: 'F001', correlativoOverride: 3 });
    const pkg = await signUblXmlAndPackZip({
      unsignedBodyC14n: ubl.unsignedBodyC14n,
      fileBaseName: `${ubl.rucEmisor}-01-${ubl.docId}`,
      docId: ubl.docId,
      certMeta: cert,
    });
    expect(pkg.signedXml).toContain('"D\'ANGELO" &amp; HNOS &lt;TEST&gt;');
    expect(verifySignature(pkg.signedXml, cert.certBase64Der)).toBe(true);
  }, 60_000);
});

describe('Reglas SUNAT de fecha y lectura de CDR', () => {
  it('el 1 de diciembre aún permite emitir con fecha 30/11 y sugiere el cierre de mes', () => {
    const ok = validarVentanaFechaEmisionSunat('2026-11-30', '2026-12-01');
    expect(ok.valida).toBe(true);
    expect(ok.fechaSugeridaCierre).toBe('2026-11-30');
  });

  it('rechaza fechas con más de 3 días de atraso y fechas futuras', () => {
    expect(validarVentanaFechaEmisionSunat('2026-11-20', '2026-12-01').valida).toBe(false);
    expect(validarVentanaFechaEmisionSunat('2026-12-05', '2026-12-01').valida).toBe(false);
  });

  it('interpreta un CDR con ResponseCode 0 como ACEPTADO', async () => {
    const cdrXml = `<?xml version="1.0"?><ar:ApplicationResponse xmlns:ar="urn:oasis:names:specification:ubl:schema:xsd:ApplicationResponse-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"><cac:DocumentResponse><cac:Response><cbc:ResponseCode>0</cbc:ResponseCode><cbc:Description>La Factura numero F001-00000001, ha sido aceptada</cbc:Description></cac:Response></cac:DocumentResponse></ar:ApplicationResponse>`;
    const zip = new JSZip();
    zip.file('R-10459037336-01-F001-00000001.xml', cdrXml);
    const b64 = await zip.generateAsync({ type: 'base64' });
    const res = await parseSunatCdrZipBase64(b64);
    expect(res.accepted).toBe(true);
    expect(res.responseCode).toBe('0');
    expect(res.description).toContain('aceptada');
  });

  it('valida contra el servidor real SUNAT BETA (e-beta.sunat.gob.pe) con MODDATOS devolviendo ResponseCode = 0', async () => {
    const cert = generateSelfSignedBetaCertificate(EMISOR.ruc, EMISOR.razonSocial);
    const hoy = new Date().toISOString().slice(0, 10);
    const cfgBeta = { ...CFG, fechaEmisionLegalSunat: hoy };
    const comp = convertirLoteCenasAComprobantes(parsearTextoRelacionCenas(FILAS, cfgBeta), cfgBeta, 'UNA_POR_RECIBO')[0];
    const ubl = buildCanonicalUnsignedUbl21({ rec: comp, emisor: EMISOR, serieOverride: 'F001', correlativoOverride: 1 });
    const pkg = await signUblXmlAndPackZip({
      unsignedBodyC14n: ubl.unsignedBodyC14n,
      fileBaseName: `${ubl.rucEmisor}-01-${ubl.docId}`,
      docId: ubl.docId,
      certMeta: cert,
    });

    const soapXml = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ser="http://service.sunat.gob.pe" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
  <soapenv:Header>
    <wsse:Security>
      <wsse:UsernameToken>
        <wsse:Username>${EMISOR.ruc}MODDATOS</wsse:Username>
        <wsse:Password>moddatos</wsse:Password>
      </wsse:UsernameToken>
    </wsse:Security>
  </soapenv:Header>
  <soapenv:Body>
    <ser:sendBill>
      <fileName>${pkg.zipFileName}</fileName>
      <contentFile>${pkg.zipBase64}</contentFile>
    </ser:sendBill>
  </soapenv:Body>
</soapenv:Envelope>`;

    let respText = '';
    try {
      const r = await fetch('https://e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService', {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"urn:sendBill"' },
        body: soapXml,
      });
      respText = await r.text();
    } catch {
      // Si el entorno CI no tiene salida a internet, omitir silenciosamente
      return;
    }

    if (!respText || /502 Bad Gateway|503 Service/i.test(respText)) return;

    const appResp = respText.match(/<(?:[a-zA-Z0-9_-]+:)?applicationResponse[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?applicationResponse>/i)?.[1];
    if (!appResp) {
      throw new Error(`SUNAT BETA rechazó el XML: ${respText.slice(0, 600)}`);
    }
    const cdr = await parseSunatCdrZipBase64(appResp.replace(/\s+/g, ''));
    expect(cdr.accepted).toBe(true);
    expect(cdr.responseCode).toBe('0');

    // Validar también Nota de Crédito 07 (FC01-00000001) en vivo contra SUNAT BETA
    const ublNc = buildCanonicalUnsignedUbl21({
      rec: { ...comp, tipoComprobante: '07' },
      emisor: EMISOR,
      serieOverride: 'FC01',
      correlativoOverride: 1,
      notaCreditoRef: {
        serieNumeroModificado: 'F001-00000001',
        tipoDocModificado: '01',
        codMotivo: '01',
        sustento: 'Anulacion de la operacion',
      },
    });
    const pkgNc = await signUblXmlAndPackZip({
      unsignedBodyC14n: ublNc.unsignedBodyC14n,
      fileBaseName: `${ublNc.rucEmisor}-07-${ublNc.docId}`,
      docId: ublNc.docId,
      certMeta: cert,
    });
    const soapNc = soapXml
      .replace(pkg.zipFileName, pkgNc.zipFileName)
      .replace(pkg.zipBase64, pkgNc.zipBase64);
    const rNc = await fetch('https://e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService', {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"urn:sendBill"' },
      body: soapNc,
    });
    const txtNc = await rNc.text();
    const appNc = txtNc.match(/<(?:[a-zA-Z0-9_-]+:)?applicationResponse[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?applicationResponse>/i)?.[1];
    expect(appNc).toBeTruthy();
    const cdrNc = await parseSunatCdrZipBase64(appNc!.replace(/\s+/g, ''));
    expect(cdrNc.accepted).toBe(true);
    expect(cdrNc.responseCode).toBe('0');
  }, 30_000);
});
