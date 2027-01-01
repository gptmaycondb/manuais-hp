require('dotenv').config();
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

const app = express();
// ── CORS ─────────────────────────────────────────────────────────────────────
// Só o site (WEB_ORIGINS no Render, separado por vírgula) lê as respostas no navegador.
// O app nativo (APK novo e antigos) não manda Origin e continua aceito. CORS não é
// autenticação: a proteção continua sendo o token do Firebase.
const DEFAULT_WEB_ORIGINS = 'https://gptmaycondb.github.io';

function parseWebOrigins(value) {
  const raw = value === undefined ? DEFAULT_WEB_ORIGINS : String(value);
  return raw.split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
}

function isAllowedOrigin(origin, allowed) {
  return !origin || allowed.includes(origin);
}

const WEB_ORIGINS = parseWebOrigins(process.env.WEB_ORIGINS);
app.use(cors({
  origin: (origin, cb) => cb(null, isAllowedOrigin(origin, WEB_ORIGINS)),
  methods: ['GET', 'POST'],
  allowedHeaders: ['Authorization', 'Content-Type', 'Accept'],
  maxAge: 600,
}));
app.use(express.json({ limit: '4mb' }));

const PORT = process.env.PORT || 3000;
const SEMANTIC = process.env.SEMANTIC_SEARCH !== '0';
const REPO_RAW = 'https://raw.githubusercontent.com/gptmaycondb/techguide-ia/main/assets/embeddings';

// ── Model IDs (override via env vars, no rebuild required) ────────────────────
const GEMINI_MODEL    = process.env.GEMINI_MODEL    || 'gemini-2.5-flash';
const OPENAI_MODEL    = process.env.OPENAI_MODEL    || 'gpt-4o-mini';
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6';
// Gemini 2.5+ "pensa" antes de responder e os tokens de raciocínio contam no maxOutputTokens.
// Limite do Gemini = max_tokens do app + esta folga, para o raciocínio não comer a resposta.
// Ajustável no Render sem deploy (ver thoughts= no log de cada resposta do Gemini).
const GEMINI_THINKING_HEADROOM = parseHeadroom(process.env.GEMINI_THINKING_HEADROOM);
// Resposta sem nenhum texto (ex.: Gemini gastou o limite raciocinando): não é cobrada e vira erro no app.
const EMPTY_RESPONSE_MESSAGE = 'A IA não gerou resposta — tente de novo.';

function parseHeadroom(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 32768 ? n : 8192;
}

// Modelo efetivamente usado por provider (para o log).
function modelForProvider(provider) {
  if (provider === 'claude-opus') return 'claude-opus-4-8';
  if (provider === 'claude') return ANTHROPIC_MODEL;
  if (provider === 'openai') return OPENAI_MODEL;
  if (provider === 'gemini') return GEMINI_MODEL;
  return 'desconhecido';
}

function parseDailyLimit(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 10;
}

const DAILY_LIMIT = parseDailyLimit(process.env.DAILY_LIMIT);
const RESERVATION_TTL_MS = 5 * 60 * 1000;

const AUTH_ERROR = {
  error: 'auth_required',
  message: 'Sessão expirada, faça login novamente.',
};

function initializeFirebaseServices(serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT) {
  if (!serviceAccountJson) {
    console.error('Firebase Admin disabled: FIREBASE_SERVICE_ACCOUNT is missing');
    return null;
  }
  try {
    const serviceAccount = JSON.parse(serviceAccountJson);
    const firebaseApp = admin.apps.length
      ? admin.app()
      : admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    console.log('Firebase Admin initialized');
    return {
      auth: firebaseApp.auth(),
      firestore: firebaseApp.firestore(),
    };
  } catch (error) {
    console.error(`Firebase Admin disabled: invalid FIREBASE_SERVICE_ACCOUNT (${error.message})`);
    return null;
  }
}

function createRequireAuth(firebaseAuth) {
  return async function requireAuth(req, res, next) {
    const match = req.headers.authorization?.match(/^Bearer\s+(.+)$/i);
    if (!firebaseAuth || !match) {
      return res.status(401).json(AUTH_ERROR);
    }
    try {
      const decoded = await firebaseAuth.verifyIdToken(match[1]);
      req.uid = decoded.uid;
      req.email = decoded.email || null;
      return next();
    } catch {
      return res.status(401).json(AUTH_ERROR);
    }
  };
}

function getSaoPauloDay(value = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(value);
  const get = type => parts.find(part => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function isMasterEmail(email, masterEmail) {
  return Boolean(email && masterEmail)
    && email.trim().toLowerCase() === masterEmail.trim().toLowerCase();
}

function isValidRequestId(requestId) {
  return typeof requestId === 'string'
    && /^[A-Za-z0-9_-]{16,128}$/.test(requestId);
}

function cleanExpiredReservations(requests, nowMs) {
  const cleaned = {};
  for (const [requestId, entry] of Object.entries(requests || {})) {
    if (entry?.state === 'reserved' && Number(entry.expiresAtMs || 0) <= nowMs) continue;
    cleaned[requestId] = entry;
  }
  return cleaned;
}

function createUsageLimit({
  firestore,
  fieldValue,
  masterEmail = process.env.MASTER_EMAIL,
  dailyLimit = DAILY_LIMIT,
  now = () => new Date(),
  reservationTtlMs = RESERVATION_TTL_MS,
}) {
  return async function requireUsage(req, res, next) {
    const requestId = req.body?.requestId;
    if (!isValidRequestId(requestId)) {
      return res.status(400).json({
        error: 'request_id_required',
        message: 'Identificador da consulta ausente ou inválido.',
      });
    }
    if (isMasterEmail(req.email, masterEmail)) {
      req.usage = { unlimited: true };
      req.quotaReservation = { unlimited: true };
      return next();
    }
    if (!firestore) {
      return res.status(503).json({
        error: 'usage_unavailable',
        message: 'Controle de consultas temporariamente indisponível. Tente novamente.',
      });
    }

    const reservationTime = now();
    const day = getSaoPauloDay(reservationTime);
    const ref = firestore.collection('usage').doc(`${req.uid}_${day}`);
    const nowMs = reservationTime.getTime();
    let confirmed = 0;
    try {
      await firestore.runTransaction(async transaction => {
        const snapshot = await transaction.get(ref);
        const data = snapshot.exists ? snapshot.data() : {};
        confirmed = Number(data?.confirmed ?? data?.count ?? 0);
        const requests = cleanExpiredReservations(data?.requests, nowMs);
        const existing = requests[requestId];

        if (existing?.state === 'confirmed') return;
        if (existing?.state === 'reserved') {
          requests[requestId] = {
            ...existing,
            attempts: Number(existing.attempts || 1) + 1,
            expiresAtMs: nowMs + reservationTtlMs,
          };
        } else {
          const activeReservations = Object.values(requests)
            .filter(entry => entry?.state === 'reserved').length;
          if (confirmed + activeReservations >= dailyLimit) {
            const error = new Error('daily_limit_reached');
            error.code = 'daily_limit_reached';
            throw error;
          }
          requests[requestId] = {
            state: 'reserved',
            attempts: 1,
            createdAtMs: nowMs,
            expiresAtMs: nowMs + reservationTtlMs,
          };
        }

        transaction.set(ref, {
          uid: req.uid,
          day,
          confirmed,
          requests,
          updatedAt: fieldValue.serverTimestamp(),
        }, { merge: true });
      });
    } catch (error) {
      if (error.code === 'daily_limit_reached') {
        return res.status(429).json({
          error: 'rate_limit',
          message: 'Limite diário de consultas atingido. Libera à meia-noite.',
          used: confirmed,
          limit: dailyLimit,
        });
      }
      console.error(`Usage reservation failed for uid=${req.uid}:`, error.message);
      return res.status(503).json({
        error: 'usage_unavailable',
        message: 'Controle de consultas temporariamente indisponível. Tente novamente.',
      });
    }

    req.usage = { used: confirmed, limit: dailyLimit, remaining: dailyLimit - confirmed };
    req.quotaReservation = {
      firestore,
      fieldValue,
      ref,
      requestId,
      dailyLimit,
      now,
    };
    return next();
  };
}

async function confirmUsage(reservation) {
  if (reservation?.unlimited) return { unlimited: true };
  const { firestore, fieldValue, ref, requestId, dailyLimit, now } = reservation;
  let confirmed = 0;
  await firestore.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const data = snapshot.exists ? snapshot.data() : {};
    confirmed = Number(data?.confirmed ?? data?.count ?? 0);
    const requests = cleanExpiredReservations(data?.requests, now().getTime());
    const existing = requests[requestId];
    if (existing?.state === 'confirmed') return;
    if (existing?.state !== 'reserved') {
      const error = new Error('usage_reservation_expired');
      error.code = 'usage_reservation_expired';
      throw error;
    }

    confirmed += 1;
    requests[requestId] = {
      state: 'confirmed',
      confirmedAtMs: now().getTime(),
    };
    transaction.set(ref, {
      confirmed,
      requests,
      updatedAt: fieldValue.serverTimestamp(),
    }, { merge: true });
  });
  return { used: confirmed, limit: dailyLimit, remaining: dailyLimit - confirmed };
}

async function releaseUsage(reservation) {
  if (!reservation || reservation.unlimited) {
    return reservation?.unlimited ? { unlimited: true } : null;
  }
  const { firestore, fieldValue, ref, requestId, dailyLimit, now } = reservation;
  let confirmed = 0;
  await firestore.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const data = snapshot.exists ? snapshot.data() : {};
    confirmed = Number(data?.confirmed ?? data?.count ?? 0);
    const requests = cleanExpiredReservations(data?.requests, now().getTime());
    const existing = requests[requestId];
    if (existing?.state !== 'reserved') return;

    const attempts = Number(existing.attempts || 1);
    if (attempts > 1) {
      requests[requestId] = { ...existing, attempts: attempts - 1 };
    } else {
      delete requests[requestId];
    }
    transaction.set(ref, {
      requests,
      updatedAt: fieldValue.serverTimestamp(),
    }, { merge: true });
  });
  return { used: confirmed, limit: dailyLimit, remaining: dailyLimit - confirmed };
}

function isProviderRateLimit(error) {
  return error?.status === 429
    || error?.statusCode === 429
    || /(?:429|rate.?limit|quota|resource_exhausted)/i.test(error?.message || '');
}

const firebaseServices = initializeFirebaseServices();
const requireAuth = createRequireAuth(firebaseServices?.auth);
const requireUsage = createUsageLimit({
  firestore: firebaseServices?.firestore,
  fieldValue: admin.firestore.FieldValue,
});

// ── Instrução de formato universal (todos os providers) ───────────────────────
// Brevidade: só o que foi perguntado, sem enfeite; não localizado em até 3 linhas.
// Fidelidade: seções só quando os trechos sustentam; Complemento só para conselho geral
// (nunca números, páginas, menus, faixas de SP, códigos alternativos ou estatísticas);
// trecho cortado não é completado de memória.
// Anota os part numbers dos TRECHOS com os modelos (mapa backend/part_models.json). Ver part_annotate.js.
const { annotateParts } = require('./part_annotate');

const FORMAT_INSTRUCTION = [
  '',
  '',
  'IDIOMA:',
  '- Responda sempre em português do Brasil.',
  '- Só a primeira linha leva o texto original do manual: "<código> <descrição do manual> (<tradução>)". Em todas as outras linhas (descrição, causas, passos, observações) escreva só em português: não copie a frase em inglês e não ponha tradução entre parênteses (errado: "Controller stalled (Controlador travado)"; certo: "Controlador travado").',
  '- Ficam exatamente como no manual, sem traduzir e sem tradução entre parênteses: códigos, part numbers, números e valores de SP, nomes de peças, placas, conectores e sinais (ex.: "Reconecte os conectores entre a Imaging IOB e a ID Chip Contact Board.").',
  '- Só nome e caminho de menu levam tradução entre parênteses, como no manual (ex.: "Manage Supplies (Gerenciar suprimentos)"); causa, descrição e passo, nunca. Menu em português fica igual.',
  '',
  'FORMATO (o app mostra texto puro):',
  '- Texto simples, sem markdown: não use **, __, #, ##, crases nem tabelas.',
  '- Títulos curtos em linha própria (ex.: "Causas:", "Solução:"); listas com • ou com números (1., 2., 3.).',
  '',
  'TAMANHO E ESTILO:',
  '- Responda só o que foi perguntado, de forma curta e direta.',
  '- Responda somente à última mensagem do usuário; use o histórico apenas como contexto.',
  '- Sem introdução (ex.: "Como técnico especialista..."), sem resumo no fim, sem oferecer ajuda extra e sem pedir mais dados ao usuário (exceto pedir para conferir o código digitado).',
  '- Não use caixas desenhadas com caracteres, emojis, checklists, fluxogramas, tabelas de severidade, frequência ou eficácia, nem seções de "possíveis interpretações". Não repita a mesma informação.',
  '- Código encontrado nos trechos: a primeira linha é o código, a descrição original do manual e a tradução entre parênteses (ex.: "<código> <descrição do manual> (<tradução>)"). Depois, só as seções que os trechos sustentam (causas, solução em passos numerados, peças e, quando os trechos trouxerem, verificação de recuperação e ajustes após o reparo (SPs)). O procedimento do manual vai completo, traduzido; o que não entra é enfeite.',
  '- Procedimento: passos na ordem; no fim, os de DEPOIS do serviço (ligar, página de teste, zerar contador): o bloco "After performing service" vai no fim, mesmo que venha antes nos trechos.',
  '- Pergunta sem procedimento nos trechos: resposta curta, de até cerca de 8 linhas.',
  '- Código não localizado: no máximo 3 linhas — diga que não consta nos manuais deste equipamento, peça para conferir a digitação exatamente como aparece no painel e sugira consultar o service manual (PDF na aba Manuais). Nada além disso.',
  '',
  'FIDELIDADE AOS TRECHOS:',
  '- Use apenas as seções que os trechos sustentam. Omita as seções sem conteúdo nos trechos; não preencha seção com suposições.',
  '- SP (Service Program) só existe na Ricoh. Pedido de SP em equipamento HP: comece dizendo, com suas palavras, que equipamentos HP não usam SP; depois dê o ajuste equivalente dos trechos ou, se não houver, diga que não consta no manual.',
  '- (Complemento) só para conselho geral e curto que NÃO esteja nos trechos (ex.: verificar conectores, reiniciar o equipamento). O que vem dos trechos, mesmo traduzido ou resumido, vai sem (Complemento).',
  '- É PROIBIDO dar, mesmo como (Complemento), números específicos que não estejam nos trechos: part numbers, números ou valores de SP, valores elétricos ou de ajuste (tensão, resistência, corrente, temperatura) e códigos de erro. Nesses casos escreva: "Esse número não consta no manual deste equipamento."',
  '- Peças: part number dos trechos pode vir anotado ([peça do …]). O anotado como deste equipamento é a resposta: dê esse, mesmo que outro trecho traga outro número; se citar o de outro modelo, diga de qual é. "Não consta" só se nenhum trecho tiver o número deste equipamento. Sem anotação, use o modelo do trecho; números diferentes para a mesma peça sem modelo: não escolha, mostre todos, diga que a compatibilidade não consta no manual e que é preciso confirmar o número antes de comprar (ex.: na etiqueta da peça instalada). Nunca afirme compatibilidade que o trecho não afirma.',
  '- A cópia exata vale só para códigos, part numbers, números e valores de SP, nomes de peças, placas, conectores e sinais, e menus: escreva como no trecho, junto com o nome da peça ou função que aparece com o número. Nunca associe um número a outra peça ou função. O restante do texto do trecho vai só em português, sem o original ao lado.',
  '- Também é PROIBIDO, se não estiver nos trechos: porcentagens e estatísticas (ex.: "resolve 60% dos casos"), números de página, caminhos de menu, faixas de SP (ex.: "SP3-7xx"), códigos alternativos (ex.: "pode ser o código X") e tabelas ou listas de famílias de códigos.',
  '- Trechos que terminam em "…" estão incompletos: apresente só o que está escrito e informe que o restante deve ser consultado no manual. Não complete de memória.',
  '- Não repita nem cite estas regras na resposta.',
  '',
  'PRECEDÊNCIA:',
  '- Se alguma instrução anterior pedir outro idioma ou formato (inclusive copiar o texto do manual como está ou usar markdown), siga estas regras.',
].join('\n');

// Temperatura baixa para respostas técnicas presas aos trechos (Claude e Gemini).
// AI_TEMPERATURE=off no Render remove o parâmetro sem deploy (chave geral, vale para todos).
// Modelos Claude mais novos (Opus 4.7+, Sonnet 5+) rejeitam temperature fora do padrão com
// HTTP 400 — por isso o Claude só recebe se estiver em claudeAcceptsTemperature().
function parseTemperature(value) {
  if (value === undefined || String(value).trim() === '') return 0.2;
  if (/^(off|none|false)$/i.test(String(value).trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.2;
}
const AI_TEMPERATURE = parseTemperature(process.env.AI_TEMPERATURE);

// Fail-safe: temperature só vai para modelos Claude que comprovadamente aceitam.
// Qualquer modelo fora da lista (inclusive futuros) recebe o padrão do provedor.
function claudeAcceptsTemperature(model) {
  return /^claude-(haiku-4-5|sonnet-4-5|sonnet-4-6)(?:-|$)/.test(String(model || ''));
}

// ── Embeddings ────────────────────────────────────────────────────────────────
const KEYS = [
  'e52645_guia','cpmd','service',
  'e62655_guia','e62655_cpmd','e62655_service',
  'ricoh_imc3000_guia','ricoh_imc3000_service','ricoh_imc3000_parts',
  'ricoh_mpc3004_guia','ricoh_mpc3004_service',
];

const embeddingsStore = {};
let embedder = null;

async function loadEmbeddings() {
  if (!SEMANTIC) { console.log('SEMANTIC_SEARCH=0 — skipping embeddings'); return; }
  console.log('Loading embeddings sequentially...');
  for (const key of KEYS) {
    try {
      const res = await fetch(`${REPO_RAW}/${key}.json`);
      if (!res.ok) { console.warn(`skip ${key}: HTTP ${res.status}`); continue; }
      const data = await res.json();
      const chunks = data[key] || [];
      if (!chunks.length) continue;
      const dim = chunks[0].e.length;
      const vecs = new Float32Array(chunks.length * dim);
      chunks.forEach((c, i) => vecs.set(c.e, i * dim));
      embeddingsStore[key] = { texts: chunks.map(c => c.t), vecs, dim };
      console.log(`  ${key}: ${chunks.length} chunks`);
      if (global.gc) global.gc();
    } catch (e) { console.warn(`skip ${key}:`, e.message); }
  }
  console.log('Embeddings loaded.');
}

async function loadEmbedder() {
  if (!SEMANTIC) return;
  try {
    const { pipeline } = await import('@xenova/transformers');
    embedder = await pipeline('feature-extraction', 'Xenova/paraphrase-multilingual-MiniLM-L12-v2', { quantized: true });
    console.log('Embedder ready.');
  } catch (e) { console.warn('Embedder failed:', e.message); }
}

function cosineSim(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9);
}

async function semanticSearch(query, key, topK = 5) {
  const store = embeddingsStore[key];
  if (!store || !embedder) return [];
  const out = await embedder(query, { pooling: 'mean', normalize: true });
  const qVec = Array.from(out.data);
  const { texts, vecs, dim } = store;
  const scores = texts.map((t, i) => ({
    t, score: cosineSim(qVec, Array.from(vecs.subarray(i * dim, (i+1) * dim)))
  }));
  scores.sort((a, b) => b.score - a.score);
  return scores.slice(0, topK).map(s => s.t);
}

function keywordSearch(query, key, topK = 5) {
  const store = embeddingsStore[key];
  if (!store) return [];
  const q = query.toLowerCase().split(/\s+/);
  const scored = store.texts
    .map(t => ({ t, score: q.reduce((s, w) => s + (t.toLowerCase().includes(w) ? 1 : 0), 0) }))
    .filter(x => x.score > 0);
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK).map(s => s.t);
}

// ── Lazy AI providers ─────────────────────────────────────────────────────────
function buildClaudeParams(systemPrompt, messages, maxTokens, model) {
  const resolvedModel = model || ANTHROPIC_MODEL;
  const sendTemperature = AI_TEMPERATURE !== null && claudeAcceptsTemperature(resolvedModel);
  return {
    model: resolvedModel,
    max_tokens: maxTokens || 3072,
    ...(sendTemperature ? { temperature: AI_TEMPERATURE } : {}),
    system: systemPrompt,
    messages,
  };
}

function buildGeminiConfig(systemPrompt, maxTokens) {
  return {
    systemInstruction: systemPrompt,
    maxOutputTokens: (maxTokens || 3072) + GEMINI_THINKING_HEADROOM,
    ...(AI_TEMPERATURE === null ? {} : { temperature: AI_TEMPERATURE }),
  };
}

// Motivo de parada de cada provedor → a resposta foi cortada pelo limite de tamanho?
function isLengthStop(reason) {
  return reason === 'max_tokens' || reason === 'MAX_TOKENS' || reason === 'length';
}

// ── Falhas do provedor de IA ─────────────────────────────────────────────────
// O servidor classifica a falha e manda ao app uma mensagem em português; o texto cru do
// provedor vai só para o log.
const CHAT_RETRY_DELAY_MS = 1000;
const RATE_LIMIT_MESSAGE = 'Serviço de IA temporariamente indisponível. Tente em instantes.';
const PROVIDER_NAMES = { gemini: 'Gemini', claude: 'Claude', 'claude-opus': 'Claude', openai: 'OpenAI' };

// Hora de Brasília em que a cota diária grátis do Gemini volta (meia-noite do Pacífico):
// 5h com o horário padrão dos EUA, 4h no horário de verão deles. null se não der para calcular.
function geminiDailyResetHourBrasilia(now = new Date()) {
  const la = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const part = type => Number(la.find(p => p.type === type).value);
  for (const offsetHours of [7, 8]) {
    const candidate = new Date(Date.UTC(part('year'), part('month') - 1, part('day') + 1, offsetHours));
    const laTime = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(candidate);
    if (laTime === '00:00') {
      return Number(new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23',
      }).format(candidate));
    }
  }
  return null;
}

// transient = vale 1 nova tentativa (se nada de texto saiu); o resto nunca é repetido.
function classifyProviderError(err) {
  const status = Number(err?.status || err?.statusCode) || null;
  const raw = String(err?.message || '');
  if (err?.code === 'empty_response') return 'empty';
  if (err?.code === 'client_disconnected') return 'disconnected';
  if (isProviderRateLimit(err)) {
    if (/PerDay/.test(raw)) return 'quota_day';
    if (/PerMinute/.test(raw)) return 'quota_minute';
    return 'rate_limit';
  }
  if (status === 401 || status === 403 || /API_KEY|API key/i.test(raw)) return 'not_configured';
  if (status && status >= 400 && status < 500) return 'other';
  if (err?.code === 'stream_interrupted') return 'transient';
  if ((status && status >= 500) ||
      /Incomplete JSON segment|terminated|ECONNRESET|socket hang up|overloaded|UNAVAILABLE|fetch failed/i.test(raw)) {
    return 'transient';
  }
  return 'other';
}

// No máximo 1 nova tentativa: só falha passageira, antes de qualquer texto, com o app conectado.
// Claude: o SDK já repete sozinho os erros HTTP (5xx/529); aqui só o erro dentro do stream.
function shouldRetryProvider(ctx) {
  const { kind, err, provider, attempt, sentChars, disconnected } = ctx;
  if (attempt !== 1 || sentChars > 0 || disconnected || kind !== 'transient') return false;
  if ((provider === 'claude' || provider === 'claude-opus') && (err?.status || err?.statusCode)) return false;
  return true;
}

// Evento/JSON de erro para o app. Se já saiu texto, é "interrompida" (o app novo mantém o texto).
function providerErrorEvent(kind, provider, sentChars, now = new Date()) {
  const name = PROVIDER_NAMES[provider] || 'provedor de IA';
  if (sentChars > 0 && kind !== 'disconnected') {
    return { status: 502, error: 'provider_interrupted', message: `O ${name} interrompeu a resposta — tente de novo.` };
  }
  if (kind === 'transient') {
    return { status: 503, error: 'provider_unavailable', message: `O ${name} não conseguiu responder agora — tente de novo.` };
  }
  if (kind === 'quota_day') {
    const hour = geminiDailyResetHourBrasilia(now);
    return { status: 429, error: 'provider_quota_day', message: `O limite grátis do ${name} acabou por hoje. ` +
      (hour === null ? 'Tente amanhã ou use o Claude.' : `Volta às ${hour}h (horário de Brasília). Até lá, use o Claude.`) };
  }
  if (kind === 'quota_minute') {
    return { status: 429, error: 'provider_quota_minute', message: `Muitas perguntas seguidas no ${name}. Espere 1 minuto e tente de novo.` };
  }
  if (kind === 'rate_limit') return { status: 429, error: 'provider_rate_limit', message: RATE_LIMIT_MESSAGE };
  if (kind === 'empty') return { status: 502, error: 'empty_response', message: EMPTY_RESPONSE_MESSAGE };
  if (kind === 'not_configured') {
    return { status: 500, error: 'provider_not_configured', message: `O ${name} não está configurado no servidor. Troque o modelo de IA no menu.` };
  }
  return { status: 500, error: 'provider_failed', message: `Não foi possível obter a resposta do ${name} — tente de novo.` };
}

async function callClaude(systemPrompt, messages, maxTokens, model, onDelta) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  let fullText = '';
  let stopReason = null;
  const stream = await client.messages.stream(buildClaudeParams(systemPrompt, messages, maxTokens, model));
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      onDelta(event.delta.text);
      fullText += event.delta.text;
    } else if (event.type === 'message_delta' && event.delta?.stop_reason) {
      stopReason = event.delta.stop_reason;
    }
  }
  return { text: fullText, stopReason };
}

async function callOpenAI(systemPrompt, messages, maxTokens, onDelta) {
  const { OpenAI } = await import('openai');
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  let fullText = '';
  const stream = await openai.chat.completions.create({
    model: OPENAI_MODEL, max_tokens: maxTokens || 3072, stream: true,
    messages: [{ role: 'system', content: systemPrompt }, ...messages],
  });
  let stopReason = null;
  for await (const chunk of stream) {
    const text = chunk.choices[0]?.delta?.content || '';
    if (text) { onDelta(text); fullText += text; }
    if (chunk.choices[0]?.finish_reason) stopReason = chunk.choices[0].finish_reason;
  }
  return { text: fullText, stopReason };
}

// Pure function — testable without API key (SDK validates history client-side)
function buildGeminiMessages(messages) {
  const mapped = messages.map(m => ({
    role: m.role === 'user' ? 'user' : 'model',
    parts: [{ text: m.content }],
  }));
  const lastMsg = mapped.pop() || null;
  // Gemini requires history[0].role === 'user'; strip any leading model turns
  while (mapped.length > 0 && mapped[0].role !== 'user') mapped.shift();
  return { history: mapped, userText: lastMsg?.parts[0]?.text || '' };
}

// ── Cauda do stream do Gemini (diagnóstico do "Incomplete JSON segment at the end") ──
// O SDK guarda o resto sem delimitador numa variável local e o erro não o carrega. Aqui
// o fetch global (usado pelo SDK) é embrulhado SÓ dentro do callGemini (AsyncLocalStorage)
// e SÓ para o host do Gemini: um TransformStream repassa cada pedaço sem mudança e guarda
// os últimos GEMINI_TAIL_BYTES. Todas as outras chamadas passam direto.
const { AsyncLocalStorage } = require('async_hooks');
const GEMINI_HOST = 'generativelanguage.googleapis.com';
const GEMINI_TAIL_BYTES = 2048;
const GEMINI_REST_LOG_CHARS = 300;
const geminiTapScope = new AsyncLocalStorage();

function createTailTap(maxBytes) {
  let tail = Buffer.alloc(0);
  const stream = new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      const piece = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const keep = piece.length > maxBytes ? piece.subarray(piece.length - maxBytes) : piece;
      const joined = Buffer.concat([tail, keep]);
      // Cópia: nunca segura o buffer grande por trás de um subarray.
      tail = joined.length > maxBytes ? Buffer.from(joined.subarray(joined.length - maxBytes)) : joined;
    },
  });
  return { stream, tail: () => tail, maxBytes };
}

function installGeminiTailTap() {
  const baseFetch = globalThis.fetch;
  if (typeof baseFetch !== 'function' || baseFetch.geminiTailTap) return;
  const wrapped = async function (input, init) {
    const scope = geminiTapScope.getStore();
    if (!scope) return baseFetch(input, init);
    let host = '';
    try { host = new URL(typeof input === 'string' || input instanceof URL ? input : input.url).host; } catch {}
    if (host !== GEMINI_HOST) return baseFetch(input, init);
    const res = await baseFetch(input, init);
    if (!res.body) return res;
    const tap = createTailTap(GEMINI_TAIL_BYTES);
    scope.tap = tap;
    return new Response(res.body.pipeThrough(tap.stream), { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  wrapped.geminiTailTap = true;
  globalThis.fetch = wrapped;
}
installGeminiTailTap();

// Pura: o que sobrou depois do último delimitador SSE (o mesmo que o SDK tinha no buffer).
// Só números, a não ser que o resto seja um JSON de erro do Google (sem texto de resposta).
function describeGeminiRest(tailText, tailFull) {
  const delimiters = ['\r\n\r\n', '\n\n', '\r\r'];
  let cut = -1;
  for (const d of delimiters) {
    const i = tailText.lastIndexOf(d);
    if (i !== -1 && i + d.length > cut) cut = i + d.length;
  }
  const rest = cut === -1 ? tailText : tailText.slice(cut);
  const restLen = `${Buffer.byteLength(rest)}${cut === -1 && tailFull ? '+' : ''}`;
  const startsWithData = /^\s*data:/.test(rest);
  const isGoogleError = /(^|[^\\])"error"\s*:/.test(rest) && !rest.includes('"candidates"');
  let out = ` restLen=${restLen} startsWithData=${startsWithData ? 'sim' : 'não'}`;
  if (isGoogleError) out += ` rest=${rest.replace(/\s+/g, ' ').trim().slice(0, GEMINI_REST_LOG_CHARS)}`;
  return out;
}

async function callGemini(systemPrompt, messages, maxTokens, onDelta) {
  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  let fullText = '';
  let stopReason = null;
  let thoughts = null;
  const { history, userText } = buildGeminiMessages(messages);
  const scope = { tap: null };
  try {
    await geminiTapScope.run(scope, async () => {
      const chat = ai.chats.create({
        model: GEMINI_MODEL,
        config: buildGeminiConfig(systemPrompt, maxTokens),
        history,
      });
      const stream = await chat.sendMessageStream({ message: userText });
      for await (const chunk of stream) {
        const text = chunk.text;
        if (text) { onDelta(text); fullText += text; }
        const reason = chunk.candidates?.[0]?.finishReason;
        if (reason) stopReason = reason;
        if (chunk.usageMetadata?.thoughtsTokenCount != null) thoughts = chunk.usageMetadata.thoughtsTokenCount;
      }
    });
  } catch (e) {
    if (e.status) console.error(`Gemini HTTP ${e.status} ${e.statusText || ''}:`, String(e.message).slice(0, 500));
    if (scope.tap && /Incomplete JSON segment/.test(String(e.message))) {
      const tail = scope.tap.tail();
      e.geminiRest = describeGeminiRest(tail.toString('utf8'), tail.length >= scope.tap.maxBytes);
    }
    throw e;
  }
  return { text: fullText, stopReason, thoughts };
}

// Diagnóstico do início: lista os modelos do Gemini. A chave vai no cabeçalho x-goog-api-key,
// nunca na URL (URL aparece em log de proxy e em mensagem de erro).
// GEMINI_LIST_MODELS=0 pula a chamada (avaliação automática: não gasta pedido).
function shouldListGeminiModels(env) {
  return env.GEMINI_LIST_MODELS !== '0';
}

async function listGeminiModels(apiKey, fetchFn = fetch) {
  const r = await fetchFn(`https://${GEMINI_HOST}/v1beta/models`, { headers: { 'x-goog-api-key': apiKey } });
  if (!r.ok) return { ok: false, status: r.status };
  const data = await r.json();
  return { ok: true, names: (data.models || []).map(m => m.name.replace('models/', '')) };
}

// ── Index map ─────────────────────────────────────────────────────────────────
const MANUAL_KEY_MAP = {
  'mfpe52645':'e52645_guia', 'e52645_guia':'e52645_guia',
  'cpmd':'cpmd', 'service':'service',
  'mfpe62655':'e62655_guia', 'e62655_guia':'e62655_guia',
  'e62655_cpmd':'e62655_cpmd', 'e62655_service':'e62655_service',
  'ricoh_imc3000':'ricoh_imc3000_guia', 'ricoh_imc3000_guia':'ricoh_imc3000_guia',
  'ricoh_imc3000_service':'ricoh_imc3000_service', 'ricoh_imc3000_parts':'ricoh_imc3000_parts',
  'ricoh_mpc3004':'ricoh_mpc3004_guia', 'ricoh_mpc3004_guia':'ricoh_mpc3004_guia',
  'ricoh_mpc3004_service':'ricoh_mpc3004_service',
};

// ── Routes ────────────────────────────────────────────────────────────────────
app.get('/ping', (req, res) => {
  res.json({ ok: true, ts: Date.now(), semantic: !!embedder });
});

app.get('/providers', (req, res) => {
  const providers = [];
  if (process.env.ANTHROPIC_API_KEY) providers.push('claude');
  if (process.env.OPENAI_API_KEY) providers.push('openai');
  if (process.env.GEMINI_API_KEY) providers.push('gemini');
  res.json({ providers });
});

app.post('/chat', requireAuth, requireUsage, async (req, res) => {
  const t0 = Date.now();
  const wantsStream = (req.headers.accept || '').includes('text/event-stream');
  let clientDisconnected = false;
  res.on('close', () => {
    if (!res.writableEnded) clientDisconnected = true;
  });

  if (wantsStream) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // Access-Control-Allow-Origin já vem do middleware cors (só o site ou nenhum).
    res.flushHeaders();
  }

  // Só números no log (nunca o texto): quanto texto já saiu e quando saiu o 1º pedaço.
  let sentChars = 0;
  let firstTextMs = null;
  let attempt = 0;
  const sendDelta = (text) => {
    if (!text) return;
    if (firstTextMs === null) firstTextMs = Date.now() - t0;
    sentChars += text.length;
    if (wantsStream && !res.destroyed && !res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'delta', text })}\n\n`);
    }
  };
  if (wantsStream) {
    res.write(`data: ${JSON.stringify({ type: 'usage', ...req.usage })}\n\n`);
  }

  // Provider PEDIDO pelo app = o usado (não há fallback entre provedores).
  const provider = req.body.provider || 'claude';
  const model = modelForProvider(provider);

  try {
    const isNew = !!req.body.query;
    const maxTokens = req.body.max_tokens || 3072;

    let systemPrompt, apiMessages, foundInManual;

    if (isNew) {
      const { query, systemBase, history = [], manualId } = req.body;
      const primaryKey = MANUAL_KEY_MAP[manualId] || manualId || 'e52645_guia';
      const chunks = embedder
        ? await semanticSearch(query, primaryKey, 5)
        : keywordSearch(query, primaryKey, 5);

      foundInManual = chunks.length > 0;
      const cap = c => c.length > 700 ? c.substring(0, 700) + '…' : c;
      const contextBlock = foundInManual
        ? '\n\nTRECHOS DO MANUAL:\n\n' + chunks.map((c, i) => `[${i+1}]\n${cap(c)}`).join('\n\n---\n\n')
          + '\n\nResponda baseando-se nos trechos acima.'
        : '\n\nNenhum trecho encontrado nos manuais. Responda com conhecimento tecnico geral.';

      systemPrompt = (systemBase || '') + contextBlock;
      apiMessages = [...history.slice(-6), { role: 'user', content: query }];
    } else {
      systemPrompt = req.body.system || '';
      apiMessages = req.body.messages || [];
      foundInManual = true;
    }

    systemPrompt = annotateParts(systemPrompt, req.body.manualId, undefined, { removeOther: true }) + FORMAT_INSTRUCTION;

    const modelMap = { 'claude-opus': 'claude-opus-4-8', claude: ANTHROPIC_MODEL };
    const callProvider = async () => {
      if (provider === 'claude' || provider === 'claude-opus') {
        return callClaude(systemPrompt, apiMessages, maxTokens, modelMap[provider], sendDelta);
      } else if (provider === 'openai') {
        return callOpenAI(systemPrompt, apiMessages, maxTokens, sendDelta);
      } else if (provider === 'gemini') {
        return callGemini(systemPrompt, apiMessages, maxTokens, sendDelta);
      }
      throw new Error(`Unknown provider: ${provider}`);
    };

    let result;
    for (;;) {
      attempt += 1;
      try {
        result = await callProvider();
        // Gemini: nenhum pedaço do stream trouxe finishReason → o stream foi interrompido
        // (ex.: erro do Google dentro do stream, que o SDK não reconhece).
        if (provider === 'gemini' && !result.stopReason) {
          const error = new Error('gemini_stream_without_finish_reason');
          error.code = 'stream_interrupted';
          throw error;
        }
        break;
      } catch (err) {
        const kind = classifyProviderError(err);
        const disconnected = clientDisconnected || res.destroyed;
        if (!shouldRetryProvider({ kind, err, provider, attempt, sentChars, disconnected })) throw err;
        console.log(JSON.stringify({
          event: 'chat_retry', provider, model, ms: Date.now() - t0, kind,
          status: err.status || err.statusCode || null, name: err.name,
          ...(err.code === 'stream_interrupted' ? { stop: null } : {}),
          ...(err.geminiRest ? { rest: err.geminiRest.trim() } : {}),
        }));
        // Comentário SSE: o app rearma o timer de inatividade e o parser ignora a linha.
        if (wantsStream && !res.destroyed && !res.writableEnded) res.write(': retry\n\n');
        await new Promise(resolve => setTimeout(resolve, CHAT_RETRY_DELAY_MS));
        if (clientDisconnected || res.destroyed) throw err;
      }
    }
    const fullText = result.text;
    // Cortada pelo limite de tamanho: o app mostra um aviso no fim da bolha.
    const truncated = isLengthStop(result.stopReason);
    const logFields = {
      provider, model, ms: Date.now()-t0, firstTextMs, chars: fullText.length, foundInManual,
      stop: result.stopReason, truncated, retry: attempt - 1,
      ...(result.thoughts != null ? { thoughts: result.thoughts } : {}),
    };

    // Nada de texto, por qualquer motivo de parada → libera a cota (catch) e manda erro ao app.
    if (!fullText.trim()) {
      console.log(JSON.stringify({ ...logFields, empty: true }));
      const error = new Error(EMPTY_RESPONSE_MESSAGE);
      error.code = 'empty_response';
      throw error;
    }

    if (clientDisconnected || res.destroyed) {
      const error = new Error('client_disconnected_before_completion');
      error.code = 'client_disconnected';
      throw error;
    }

    req.usage = await confirmUsage(req.quotaReservation);
    console.log(JSON.stringify(logFields));

    if (wantsStream) {
      res.write(`data: ${JSON.stringify({ type: 'usage', ...req.usage })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'done', foundInManual, ...(truncated ? { truncated: true } : {}) })}\n\n`);
      res.end();
    } else {
      res.json({ content: [{ text: fullText }], foundInManual, ...(truncated ? { truncated: true } : {}), usage: req.usage });
    }
  } catch (err) {
    let usageAfterRelease = req.usage;
    try {
      usageAfterRelease = await releaseUsage(req.quotaReservation) || usageAfterRelease;
    } catch (releaseError) {
      console.error(`Usage release failed for uid=${req.uid}:`, releaseError.message);
    }
    const kind = classifyProviderError(err);
    const { status, error, message } = providerErrorEvent(kind, provider, sentChars);
    const quotaId = (/"quotaId":"([^"]+)"/.exec(String(err.message || '')) || [])[1];
    // Texto cru do provedor só aqui no log; o app recebe a mensagem em português.
    console.error(
      `chat error provider=${provider} model=${model} status=${err.status || err.statusCode || status}` +
      ` kind=${kind} retry=${Math.max(0, attempt - 1)} ms=${Date.now() - t0} firstTextMs=${firstTextMs ?? '-'}` +
      ` chars=${sentChars} name=${err.name}${quotaId ? ` quotaId=${quotaId}` : ''}` +
      `${err.code === 'stream_interrupted' ? ' stop=null→interrompida' : ''}${err.geminiRest || ''}:`,
      err.message,
    );
    if (wantsStream) {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'usage', ...usageAfterRelease })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'error', error, message })}\n\n`);
        res.end();
      }
    } else {
      res.status(status).json({ error, message, usage: usageAfterRelease });
    }
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, async () => {
  console.log(`Server listening on port ${PORT}`);
  console.log(`cors web origins: ${WEB_ORIGINS.join(', ') || '(nenhuma — só o app)'}`);

  if (process.env.ANTHROPIC_API_KEY) console.log(`provider=claude model=${ANTHROPIC_MODEL}`);
  if (process.env.OPENAI_API_KEY)    console.log(`provider=openai model=${OPENAI_MODEL}`);
  if (process.env.GEMINI_API_KEY) {
    console.log(`provider=gemini model=${GEMINI_MODEL}`);
    if (shouldListGeminiModels(process.env)) {
      try {
        const r = await listGeminiModels(process.env.GEMINI_API_KEY);
        if (r.ok) {
          console.log(`gemini models (${r.names.length}): ${r.names.slice(0, 8).join(', ')}${r.names.length > 8 ? '…' : ''}`);
        } else {
          console.warn(`gemini ListModels: HTTP ${r.status}`);
        }
      } catch (e) { console.warn('gemini ListModels failed:', e.message); }
    } else {
      console.log('gemini ListModels: pulado (GEMINI_LIST_MODELS=0)');
    }
  }

  await loadEmbeddings();
  await loadEmbedder();
});
