import forge from 'node-forge';
import { DOMParser } from '@xmldom/xmldom';
import JSZip from 'jszip';
import QRCode from 'qrcode';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { ComprobanteRecord, EmpresaEmisoraConfig } from '../types/sunat';
import { calculateComprobante, formatFixed, numeroALetrasSunat, roundSunat } from './sunatMath';

export type SunatEnvironment = 'BETA' | 'PRODUCCION';

export const SUNAT_SOAP_ENDPOINTS: Record<SunatEnvironment, string> = {
  BETA: 'https://e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService',
  PRODUCCION: 'https://e-factura.sunat.gob.pe/ol-ti-itcpfegem/billService',
};

export interface CertificateMetadata {
  subjectCN: string;
  issuerCN: string;
  serialNumber: string;
  rucDetected?: string;
  validFrom: string;
  validTo: string;
  isExpired: boolean;
  daysRemaining: number;
  certBase64Der: string;
  privateKeyPem: string;
}

export interface SignedSunatPackage {
  docId: string; // ej. F001-00000001
  fileBaseName: string; // ej. 10459037336-01-F001-00000001
  xmlFileName: string; // ej. 10459037336-01-F001-00000001.xml
  zipFileName: string; // ej. 10459037336-01-F001-00000001.zip
  signedXml: string;
  zipBase64: string;
  digestValue: string;
  signatureValue: string;
  qrText: string;
}

export interface SunatCdrResult {
  accepted: boolean;
  responseCode: string; // "0" = aceptado por SUNAT
  description: string;
  notes: string[];
  cdrXml?: string;
  cdrZipBase64?: string;
  ticket?: string;
}

/**
 * Escapa texto para nodos XML en forma canónica (C14N): solo &, < y > (las comillas NO se escapan en texto,
 * de lo contrario el Digest SHA-256 no coincidiría con el que recalcula SUNAT). Elimina caracteres de control.
 */
function escapeXmlStrict(str: string): string {
  return (str || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/\r/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeAttr(str: string, fallback: string): string {
  const clean = (str || '').replace(/[^A-Za-z0-9._-]/g, '');
  return clean || fallback;
}

// ---------------------------------------------------------------------------
// Canonicalización XML Exclusive C14N 1.0 (http://www.w3.org/2001/10/xml-exc-c14n#)
// Implementación propia mínima (sin comentarios ni InclusiveNamespaces) para que el
// Digest SHA-256 coincida byte a byte con el que recalcula SUNAT al validar la firma.
// ---------------------------------------------------------------------------
interface C14nAttr {
  nodeName: string;
  localName?: string | null;
  prefix?: string | null;
  namespaceURI?: string | null;
  value: string;
}
interface C14nNode {
  nodeType: number;
  nodeName: string;
  prefix?: string | null;
  namespaceURI?: string | null;
  data?: string;
  childNodes: ArrayLike<C14nNode>;
  attributes?: ArrayLike<C14nAttr>;
}

function c14nEscapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
}
function c14nEscapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, '&#x9;')
    .replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;');
}

function c14nRenderElement(el: C14nNode, rendered: Map<string, string>): string {
  const attrs = Array.from(el.attributes || []);
  // prefijo -> URI de los namespaces "visiblemente utilizados" por este elemento y sus atributos
  const used = new Map<string, string>([[el.prefix || '', el.namespaceURI || '']]);
  const regular: C14nAttr[] = [];
  for (const a of attrs) {
    if (a.nodeName === 'xmlns' || a.nodeName.startsWith('xmlns:')) continue;
    regular.push(a);
    if (a.prefix) used.set(a.prefix, a.namespaceURI || '');
  }

  const nextRendered = new Map(rendered);
  const nsOut: Array<[string, string]> = [];
  for (const [p, uri] of used) {
    if (p === 'xml') continue;
    const prev = rendered.get(p);
    if (p === '') {
      if (uri !== (prev ?? '')) {
        nsOut.push(['', uri]);
        nextRendered.set('', uri);
      }
    } else if (uri && uri !== prev) {
      nsOut.push([p, uri]);
      nextRendered.set(p, uri);
    }
  }
  nsOut.sort((a, b) => (a[0] === b[0] ? 0 : a[0] === '' ? -1 : b[0] === '' ? 1 : a[0] < b[0] ? -1 : 1));
  regular.sort((a, b) => {
    const au = a.namespaceURI || '';
    const bu = b.namespaceURI || '';
    if (au !== bu) return au < bu ? -1 : 1;
    const al = a.localName || a.nodeName;
    const bl = b.localName || b.nodeName;
    return al < bl ? -1 : al > bl ? 1 : 0;
  });

  let out = `<${el.nodeName}`;
  for (const [p, uri] of nsOut) out += p === '' ? ` xmlns="${c14nEscapeAttr(uri)}"` : ` xmlns:${p}="${c14nEscapeAttr(uri)}"`;
  for (const a of regular) out += ` ${a.nodeName}="${c14nEscapeAttr(a.value)}"`;
  out += '>';

  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 1) out += c14nRenderElement(child, nextRendered);
    else if (child.nodeType === 3 || child.nodeType === 4) out += c14nEscapeText(child.data || '');
  }
  return `${out}</${el.nodeName}>`;
}

export function exclusiveC14n(xml: string): string {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  return c14nRenderElement(doc.documentElement as unknown as C14nNode, new Map());
}

function bytesToBase64(bytes: Uint8Array | string): string {
  if (typeof bytes === 'string') {
    return forge.util.encode64(bytes);
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return forge.util.encode64(binary);
}

/**
 * Abre e inspecciona un Certificado Digital Tributario (.p12 / .pfx) de SUNAT, Llama.pe, Camerfirma, Reniec, etc.
 * usando node-forge (compatible con cifrados RC2-40-CBC, 3DES y AES sin errores de OpenSSL 3).
 */
export function unlockPkcs12Certificate(
  p12Bytes: ArrayBuffer | Uint8Array | string,
  password: string
): CertificateMetadata {
  let derBinary = '';
  if (typeof p12Bytes === 'string') {
    // Base64 string
    derBinary = forge.util.decode64(p12Bytes);
  } else {
    const arr = p12Bytes instanceof Uint8Array ? p12Bytes : new Uint8Array(p12Bytes);
    const chunkSize = 0x8000;
    for (let i = 0; i < arr.length; i += chunkSize) {
      derBinary += String.fromCharCode(...arr.subarray(i, i + chunkSize));
    }
  }

  const p12Asn1 = forge.asn1.fromDer(derBinary);
  const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, password || '');

  // Extraer clave privada (pkcs8ShroudedKeyBag o keyBag)
  const shroudedBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[
    forge.pki.oids.pkcs8ShroudedKeyBag
  ] || [];
  const plainKeyBags = p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || [];
  const keyBag = [...shroudedBags, ...plainKeyBags].find((b) => Boolean(b.key));

  if (!keyBag || !keyBag.key) {
    throw new Error('No se encontró la clave privada dentro del archivo .p12 (verifica la contraseña).');
  }

  // Extraer certificado X.509 hoja (el que corresponde a la clave privada, no la CA intermedia)
  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  const validCerts = certBags.map((b) => b.cert).filter((c): c is forge.pki.Certificate => Boolean(c));
  if (!validCerts.length) {
    throw new Error('No se encontró el certificado X.509 dentro del archivo .p12.');
  }

  // Preferir el certificado que no sea CA o el que contenga RUC en Subject/OU/serialName
  const leafCert =
    validCerts.find((c) => {
      const attrs = c.subject.attributes.map((a) => String(a.value || '')).join(' ');
      return /\b(?:10|15|16|17|20)\d{9}\b/.test(attrs);
    }) ||
    validCerts.find((c) => {
      const bc = c.getExtension('basicConstraints') as { cA?: boolean } | null;
      return !bc?.cA;
    }) ||
    validCerts[0];

  const subjectAttrs = leafCert.subject.attributes.map((a) => `${a.shortName || a.name}=${a.value}`).join(', ');
  const subjectCN =
    String(leafCert.subject.getField('CN')?.value || '') || subjectAttrs;
  const issuerCN =
    String(leafCert.issuer.getField('CN')?.value || '') ||
    leafCert.issuer.attributes.map((a) => String(a.value || '')).join(', ');

  const rucMatch = subjectAttrs.match(/\b((?:10|15|16|17|20)\d{9})\b/);
  const notBefore = leafCert.validity.notBefore;
  const notAfter = leafCert.validity.notAfter;
  const nowMs = Date.now();
  const daysRemaining = Math.floor((notAfter.getTime() - nowMs) / 86_400_000);

  const certAsn1 = forge.pki.certificateToAsn1(leafCert);
  const certDerBytes = forge.asn1.toDer(certAsn1).getBytes();
  const certBase64Der = forge.util.encode64(certDerBytes);
  const privateKeyPem = forge.pki.privateKeyToPem(keyBag.key);

  return {
    subjectCN,
    issuerCN,
    serialNumber: leafCert.serialNumber,
    rucDetected: rucMatch?.[1],
    validFrom: notBefore.toISOString().slice(0, 10),
    validTo: notAfter.toISOString().slice(0, 10),
    isExpired: notAfter.getTime() < nowMs,
    daysRemaining,
    certBase64Der,
    privateKeyPem,
  };
}

/**
 * Genera un certificado X.509 + RSA 2048 temporal de prueba exclusivamente para entorno BETA de SUNAT
 * (el servidor e-beta.sunat.gob.pe acepta certificados autofirmados con usuario MODDATOS / moddatos),
 * por si el usuario desea probar Beta incluso antes de escribir la clave de su .p12 real.
 */
export function generateSelfSignedBetaCertificate(ruc: string, razonSocial: string): CertificateMetadata {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + Math.floor(Math.random() * 1e9).toString(16);
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 86_400_000);
  cert.validity.notAfter = new Date(now.getTime() + 365 * 86_400_000);

  const attrs = [
    { name: 'commonName', value: `${razonSocial} - ${ruc}` },
    { name: 'countryName', value: 'PE' },
    { name: 'organizationName', value: razonSocial },
    { shortName: 'OU', value: ruc },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  const certDer = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
  return {
    subjectCN: `${razonSocial} (DEMO BETA SUNAT)`,
    issuerCN: 'CERTIFICADO PRUEBA BETA SUNAT',
    serialNumber: cert.serialNumber,
    rucDetected: ruc,
    validFrom: cert.validity.notBefore.toISOString().slice(0, 10),
    validTo: cert.validity.notAfter.toISOString().slice(0, 10),
    isExpired: false,
    daysRemaining: 365,
    certBase64Der: forge.util.encode64(certDer),
    privateKeyPem: forge.pki.privateKeyToPem(keys.privateKey),
  };
}

/**
 * Valida la regla obligatoria #3 de SUNAT: Ventana legal de Fecha de Emisión.
 * SUNAT rechaza en Producción facturas cuya IssueDate tenga más de 3 días calendario de antigüedad
 * respecto a la fecha de envío (o sea futura).
 */
export function validarVentanaFechaEmisionSunat(
  fechaEmisionISO: string,
  hoyPeruISO: string
): {
  valida: boolean;
  diasAtraso: number;
  mensaje: string;
  fechaSugeridaCierre: string;
} {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaEmisionISO)) {
    return {
      valida: false,
      diasAtraso: 999,
      mensaje: `Formato de fecha inválido (${fechaEmisionISO}). Usa YYYY-MM-DD.`,
      fechaSugeridaCierre: hoyPeruISO,
    };
  }

  const [ey, em, ed] = fechaEmisionISO.split('-').map(Number);
  const [hy, hm, hd] = hoyPeruISO.split('-').map(Number);
  const emiUtc = Date.UTC(ey, em - 1, ed);
  const hoyUtc = Date.UTC(hy, hm - 1, hd);
  const diffDays = Math.round((hoyUtc - emiUtc) / 86_400_000);

  // Calcular último día del mes anterior si hoy estamos en día 1, 2 o 3 del mes (ej. 1 dic -> permite 30 nov!)
  let fechaSugeridaCierre = hoyPeruISO;
  if (hd <= 3) {
    const prevMonthEnd = new Date(Date.UTC(hy, hm - 1, 0));
    fechaSugeridaCierre = prevMonthEnd.toISOString().slice(0, 10);
  }

  if (diffDays < 0) {
    return {
      valida: false,
      diasAtraso: diffDays,
      mensaje: `La Fecha de Emisión (${fechaEmisionISO}) no puede ser futura respecto a hoy (${hoyPeruISO}).`,
      fechaSugeridaCierre: hoyPeruISO,
    };
  }

  if (diffDays > 3) {
    return {
      valida: false,
      diasAtraso: diffDays,
      mensaje: `Fuera de plazo SUNAT (${diffDays} días atrás). En Producción SUNAT exige máximo 3 días calendario desde la fecha de emisión; pon ${fechaSugeridaCierre} o ${hoyPeruISO} como Fecha de Emisión y mantén la fecha antigua dentro de "(SERVICIO ...)" en la descripción.`,
      fechaSugeridaCierre,
    };
  }

  return {
    valida: true,
    diasAtraso: diffDays,
    mensaje: `Dentro del plazo legal SUNAT (${diffDays === 0 ? 'emitida hoy' : `hace ${diffDays} día(s)`}).`,
    fechaSugeridaCierre,
  };
}

/**
 * Construye el XML UBL 2.1 estricto (sin CDATA y con todos los atributos de catálogo Anexo 8 SUNAT)
 * para Factura (01), Boleta (03) o Nota de Crédito (07).
 * Formateado canónicamente para firma digital XMLDSig C14N 1.0 exacta.
 */
export function buildCanonicalUnsignedUbl21(params: {
  rec: ComprobanteRecord;
  emisor: EmpresaEmisoraConfig;
  serieOverride?: string;
  correlativoOverride?: number;
  notaCreditoRef?: {
    serieNumeroModificado: string; // ej. F001-00000001
    tipoDocModificado: '01' | '03';
    codMotivo: '01' | '02' | '03' | '06' | '07'; // 01 = Anulación de la operación
    sustento: string;
  };
}): {
  unsignedBodyC14n: string; // Sin declaración XML, listo para SHA-256 C14N
  docId: string;
  tipoDoc: '01' | '03' | '07';
  rucEmisor: string;
  importeTotalStr: string;
  igvTotalStr: string;
} {
  const { rec, emisor, serieOverride, correlativoOverride, notaCreditoRef } = params;
  const calc = calculateComprobante(rec);
  const isNc = Boolean(notaCreditoRef) || rec.tipoComprobante === '07';
  const tipoDoc: '01' | '03' | '07' = isNc ? '07' : rec.tipoComprobante === '03' ? '03' : '01';

  const defaultSerie = isNc
    ? serieOverride || 'FC01'
    : tipoDoc === '01'
      ? serieOverride || rec.serieSunat || 'F001'
      : serieOverride || rec.serieSunat || 'B001';

  // En SEE del Contribuyente (sendBill), SUNAT exige que la serie de Factura empiece con F (ej. F001) y Boleta con B (ej. B001)
  const serieClean = defaultSerie.toUpperCase();
  const numInt = correlativoOverride ?? (parseInt(rec.numeroSunat || '1', 10) || 1);
  const numeroPadded = String(numInt).padStart(8, '0');
  const docId = `${serieClean}-${numeroPadded}`;

  const rucEmisor = (emisor.ruc || '10459037336').trim();
  const razonEmisor = escapeXmlStrict(emisor.razonSocial || 'EMPRESA EMISORA');
  const nombreComercial = escapeXmlStrict(emisor.nombreComercial || emisor.razonSocial || 'EMPRESA EMISORA');
  const currency = rec.moneda || 'PEN';
  const issueDate = escapeXmlStrict(rec.fechaEmisionSunat);
  const tasaPct = formatFixed(calc.tasaIgvPorcentaje, 2);

  // Sumar líneas exactas para garantizar que TaxTotal == suma(Line/TaxAmount) al céntimo en UBL 2.1
  const lineItems = calc.items.map((it, idx) => {
    const isGravado = it.afectacion === '10';
    const valorVenta = roundSunat(it.valorVenta, 2);
    const igvLinea = isGravado ? roundSunat(valorVenta * (calc.tasaIgvPorcentaje / 100), 2) : 0;
    const precioConIgv =
      it.cantidad > 0 ? roundSunat((valorVenta + igvLinea) / it.cantidad, 6) : roundSunat(it.precioUnitarioConIgv, 6);
    const valorUnitSinIgv = Number(it.valorUnitarioSunatStr);
    return {
      idx: idx + 1,
      unidad: safeAttr(it.unidad === 'UNIDAD' ? 'NIU' : it.unidad || 'NIU', 'NIU'),
      cantidadStr: formatFixed(it.cantidad, 2),
      valorVenta,
      igvLinea,
      precioConIgvStr: formatFixed(precioConIgv, 6),
      valorUnitStr: Number.isFinite(valorUnitSinIgv) ? valorUnitSinIgv.toFixed(6) : formatFixed(valorVenta, 6),
      afectacion: it.afectacion,
      isGravado,
      descripcion: escapeXmlStrict(it.descripcion),
    };
  });

  const sumGravada = roundSunat(
    lineItems.filter((l) => l.isGravado).reduce((a, b) => a + b.valorVenta, 0),
    2
  );
  const sumExonerada = roundSunat(
    lineItems.filter((l) => l.afectacion === '20').reduce((a, b) => a + b.valorVenta, 0),
    2
  );
  const sumInafecta = roundSunat(
    lineItems.filter((l) => l.afectacion === '30').reduce((a, b) => a + b.valorVenta, 0),
    2
  );
  const sumIgv = roundSunat(lineItems.reduce((a, b) => a + b.igvLinea, 0), 2);
  const sumLineExt = roundSunat(sumGravada + sumExonerada + sumInafecta, 2);
  const sumPayable = roundSunat(sumLineExt + sumIgv, 2);
  const letras = escapeXmlStrict(numeroALetrasSunat(sumPayable, currency));

  const docClienteScheme = rec.tipoDocCliente === '0' ? '0' : rec.tipoDocCliente || '6';
  const docClienteNum = escapeXmlStrict(rec.numeroDocCliente && rec.numeroDocCliente !== '-' ? rec.numeroDocCliente : '00000000');
  const razonCliente = escapeXmlStrict(rec.razonSocialCliente || 'CLIENTES VARIOS');

  const lineTag = isNc ? 'CreditNoteLine' : 'InvoiceLine';
  const qtyTag = isNc ? 'CreditedQuantity' : 'InvoicedQuantity';

  const linesXml = lineItems
    .map((l) => {
      const taxId = l.isGravado ? '1000' : l.afectacion === '20' ? '9997' : '9998';
      const taxName = l.isGravado ? 'IGV' : l.afectacion === '20' ? 'EXO' : 'INA';
      const taxCode = l.isGravado ? 'VAT' : l.afectacion === '20' ? 'VAT' : 'FRE';
      const catId = l.isGravado ? 'S' : l.afectacion === '20' ? 'E' : 'O';
      const pct = l.isGravado ? tasaPct : '0.00';

      return `  <cac:${lineTag}>
    <cbc:ID>${l.idx}</cbc:ID>
    <cbc:${qtyTag} unitCode="${l.unidad}" unitCodeListAgencyName="United Nations Economic Commission for Europe" unitCodeListID="UN/ECE rec 20">${l.cantidadStr}</cbc:${qtyTag}>
    <cbc:LineExtensionAmount currencyID="${currency}">${formatFixed(l.valorVenta, 2)}</cbc:LineExtensionAmount>
    <cac:PricingReference>
      <cac:AlternativeConditionPrice>
        <cbc:PriceAmount currencyID="${currency}">${l.precioConIgvStr}</cbc:PriceAmount>
        <cbc:PriceTypeCode listAgencyName="PE:SUNAT" listName="Tipo de Precio" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo16">01</cbc:PriceTypeCode>
      </cac:AlternativeConditionPrice>
    </cac:PricingReference>
    <cac:TaxTotal>
      <cbc:TaxAmount currencyID="${currency}">${formatFixed(l.igvLinea, 2)}</cbc:TaxAmount>
      <cac:TaxSubtotal>
        <cbc:TaxableAmount currencyID="${currency}">${formatFixed(l.valorVenta, 2)}</cbc:TaxableAmount>
        <cbc:TaxAmount currencyID="${currency}">${formatFixed(l.igvLinea, 2)}</cbc:TaxAmount>
        <cac:TaxCategory>
          <cbc:ID schemeAgencyName="United Nations Economic Commission for Europe" schemeID="UN/ECE 5305" schemeName="Tax Category Identifier">${catId}</cbc:ID>
          <cbc:Percent>${pct}</cbc:Percent>
          <cbc:TaxExemptionReasonCode listAgencyName="PE:SUNAT" listName="Afectacion del IGV" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo07">${l.afectacion}</cbc:TaxExemptionReasonCode>
          <cac:TaxScheme>
            <cbc:ID schemeAgencyName="PE:SUNAT" schemeID="UN/ECE 5153" schemeName="Codigo de tributos">${taxId}</cbc:ID>
            <cbc:Name>${taxName}</cbc:Name>
            <cbc:TaxTypeCode>${taxCode}</cbc:TaxTypeCode>
          </cac:TaxScheme>
        </cac:TaxCategory>
      </cac:TaxSubtotal>
    </cac:TaxTotal>
    <cac:Item>
      <cbc:Description>${l.descripcion}</cbc:Description>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="${currency}">${l.valorUnitStr}</cbc:PriceAmount>
    </cac:Price>
  </cac:${lineTag}>`;
    })
    .join('\n');

  const supplierXml = `  <cac:Signature>
    <cbc:ID>${docId}</cbc:ID>
    <cac:SignatoryParty>
      <cac:PartyIdentification>
        <cbc:ID>${rucEmisor}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyName>
        <cbc:Name>${razonEmisor}</cbc:Name>
      </cac:PartyName>
    </cac:SignatoryParty>
    <cac:DigitalSignatureAttachment>
      <cac:ExternalReference>
        <cbc:URI>#SignSUNAT</cbc:URI>
      </cac:ExternalReference>
    </cac:DigitalSignatureAttachment>
  </cac:Signature>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PartyIdentification>
        <cbc:ID schemeAgencyName="PE:SUNAT" schemeID="6" schemeName="Documento de Identidad" schemeURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06">${rucEmisor}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyName>
        <cbc:Name>${nombreComercial}</cbc:Name>
      </cac:PartyName>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${razonEmisor}</cbc:RegistrationName>
        <cac:RegistrationAddress>
          <cbc:ID schemeAgencyName="PE:INEI" schemeName="Ubigeos">040501</cbc:ID>
          <cbc:AddressTypeCode listAgencyName="PE:SUNAT" listName="Establecimientos anexos">0000</cbc:AddressTypeCode>
          <cbc:CityName>AREQUIPA</cbc:CityName>
          <cbc:CountrySubentity>AREQUIPA</cbc:CountrySubentity>
          <cbc:District>${escapeXmlStrict(emisor.distrito || 'CHIVAY')}</cbc:District>
          <cac:AddressLine>
            <cbc:Line>${escapeXmlStrict(emisor.direccion || 'DIRECCION FISCAL')}</cbc:Line>
          </cac:AddressLine>
          <cac:Country>
            <cbc:IdentificationCode listAgencyName="United Nations Economic Commission for Europe" listID="ISO 3166-1" listName="Country">PE</cbc:IdentificationCode>
          </cac:Country>
        </cac:RegistrationAddress>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PartyIdentification>
        <cbc:ID schemeAgencyName="PE:SUNAT" schemeID="${docClienteScheme}" schemeName="Documento de Identidad" schemeURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06">${docClienteNum}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${razonCliente}</cbc:RegistrationName>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingCustomerParty>`;

  const taxSubtotals: string[] = [];
  if (sumGravada > 0 || (sumExonerada === 0 && sumInafecta === 0)) {
    taxSubtotals.push(`    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="${currency}">${formatFixed(sumGravada, 2)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="${currency}">${formatFixed(sumIgv, 2)}</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:ID schemeAgencyName="United Nations Economic Commission for Europe" schemeID="UN/ECE 5305" schemeName="Tax Category Identifier">S</cbc:ID>
        <cac:TaxScheme>
          <cbc:ID schemeAgencyName="PE:SUNAT" schemeID="UN/ECE 5153" schemeName="Codigo de tributos">1000</cbc:ID>
          <cbc:Name>IGV</cbc:Name>
          <cbc:TaxTypeCode>VAT</cbc:TaxTypeCode>
        </cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>`);
  }
  if (sumExonerada > 0) {
    taxSubtotals.push(`    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="${currency}">${formatFixed(sumExonerada, 2)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="${currency}">0.00</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:ID schemeAgencyName="United Nations Economic Commission for Europe" schemeID="UN/ECE 5305" schemeName="Tax Category Identifier">E</cbc:ID>
        <cac:TaxScheme>
          <cbc:ID schemeAgencyName="PE:SUNAT" schemeID="UN/ECE 5153" schemeName="Codigo de tributos">9997</cbc:ID>
          <cbc:Name>EXO</cbc:Name>
          <cbc:TaxTypeCode>VAT</cbc:TaxTypeCode>
        </cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>`);
  }

  const taxTotalXml = `  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${currency}">${formatFixed(sumIgv, 2)}</cbc:TaxAmount>
${taxSubtotals.join('\n')}
  </cac:TaxTotal>`;

  const monetaryXml = `  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${currency}">${formatFixed(sumLineExt, 2)}</cbc:LineExtensionAmount>
    <cbc:TaxInclusiveAmount currencyID="${currency}">${formatFixed(sumPayable, 2)}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="${currency}">${formatFixed(sumPayable, 2)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>`;

  if (isNc) {
    const refDoc = escapeXmlStrict(notaCreditoRef?.serieNumeroModificado || 'F001-00000001');
    const refTipo = notaCreditoRef?.tipoDocModificado || '01';
    const codMot = notaCreditoRef?.codMotivo || '01';
    const sustento = escapeXmlStrict(notaCreditoRef?.sustento || 'Anulacion de la operacion');

    const ncXml = `<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">
  <ext:UBLExtensions>
    <ext:UBLExtension>
      <ext:ExtensionContent></ext:ExtensionContent>
    </ext:UBLExtension>
  </ext:UBLExtensions>
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>2.0</cbc:CustomizationID>
  <cbc:ID>${docId}</cbc:ID>
  <cbc:IssueDate>${issueDate}</cbc:IssueDate>
  <cbc:IssueTime>12:00:00</cbc:IssueTime>
  <cbc:Note languageLocaleID="1000">${letras}</cbc:Note>
  <cbc:DocumentCurrencyCode listAgencyName="United Nations Economic Commission for Europe" listID="ISO 4217 Alpha" listName="Currency">${currency}</cbc:DocumentCurrencyCode>
  <cac:DiscrepancyResponse>
    <cbc:ReferenceID>${refDoc}</cbc:ReferenceID>
    <cbc:ResponseCode listAgencyName="PE:SUNAT" listName="Tipo de nota de credito" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo09">${codMot}</cbc:ResponseCode>
    <cbc:Description>${sustento}</cbc:Description>
  </cac:DiscrepancyResponse>
  <cac:BillingReference>
    <cac:InvoiceDocumentReference>
      <cbc:ID>${refDoc}</cbc:ID>
      <cbc:DocumentTypeCode listAgencyName="PE:SUNAT" listName="Tipo de Documento" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01">${refTipo}</cbc:DocumentTypeCode>
    </cac:InvoiceDocumentReference>
  </cac:BillingReference>
${supplierXml}
${taxTotalXml}
${monetaryXml}
${linesXml}
</CreditNote>`;

    return {
      unsignedBodyC14n: ncXml,
      docId,
      tipoDoc: '07',
      rucEmisor,
      importeTotalStr: formatFixed(sumPayable, 2),
      igvTotalStr: formatFixed(sumIgv, 2),
    };
  }

  const paymentTermsXml =
    tipoDoc === '01'
      ? `  <cac:PaymentTerms>
    <cbc:ID>FormaPago</cbc:ID>
    <cbc:PaymentMeansID>${rec.formaPago === 'CREDITO' ? 'Credito' : 'Contado'}</cbc:PaymentMeansID>
  </cac:PaymentTerms>\n`
      : '';

  const invXml = `<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">
  <ext:UBLExtensions>
    <ext:UBLExtension>
      <ext:ExtensionContent></ext:ExtensionContent>
    </ext:UBLExtension>
  </ext:UBLExtensions>
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>2.0</cbc:CustomizationID>
  <cbc:ID>${docId}</cbc:ID>
  <cbc:IssueDate>${issueDate}</cbc:IssueDate>
  <cbc:IssueTime>12:00:00</cbc:IssueTime>
  <cbc:InvoiceTypeCode listAgencyName="PE:SUNAT" listID="0101" listName="Tipo de Documento" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01">${tipoDoc}</cbc:InvoiceTypeCode>
  <cbc:Note languageLocaleID="1000">${letras}</cbc:Note>
  <cbc:DocumentCurrencyCode listAgencyName="United Nations Economic Commission for Europe" listID="ISO 4217 Alpha" listName="Currency">${currency}</cbc:DocumentCurrencyCode>
${supplierXml}
${paymentTermsXml}${taxTotalXml}
${monetaryXml}
${linesXml}
</Invoice>`;

  return {
    unsignedBodyC14n: invXml,
    docId,
    tipoDoc,
    rucEmisor,
    importeTotalStr: formatFixed(sumPayable, 2),
    igvTotalStr: formatFixed(sumIgv, 2),
  };
}

/**
 * Construye el XML UBL 2.0 de Comunicación de Baja (RA-YYYYMMDD-N) para dar de baja Facturas dentro de plazo.
 */
export function buildCanonicalVoidedDocumentsXml(params: {
  emisor: EmpresaEmisoraConfig;
  fechaEmisionComprobantes: string; // YYYY-MM-DD de las facturas a dar de baja
  fechaGeneracionBaja: string;      // YYYY-MM-DD de hoy
  correlativoBaja: number;          // 1..999
  itemsBaja: Array<{
    tipoDoc: '01' | '03';
    serie: string;
    numero: string;
    motivo: string;
  }>;
}): {
  unsignedBodyC14n: string;
  docId: string;
  rucEmisor: string;
} {
  const { emisor, fechaEmisionComprobantes, fechaGeneracionBaja, correlativoBaja, itemsBaja } = params;
  const rucEmisor = (emisor.ruc || '10459037336').trim();
  const razonEmisor = escapeXmlStrict(emisor.razonSocial || 'EMPRESA EMISORA');
  const ymdCompact = fechaGeneracionBaja.replace(/-/g, '');
  const docId = `RA-${ymdCompact}-${correlativoBaja}`;

  const linesXml = itemsBaja
    .map(
      (it, idx) => `  <sac:VoidedDocumentsLine>
    <cbc:LineID>${idx + 1}</cbc:LineID>
    <cbc:DocumentTypeCode>${it.tipoDoc}</cbc:DocumentTypeCode>
    <sac:DocumentSerialID>${escapeXmlStrict(it.serie.toUpperCase())}</sac:DocumentSerialID>
    <sac:DocumentNumberID>${escapeXmlStrict(String(parseInt(it.numero, 10) || it.numero))}</sac:DocumentNumberID>
    <sac:VoidReasonDescription>${escapeXmlStrict(it.motivo || 'Error en emision de comprobante')}</sac:VoidReasonDescription>
  </sac:VoidedDocumentsLine>`
    )
    .join('\n');

  const xml = `<VoidedDocuments xmlns="urn:sunat:names:specification:ubl:peru:schema:xsd:VoidedDocuments-1" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2" xmlns:sac="urn:sunat:names:specification:ubl:peru:schema:xsd:SunatAggregateComponents-1">
  <ext:UBLExtensions>
    <ext:UBLExtension>
      <ext:ExtensionContent></ext:ExtensionContent>
    </ext:UBLExtension>
  </ext:UBLExtensions>
  <cbc:UBLVersionID>2.0</cbc:UBLVersionID>
  <cbc:CustomizationID>1.0</cbc:CustomizationID>
  <cbc:ID>${docId}</cbc:ID>
  <cbc:ReferenceDate>${escapeXmlStrict(fechaEmisionComprobantes)}</cbc:ReferenceDate>
  <cbc:IssueDate>${escapeXmlStrict(fechaGeneracionBaja)}</cbc:IssueDate>
  <cac:Signature>
    <cbc:ID>${docId}</cbc:ID>
    <cac:SignatoryParty>
      <cac:PartyIdentification>
        <cbc:ID>${rucEmisor}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyName>
        <cbc:Name>${razonEmisor}</cbc:Name>
      </cac:PartyName>
    </cac:SignatoryParty>
    <cac:DigitalSignatureAttachment>
      <cac:ExternalReference>
        <cbc:URI>#SignSUNAT</cbc:URI>
      </cac:ExternalReference>
    </cac:DigitalSignatureAttachment>
  </cac:Signature>
  <cac:AccountingSupplierParty>
    <cbc:CustomerAssignedAccountID>${rucEmisor}</cbc:CustomerAssignedAccountID>
    <cbc:AdditionalAccountID>6</cbc:AdditionalAccountID>
    <cac:Party>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${razonEmisor}</cbc:RegistrationName>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>
${linesXml}
</VoidedDocuments>`;

  return { unsignedBodyC14n: xml, docId, rucEmisor };
}

/**
 * Firma digitalmente un XML UBL canónico mediante Exclusive C14N (http://www.w3.org/2001/10/xml-exc-c14n#)
 * + RSA-SHA256 + Enveloped Signature y genera el paquete .ZIP oficial listo para sendBill / sendSummary.
 */
export async function signUblXmlAndPackZip(params: {
  unsignedBodyC14n: string;
  fileBaseName: string; // ej. 10459037336-01-F001-00000001 o 10459037336-RA-20261201-1
  docId: string;
  certMeta: CertificateMetadata;
  qrMeta?: {
    rucEmisor: string;
    tipoDoc: string;
    serie: string;
    numero: string;
    igvStr: string;
    totalStr: string;
    fechaISO: string;
    tipoDocCliente: string;
    docCliente: string;
  };
}): Promise<SignedSunatPackage> {
  const { unsignedBodyC14n, fileBaseName, docId, certMeta, qrMeta } = params;

  // 1. Digest SHA-256 sobre el documento en forma Exclusive C14N real (enveloped-signature: la firma aún no existe)
  const canonicalDoc = exclusiveC14n(unsignedBodyC14n);
  const mdDoc = forge.md.sha256.create();
  mdDoc.update(canonicalDoc, 'utf8');
  const digestValue = forge.util.encode64(mdDoc.digest().getBytes());

  // 2. Construir <ds:SignedInfo> en forma Exclusive C14N exacta (solo xmlns:ds en el nodo raíz de SignedInfo)
  const signedInfoCanonical =
    `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
    `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>` +
    `<ds:Reference URI="">` +
    `<ds:Transforms>` +
    `<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform>` +
    `<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform>` +
    `</ds:Transforms>` +
    `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>` +
    `<ds:DigestValue>${digestValue}</ds:DigestValue>` +
    `</ds:Reference>` +
    `</ds:SignedInfo>`;

  // 3. Firmar RSA-SHA256 con la clave privada del certificado .p12
  const privateKey = forge.pki.privateKeyFromPem(certMeta.privateKeyPem) as forge.pki.rsa.PrivateKey;
  const mdSign = forge.md.sha256.create();
  mdSign.update(signedInfoCanonical, 'utf8');
  const rawSig = privateKey.sign(mdSign);
  const signatureValue = forge.util.encode64(rawSig);

  // Nodos internos sin redeclarar xmlns:ds ya que <ds:Signature xmlns:ds="..."> lo declara
  const signedInfoInner = signedInfoCanonical.replace(
    `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">`,
    `<ds:SignedInfo>`
  );

  const signatureBlock =
    `<ds:Signature Id="SignSUNAT" xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
    signedInfoInner +
    `<ds:SignatureValue>${signatureValue}</ds:SignatureValue>` +
    `<ds:KeyInfo>` +
    `<ds:X509Data>` +
    `<ds:X509Certificate>${certMeta.certBase64Der}</ds:X509Certificate>` +
    `</ds:X509Data>` +
    `</ds:KeyInfo>` +
    `</ds:Signature>`;

  const signedBody = unsignedBodyC14n.replace(
    '<ext:ExtensionContent></ext:ExtensionContent>',
    `<ext:ExtensionContent>${signatureBlock}</ext:ExtensionContent>`
  );

  const signedXml = `<?xml version="1.0" encoding="UTF-8"?>\n${signedBody}`;
  const xmlFileName = `${fileBaseName}.xml`;
  const zipFileName = `${fileBaseName}.zip`;

  const zip = new JSZip();
  zip.file(xmlFileName, signedXml);
  const zipUint8 = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  const zipBase64 = bytesToBase64(zipUint8);

  const qrText = qrMeta
    ? `${qrMeta.rucEmisor}|${qrMeta.tipoDoc}|${qrMeta.serie}|${qrMeta.numero}|${qrMeta.igvStr}|${qrMeta.totalStr}|${qrMeta.fechaISO}|${qrMeta.tipoDocCliente}|${qrMeta.docCliente}|${digestValue}|`
    : `${docId}|${digestValue}|`;

  return {
    docId,
    fileBaseName,
    xmlFileName,
    zipFileName,
    signedXml,
    zipBase64,
    digestValue,
    signatureValue,
    qrText,
  };
}

/**
 * Descomprime y lee el archivo CDR (R-{RUC}-{Tipo}-{Serie}-{Numero}.zip) devuelto en Base64 por SUNAT.
 */
export async function parseSunatCdrZipBase64(cdrZipBase64: string): Promise<SunatCdrResult> {
  const binaryStr = forge.util.decode64(cdrZipBase64);
  const bytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }

  const zip = await JSZip.loadAsync(bytes);
  const xmlEntry = Object.values(zip.files).find(
    (f) => !f.dir && f.name.toLowerCase().endsWith('.xml')
  );

  if (!xmlEntry) {
    return {
      accepted: false,
      responseCode: 'SIN_XML',
      description: 'El archivo ZIP de respuesta CDR no contenía un XML legible.',
      notes: [],
      cdrZipBase64,
    };
  }

  const cdrXml = await xmlEntry.async('string');
  const codeMatch = cdrXml.match(/<(?:[a-zA-Z0-9]+:)?ResponseCode[^>]*>([^<]+)<\/(?:[a-zA-Z0-9]+:)?ResponseCode>/i);
  const descMatch = cdrXml.match(/<(?:[a-zA-Z0-9]+:)?Description[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9]+:)?Description>/i);
  const noteMatches = Array.from(
    cdrXml.matchAll(/<(?:[a-zA-Z0-9]+:)?Note[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9]+:)?Note>/gi)
  ).map((m) => m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim());

  const responseCode = (codeMatch?.[1] || '').trim();
  const description = (descMatch?.[1] || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .trim();

  return {
    accepted: responseCode === '0',
    responseCode: responseCode || '0',
    description: description || 'Comprobante procesado por SUNAT.',
    notes: noteMatches,
    cdrXml,
    cdrZipBase64,
  };
}

/**
 * Genera el PDF Oficial de Representación Impresa de Factura / Nota de Crédito Electrónica
 * con el diseño exacto del modelo oficial enviado (QUENAS PEÑA SHOW / COLONIAL TOURS, Valor Unitario sin IGV,
 * Sub Total Ventas, IGV 10.5%, Importe Total, SON:... y Código QR escaneable SUNAT).
 */
export async function generateOfficialElectronicInvoicePdfBlob(params: {
  rec: ComprobanteRecord;
  emisor: EmpresaEmisoraConfig;
  docId: string;
  digestValue: string;
  qrText: string;
  environment: SunatEnvironment;
  cdrDescription?: string;
}): Promise<Blob> {
  const { rec, emisor, docId, digestValue, qrText, environment, cdrDescription } = params;
  const calc = calculateComprobante(rec);
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

  // Si es BETA, sello sutil de seguridad indicando PRUEBA / SIN VALOR TRIBUTARIO
  if (environment === 'BETA') {
    doc.setTextColor(226, 232, 240);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(34);
    doc.text('ENTORNO BETA / PRUEBA SUNAT', 105, 165, { align: 'center', angle: 32 });
  }

  // Cabecera izquierda Emisor (idéntica a su factura oficial E001-1509)
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text((emisor.nombreComercial || emisor.razonSocial || 'EMPRESA EMISORA').toUpperCase(), 14, 17);
  doc.setFontSize(9.5);
  doc.text((emisor.razonSocial || '').toUpperCase(), 14, 22.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.text((emisor.direccion || 'CAL. FRANCISCO BOLOGNESI 1026').toUpperCase(), 14, 27.5);
  doc.text((emisor.distrito || 'CHIVAY - CAYLLOMA - AREQUIPA').toUpperCase(), 14, 32);

  // Recuadro derecho RUC + FACTURA ELECTRÓNICA + Serie-Número
  doc.setDrawColor(15, 23, 42);
  doc.setLineWidth(0.5);
  doc.rect(132, 12, 64, 23);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  const tituloDoc =
    rec.tipoComprobante === '07'
      ? 'NOTA DE CREDITO ELECTRONICA'
      : rec.tipoComprobante === '03'
        ? 'BOLETA DE VENTA ELECTRONICA'
        : 'FACTURA ELECTRONICA';
  doc.text(tituloDoc, 164, 18.5, { align: 'center' });
  doc.text(`RUC: ${emisor.ruc}`, 164, 24.5, { align: 'center' });
  doc.setFontSize(10.5);
  doc.text(docId, 164, 31, { align: 'center' });

  // Línea separadora y datos del receptor (Señor(es), RUC, Fecha de Emisión, Moneda, Forma de Pago)
  doc.setLineWidth(0.25);
  doc.line(14, 37, 196, 37);

  const [fy, fm, fd] = (rec.fechaEmisionSunat || '').split('-');
  const fechaDisp = fy && fm && fd ? `${fd}/${fm}/${fy}` : rec.fechaEmisionSunat;

  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'normal');
  doc.text('Fecha de Emisión', 14, 43);
  doc.text('Señor(es)', 14, 48);
  doc.text(rec.tipoDocCliente === '6' ? 'RUC' : 'Doc. Identidad', 14, 53);
  doc.text('Establecimiento del Emisor', 14, 58);
  doc.text('Tipo de Moneda', 14, 64);
  doc.text('Observación', 14, 69);

  doc.setFont('helvetica', 'bold');
  doc.text(`: ${fechaDisp}`, 56, 43);
  doc.text(`: ${(rec.razonSocialCliente || 'CLIENTES VARIOS').toUpperCase()}`, 56, 48);
  doc.text(`: ${rec.numeroDocCliente || '-'}`, 56, 53);
  doc.text(`: ${(emisor.direccion || '').toUpperCase().slice(0, 58)}`, 56, 58);
  doc.text(`: ${rec.moneda === 'USD' ? 'DOLARES AMERICANOS' : 'SOLES'}`, 56, 64);
  doc.setFont('helvetica', 'normal');
  doc.text(`: ${rec.observaciones || ''}`, 56, 69);
  doc.text(`Forma de pago: ${rec.formaPago === 'CREDITO' ? 'Crédito' : 'Contado'}`, 146, 43);

  // Tabla de ítems con columnas exactas de SUNAT: Cantidad | Unidad Medida | Descripción | Valor Unitario | ICBPER
  autoTable(doc, {
    startY: 73,
    head: [['Cantidad', 'Unidad Medida', 'Descripción', 'Valor Unitario', 'ICBPER']],
    body: calc.items.map((it) => [
      formatFixed(it.cantidad, 2),
      it.unidad === 'NIU' || it.unidad === 'UNIDAD' ? 'UNIDAD' : 'SERVICIO',
      it.descripcion,
      it.valorUnitarioSunatStr,
      '0.00',
    ]),
    theme: 'grid',
    styles: { fontSize: 8, cellPadding: 2.2, textColor: [15, 23, 42] },
    headStyles: {
      fillColor: [248, 250, 252],
      textColor: [15, 23, 42],
      lineColor: [15, 23, 42],
      lineWidth: 0.25,
      fontStyle: 'bold',
    },
    columnStyles: {
      0: { halign: 'right', cellWidth: 22 },
      1: { halign: 'center', cellWidth: 26 },
      2: { cellWidth: 88 },
      3: { halign: 'right', cellWidth: 26 },
      4: { halign: 'right', cellWidth: 20 },
    },
  });

  let finalY = ((doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 110) + 6;
  if (finalY > 215) {
    doc.addPage();
    finalY = 20;
  }

  // Izquierda: SON + Código QR oficial + Resumen Hash
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text(`SON: ${calc.montoEnLetras}`, 14, finalY + 5);

  try {
    const qrDataUrl = await QRCode.toDataURL(qrText, { margin: 1, width: 160 });
    doc.addImage(qrDataUrl, 'PNG', 14, finalY + 9, 28, 28);
  } catch {
    // ignore qr fallback
  }

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.3);
  doc.text(`Resumen (Hash): ${digestValue}`, 45, finalY + 17);
  doc.text(`Tasa IGV aplicada: ${calc.tasaIgvPorcentaje}%`, 45, finalY + 22);
  if (cdrDescription) {
    doc.text(`Estado SUNAT: ${cdrDescription.slice(0, 68)}`, 45, finalY + 27);
  }

  // Derecha: Cuadro desglosado Sub Total Ventas, Valor Venta, IGV, Importe Total (idéntico a E001-1509)
  const totalsRows: Array<[string, string]> = [
    ['Sub Total Ventas :', `S/ ${formatFixed(calc.opGravada, 2)}`],
    ['Descuentos :', `S/ ${formatFixed(calc.descuentoGlobal, 2)}`],
    ['Valor Venta :', `S/ ${formatFixed(calc.opGravada + calc.opExonerada + calc.opInafecta, 2)}`],
    [`IGV (${calc.tasaIgvPorcentaje}%) :`, `S/ ${formatFixed(calc.igvTotal, 2)}`],
    ['ICBPER :', 'S/ 0.00'],
    ['Importe Total :', `S/ ${formatFixed(calc.importeTotal, 2)}`],
  ];

  let ty = finalY + 2;
  for (let i = 0; i < totalsRows.length; i++) {
    const [lbl, val] = totalsRows[i];
    const isLast = i === totalsRows.length - 1;
    doc.setFont('helvetica', isLast ? 'bold' : 'normal');
    doc.setFontSize(isLast ? 9 : 8);
    doc.text(lbl, 154, ty + 4, { align: 'right' });
    doc.rect(156, ty, 40, 5.5);
    doc.text(val, 194, ty + 4, { align: 'right' });
    ty += 6.2;
  }

  // Pie legal SUNAT
  const footY = Math.max(ty + 8, finalY + 42);
  doc.line(14, footY, 196, footY);
  doc.setFont('helvetica', 'italic');
  doc.setFontSize(8);
  doc.text(
    environment === 'BETA'
      ? 'Representación impresa generada en Entorno BETA de Pruebas SUNAT (sin validez fiscal real).'
      : 'Representación impresa de Comprobante Electrónico autorizado. Puede consultarse en www.sunat.gob.pe.',
    105,
    footY + 5,
    { align: 'center' }
  );

  return doc.output('blob');
}
