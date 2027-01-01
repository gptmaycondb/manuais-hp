'use strict';
// ── Mapa "part number → modelos" ─────────────────────────────────────────────
// part_models.json é gerado por scripts/build_part_models.mjs (tabelas de peças do índice) e vai ao
// Render pelo sync-backend, junto com este arquivo. Anota cada part number dos TRECHOS com os modelos,
// para a IA não dar a peça de outro modelo da família:
//   "RM2-5679-000CN [peça do M501/M506/E50045/M527/E52545; não é do E52645]"
//   "RM2-2585-000CN [peça do E52645]"
// Equipamento: pelo manualId (quando o app mandar) ou pelo 1º parágrafo do prompt. Sem o arquivo,
// equipamento desconhecido ou número sem modelo: o texto fica como está.
const fs = require('fs');
const path = require('path');

function loadPartModels(file = path.join(__dirname, 'part_models.json')) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
const DEFAULT = loadPartModels();

const pnBase = pn => (pn.split('-').length === 3 ? pn.replace(/-\d{3}[A-Z]{0,2}$/, '') : pn);

// Os 2 textos que o app (src/chatPrompt.js) põe em volta dos trechos; o teste confere que batem.
const START = 'TRECHOS DO MANUAL:';
const END = '\n\nResponda baseando-se nos trechos acima.';
// manualId vem do cliente: só string curta de [a-z0-9_] e só chave própria do mapa (nada de __proto__).
const validId = id => typeof id === 'string' && id.length <= 64 && /^[a-z0-9_]+$/.test(id);

function partEquipment(system, manualId, models = DEFAULT) {
  const E = models && models.equipamentos;
  if (!E || typeof E !== 'object') return null;
  if (validId(manualId) && Object.prototype.hasOwnProperty.call(E, manualId)) return E[manualId];
  const head = String(system).slice(0, 300);
  return Object.values(E).find(e => e.match.some(m => head.includes(m))) || null;
}

// removeOther (servidor): o número que o mapa diz ser só de outro modelo sai do texto e fica só a nota
// "[part number do M501/…; não é do E52645]" (decisão 2a do PR #92: a IA não tem número errado para dar).
// Sem removeOther (app/offline, PR B): o número fica, com a anotação.
function annotateParts(system, manualId, models = DEFAULT, { removeOther = false } = {}) {
  const text = String(system == null ? '' : system);
  const eq = partEquipment(text, manualId, models);
  const start = text.indexOf(START);
  if (!eq || start < 0) return text;
  let end = text.indexOf(END, start);
  if (end < 0) end = text.length;
  const own = new Set(eq.own);
  // (?!…): número já anotado (ou pedaço de um número maior, ex.: RM2-5679 dentro de RM2-5679-000CN) fica.
  const rx = new RegExp(models.pnPattern + '(?![-\\w]*\\s*\\[peça)', 'g');
  const block = text.slice(start, end).replace(rx, pn => {
    const k = pnBase(pn);
    if (own.has(k)) return `${pn} [peça do ${eq.label}]`;
    const o = eq.other[k];
    if (!o) return pn;
    return removeOther ? `[part number do ${o.join('/')}; não é do ${eq.label}]` : `${pn} [peça do ${o.join('/')}; não é do ${eq.label}]`;
  });
  return text.slice(0, start) + block + text.slice(end);
}

module.exports = { annotateParts, partEquipment, loadPartModels, pnBase, START, END };
