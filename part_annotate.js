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
// Depois das peças, a série (annotateSeries, abaixo).
function annotateParts(system, manualId, models = DEFAULT, { removeOther = false } = {}) {
  const text = String(system == null ? '' : system);
  return annotateSeries(annotatePartNumbers(text, manualId, models, removeOther), manualId, models, { removeOther });
}

function trechos(text) {
  const start = text.indexOf(START);
  if (start < 0) return null;
  let end = text.indexOf(END, start);
  if (end < 0) end = text.length;
  return [start, end];
}

function annotatePartNumbers(text, manualId, models, removeOther) {
  const eq = partEquipment(text, manualId, models);
  const span = trechos(text);
  if (!eq || !span) return text;
  const [start, end] = span;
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

// ── Série (PR-2) ─────────────────────────────────────────────────────────────
// Equipamento que é uma série (part_models.json → series, gerado por scripts/build_part_models.mjs).
// Nos trechos, cada grupo de modelos da família ganha anotação:
//   só modelos de fora        → "MP 5055 SP/6055 SP [não é deste equipamento]"
//   parte da série + de fora  → "MP 3555 SP/4055 SP [vale para o MP 3555]"
//   só modelos da série       → nada (os nomes já são deste equipamento)
// Com removeOther (servidor), o código (SP ou part number) logo depois de "<grupo só de fora>:" sai e fica
// "[valor de outro modelo]" (mesma ideia da 2a do mapa). 1 linha no começo do prompt diz a série.
// Grupo = 2+ modelos, ou 1 modelo seguido de ":" ("E82660: 60 ppm").
const SERIES_HEAD = 'Equipamento: série ';
const SERIES_TAG = /^\s*\[(?:vale para o |não é deste equipamento)/;
const VALUE_RX = (pn) => new RegExp('^\\s*:\\s*(\\bSP\\d-\\d{3}-\\d{3}\\b|' + pn + ')');

function seriesEquipment(system, manualId, models = DEFAULT) {
  const S = models && models.series;
  if (!S || typeof S !== 'object') return null;
  if (validId(manualId) && Object.prototype.hasOwnProperty.call(S, manualId)) return S[manualId];
  const head = String(system).replace(SERIES_HEAD, '').slice(0, 300);
  return Object.values(S).find(e => e.match.some(m => head.includes(m))) || null;
}

const tokenKey = m => m.slice(1).filter(Boolean).join('').toUpperCase();

// Grupos de modelos da série no texto: [{ start, end, keys }].
function seriesGroups(text, se) {
  const first = new RegExp('\\b(?:' + se.first + ')', 'g');
  const next = new RegExp('^\\s*[/,]\\s*(?:' + se.next + ')');
  const fam = new Set(se.family);
  const out = [];
  let m;
  while ((m = first.exec(text))) {
    const k = tokenKey(m);
    if (!fam.has(k)) continue;
    const keys = [k];
    let end = m.index + m[0].length, n;
    while ((n = next.exec(text.slice(end))) && fam.has(tokenKey(n))) { keys.push(tokenKey(n)); end += n[0].length; }
    const only = /^\s+only\b/i.exec(text.slice(end));
    if (only) end += only[0].length;
    first.lastIndex = end;
    if (keys.length < 2 && !/^\s*:/.test(text.slice(end))) continue;
    out.push({ start: m.index, end, keys: [...new Set(keys)] });
  }
  return out;
}

function annotateSeries(text, manualId, models = DEFAULT, { removeOther = false } = {}) {
  const se = seriesEquipment(text, manualId, models);
  if (!se) return text;
  let out = text;
  const span = trechos(out);
  if (span) {
    const [start, end] = span;
    const block = out.slice(start, end);
    const own = new Set(se.own);
    const valueRx = VALUE_RX(models.pnPattern);
    let res = '', at = 0;
    for (const g of seriesGroups(block, se)) {
      const mine = g.keys.filter(k => own.has(k));
      const outside = g.keys.length - mine.length;
      res += block.slice(at, g.end);
      at = g.end;
      if (SERIES_TAG.test(block.slice(g.end))) continue; // já anotado
      if (!outside) continue;
      if (mine.length) {
        if (se.own.every(k => mine.includes(k))) continue; // a série inteira está no grupo
        const names = mine.map(k => se.names[k]);
        const pfx = names[0].replace(/\S+$/, '');
        res += ` [vale para o ${names[0]}${names.slice(1).map(x => '/' + x.slice(pfx.length)).join('')}]`;
        continue;
      }
      res += ' [não é deste equipamento]';
      const v = removeOther && valueRx.exec(block.slice(g.end));
      if (v) {
        res += v[0].slice(0, v[0].length - v[1].length) + '[valor de outro modelo]';
        at = g.end + v[0].length;
      }
    }
    out = out.slice(0, start) + res + block.slice(at) + out.slice(end);
  }
  if (out.startsWith(SERIES_HEAD)) return out;
  return `${SERIES_HEAD}${se.label}. Quando o manual der valores por modelo, responda para cada modelo.\n\n${out}`;
}

module.exports = { annotateParts, annotateSeries, seriesEquipment, seriesGroups, partEquipment, loadPartModels, pnBase, START, END, SERIES_HEAD };
