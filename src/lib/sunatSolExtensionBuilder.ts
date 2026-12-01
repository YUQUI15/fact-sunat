import JSZip from 'jszip';
import type { ComprobanteRecord } from '../types/sunat';
import { calculateComprobante } from './sunatMath';
import { triggerDownload } from './exporters';

export interface AutoPilotoQueueInvoice {
  id: string;
  notaRef: string;
  tipoComprobante: '01' | '03';
  rucDniCliente: string;
  razonSocialCliente: string;
  moneda: 'PEN' | 'USD';
  formaPago: 'CONTADO' | 'CREDITO';
  tasaIgv: number;
  importeTotalEsperado: number;
  items: Array<{
    tipoItem: 'BIEN' | 'SERVICIO';
    cantidad: number;
    unidad: string; // NIU = UNIDAD, ZZ = SERVICIO
    codigo: string;
    descripcion: string;
    valorUnitarioStr: string;
    totalItem: number;
  }>;
}

export function buildAutoPilotoQueue(records: ComprobanteRecord[]): AutoPilotoQueueInvoice[] {
  return records
    .filter((r) => r.estado !== 'ANULADO')
    .map((rec) => {
      const calc = calculateComprobante(rec);
      return {
        id: rec.id,
        notaRef: rec.notaInterna || rec.id.slice(0, 6),
        tipoComprobante: rec.tipoComprobante === '03' ? '03' : '01',
        rucDniCliente: rec.numeroDocCliente || '-',
        razonSocialCliente: rec.razonSocialCliente || 'CLIENTES VARIOS',
        moneda: rec.moneda,
        formaPago: rec.formaPago,
        tasaIgv: calc.tasaIgvPorcentaje,
        importeTotalEsperado: calc.importeTotal,
        items: calc.items.map((it) => ({
          tipoItem: it.unidad === 'NIU' ? 'BIEN' : 'SERVICIO',
          cantidad: it.cantidad,
          unidad: it.unidad || 'NIU',
          codigo: it.codigo || '',
          descripcion: it.descripcion,
          valorUnitarioStr: it.valorUnitarioSunatStr,
          totalItem: it.totalLinea,
        })),
      };
    });
}

/**
 * Empaqueta en 1 clic una Extensión de Chrome Manifest V3 ("Auto-Piloto SEE-SOL")
 * con la cola de facturas/ítems YA INCRUSTADA para llenar formularios dentro de Portal SUNAT SOL
 * sin escribir uno por uno (requiere que el usuario ya haya iniciado sesión normalmente en SUNAT SOL).
 */
export async function downloadSunatSolExtensionZip(records: ComprobanteRecord[]): Promise<number> {
  const queue = buildAutoPilotoQueue(records);
  const zip = new JSZip();

  const manifest = {
    manifest_version: 3,
    name: 'FactSunat Auto-Piloto SEE-SOL (Asistente de Lotes)',
    version: '1.0.0',
    description:
      'Asistente de llenado automático de lotes de ítems y facturas dentro del formulario abierto de Portal SUNAT SEE-SOL (no interviene en login ni claves).',
    permissions: ['storage'],
    host_permissions: ['*://*.sunat.gob.pe/*'],
    content_scripts: [
      {
        matches: ['*://*.sunat.gob.pe/*'],
        js: ['preloadedQueue.js', 'content.js'],
        all_frames: true,
        run_at: 'document_idle',
      },
    ],
    web_accessible_resources: [
      {
        resources: ['pageBridge.js'],
        matches: ['*://*.sunat.gob.pe/*'],
      },
    ],
  };

  const preloadedQueueJs = `window.__FACTSUNAT_PRELOADED_QUEUE__ = ${JSON.stringify(queue, null, 2)};\n`;

  // Puente en el contexto de la página para hablar directamente con widgets Dojo (dijit.registry) de SUNAT SEE-SOL
  const pageBridgeJs = `(function () {
  function setNativeAndDojoValue(el, val) {
    if (!el) return false;
    try {
      // 1. Si SUNAT usa Dojo dijit sobre este nodo o su widget padre
      if (window.dijit && window.dijit.registry) {
        var widget = window.dijit.byNode(el) || (el.id && window.dijit.byId(el.id));
        if (!widget && el.closest) {
          var wNode = el.closest('[widgetid]');
          if (wNode) widget = window.dijit.byId(wNode.getAttribute('widgetid'));
        }
        if (widget && typeof widget.set === 'function') {
          widget.set('value', String(val));
          if (typeof widget.onChange === 'function') widget.onChange(String(val));
        }
      }
      // 2. Setter nativo HTML + secuencia completa de eventos
      var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) {
        desc.set.call(el, String(val));
      } else {
        el.value = String(val);
      }
      el.dispatchEvent(new Event('focus', { bubbles: true }));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Tab' }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      return true;
    } catch (e) {
      console.warn('[FactSunat Bridge]', e);
      return false;
    }
  }

  window.addEventListener('message', function (ev) {
    if (!ev.data || ev.data.source !== 'FACTSUNAT_AUTOPILOT') return;
    var cmd = ev.data.cmd;
    if (cmd === 'FILL_SELECTOR') {
      var el = document.querySelector(ev.data.selector);
      setNativeAndDojoValue(el, ev.data.value);
    } else if (cmd === 'CLICK_SELECTOR') {
      var btn = document.querySelector(ev.data.selector);
      if (btn) {
        btn.focus();
        btn.click();
      }
    }
  });
})();
`;

  const contentJs = `(function () {
  // Evitar mostrar el panel en marcos diminutos o en la pantalla de login de Clave SOL
  if (location.href.indexOf('oauth') !== -1 || location.href.indexOf('login') !== -1) return;
  if (window.innerWidth < 360 || window.innerHeight < 260) return;
  if (document.getElementById('fs-autopilot-root')) return;

  // Inyectar pageBridge.js para compatibilidad con Dojo (dijit) de SUNAT
  var script = document.createElement('script');
  script.src = chrome.runtime.getURL('pageBridge.js');
  (document.head || document.documentElement).appendChild(script);

  function bridgeFill(selector, value) {
    window.postMessage({ source: 'FACTSUNAT_AUTOPILOT', cmd: 'FILL_SELECTOR', selector: selector, value: value }, '*');
  }
  function bridgeClick(selector) {
    window.postMessage({ source: 'FACTSUNAT_AUTOPILOT', cmd: 'CLICK_SELECTOR', selector: selector }, '*');
  }

  // Heurísticas inteligentes para encontrar inputs del formulario de Factura/Boleta en SEE-SOL
  function findVisibleInputs() {
    return Array.from(document.querySelectorAll('input:not([type="hidden"]), textarea, select')).filter(function (el) {
      var r = el.getBoundingClientRect();
      return r.width > 20 && r.height > 12;
    });
  }

  function findInputByHint(hints, customSelector) {
    if (customSelector && document.querySelector(customSelector)) return customSelector;
    var all = findVisibleInputs();
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var meta = (
        (el.id || '') + ' ' +
        (el.name || '') + ' ' +
        (el.placeholder || '') + ' ' +
        (el.getAttribute('aria-label') || '')
      ).toLowerCase();
      var rowText = (el.closest('tr, div.dijit, div.row, td')?.textContent || '').slice(0, 120).toLowerCase();
      for (var h = 0; h < hints.length; h++) {
        if (meta.indexOf(hints[h]) !== -1 || rowText.indexOf(hints[h]) !== -1) {
          if (el.id) return '#' + CSS.escape(el.id);
          if (el.name) return el.tagName.toLowerCase() + '[name="' + el.name + '"]';
        }
      }
    }
    return null;
  }

  function findButtonByText(words) {
    var candidates = Array.from(document.querySelectorAll('button, input[type="button"], span.dijitButtonNode, a'));
    for (var i = 0; i < candidates.length; i++) {
      var t = (candidates[i].textContent || candidates[i].value || '').trim().toLowerCase();
      for (var w = 0; w < words.length; w++) {
        if (t === words[w] || (t.length < 28 && t.indexOf(words[w]) !== -1)) {
          var el = candidates[i];
          if (el.id) return '#' + CSS.escape(el.id);
          el.setAttribute('data-fs-btn', String(i));
          return '[data-fs-btn="' + i + '"]';
        }
      }
    }
    return null;
  }

  var state = {
    queue: window.__FACTSUNAT_PRELOADED_QUEUE__ || [],
    invIdx: 0,
    itemIdx: 0,
    doneMap: {},
    customSelectors: {},
    calibratingKey: null,
    autoRunning: false,
    minimized: false
  };

  chrome.storage.local.get(['fsQueue', 'fsInvIdx', 'fsDoneMap', 'fsSelectors'], function (res) {
    if (Array.isArray(res.fsQueue) && res.fsQueue.length > 0) state.queue = res.fsQueue;
    if (typeof res.fsInvIdx === 'number') state.invIdx = Math.min(res.fsInvIdx, Math.max(0, state.queue.length - 1));
    if (res.fsDoneMap) state.doneMap = res.fsDoneMap;
    if (res.fsSelectors) state.customSelectors = res.fsSelectors;
    render();
  });

  function persist() {
    chrome.storage.local.set({
      fsQueue: state.queue,
      fsInvIdx: state.invIdx,
      fsDoneMap: state.doneMap,
      fsSelectors: state.customSelectors
    });
  }

  // Modo calibración en 1 clic por si SUNAT cambia algún ID
  document.addEventListener('click', function (e) {
    if (!state.calibratingKey) return;
    var t = e.target;
    if (t.closest && t.closest('#fs-autopilot-root')) return;
    e.preventDefault();
    e.stopPropagation();
    var sel = t.id ? '#' + CSS.escape(t.id) : null;
    if (!sel) {
      var uid = 'fs_cal_' + Date.now();
      t.setAttribute('data-fs-cal', uid);
      sel = '[data-fs-cal="' + uid + '"]';
    }
    state.customSelectors[state.calibratingKey] = sel;
    state.calibratingKey = null;
    persist();
    render();
  }, true);

  function fillRucActual() {
    var inv = state.queue[state.invIdx];
    if (!inv) return;
    var rucSel = findInputByHint(['ruc', 'numdoc', 'documento', 'receptor'], state.customSelectors.ruc);
    if (rucSel) {
      bridgeFill(rucSel, inv.rucDniCliente);
      setStatus('✓ RUC ' + inv.rucDniCliente + ' colocado.');
    } else {
      setStatus('⚠ No se detectó casilla RUC en este marco. Usa 🎯 Calibrar RUC.');
    }
  }

  function fillItemActual(itemObj) {
    if (!itemObj) return false;
    // Seleccionar radio Bien vs Servicio si está visible
    var radios = Array.from(document.querySelectorAll('input[type="radio"]'));
    radios.forEach(function (r) {
      var lbl = (r.closest('label, td, div')?.textContent || '').toUpperCase();
      if (itemObj.tipoItem === 'BIEN' && lbl.indexOf('BIEN') !== -1) r.click();
      if (itemObj.tipoItem === 'SERVICIO' && lbl.indexOf('SERVICIO') !== -1) r.click();
    });

    var cantSel = findInputByHint(['cantidad', 'cant'], state.customSelectors.cantidad);
    var descSel = findInputByHint(['descripcion', 'descripción', 'glosa', 'detalle'], state.customSelectors.descripcion) || 'textarea';
    var vuSel = findInputByHint(['valorunitario', 'unitario', 'precio', 'valor'], state.customSelectors.vu);

    if (cantSel) bridgeFill(cantSel, itemObj.cantidad);
    if (descSel) bridgeFill(descSel, itemObj.descripcion);
    if (vuSel) bridgeFill(vuSel, itemObj.valorUnitarioStr);

    return Boolean(cantSel || vuSel);
  }

  async function runAutoItemsLoop() {
    var inv = state.queue[state.invIdx];
    if (!inv || !inv.items.length) return;
    state.autoRunning = true;
    render();

    for (var idx = state.itemIdx; idx < inv.items.length; idx++) {
      if (!state.autoRunning) break;
      state.itemIdx = idx;
      render();

      var addBtn = findButtonByText(['adicionar', 'agregar item', 'agregar']);
      if (addBtn) {
        bridgeClick(addBtn);
        await new Promise(function (r) { setTimeout(r, 750); });
      }

      fillItemActual(inv.items[idx]);
      await new Promise(function (r) { setTimeout(r, 550); });

      var okBtn = findButtonByText(['aceptar', 'grabar']);
      if (okBtn) {
        bridgeClick(okBtn);
        await new Promise(function (r) { setTimeout(r, 850); });
      } else {
        // Si no encuentra botón Aceptar automático, se detiene para revisión humana
        state.autoRunning = false;
        setStatus('Ítem #' + (idx + 1) + ' rellenado. Confirma Aceptar en SUNAT.');
        break;
      }
    }
    state.autoRunning = false;
    setStatus('✓ Carga de ítems finalizada. Revisa el Preliminar en SUNAT antes de Emitir.');
    render();
  }

  // Construcción del Panel Flotante Compacto
  var root = document.createElement('div');
  root.id = 'fs-autopilot-root';
  root.style.cssText = 'position:fixed;bottom:14px;right:14px;z-index:2147483647;width:330px;background:#181c28;color:#eef1f8;border:1px solid #4f58c8;border-radius:14px;box-shadow:0 12px 32px rgba(0,0,0,0.45);font-family:system-ui,sans-serif;font-size:12px;';
  document.body.appendChild(root);

  var statusMsg = 'Listo para asistir en SUNAT SEE-SOL.';
  function setStatus(m) {
    statusMsg = m;
    var el = document.getElementById('fs-ap-status');
    if (el) el.textContent = m;
  }

  function render() {
    var inv = state.queue[state.invIdx];
    var totalQ = state.queue.length;
    var item = inv && inv.items[state.itemIdx] ? inv.items[state.itemIdx] : (inv ? inv.items[0] : null);
    var isDone = inv && state.doneMap[inv.id];

    if (state.minimized) {
      root.style.width = '190px';
      root.innerHTML = '<div style="padding:10px 12px;display:flex;align-items:center;justify-content:space-between;cursor:pointer;" id="fs-ap-expand">' +
        '<strong>⚡ Auto-Piloto (' + (totalQ ? (state.invIdx + 1) + '/' + totalQ : '0') + ')</strong>' +
        '<span>▲</span></div>';
      document.getElementById('fs-ap-expand').onclick = function () { state.minimized = false; render(); };
      return;
    }

    root.style.width = '335px';
    root.innerHTML =
      '<div style="padding:10px 12px;background:#22283a;border-radius:14px 14px 0 0;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #2f3752;">' +
        '<div><strong style="color:#a5b4fc;">⚡ FactSunat Auto-Piloto SOL</strong></div>' +
        '<div style="display:flex;gap:6px;">' +
          '<label style="cursor:pointer;background:#2f3752;padding:2px 7px;border-radius:6px;font-size:10px;">📂 JSON<input type="file" id="fs-ap-file" accept=".json" style="display:none"/></label>' +
          '<button id="fs-ap-min" style="background:transparent;border:none;color:#a8b1c6;cursor:pointer;">▼</button>' +
        '</div>' +
      '</div>' +
      '<div style="padding:12px;display:flex;flex-direction:column;gap:8px;">' +
        (inv
          ? '<div style="display:flex;justify-content:space-between;align-items:center;">' +
              '<button id="fs-prev" style="padding:3px 8px;border-radius:6px;background:#2a3145;color:#fff;border:none;cursor:pointer;">◀</button>' +
              '<span style="font-weight:700;">Factura ' + (state.invIdx + 1) + ' de ' + totalQ + ' (' + inv.notaRef + ')' + (isDone ? ' ✅' : '') + '</span>' +
              '<button id="fs-next" style="padding:3px 8px;border-radius:6px;background:#2a3145;color:#fff;border:none;cursor:pointer;">▶</button>' +
            '</div>' +
            '<div style="background:#121520;padding:8px;border-radius:8px;border:1px solid #2a3145;line-height:1.4;">' +
              '<div><strong>RUC:</strong> ' + inv.rucDniCliente + ' · ' + inv.razonSocialCliente.slice(0, 22) + '</div>' +
              '<div><strong>Ítems:</strong> ' + inv.items.length + ' · <strong style="color:#6ee7b7;">Total S/ ' + inv.importeTotalEsperado.toFixed(2) + '</strong></div>' +
              (item ? '<div style="color:#fcd34d;margin-top:4px;font-size:11px;">Ítem ' + (state.itemIdx + 1) + '/' + inv.items.length + ': ' + item.cantidad + '× V.U. ' + item.valorUnitarioStr + '<br/><span style="color:#cbd5e1;">' + item.descripcion.slice(0, 68) + '</span></div>' : '') +
            '</div>' +
            '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">' +
              '<button id="fs-fill-ruc" style="padding:7px;border-radius:8px;background:#4c54c4;color:#fff;border:none;font-weight:700;cursor:pointer;">1. Llenar RUC</button>' +
              '<button id="fs-fill-item" style="padding:7px;border-radius:8px;background:#1f9d74;color:#fff;border:none;font-weight:700;cursor:pointer;">2. Llenar Ítem</button>' +
            '</div>' +
            (inv.items.length > 1
              ? '<button id="fs-loop" style="padding:7px;border-radius:8px;background:#d97706;color:#fff;border:none;font-weight:700;cursor:pointer;">' +
                  (state.autoRunning ? '⏸ Detener Bucle' : '⏩ Cargar los ' + inv.items.length + ' Ítems Seguido') +
                '</button>'
              : '') +
            '<div style="display:flex;justify-content:space-between;gap:4px;">' +
              '<button id="fs-mark-done" style="flex:1;padding:6px;border-radius:8px;background:#2a3145;color:#86e6c5;border:1px solid #39425c;font-weight:700;cursor:pointer;">✓ Marcar Emitida y Siguiente ▶</button>' +
            '</div>' +
            '<div style="display:flex;gap:4px;flex-wrap:wrap;font-size:10px;color:#94a3b8;">' +
              '<span>🎯 Calibrar si falla:</span>' +
              '<a href="#" data-cal="ruc" style="color:#93c5fd;">RUC</a>·' +
              '<a href="#" data-cal="cantidad" style="color:#93c5fd;">Cant</a>·' +
              '<a href="#" data-cal="descripcion" style="color:#93c5fd;">Desc</a>·' +
              '<a href="#" data-cal="vu" style="color:#93c5fd;">V.U.</a>' +
            '</div>'
          : '<div style="text-align:center;color:#94a3b8;padding:10px;">Carga un archivo .json desde FactSunat Pro.</div>') +
        '<div id="fs-ap-status" style="font-size:11px;color:#fcd34d;border-top:1px solid #2a3145;padding-top:6px;">' +
          (state.calibratingKey ? '👉 Haz clic en el campo "' + state.calibratingKey.toUpperCase() + '" de SUNAT...' : statusMsg) +
        '</div>' +
      '</div>';

    document.getElementById('fs-ap-min').onclick = function () { state.minimized = true; render(); };
    var fileIn = document.getElementById('fs-ap-file');
    if (fileIn) {
      fileIn.onchange = function (ev) {
        var f = ev.target.files && ev.target.files[0];
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function () {
          try {
            var parsed = JSON.parse(String(reader.result));
            state.queue = Array.isArray(parsed) ? parsed : (parsed.queue || []);
            state.invIdx = 0;
            state.itemIdx = 0;
            persist();
            setStatus('✓ Lote de ' + state.queue.length + ' comprobantes cargado.');
            render();
          } catch (err) {
            setStatus('Archivo JSON inválido.');
          }
        };
        reader.readAsText(f);
      };
    }

    if (inv) {
      document.getElementById('fs-prev').onclick = function () {
        state.invIdx = Math.max(0, state.invIdx - 1);
        state.itemIdx = 0;
        persist();
        render();
      };
      document.getElementById('fs-next').onclick = function () {
        state.invIdx = Math.min(totalQ - 1, state.invIdx + 1);
        state.itemIdx = 0;
        persist();
        render();
      };
      document.getElementById('fs-fill-ruc').onclick = fillRucActual;
      document.getElementById('fs-fill-item').onclick = function () {
        var ok = fillItemActual(item);
        setStatus(ok ? '✓ Cantidad, Descripción y V.U. llenados.' : 'Abre primero la ventana [Adicionar] ítem en SUNAT.');
      };
      var loopBtn = document.getElementById('fs-loop');
      if (loopBtn) {
        loopBtn.onclick = function () {
          if (state.autoRunning) { state.autoRunning = false; render(); }
          else { runAutoItemsLoop(); }
        };
      }
      document.getElementById('fs-mark-done').onclick = function () {
        state.doneMap[inv.id] = true;
        if (state.invIdx < totalQ - 1) state.invIdx += 1;
        state.itemIdx = 0;
        persist();
        render();
      };
      root.querySelectorAll('[data-cal]').forEach(function (a) {
        a.onclick = function (ev) {
          ev.preventDefault();
          state.calibratingKey = a.getAttribute('data-cal');
          render();
        };
      });
    }
  }

  // Atajo rápido de teclado: Alt + Q rellena el ítem actual inmediatamente
  document.addEventListener('keydown', function (e) {
    if (e.altKey && (e.key === 'q' || e.key === 'Q')) {
      var inv = state.queue[state.invIdx];
      var item = inv && inv.items[state.itemIdx];
      if (item) {
        fillItemActual(item);
        setStatus('⚡ [Alt+Q] Ítem rellenado.');
      }
    }
  });

  render();
})();
`;

  const readmeTxt = `====================================================================
AUTO-PILOTO CHROME PARA PORTAL SUNAT SEE-SOL (INSTALACIÓN EN 30 SEG)
====================================================================
Tu lote de ${queue.length} comprobante(s) YA VIENE PRECARGADO dentro de esta carpeta.

PASO 1: Descomprime este archivo .ZIP en una carpeta (ej. en el Escritorio).
PASO 2: En Google Chrome o Microsoft Edge, escribe en la barra de direcciones:
        chrome://extensions
PASO 3: Activa el interruptor "Modo de desarrollador" (arriba a la derecha).
PASO 4: Haz clic en "Cargar descomprimida" (arriba a la izquierda) y elige la carpeta descomprimida.
PASO 5: Ve a tu pestaña abierta de Portal SUNAT SOL -> Emitir Factura Electrónica.
        Verás en la esquina inferior derecha el panel "⚡ FactSunat Auto-Piloto SOL":
        - Botón "1. Llenar RUC": coloca el RUC del cliente automáticamente.
        - Abre [Adicionar] ítem en SUNAT y pulsa "2. Llenar Ítem" (o atajo Alt + Q):
          rellena Cantidad, Descripción exacta y Valor Unitario exacto sin escribir nada.
        - Si tu factura tiene muchos ítems (ej. 50 o 100 cenas), pulsa "⏩ Cargar Ítems Seguido".
        - Revisa el Preliminar en SUNAT, confirma Emitir y pulsa "✓ Marcar Emitida y Siguiente".
====================================================================
`;

  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('preloadedQueue.js', preloadedQueueJs);
  zip.file('pageBridge.js', pageBridgeJs);
  zip.file('content.js', contentJs);
  zip.file('LEEME_INSTALACION_30_SEGUNDOS.txt', readmeTxt);

  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  triggerDownload(blob, `AutoPiloto_SUNAT_SOL_${queue.length}_Docs.zip`);
  return queue.length;
}

export function downloadAutoPilotoQueueJson(records: ComprobanteRecord[]): void {
  const queue = buildAutoPilotoQueue(records);
  const blob = new Blob([JSON.stringify({ generatedAt: new Date().toISOString(), queue }, null, 2)], {
    type: 'application/json',
  });
  triggerDownload(blob, `Cola_AutoPiloto_SUNAT_${queue.length}_Docs.json`);
}
