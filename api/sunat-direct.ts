import type { IncomingMessage, ServerResponse } from 'http';

interface Req extends IncomingMessage {
  body?: unknown;
}
interface Res extends ServerResponse {
  status?: (code: number) => Res;
  json?: (body: unknown) => void;
}

const ENDPOINTS = {
  BETA: 'https://e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService',
  PRODUCCION: 'https://e-factura.sunat.gob.pe/ol-ti-itcpfegem/billService',
} as const;

function escapeXml(str: string): string {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sendJson(res: Res, status: number, payload: unknown) {
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    const nextRes = res.status(status);
    if (typeof nextRes.json === 'function') {
      nextRes.json(payload);
      return;
    }
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

async function readBody(req: Req): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object') {
    return req.body as Record<string, unknown>;
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 4_000_000) reject(new Error('Payload supera el límite permitido (4 MB).'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch {
        reject(new Error('JSON inválido en la petición.'));
      }
    });
    req.on('error', reject);
  });
}

function buildSoapEnvelope(params: {
  soapUsername: string; // ej. "10459037336MODDATOS" en Beta o "10459037336APISUNAT" en Producción
  soapPassword: string; // ej. "moddatos" en Beta o clave SOL secundaria en Producción
  method: 'sendBill' | 'sendSummary' | 'getStatus';
  zipFileName?: string;
  zipBase64?: string;
  ticket?: string;
}): { soapXml: string; soapAction: string } {
  const { soapUsername, soapPassword, method, zipFileName, zipBase64, ticket } = params;

  let bodyInner = '';
  let soapAction = `urn:${method}`;

  if (method === 'sendBill') {
    bodyInner = `    <ser:sendBill>
      <fileName>${escapeXml(zipFileName || '')}</fileName>
      <contentFile>${zipBase64 || ''}</contentFile>
    </ser:sendBill>`;
  } else if (method === 'sendSummary') {
    bodyInner = `    <ser:sendSummary>
      <fileName>${escapeXml(zipFileName || '')}</fileName>
      <contentFile>${zipBase64 || ''}</contentFile>
    </ser:sendSummary>`;
  } else {
    bodyInner = `    <ser:getStatus>
      <ticket>${escapeXml(ticket || '')}</ticket>
    </ser:getStatus>`;
  }

  const soapXml = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
                  xmlns:ser="http://service.sunat.gob.pe"
                  xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
  <soapenv:Header>
    <wsse:Security>
      <wsse:UsernameToken>
        <wsse:Username>${escapeXml(soapUsername)}</wsse:Username>
        <wsse:Password>${escapeXml(soapPassword)}</wsse:Password>
      </wsse:UsernameToken>
    </wsse:Security>
  </soapenv:Header>
  <soapenv:Body>
${bodyInner}
  </soapenv:Body>
</soapenv:Envelope>`;

  return { soapXml, soapAction };
}

function extractTagValue(xml: string, localName: string): string | undefined {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${localName}>`, 'i');
  const m = xml.match(re);
  return m ? m[1].trim() : undefined;
}

export default async function handler(req: Req, res: Res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    sendJson(res, 204, {});
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Método no permitido. Usa POST.' });
    return;
  }

  try {
    const body = await readBody(req);
    const environment = body.environment === 'PRODUCCION' ? 'PRODUCCION' : 'BETA';
    const method =
      body.method === 'sendSummary'
        ? 'sendSummary'
        : body.method === 'getStatus'
          ? 'getStatus'
          : 'sendBill';

    const ruc = String(body.ruc || '').replace(/\D/g, '');
    if (ruc.length !== 11) {
      sendJson(res, 400, { ok: false, error: 'El RUC del emisor debe tener exactamente 11 dígitos.' });
      return;
    }

    // En BETA, SUNAT exige {RUC}MODDATOS / moddatos (a menos que el usuario especifique otro explícito)
    const rawUser = String(body.usuarioSol || '').trim();
    const rawPass = String(body.claveSol || '').trim();

    let soapUsername = '';
    let soapPassword = '';

    if (environment === 'BETA') {
      const u = rawUser || 'MODDATOS';
      soapUsername = u.startsWith(ruc) ? u : `${ruc}${u}`;
      soapPassword = rawPass || 'moddatos';
    } else {
      if (!rawUser || !rawPass) {
        sendJson(res, 400, {
          ok: false,
          error: 'Para Producción debes ingresar tu Usuario SOL Secundario (ej. APISUNAT) y su Clave SOL.',
        });
        return;
      }
      soapUsername = rawUser.startsWith(ruc) ? rawUser : `${ruc}${rawUser}`;
      soapPassword = rawPass;
    }

    const zipFileName = String(body.zipFileName || '').trim();
    const zipBase64 = String(body.zipBase64 || '').trim();
    const ticket = String(body.ticket || '').trim();

    if ((method === 'sendBill' || method === 'sendSummary') && (!zipFileName || !zipBase64)) {
      sendJson(res, 400, { ok: false, error: 'Falta el nombre o contenido Base64 del paquete .ZIP firmado.' });
      return;
    }
    if (method === 'getStatus' && !ticket) {
      sendJson(res, 400, { ok: false, error: 'Falta el número de ticket para consultar estado en SUNAT.' });
      return;
    }

    const endpoint = ENDPOINTS[environment];
    const { soapXml, soapAction } = buildSoapEnvelope({
      soapUsername,
      soapPassword,
      method,
      zipFileName,
      zipBase64,
      ticket,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);

    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction: `"${soapAction}"`,
        Accept: 'text/xml, multipart/related, application/soap+xml',
      },
      body: soapXml,
      signal: controller.signal,
    });
    clearTimeout(timer);

    const rawSoapResponse = await upstream.text();

    // Detectar SOAP Fault devuelto por SUNAT (ej. código de rechazo 2017, 2335, 0100, etc.)
    const faultCode = extractTagValue(rawSoapResponse, 'faultcode');
    const faultString = extractTagValue(rawSoapResponse, 'faultstring');
    const detailMsg = extractTagValue(rawSoapResponse, 'message');

    if (faultCode || faultString) {
      sendJson(res, 200, {
        ok: false,
        environment,
        faultCode: faultCode || 'SOAP_FAULT',
        faultString: faultString || detailMsg || 'Rechazado por validación SOAP de SUNAT.',
        detailMessage: detailMsg,
        rawPreview: rawSoapResponse.slice(0, 1200),
      });
      return;
    }

    if (method === 'sendBill') {
      const applicationResponse = extractTagValue(rawSoapResponse, 'applicationResponse');
      if (!applicationResponse) {
        sendJson(res, 200, {
          ok: false,
          environment,
          error: `SUNAT respondió HTTP ${upstream.status} sin applicationResponse CDR.`,
          rawPreview: rawSoapResponse.slice(0, 1200),
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        environment,
        method,
        cdrZipBase64: applicationResponse.replace(/\s+/g, ''),
      });
      return;
    }

    if (method === 'sendSummary') {
      const ticketReturned = extractTagValue(rawSoapResponse, 'ticket');
      sendJson(res, 200, {
        ok: Boolean(ticketReturned),
        environment,
        method,
        ticket: ticketReturned,
        error: ticketReturned ? undefined : 'SUNAT no devolvió número de ticket en sendSummary.',
        rawPreview: ticketReturned ? undefined : rawSoapResponse.slice(0, 1000),
      });
      return;
    }

    // getStatus
    const statusCode = extractTagValue(rawSoapResponse, 'statusCode');
    const statusContent = extractTagValue(rawSoapResponse, 'content');
    sendJson(res, 200, {
      ok: statusCode === '0' || statusCode === '98' || Boolean(statusContent),
      environment,
      method,
      statusCode,
      cdrZipBase64: statusContent ? statusContent.replace(/\s+/g, '') : undefined,
    });
  } catch (err) {
    sendJson(res, 500, {
      ok: false,
      error: err instanceof Error ? err.message : 'Error de conexión con el servidor SOAP de SUNAT.',
    });
  }
}
