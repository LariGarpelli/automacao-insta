// Automação de DMs do Instagram (substitui o ManyChat) — API oficial da Meta.
// Com painel em /painel. Sem dependências externas: só Node.js 20+.

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || "";
const APP_SECRET = process.env.APP_SECRET || "";
const PAINEL_SENHA = process.env.PAINEL_SENHA || "";
const BASE_URL = (process.env.BASE_URL || "").replace(/\/$/, "");
const DATA_DIR = process.env.DATA_DIR || "/data";

fs.mkdirSync(DATA_DIR, { recursive: true });
const ARQ_AUTOMACOES = path.join(DATA_DIR, "automacoes.json");
const ARQ_CONTATOS = path.join(DATA_DIR, "contatos.json");
const ARQ_LOG = path.join(DATA_DIR, "eventos.log");

// ---------- dados ----------

// Automações: na primeira vez vêm do config.js; depois o painel salva em /data/automacoes.json
function lerJson(arq, padrao) {
  try {
    return JSON.parse(fs.readFileSync(arq, "utf8"));
  } catch {
    return padrao;
  }
}
let contas = lerJson(ARQ_AUTOMACOES, null) || require("./config");

// Formato: contas[contaId] = { nome, automacoes: [ { id, nome, ativo, direto, gatilhos, passos: [...], lembrete, etiqueta, respostaComentario } ] }
// Converte o formato antigo (uma automação por perfil) sem perder nada.
for (const [id, c] of Object.entries(contas)) {
  if (!Array.isArray(c.automacoes)) {
    const { nome, ...resto } = c;
    contas[id] = { nome, automacoes: [{ id: "a1", nome: "Principal", ...resto }] };
  }
}
// Perfis removidos: saem das automações e do painel (os contatos antigos ficam guardados, só não aparecem)
const REMOVIDAS = ["17841474167748137"]; // @ia.mentalidade
if (REMOVIDAS.some((id) => contas[id])) {
  for (const id of REMOVIDAS) delete contas[id];
  try {
    fs.writeFileSync(ARQ_AUTOMACOES, JSON.stringify(contas, null, 2));
  } catch {}
}
// Mensagens em sequência: cada automação tem uma lista "passos".
// Cada passo: { texto, acao: "proximo" | "link" | "nenhum", botao, link }
//   proximo = botão que manda a mensagem seguinte · link = botão que abre o link · nenhum = sem botão (a próxima vai sozinha)
// Converte o formato antigo (mensagem1 + mensagem2) sem perder nada.
const LEMBRETE_PADRAO = { ativo: false, horas: 12, texto: "Oiee {nome}, conseguiu ver? ✨", repetirBotao: true };
let migrou = false;
for (const c of Object.values(contas)) {
  for (const a of c.automacoes) {
    if (!Array.isArray(a.passos)) {
      const m1 = a.mensagem1 || {}, m2 = a.mensagem2 || {};
      a.passos = [
        { texto: m1.texto || "", acao: "proximo", botao: m1.botao || "Quero sim", link: "" },
        { texto: m2.texto || "", acao: "link", botao: m2.botao || "Quero garantir", link: m2.link || "" },
      ];
      delete a.mensagem1;
      delete a.mensagem2;
      migrou = true;
    }
    if (!a.lembrete) { a.lembrete = { ...LEMBRETE_PADRAO }; migrou = true; }
  }
}
if (migrou) {
  try { fs.writeFileSync(ARQ_AUTOMACOES, JSON.stringify(contas, null, 2)); } catch {}
}
function acharAutomacao(contaId, autoId) {
  const c = contas[contaId];
  if (!c) return null;
  return c.automacoes.find((a) => a.id === autoId) || (autoId ? null : c.automacoes[0]) || null;
}
function salvarAutomacoes() {
  fs.writeFileSync(ARQ_AUTOMACOES, JSON.stringify(contas, null, 2));
}

// Contatos: uma entrada por pessoa em cada perfil
let contatos = lerJson(ARQ_CONTATOS, {});
let salvarTimer = null;
function salvarContatos() {
  clearTimeout(salvarTimer);
  salvarTimer = setTimeout(() => fs.writeFile(ARQ_CONTATOS, JSON.stringify(contatos), () => {}), 1000);
}
function registrar(contaId, autoId, usuarioId, etapa, extra = {}) {
  if (!usuarioId) return;
  const chave = `${contaId}:${usuarioId}`;
  const agora = new Date().toISOString();
  const ct = (contatos[chave] ||= { conta: contaId, id: usuarioId, primeiro: agora, etapas: {}, etiquetas: [] });
  ct.ultimo = agora;
  if (extra.username) ct.username = extra.username;
  if (extra.nome) ct.nome = extra.nome;
  if (extra.origem && !ct.origem) ct.origem = extra.origem;
  ct.etapas[etapa] = (ct.etapas[etapa] || 0) + 1;
  ct.autos ||= {};
  const pa = (ct.autos[autoId] ||= {});
  pa[etapa] = (pa[etapa] || 0) + 1;
  if (extra.etiqueta && !ct.etiquetas.includes(extra.etiqueta)) ct.etiquetas.push(extra.etiqueta);
  salvarContatos();
}

// ---------- utilidades ----------

function log(...args) {
  const linha = `[${new Date().toISOString()}] ${args.join(" ")}`;
  console.log(linha);
  fs.appendFile(ARQ_LOG, linha + "\n", () => {});
}

function tokenDe(contaId) {
  return (process.env[`TOKEN_${contaId}`] || "").trim().replace(/^["']|["']$/g, "");
}

// Tokens do login do Instagram começam com IG → graph.instagram.com; os demais (EAA…) → graph.facebook.com
function apiDe(token) {
  return token.startsWith("IG") ? "https://graph.instagram.com/v23.0" : "https://graph.facebook.com/v23.0";
}

function normalizar(txt) {
  return (txt || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// a palavra-chave precisa aparecer como palavra inteira ("comente" não dispara "mente")
function temPalavra(texto, palavras) {
  const t = ` ${normalizar(texto)} `;
  return (palavras || []).some((p) => p && t.includes(` ${normalizar(p)} `));
}

const vistos = new Map();
function jaVisto(id) {
  if (!id) return false;
  const agora = Date.now();
  for (const [k, t] of vistos) if (agora - t > 24 * 3600e3) vistos.delete(k);
  if (vistos.has(id)) return true;
  vistos.set(id, agora);
  return false;
}

async function chamarApi(contaId, caminho, { method = "GET", body } = {}) {
  const token = tokenDe(contaId);
  if (!token) throw new Error(`sem TOKEN_${contaId}`);
  const res = await fetch(`${apiDe(token)}${caminho}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function perfil(contaId, usuarioId) {
  try {
    const p = await chamarApi(contaId, `/${usuarioId}?fields=name,username`);
    return { nome: (p.name || "").trim().split(/\s+/)[0], username: p.username };
  } catch {
    return {};
  }
}

function montarTexto(modelo, nome) {
  return (modelo || "").replace(" {nome}", nome ? ` ${nome}` : "").replace("{nome}", nome || "");
}

// ---------- envio das mensagens ----------

// Janela do Instagram: só dá para mandar mensagem até 24 h depois da última interação da pessoa
// (mandar DM, responder Story ou clicar num botão). Quem só comentou recebe UMA mensagem (a resposta
// privada ao comentário) e só depois de clicar no botão abre a janela.
const ARQ_ESTADO = path.join(DATA_DIR, "lembretes.json");
const estado = lerJson(ARQ_ESTADO, {});
estado.janelas ||= {};   // "conta:usuário" -> última interação (ms)
estado.lembretes ||= {}; // "conta:usuário:automação" -> lembrete agendado
estado.lembrados ||= {}; // "conta:usuário:automação" -> já recebeu o lembrete (só 1 por pessoa)
let salvarEstadoTimer = null;
function salvarEstado() {
  clearTimeout(salvarEstadoTimer);
  salvarEstadoTimer = setTimeout(() => fs.writeFile(ARQ_ESTADO, JSON.stringify(estado), () => {}), 1000);
}
function marcarInteracao(contaId, usuarioId) {
  estado.janelas[`${contaId}:${usuarioId}`] = Date.now();
  salvarEstado();
}
function fimDaJanela(contaId, usuarioId) {
  return (estado.janelas[`${contaId}:${usuarioId}`] || 0) + 24 * 3600e3;
}
function janelaAberta(contaId, usuarioId, folga = 60e3) {
  return Date.now() < fimDaJanela(contaId, usuarioId) - folga;
}

function linkRastreado(contaId, a, usuarioId, idx) {
  const p = a.passos[idx];
  return BASE_URL && usuarioId ? `${BASE_URL}/r/${contaId}/${a.id}/${usuarioId}/${idx}` : p.link;
}

// monta a mensagem do passo (com o botão certo) — usada também pelo lembrete
function montarMensagem(contaId, a, idx, usuarioId, texto) {
  const p = a.passos[idx];
  const temProximo = p.acao === "proximo" && p.botao && a.passos[idx + 1];
  const temLink = p.acao === "link" && p.botao && p.link;
  if (!temProximo && !temLink) return { text: texto.slice(0, 1000) };
  const botao = temProximo
    ? { type: "postback", title: p.botao, payload: `PASSO:${contaId}:${a.id}:${idx + 1}` }
    : { type: "web_url", title: p.botao, url: linkRastreado(contaId, a, usuarioId, idx) };
  return { attachment: { type: "template", payload: { template_type: "button", text: texto.slice(0, 640), buttons: [botao] } } };
}

// evita mandar o mesmo passo duas vezes seguidas (clique repetido, clique que chega também como texto)
const passoEnviado = new Map();
function jaEnviouPasso(contaId, usuarioId, autoId, idx) {
  const t = passoEnviado.get(`${contaId}:${usuarioId}:${autoId}:${idx}`);
  return t && Date.now() - t < 10 * 60e3;
}

async function enviarPasso(contaId, a, idx, usuarioId, { destinatario, nome = "" } = {}) {
  const c = contas[contaId];
  const p = a.passos[idx];
  if (!p) return;
  passoEnviado.set(`${contaId}:${usuarioId}:${a.id}:${idx}`, Date.now());
  const message = montarMensagem(contaId, a, idx, usuarioId, montarTexto(p.texto, nome));
  await chamarApi(contaId, `/${contaId}/messages`, { method: "POST", body: { recipient: destinatario || { id: usuarioId }, message } });
  log(`[${c.nome} · ${a.nome}] mensagem ${idx + 1} enviada para ${usuarioId}`);

  const chave = `${contaId}:${usuarioId}:${a.id}`;
  const esperaClique = !!message.attachment;
  if (esperaClique) agendarLembrete(contaId, a, usuarioId, idx, nome);
  else delete estado.lembretes[chave];
  salvarEstado();

  // sem botão: a próxima mensagem vai sozinha logo em seguida
  if (!esperaClique && a.passos[idx + 1]) {
    if (!janelaAberta(contaId, usuarioId)) {
      log(`[${c.nome} · ${a.nome}] mensagem ${idx + 2} não enviada: o Instagram só libera depois que a pessoa clica num botão ou manda mensagem`);
      return;
    }
    await esperar(2500);
    await enviarPasso(contaId, a, idx + 1, usuarioId, { nome });
  }
}

// ---------- lembrete ("oi, conseguiu ver?") ----------

function agendarLembrete(contaId, a, usuarioId, idx, nome) {
  const chave = `${contaId}:${usuarioId}:${a.id}`;
  delete estado.lembretes[chave];
  const l = a.lembrete || {};
  if (!l.ativo || estado.lembrados[chave]) return;
  if (!janelaAberta(contaId, usuarioId)) return; // quem só comentou e não clicou: o Instagram não deixa
  estado.lembretes[chave] = { conta: contaId, auto: a.id, usuario: usuarioId, passo: idx, nome, em: Date.now() + l.horas * 3600e3 };
}

function cancelarLembrete(contaId, usuarioId, autoId) {
  const chave = `${contaId}:${usuarioId}:${autoId}`;
  if (estado.lembretes[chave]) {
    delete estado.lembretes[chave];
    salvarEstado();
  }
}

async function conferirLembretes() {
  const agora = Date.now();
  for (const [chave, l] of Object.entries(estado.lembretes)) {
    if (agora < l.em) continue;
    delete estado.lembretes[chave];
    salvarEstado();
    const c = contas[l.conta];
    const a = acharAutomacao(l.conta, l.auto);
    if (!c || !a || a.ativo === false || !a.lembrete || !a.lembrete.ativo || !a.passos[l.passo]) continue;
    if (!janelaAberta(l.conta, l.usuario)) {
      log(`[${c.nome} · ${a.nome}] lembrete não enviado para ${l.usuario}: passou das 24 h que o Instagram permite`);
      continue;
    }
    try {
      const texto = montarTexto(a.lembrete.texto, l.nome);
      const message = a.lembrete.repetirBotao ? montarMensagem(l.conta, a, l.passo, l.usuario, texto) : { text: texto };
      await chamarApi(l.conta, `/${l.conta}/messages`, { method: "POST", body: { recipient: { id: l.usuario }, message } });
      estado.lembrados[chave] = agora;
      salvarEstado();
      registrar(l.conta, a.id, l.usuario, "lembrete");
      log(`[${c.nome} · ${a.nome}] lembrete enviado para ${l.usuario}`);
    } catch (e) {
      log(`[${c.nome} · ${a.nome}] lembrete para ${l.usuario} deu ERRO: ${e.message.slice(0, 300)}`);
    }
  }
}
setInterval(() => conferirLembretes().catch((e) => log("ERRO lembretes:", e.message)), 60e3);

// ---------- tratamento dos eventos da Meta ----------

// por onde a automação começa: "pular a primeira mensagem" começa da segunda
const inicio = (a) => (a.direto && a.passos.length > 1 ? 1 : 0);

async function tratarComentario(contaId, valor) {
  const c = contas[contaId];
  const autor = valor.from || {};
  if (!c || autor.id === contaId) return;
  const a = c.automacoes.find((x) => x.ativo !== false && temPalavra(valor.text, x.gatilhos.comentario));
  if (!a) return;
  if (jaVisto(`c:${valor.id}`)) return;
  log(`[${c.nome} · ${a.nome}] comentário de @${autor.username || autor.id}: "${valor.text}"`);
  registrar(contaId, a.id, autor.id, "gatilho", { username: autor.username, origem: "comentário" });
  await enviarPasso(contaId, a, inicio(a), autor.id, { destinatario: { comment_id: valor.id } });
  modoRapido(contaId);
  const frases = (a.respostaComentario || []).filter(Boolean);
  if (!frases.length) return;
  try {
    const frase = frases[Math.floor(Math.random() * frases.length)];
    await chamarApi(contaId, `/${valor.id}/replies`, { method: "POST", body: { message: frase } });
    log(`[${c.nome}] respondeu o comentário ${valor.id}`);
  } catch (e) {
    log(`[${c.nome}] não conseguiu responder o comentário: ${e.message}`);
  }
}

function textoDoBotao(texto, botao) {
  const limpar = (x) => normalizar(x).replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  return !!botao && limpar(texto) !== "" && limpar(texto) === limpar(botao);
}

// a pessoa clicou no botão do passo "idx - 1": manda o passo "idx"
async function avancar(contaId, a, usuarioId, idx, comoTexto) {
  const c = contas[contaId];
  if (!a.passos[idx] || jaEnviouPasso(contaId, usuarioId, a.id, idx)) return;
  cancelarLembrete(contaId, usuarioId, a.id);
  log(`[${c.nome} · ${a.nome}] ${usuarioId} clicou em "${a.passos[idx - 1].botao}"${comoTexto ? " (chegou como texto)" : ""}`);
  registrar(contaId, a.id, usuarioId, "botao");
  const p = await perfil(contaId, usuarioId);
  await enviarPasso(contaId, a, idx, usuarioId, { nome: p.nome });
}

async function tratarMensagem(contaId, ev) {
  const c = contas[contaId];
  if (!c) return;
  const usuarioId = ev.sender && ev.sender.id;
  if (!usuarioId || usuarioId === contaId) return;

  // clique num botão — payload "PASSO:<conta>:<automação>:<passo>" (ou os antigos "PASSO_2:<conta>[:<automação>]")
  if (ev.postback) {
    if (jaVisto(`p:${ev.postback.mid || usuarioId + ev.timestamp}`)) return;
    marcarInteracao(contaId, usuarioId);
    const [tipo, conta, autoId, n] = String(ev.postback.payload || "").split(":");
    if (conta !== contaId || (tipo !== "PASSO" && tipo !== "PASSO_2")) return;
    const a = acharAutomacao(contaId, autoId);
    if (!a) return;
    await avancar(contaId, a, usuarioId, tipo === "PASSO" ? Number(n) : 1);
    return;
  }

  const msg = ev.message;
  if (!msg || msg.is_echo || !msg.text) return;
  if (jaVisto(`m:${msg.mid}`)) return;
  const chaveTexto = `t:${contaId}:${usuarioId}:${msg.text}`;
  const ultimo = vistos.get(chaveTexto);
  if (ev._consulta && ultimo && Date.now() - ultimo < 120e3) return; // já tratada pelo webhook agora há pouco
  vistos.set(chaveTexto, Date.now());
  marcarInteracao(contaId, usuarioId);

  const ehStory = !!(msg.reply_to && msg.reply_to.story);

  // texto igual ao botão de uma mensagem ("Simm ✨") = a pessoa clicou no botão
  if (!ehStory) {
    for (const x of c.automacoes) {
      if (x.ativo === false) continue;
      const i = x.passos.findIndex((p, k) => p.acao === "proximo" && x.passos[k + 1] && textoDoBotao(msg.text, p.botao));
      if (i >= 0) return avancar(contaId, x, usuarioId, i + 1, true);
    }
  }
  const a = c.automacoes.find((x) => x.ativo !== false && temPalavra(msg.text, ehStory ? x.gatilhos.story : x.gatilhos.dm));
  if (!a) {
    const lista = c.automacoes.map((x) => `${x.nome}${x.ativo === false ? " (desligada)" : ""}: [${((ehStory ? x.gatilhos.story : x.gatilhos.dm) || []).join(", ")}]`).join(" | ");
    log(`[${c.nome}] ${ehStory ? "resposta ao story" : "DM"} de ${usuarioId} sem palavra-chave: "${msg.text}" — gatilhos de ${ehStory ? "story" : "DM"}: ${lista}`);
    return;
  }

  log(`[${c.nome} · ${a.nome}] ${ehStory ? "resposta ao story" : "DM"} de ${usuarioId}: "${msg.text}"`);
  const p = await perfil(contaId, usuarioId);
  registrar(contaId, a.id, usuarioId, "gatilho", { ...p, origem: ehStory ? "story" : "DM" });
  await enviarPasso(contaId, a, inicio(a), usuarioId, { nome: p.nome });
  modoRapido(contaId);
}

async function processarWebhook(payload) {
  for (const entry of payload.entry || []) {
    const contaId = String(entry.id);
    const tipos = [...(entry.changes || []).map((ch) => ch.field), ...(entry.messaging || []).map(() => "messaging"), ...(entry.standby || []).map(() => "standby")];
    log(`webhook recebido · conta ${contaId}${contas[contaId] ? ` (@${contas[contaId].nome})` : ""} · ${tipos.join(", ") || "vazio"}`);
    if (!contas[contaId]) {
      log(`evento de conta não configurada: ${contaId}`);
      continue;
    }
    try {
      for (const ch of entry.changes || []) {
        if (ch.field === "comments" || ch.field === "live_comments") {
          await tratarComentario(contaId, ch.value || {});
        }
      }
      if ((entry.messaging || []).length || (entry.standby || []).length) recebeDmPorWebhook[contaId] = true;
      for (const ev of [...(entry.messaging || []), ...(entry.standby || [])]) {
        await tratarMensagem(contaId, ev);
      }
    } catch (e) {
      log(`[${contas[contaId].nome}] ERRO: ${e.message}`);
    }
  }
}

function assinaturaValida(corpo, cabecalho) {
  if (!APP_SECRET) return true;
  if (!cabecalho || !cabecalho.startsWith("sha256=")) return false;
  const esperado = crypto.createHmac("sha256", APP_SECRET).update(corpo).digest("hex");
  const recebido = cabecalho.slice(7);
  return esperado.length === recebido.length && crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(recebido));
}

// ---------- métricas do Instagram (aba Métricas do painel) ----------
// Lê posts dos últimos 90 dias, os números de cada post e a audiência do mês.
// Usa só METRICAS_TOKEN_<id> (token de outro app com permissão de insights), nunca o TOKEN_<id> da automação.
// Atualiza sozinho a cada 12 h e quando você clica em "Atualizar agora" (no máximo 1 vez a cada 15 min),
// para não chamar a API demais (a Meta já bloqueou as contas uma vez por excesso de chamadas).
const ARQ_METRICAS = path.join(DATA_DIR, "metricas.json");
const ARQ_CATEGORIAS = path.join(DATA_DIR, "categorias.json");
const DIAS_METRICAS = 90;
let metricas = lerJson(ARQ_METRICAS, {});
let categorias = lerJson(ARQ_CATEGORIAS, null) || {
  // categorias de novembro/2026 do @larigarpelli
  "https://www.instagram.com/p/DgXo_0iJSPN/": "Análise de Instagram",
  "https://www.instagram.com/p/DgU1Ba3JaZr/": "Constância",
  "https://www.instagram.com/p/DgQiI6mJSi6/": "Análise de Instagram",
  "https://www.instagram.com/p/DgPpQptJbDv/": "Conexão",
  "https://www.instagram.com/reel/DgOApNHu6yo/": "Bastidor do desafio",
  "https://www.instagram.com/reel/Df2y-JLBA4x/": "Bastidor do desafio",
  "https://www.instagram.com/p/Df0RDkulKPV/": "Constância",
  "https://www.instagram.com/p/DfslwjCGaSQ/": "Ensino e prova",
  "https://www.instagram.com/p/DfqHlM6Jb49/": "Ensino e prova",
  "https://www.instagram.com/p/DfnrLWnJQyF/": "Constância",
  "https://www.instagram.com/reel/Dfk33ajuwtr/": "Bastidor do desafio",
  "https://www.instagram.com/p/DfiJXzBmfyS/": "Conexão",
  "https://www.instagram.com/p/Dfa3VtOFMoK/": "Análise de Instagram",
  "https://www.instagram.com/reel/DfS40FthzKj/": "Bastidor do desafio",
};
const atualizandoMetricas = {};

function tokenMetricas(contaId) {
  // Só usa um token separado (de outro app, ex.: Rita Fofocas). Nunca o token da automação:
  // assim as chamadas de métricas não contam no limite da Meta para as DMs.
  return (process.env[`METRICAS_TOKEN_${contaId}`] || "").trim().replace(/^["']|["']$/g, "");
}

async function apiMetricas(token, caminho) {
  const sep = caminho.includes("?") ? "&" : "?";
  const res = await fetch(`${apiDe(token)}${caminho}${sep}access_token=${encodeURIComponent(token)}`);
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error((j.error && j.error.message) || `erro ${res.status}`);
  return j;
}
const esperar = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function insightsDoPost(token, mediaId) {
  for (const m of ["reach,saved,shares,views,follows,profile_visits", "reach,saved,shares,views", "reach,saved,shares"]) {
    try {
      const r = await apiMetricas(token, `/${mediaId}/insights?metric=${m}`);
      const out = {};
      for (const x of r.data || []) out[x.name] = x.values && x.values[0] ? x.values[0].value : (x.total_value || {}).value;
      return out;
    } catch {}
  }
  return {};
}

async function atualizarMetricas(contaId) {
  const c = contas[contaId];
  const token = tokenMetricas(contaId);
  if (!c || !token || atualizandoMetricas[contaId]) return;
  atualizandoMetricas[contaId] = true;
  const anterior = metricas[contaId] || {};
  try {
    const limite = Date.now() - DIAS_METRICAS * 86400e3;
    const posts = [];
    let caminho = `/${contaId}/media?fields=id,timestamp,permalink,caption,media_type,like_count,comments_count&limit=50`;
    for (let pagina = 0; caminho && pagina < 10; pagina++) {
      const r = await apiMetricas(token, caminho);
      let fim = false;
      for (const p of r.data || []) {
        if (new Date(p.timestamp).getTime() < limite) { fim = true; break; }
        const ins = await insightsDoPost(token, p.id);
        await esperar(250);
        posts.push({
          data: p.timestamp, tipo: p.media_type, link: p.permalink,
          legenda: String(p.caption || "").replace(/\s+/g, " ").slice(0, 300),
          curtidas: p.like_count || 0, comentarios: p.comments_count || 0,
          alcance: ins.reach || 0, visualizacoes: ins.views || 0, salvamentos: ins.saved || 0, compartilhamentos: ins.shares || 0,
          seguidores: ins.follows || 0, visitas: ins.profile_visits || 0,
        });
      }
      const prox = r.paging && r.paging.cursors && r.paging.cursors.after;
      caminho = !fim && prox ? `/${contaId}/media?fields=id,timestamp,permalink,caption,media_type,like_count,comments_count&limit=50&after=${prox}` : null;
    }
    const audiencia = [];
    const errosAud = [];
    const generos = { F: "Mulheres", M: "Homens", U: "Não informado" };
    for (const [metrica, publico] of [["follower_demographics", "Seguidores"], ["engaged_audience_demographics", "Quem interagiu"]]) {
      for (const [quebra, dimensao] of [["age", "Idade"], ["gender", "Gênero"], ["city", "Cidade"]]) {
        try {
          const r = await apiMetricas(token, `/${contaId}/insights?metric=${metrica}&period=lifetime&metric_type=total_value&timeframe=this_month&breakdown=${quebra}`);
          const item = (r.data || [])[0];
          const res = (item && item.total_value && item.total_value.breakdowns && item.total_value.breakdowns[0] && item.total_value.breakdowns[0].results) || [];
          for (const x of res) {
            let grupo = x.dimension_values[0];
            if (grupo === "U" && quebra === "age") continue;
            if (quebra === "gender") grupo = generos[grupo] || grupo;
            if (quebra === "city") grupo = String(grupo).split(",")[0];
            audiencia.push({ publico, dimensao, grupo, pessoas: x.value || 0 });
          }
        } catch (e) {
          errosAud.push(`${publico}/${dimensao}: ${e.message}`);
        }
        await esperar(250);
      }
    }
    // perfil: seguidores agora, histórico diário guardado aqui e números dos últimos 30 dias
    const perfilConta = { ...(anterior.perfil || {}) };
    const historico = { ...(anterior.historico || {}) };
    try {
      const p = await apiMetricas(token, `/${contaId}?fields=followers_count,follows_count,media_count`);
      perfilConta.seguidores = p.followers_count || 0;
      perfilConta.seguindo = p.follows_count || 0;
      perfilConta.posts_total = p.media_count || 0;
      historico[new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" })] = p.followers_count || 0;
    } catch (e) {
      log(`[${c.nome}] não consegui ler o total de seguidores: ${e.message.slice(0, 200)}`);
    }
    const agoraS = Math.floor(Date.now() / 1000);
    const desde = agoraS - 29 * 86400;
    const ultimos30 = {};
    for (const met of ["profile_views", "profile_links_taps", "website_clicks", "accounts_engaged"]) {
      try {
        const r = await apiMetricas(token, `/${contaId}/insights?metric=${met}&period=day&metric_type=total_value&since=${desde}&until=${agoraS}`);
        const it = (r.data || [])[0];
        if (it && it.total_value) ultimos30[met] = it.total_value.value || 0;
      } catch {}
      await esperar(250);
    }
    try {
      const r = await apiMetricas(token, `/${contaId}/insights?metric=follows_and_unfollows&period=day&metric_type=total_value&breakdown=follow_type&since=${desde}&until=${agoraS}`);
      const res = (((r.data || [])[0] || {}).total_value || {}).breakdowns;
      for (const x of (res && res[0] && res[0].results) || []) {
        if (x.dimension_values[0] === "FOLLOWER") ultimos30.seguiram = x.value || 0;
        if (x.dimension_values[0] === "NON_FOLLOWER") ultimos30.deixaram = x.value || 0;
      }
    } catch {}
    await esperar(250);
    const novosPorDia = [];
    try {
      const r = await apiMetricas(token, `/${contaId}/insights?metric=follower_count&period=day&since=${desde}&until=${agoraS}`);
      for (const v of (((r.data || [])[0] || {}).values) || []) novosPorDia.push({ dia: String(v.end_time).slice(0, 10), novos: v.value || 0 });
    } catch {}
    perfilConta.ultimos30 = ultimos30;
    perfilConta.novosPorDia = novosPorDia;

    metricas[contaId] = {
      atualizado_em: new Date().toISOString(),
      perfil: perfilConta,
      historico,
      posts,
      audiencia: audiencia.length ? audiencia : anterior.audiencia || [],
      erro: errosAud.length === 6 ? "Não consegui ler a audiência: " + errosAud[0] : "",
    };
    log(`[${c.nome}] métricas atualizadas: ${posts.length} posts, ${audiencia.length} linhas de audiência`);
  } catch (e) {
    metricas[contaId] = { ...anterior, erro: e.message.slice(0, 300), tentativa_em: new Date().toISOString() };
    log(`[${c.nome}] não consegui atualizar as métricas: ${e.message.slice(0, 300)}`);
  } finally {
    atualizandoMetricas[contaId] = false;
    try { fs.writeFileSync(ARQ_METRICAS, JSON.stringify(metricas)); } catch {}
  }
}

async function atualizarTodasMetricas() {
  for (const id of Object.keys(contas)) await atualizarMetricas(id);
}
// primeira leitura 1 min depois de ligar (se o que tem guardado for de mais de 12 h); depois a cada 12 h
setTimeout(() => {
  for (const id of Object.keys(contas)) {
    const m = metricas[id];
    if (!m || !m.atualizado_em || Date.now() - new Date(m.atualizado_em).getTime() > 12 * 3600e3) atualizarMetricas(id);
  }
}, 60e3);
setInterval(atualizarTodasMetricas, 12 * 3600e3);

// ---------- vendas (Kiwify), anúncios, metas e planejador ----------
// A Kiwify avisa cada venda no endereço /kiwify/<segredo> (o painel mostra o endereço pronto para colar).
// O segredo sai da senha do painel, então não precisa criar variável nova no EasyPanel.
const ARQ_VENDAS = path.join(DATA_DIR, "vendas.json");
const ARQ_GESTAO = path.join(DATA_DIR, "gestao.json");
let vendas = lerJson(ARQ_VENDAS, {}); // id -> venda
let gestao = lerJson(ARQ_GESTAO, {});
gestao.anuncios ||= []; // { id, data, valor, produto, nota }
gestao.metas ||= {};    // "AAAA-MM" -> { faturamento, vendas, leads, outras: [{ id, texto, feito }] }
gestao.planner ||= { tarefas: [], prioridades: {}, habitos: [], habitosFeitos: {}, ideias: [] };
const salvarVendas = () => fs.writeFile(ARQ_VENDAS, JSON.stringify(vendas), () => {});
const salvarGestao = () => fs.writeFile(ARQ_GESTAO, JSON.stringify(gestao), () => {});
const segredoKiwify = () => (PAINEL_SENHA ? crypto.createHash("sha256").update("kiwify:" + PAINEL_SENHA).digest("hex").slice(0, 20) : "");

const simples = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
// valores da Kiwify vêm em centavos (ex.: 6700 = R$ 67,00)
function reais(v) {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Number(s) / 100;
  const n = Number(s.replace(",", "."));
  return isNaN(n) ? null : n;
}

// de onde a venda veio (os parâmetros utm_ do link do anúncio)
function utmDaVenda(p) {
  const t = p.TrackingParameters || p.tracking_parameters || p.trackingParameters || p.tracking || {};
  const u = { origem: t.utm_source, campanha: t.utm_campaign, anuncio: t.utm_content };
  for (const k of Object.keys(u)) u[k] = String(u[k] || "").slice(0, 200);
  return u.origem || u.campanha || u.anuncio ? u : null;
}

function tratarKiwify(p) {
  const ev = String(p.webhook_event_type || p.trigger || p.event || "").toLowerCase();
  const st = String(p.order_status || p.status || "").toLowerCase();
  let status = null;
  if (/refund|reembols/.test(ev + st)) status = "reembolsada";
  else if (/charge.?back/.test(ev + st)) status = "chargeback";
  else if (/approved|aprovad/.test(ev) || st === "paid" || st === "approved") status = "aprovada";
  // o código curto (order_ref, ex.: "ftTP3t7") é o mesmo "ID da venda" da planilha exportada
  const id = String(p.order_ref || p.order_id || p.id || "");
  if (p.order_ref && p.order_id && vendas[p.order_id] && !vendas[p.order_ref]) { vendas[p.order_ref] = { ...vendas[p.order_id], id: p.order_ref }; delete vendas[p.order_id]; }
  if (!status || !id) return log(`kiwify: evento ignorado (${ev || st || "sem tipo"})`);
  const pr = p.Product || p.product || {};
  const cl = p.Customer || p.customer || {};
  const cm = p.Commissions || p.commissions || {};
  const antes = vendas[id] || {};
  vendas[id] = {
    id,
    origem: "kiwify",
    produto: pr.product_name || pr.name || antes.produto || "Produto",
    valor: reais(cm.charge_amount) ?? reais(cm.product_base_price) ?? reais(p.amount) ?? antes.valor ?? 0,
    liquido: reais(cm.my_commission) ?? antes.liquido ?? null,
    status,
    data: p.approved_date || p.created_at || antes.data || new Date().toISOString(),
    nome: cl.full_name || cl.name || antes.nome || "",
    email: cl.email || antes.email || "",
    metodo: p.payment_method || antes.metodo || "",
    utm: utmDaVenda(p) || antes.utm || null,
  };
  salvarVendas();
  if (reais(cm.my_commission) === null) log(`kiwify: aviso sem valor líquido (campos de comissão: ${Object.keys(cm).join(", ") || "nenhum"})`);
  log(`kiwify: venda ${status} · ${vendas[id].produto} · R$ ${vendas[id].valor}`);
}


// ---------- gasto com anúncios da Meta (lido sozinho, 1x por dia) ----------
// Usa a chave ANUNCIOS_TOKEN, se existir; senão tenta as chaves das Métricas (METRICAS_TOKEN_*).
// Só leitura (ads_read). Nunca usa o token das automações de DM.
gestao.meta ||= { dias: [], contas: [], erro: "", atualizado_em: "" };
gestao.campanhaProduto ||= {};
if (gestao.impostoAnuncio === undefined) gestao.impostoAnuncio = 12.15; // % que a Meta cobra de imposto em cima do anúncio no Brasil // nome da campanha -> produto (escolhido no painel)
let atualizandoAnuncios = false;
function tokensAnuncios() {
  if ((process.env.ANUNCIOS_TOKEN || "").trim()) return [process.env.ANUNCIOS_TOKEN.trim().replace(/^["']|["']$/g, "")];
  const lista = [process.env.ANUNCIOS_TOKEN, ...Object.entries(process.env).filter(([k]) => k.startsWith("METRICAS_TOKEN_")).map(([, v]) => v)];
  return [...new Set(lista.map((t) => (t || "").trim().replace(/^["']|["']$/g, "")).filter((t) => t && !t.startsWith("IG")))];
}
const diaSPde = (ms) => new Date(ms).toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });

// ---------- criativos: resultado de cada anúncio, para a aba Criativos ----------
gestao.criativos ||= { lista: [], erro: "", atualizado_em: "" };
gestao.precoCampanha ||= {}; // nome da campanha -> preço cobrado (escolhido no painel)
// a Meta repete a mesma compra em vários tipos de ação: usa só o primeiro que existir, nunca soma
function acaoMeta(lista, tipos) {
  for (const t of tipos) {
    const a = (lista || []).find((x) => x.action_type === t);
    if (a) return Number(a.value) || 0;
  }
  return 0;
}
const T_COMPRA = ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase"];
const T_CHECKOUT = ["omni_initiated_checkout", "initiate_checkout", "offsite_conversion.fb_pixel_initiate_checkout"];
const T_PAGINA = ["omni_landing_page_view", "landing_page_view"];

async function lerTudo(token, caminho) {
  const itens = [];
  for (let pg = 0, c = caminho; c && pg < 20; pg++) {
    const r = await apiMetricas(token, c);
    itens.push(...(r.data || []));
    c = r.paging && r.paging.next && r.paging.cursors && r.paging.cursors.after ? `${caminho}&after=${encodeURIComponent(r.paging.cursors.after)}` : null;
    if (c) await esperar(300);
  }
  return itens;
}

async function lerCriativos(token, contas) {
  const hoje = diaSPde(Date.now()), tresDias = diaSPde(Date.now() - 2 * 864e5), quinzena = diaSPde(Date.now() - 14 * 864e5);
  const campos = "ad_id,ad_name,campaign_name,spend,impressions,reach,frequency,inline_link_clicks,actions,action_values";
  const lista = [];
  for (const c of contas) {
    const conta = `/act_${c.account_id}`;
    const filtro = encodeURIComponent(JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE", "PAUSED", "CAMPAIGN_PAUSED", "ADSET_PAUSED", "PENDING_REVIEW", "IN_PROCESS", "PREAPPROVED", "DISAPPROVED", "WITH_ISSUES"] }]));
    const periodo = (since) => encodeURIComponent(JSON.stringify({ since, until: hoje }));
    const anuncios = await lerTudo(token, `${conta}/ads?fields=id,name,effective_status,created_time,campaign{name}&limit=200&filtering=${filtro}`);
    const total = await lerTudo(token, `${conta}/insights?level=ad&fields=${campos}&date_preset=maximum&limit=200`);
    const ult3 = await lerTudo(token, `${conta}/insights?level=ad&fields=ad_id,spend&time_range=${periodo(tresDias)}&limit=200`);
    const ult15 = await lerTudo(token, `${conta}/insights?level=ad&fields=ad_id,spend&time_range=${periodo(quinzena)}&limit=200`);
    const porId = (l) => new Map(l.map((x) => [x.ad_id, x]));
    const mT = porId(total), m3 = porId(ult3), m15 = porId(ult15);
    for (const a of anuncios) {
      const t = mT.get(a.id) || {};
      const emEspera = ["PENDING_REVIEW", "IN_PROCESS", "PREAPPROVED", "DISAPPROVED", "WITH_ISSUES"].includes(a.effective_status);
      // anúncio antigo e desligado, sem gasto nas últimas 2 semanas, fica de fora
      if (a.effective_status !== "ACTIVE" && !emEspera && !m15.has(a.id)) continue;
      lista.push({
        id: a.id, nome: a.name || "", campanha: (a.campaign && a.campaign.name) || t.campaign_name || "", status: a.effective_status, criado: a.created_time || "",
        gasto: Number(t.spend) || 0, gasto3: Number((m3.get(a.id) || {}).spend) || 0,
        impressoes: Number(t.impressions) || 0, alcance: Number(t.reach) || 0, frequencia: Number(t.frequency) || 0, cliques: Number(t.inline_link_clicks) || 0,
        pagina: acaoMeta(t.actions, T_PAGINA), checkout: acaoMeta(t.actions, T_CHECKOUT), compras: acaoMeta(t.actions, T_COMPRA), valor: acaoMeta(t.action_values, T_COMPRA),
      });
    }
  }
  return lista;
}

async function atualizarCriativos(token, contas) {
  try {
    const lista = await lerCriativos(token, contas);
    gestao.criativos = { lista, erro: "", atualizado_em: new Date().toISOString() };
    log(`criativos: ${lista.length} anúncios lidos`);
  } catch (e) {
    gestao.criativos.erro = e.message.slice(0, 300); // mantém a última leitura boa
    log(`criativos: não consegui ler: ${gestao.criativos.erro}`);
  }
  salvarGestao();
}

async function atualizarAnuncios() {
  if (atualizandoAnuncios) return;
  const tokens = tokensAnuncios();
  if (!tokens.length) {
    gestao.meta.erro = "sem-token";
    return salvarGestao();
  }
  atualizandoAnuncios = true;
  let ultimoErro = "";
  try {
    for (const token of tokens) {
      let contas;
      const fixa = (process.env.ANUNCIOS_CONTA || "").replace(/\D/g, "");
      try {
        if (fixa) {
          // conta informada no EasyPanel: vai direto nela
          const c = await apiMetricas(token, `/act_${fixa}?fields=account_id,name,account_status`);
          contas = [c];
          throw { pronto: true };
        }
        // usuário comum: /me/adaccounts · usuário do sistema: /me/assigned_ad_accounts
        let r;
        try {
          r = await apiMetricas(token, `/me/adaccounts?fields=account_id,name,account_status,currency&limit=50`);
          if (!(r.data || []).length) throw new Error("vazio");
        } catch (e1) {
          try {
            r = await apiMetricas(token, `/me/assigned_ad_accounts?fields=account_id,name,account_status,currency&limit=50`);
          } catch (e2) {
            log(`anúncios: /me/adaccounts → ${e1.message.slice(0, 150)} · /me/assigned_ad_accounts → ${e2.message.slice(0, 150)}`);
            throw e1.message === "vazio" ? e2 : e1;
          }
        }
        contas = (r.data || []).filter((c) => c.account_status === 1 || c.account_status === 9);
        const escolhida = (process.env.ANUNCIOS_CONTA || "").replace(/\D/g, "");
        if (escolhida) contas = contas.filter((c) => c.account_id === escolhida);
        if (!contas.length) { ultimoErro = "nenhuma conta de anúncios ativa encontrada com essa chave"; continue; }
      } catch (e) {
        if (!e.pronto) {
          ultimoErro = /nonexisting field \(adaccounts\)/.test(e.message) ? "chave-errada" : e.message;
          continue;
        }
      }
      // mês passado e este mês, dia a dia, por campanha
      const hoje = diaSPde(Date.now());
      const d = new Date(hoje + "T12:00:00");
      d.setMonth(d.getMonth() - 1, 1);
      const desde = d.toLocaleDateString("sv-SE");
      const dias = [];
      for (const c of contas) {
        let caminho = `/act_${c.account_id}/insights?level=campaign&time_increment=1&fields=campaign_name,spend,date_start&limit=500&time_range=${encodeURIComponent(JSON.stringify({ since: desde, until: hoje }))}`;
        for (let pg = 0; caminho && pg < 20; pg++) {
          const r = await apiMetricas(token, caminho);
          for (const x of r.data || []) dias.push({ data: x.date_start, campanha: x.campaign_name || "", gasto: Number(x.spend) || 0, conta: c.account_id });
          const prox = r.paging && r.paging.cursors && r.paging.cursors.after && r.paging.next;
          caminho = prox ? `${caminho.split("&after=")[0]}&after=${r.paging.cursors.after}` : null;
          await esperar(300);
        }
      }
      // troca só o período lido; o que é mais antigo fica guardado
      gestao.meta.dias = [...gestao.meta.dias.filter((x) => x.data < desde), ...dias];
      gestao.meta.contas = contas.map((c) => ({ id: c.account_id, nome: c.name }));
      gestao.meta.erro = "";
      gestao.meta.atualizado_em = new Date().toISOString();
      salvarGestao();
      log(`anúncios: ${dias.length} linhas de gasto lidas de ${contas.length} conta(s)`);
      await atualizarCriativos(token, contas);
      return;
    }
    gestao.meta.erro = ultimoErro.slice(0, 300) || "não consegui ler os anúncios";
    gestao.meta.tentativa_em = new Date().toISOString();
    salvarGestao();
    log(`anúncios: não consegui ler o gasto: ${gestao.meta.erro}`);
  } catch (e) {
    gestao.meta.erro = e.message.slice(0, 300);
    gestao.meta.tentativa_em = new Date().toISOString();
    salvarGestao();
    log(`anúncios: erro ao ler o gasto: ${gestao.meta.erro}`);
  } finally {
    atualizandoAnuncios = false;
  }
}
// 2 min depois de ligar (se o que tem for de mais de 6 h) e todo dia às 6h, 12h e 20h (horário de Brasília)
setTimeout(() => {
  const t = new Date(gestao.meta.atualizado_em || 0).getTime();
  if (Date.now() - t > 6 * 3600e3 || !gestao.criativos.atualizado_em) atualizarAnuncios();
}, 120e3);
let ultimaHoraAds = "";
setInterval(() => {
  const h = new Date().toLocaleTimeString("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit" });
  const chave = diaSPde(Date.now()) + h;
  if (["06", "12", "20"].includes(h) && ultimaHoraAds !== chave) { ultimaHoraAds = chave; atualizarAnuncios(); }
}, 60e3);

function dadosGestao() {
  return { impostoAnuncio: gestao.impostoAnuncio, campanhaProduto: gestao.campanhaProduto, criativos: gestao.criativos, precoCampanha: gestao.precoCampanha, vendas: Object.values(vendas), anuncios: gestao.anuncios, meta: { ...gestao.meta, atualizando: atualizandoAnuncios }, metas: gestao.metas, planner: gestao.planner, kiwifyUrl: BASE_URL && segredoKiwify() ? `${BASE_URL}/kiwify/${segredoKiwify()}` : "" };
}

const txtCurto = (v, max) => String(v ?? "").slice(0, max);
const numero = (v) => { const n = Number(String(v ?? "").replace(",", ".")); return isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0; };

async function rotasGestao(req, res, url) {
  const corpo = async () => { try { return JSON.parse((await lerCorpo(req)).toString("utf8")); } catch { return {}; } };
  if (req.method === "GET" && url.pathname === "/painel/api/gestao") return json(res, 200, dadosGestao());

  if (req.method === "POST" && url.pathname === "/painel/api/anuncios/atualizar") {
    const t = new Date(gestao.meta.atualizado_em || gestao.meta.tentativa_em || 0).getTime();
    if (Date.now() - t < 10 * 60e3) return json(res, 200, { ok: false, motivo: "espere" });
    atualizarAnuncios();
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/painel/api/imposto") {
    const b = await corpo();
    gestao.impostoAnuncio = Math.min(50, numero(b.impostoAnuncio));
    salvarGestao();
    return json(res, 200, { ok: true });
  }
  // vendas antigas, vindas da planilha exportada da Kiwify
  if (req.method === "POST" && url.pathname === "/painel/api/vendas/importar") {
    const b = await corpo();
    let novas = 0, atualizadas = 0;
    for (const v of (Array.isArray(b.vendas) ? b.vendas : []).slice(0, 10000)) {
      const id = txtCurto(v.id, 80) || "i" + crypto.createHash("sha1").update([v.produto, v.data, v.email, v.valor].join("|")).digest("hex").slice(0, 12);
      if (!["aprovada", "reembolsada", "chargeback"].includes(v.status)) continue;
      // mesma venda que já chegou pelo aviso automático com outro código: junta as duas
      const dia = String(v.data || "").slice(0, 10);
      const gemea = Object.values(vendas).find((x) => x.id !== id && x.email && x.email === v.email && simples(x.produto) === simples(v.produto) && String(x.data).slice(0, 10) === dia && !/^[\w]{5,9}$/.test(x.id) === true);
      if (gemea) { if (!vendas[id]) vendas[id] = { ...gemea, id }; delete vendas[gemea.id]; }
      const antes = vendas[id];
      vendas[id] = {
        id, origem: antes ? antes.origem : "kiwify",
        produto: txtCurto(v.produto, 80) || (antes && antes.produto) || "Produto",
        valor: numero(v.valor) || (antes && antes.valor) || 0,
        liquido: v.liquido !== null && v.liquido !== undefined && v.liquido !== "" ? numero(v.liquido) : antes ? antes.liquido : null,
        status: v.status,
        data: /^\d{4}-\d{2}-\d{2}/.test(v.data) ? txtCurto(v.data, 16) : (antes && antes.data) || new Date().toISOString(),
        nome: txtCurto(v.nome, 80) || (antes && antes.nome) || "",
        email: txtCurto(v.email, 120) || (antes && antes.email) || "",
        metodo: (antes && antes.metodo) || "",
      };
      antes ? atualizadas++ : novas++;
    }
    salvarVendas();
    log(`vendas importadas da planilha: ${novas} novas, ${atualizadas} atualizadas`);
    return json(res, 200, { ok: true, novas, atualizadas, vendas: Object.values(vendas) });
  }
  if (req.method === "POST" && url.pathname === "/painel/api/campanha-produto") {
    const b = await corpo();
    const nome = txtCurto(b.campanha, 200);
    if (!nome) return json(res, 400, { ok: false });
    if (b.produto) gestao.campanhaProduto[nome] = txtCurto(b.produto, 80);
    else delete gestao.campanhaProduto[nome];
    salvarGestao();
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/painel/api/campanha-preco") {
    const b = await corpo();
    const nome = txtCurto(b.campanha, 200);
    if (!nome) return json(res, 400, { ok: false });
    const preco = numero(b.preco);
    if (preco) gestao.precoCampanha[nome] = preco;
    else delete gestao.precoCampanha[nome];
    salvarGestao();
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/painel/api/venda") {
    const b = await corpo();
    const id = "m" + crypto.randomBytes(4).toString("hex");
    vendas[id] = { id, origem: "manual", produto: txtCurto(b.produto, 60) || "Venda", valor: numero(b.valor), liquido: null, status: "aprovada", data: /^\d{4}-\d{2}-\d{2}$/.test(b.data) ? b.data + "T12:00:00" : new Date().toISOString(), nome: txtCurto(b.nome, 80), email: "" };
    salvarVendas();
    return json(res, 200, { ok: true, venda: vendas[id] });
  }
  const mv = url.pathname.match(/^\/painel\/api\/venda\/([\w-]+)\/excluir$/);
  if (req.method === "POST" && mv && vendas[mv[1]]) {
    delete vendas[mv[1]];
    salvarVendas();
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/painel/api/anuncio") {
    const b = await corpo();
    const a = { id: "g" + crypto.randomBytes(4).toString("hex"), data: /^\d{4}-\d{2}-\d{2}$/.test(b.data) ? b.data : new Date().toISOString().slice(0, 10), valor: numero(b.valor), produto: txtCurto(b.produto, 60), nota: txtCurto(b.nota, 120) };
    gestao.anuncios.push(a);
    salvarGestao();
    return json(res, 200, { ok: true, anuncio: a });
  }
  const ma = url.pathname.match(/^\/painel\/api\/anuncio\/([\w-]+)\/excluir$/);
  if (req.method === "POST" && ma) {
    gestao.anuncios = gestao.anuncios.filter((a) => a.id !== ma[1]);
    salvarGestao();
    return json(res, 200, { ok: true });
  }
  const mm = url.pathname.match(/^\/painel\/api\/metas\/(\d{4}-\d{2})$/);
  if (req.method === "POST" && mm) {
    const b = await corpo();
    gestao.metas[mm[1]] = {
      faturamento: numero(b.faturamento), vendas: Math.round(numero(b.vendas)), leads: Math.round(numero(b.leads)),
      outras: (Array.isArray(b.outras) ? b.outras : []).slice(0, 30).map((o) => ({ id: txtCurto(o.id, 20) || crypto.randomBytes(3).toString("hex"), texto: txtCurto(o.texto, 140), feito: !!o.feito })).filter((o) => o.texto),
    };
    salvarGestao();
    return json(res, 200, { ok: true, metas: gestao.metas[mm[1]] });
  }
  if (req.method === "POST" && url.pathname === "/painel/api/planner") {
    const txt = (await lerCorpo(req)).toString("utf8");
    if (txt.length > 800e3) return json(res, 413, { ok: false });
    let b;
    try { b = JSON.parse(txt); } catch { return json(res, 400, { ok: false }); }
    gestao.planner = {
      tarefas: (Array.isArray(b.tarefas) ? b.tarefas : []).slice(0, 3000).map((t) => ({ id: txtCurto(t.id, 20), texto: txtCurto(t.texto, 200), dia: /^\d{4}-\d{2}-\d{2}$/.test(t.dia) ? t.dia : null, feito: !!t.feito, hora: txtCurto(t.hora, 5) })).filter((t) => t.id && t.texto),
      prioridades: Object.fromEntries(Object.entries(b.prioridades || {}).slice(-60).map(([k, v]) => [txtCurto(k, 10), (Array.isArray(v) ? v : []).slice(0, 3).map((x) => ({ texto: txtCurto(x && x.texto, 140), feito: !!(x && x.feito) }))])),
      habitos: (Array.isArray(b.habitos) ? b.habitos : []).slice(0, 15).map((h) => ({ id: txtCurto(h.id, 20), nome: txtCurto(h.nome, 60) })).filter((h) => h.id && h.nome),
      habitosFeitos: Object.fromEntries(Object.entries(b.habitosFeitos || {}).filter(([, v]) => v).slice(-6000).map(([k]) => [txtCurto(k, 40), true])),
      ideias: (Array.isArray(b.ideias) ? b.ideias : []).slice(0, 300).map((i) => ({ id: txtCurto(i.id, 20), texto: txtCurto(i.texto, 300) })).filter((i) => i.id && i.texto),
    };
    salvarGestao();
    return json(res, 200, { ok: true });
  }
  return null;
}

// ---------- painel ----------

function autorizado(req) {
  if (!PAINEL_SENHA) return false;
  const h = req.headers.authorization || "";
  if (!h.startsWith("Basic ")) return false;
  const senha = Buffer.from(h.slice(6), "base64").toString().split(":").slice(1).join(":");
  const a = Buffer.from(senha), b = Buffer.from(PAINEL_SENHA);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function pedirSenha(res) {
  res.writeHead(401, {
    "WWW-Authenticate": 'Basic realm="Painel Lari", charset="UTF-8"',
    "Content-Type": "text/plain; charset=utf-8",
  });
  res.end(PAINEL_SENHA ? "Senha necessária" : "Defina PAINEL_SENHA no EasyPanel (Ambiente) para usar o painel.");
}

function lerCorpo(req) {
  return new Promise((ok, erro) => {
    const partes = [];
    let total = 0;
    req.on("data", (p) => { total += p.length; if (total > 8e6) return req.destroy(); partes.push(p); });
    req.on("end", () => ok(Buffer.concat(partes)));
    req.on("error", erro);
  });
}

function json(res, status, dados) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(dados));
}

function numeros() {
  const r = {};
  const hoje = new Date().toISOString().slice(0, 10);
  for (const [id, c] of Object.entries(contas)) {
    r[id] = { hoje: 0, autos: {} };
    for (const a of c.automacoes) r[id].autos[a.id] = { gatilho: 0, botao: 0, link: 0 };
  }
  for (const ct of Object.values(contatos)) {
    const n = r[ct.conta];
    if (!n) continue;
    if ((ct.ultimo || "").startsWith(hoje)) n.hoje++;
    // contatos antigos (antes de existir mais de uma automação) contam na primeira
    const autos = ct.autos || { [contas[ct.conta].automacoes[0]?.id]: ct.etapas };
    for (const [aid, et] of Object.entries(autos)) {
      const na = n.autos[aid];
      if (!na) continue;
      if (et.gatilho) na.gatilho++;
      if (et.botao) na.botao++;
      if (et.link) na.link++;
    }
  }
  return r;
}

function limparAutomacao(a, id) {
  const lista = (v) =>
    (Array.isArray(v) ? v : String(v || "").split(","))
      .map((s) => String(s).trim())
      .filter(Boolean)
      .slice(0, 20);
  const txt = (v, max) => String(v || "").slice(0, max);
  return {
    id,
    nome: txt(a.nome, 40) || "Sem nome",
    ativo: a.ativo !== false,
    direto: !!a.direto,
    gatilhos: {
      comentario: lista(a.gatilhos && a.gatilhos.comentario),
      story: lista(a.gatilhos && a.gatilhos.story),
      dm: lista(a.gatilhos && a.gatilhos.dm),
    },
    passos: (Array.isArray(a.passos) ? a.passos : []).slice(0, 10).map((p) => ({
      texto: txt(p && p.texto, 1000),
      acao: ["proximo", "link", "nenhum"].includes(p && p.acao) ? p.acao : "nenhum",
      botao: txt(p && p.botao, 20),
      link: txt(p && p.link, 500),
    })),
    lembrete: {
      ativo: !!(a.lembrete && a.lembrete.ativo),
      horas: Math.min(23, Math.max(1, Math.round(Number(a.lembrete && a.lembrete.horas) || 12))),
      texto: txt(a.lembrete && a.lembrete.texto, 640),
      repetirBotao: !(a.lembrete && a.lembrete.repetirBotao === false),
    },
    etiqueta: txt(a.etiqueta, 60),
    respostaComentario: lista(a.respostaComentario).slice(0, 10),
  };
}

function csv() {
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const linhas = [["perfil", "username", "nome", "origem", "comentou/mandou", "clicou botão", "clicou link", "etiquetas", "primeiro contato", "último contato"]];
  for (const ct of Object.values(contatos)) {
    if (!contas[ct.conta]) continue;
    linhas.push([
      contas[ct.conta] ? "@" + contas[ct.conta].nome : ct.conta,
      ct.username ? "@" + ct.username : ct.id,
      ct.nome || "",
      ct.origem || "",
      ct.etapas.gatilho ? "sim" : "",
      ct.etapas.botao ? "sim" : "",
      ct.etapas.link ? "sim" : "",
      ct.etiquetas.join(" "),
      ct.primeiro,
      ct.ultimo,
    ]);
  }
  return "﻿" + linhas.map((l) => l.map(esc).join(";")).join("\n");
}

async function rotasPainel(req, res, url) {
  if (!autorizado(req)) return pedirSenha(res);

  if (req.method === "GET" && (url.pathname === "/painel" || url.pathname === "/painel/")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(fs.readFileSync(path.join(__dirname, "painel.html")));
  }
  if (req.method === "GET" && url.pathname === "/painel/xlsx.js") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=604800" });
    return res.end(fs.readFileSync(path.join(__dirname, "xlsx.full.min.js")));
  }
  if (req.method === "GET" && url.pathname === "/painel/api/dados") {
    const tokens = {};
    for (const id of Object.keys(contas)) tokens[id] = !!tokenDe(id);
    return json(res, 200, { contas, numeros: numeros(), contatos: Object.values(contatos).filter((ct) => contas[ct.conta]), tokens });
  }
  if (req.method === "GET" && url.pathname === "/painel/api/metricas") {
    const saida = {};
    for (const [id, c] of Object.entries(contas)) {
      saida[id] = { nome: c.nome, atualizando: !!atualizandoMetricas[id], semToken: !tokenMetricas(id), ...(metricas[id] || {}) };
    }
    return json(res, 200, { contas: saida, categorias });
  }
  if (url.pathname.startsWith("/painel/api/") && (await rotasGestao(req, res, url)) !== null) return;
  const mm = url.pathname.match(/^\/painel\/api\/metricas\/(\d+)\/atualizar$/);
  if (req.method === "POST" && mm && contas[mm[1]]) {
    const m = metricas[mm[1]] || {};
    const ultima = new Date(m.atualizado_em || m.tentativa_em || 0).getTime();
    if (Date.now() - ultima < 15 * 60e3) return json(res, 200, { ok: false, motivo: "espere" });
    atualizarMetricas(mm[1]);
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/painel/api/metricas/categoria") {
    let corpo = {};
    try { corpo = JSON.parse((await lerCorpo(req)).toString("utf8")); } catch {}
    const link = String(corpo.link || "").slice(0, 300);
    const cat = String(corpo.categoria || "").trim().slice(0, 40);
    if (!/^https:\/\/www\.instagram\.com\//.test(link)) return json(res, 400, { ok: false });
    if (cat) categorias[link] = cat; else delete categorias[link];
    fs.writeFileSync(ARQ_CATEGORIAS, JSON.stringify(categorias, null, 2));
    return json(res, 200, { ok: true });
  }
  // salvar / excluir uma automação, ou criar uma nova
  const m = url.pathname.match(/^\/painel\/api\/conta\/(\d+)\/(nova|automacao\/([\w-]+)(\/excluir)?)$/);
  if (req.method === "POST" && m && contas[m[1]]) {
    const c = contas[m[1]];
    try {
      if (m[2] === "nova") {
        const nova = limparAutomacao(
          {
            nome: "Nova automação",
            ativo: false,
            gatilhos: { comentario: [], story: [], dm: [] },
            passos: [
              { texto: "Oiee {nome} ✨\n\n", acao: "proximo", botao: "Quero sim" },
              { texto: "", acao: "link", botao: "Quero garantir", link: "https://" },
            ],
            lembrete: LEMBRETE_PADRAO,
            etiqueta: "",
            respostaComentario: ["Te mandei no direct! ✨", "Corre no direct que te mandei 💌"],
          },
          "a" + crypto.randomBytes(3).toString("hex")
        );
        c.automacoes.push(nova);
        salvarAutomacoes();
        log(`[${c.nome}] nova automação criada pelo painel`);
        return json(res, 200, { ok: true, automacao: nova });
      }
      const i = c.automacoes.findIndex((a) => a.id === m[3]);
      if (i < 0) return json(res, 404, { ok: false });
      if (m[4]) {
        const [fora] = c.automacoes.splice(i, 1);
        salvarAutomacoes();
        log(`[${c.nome}] automação "${fora.nome}" excluída pelo painel`);
        return json(res, 200, { ok: true });
      }
      const dados = JSON.parse((await lerCorpo(req)).toString("utf8"));
      c.automacoes[i] = limparAutomacao(dados, m[3]);
      salvarAutomacoes();
      log(`[${c.nome}] automação "${c.automacoes[i].nome}" editada pelo painel`);
      return json(res, 200, { ok: true, automacao: c.automacoes[i] });
    } catch (e) {
      return json(res, 400, { ok: false, erro: e.message });
    }
  }
  if (req.method === "GET" && url.pathname === "/painel/api/contatos.csv") {
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="contatos.csv"',
    });
    return res.end(csv());
  }
  res.writeHead(404);
  res.end();
}

// ---------- servidor HTTP ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname.startsWith("/painel")) {
    try {
      return await rotasPainel(req, res, url);
    } catch (e) {
      log("ERRO painel:", e.message);
      return json(res, 500, { ok: false });
    }
  }

  // vendas da Kiwify
  if (req.method === "POST" && url.pathname.startsWith("/kiwify/")) {
    const ok = segredoKiwify() && url.pathname === `/kiwify/${segredoKiwify()}`;
    const corpo = await lerCorpo(req);
    res.writeHead(ok ? 200 : 403);
    res.end(ok ? "ok" : "");
    if (!ok) return log("kiwify: endereço errado — ignorado");
    try {
      tratarKiwify(JSON.parse(corpo.toString("utf8")));
    } catch (e) {
      log(`kiwify: não consegui ler o aviso: ${e.message}`);
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/webhook") {
    const ok =
      url.searchParams.get("hub.mode") === "subscribe" &&
      VERIFY_TOKEN &&
      url.searchParams.get("hub.verify_token") === VERIFY_TOKEN;
    res.writeHead(ok ? 200 : 403);
    return res.end(ok ? url.searchParams.get("hub.challenge") : "token inválido");
  }

  if (req.method === "POST" && url.pathname === "/webhook") {
    const corpo = await lerCorpo(req);
    if (!assinaturaValida(corpo, req.headers["x-hub-signature-256"])) {
      log("webhook com assinatura inválida — ignorado");
      res.writeHead(403);
      return res.end();
    }
    res.writeHead(200);
    res.end("ok");
    let payload;
    try {
      payload = JSON.parse(corpo.toString("utf8"));
    } catch {
      return log("webhook com JSON inválido");
    }
    processarWebhook(payload).catch((e) => log("ERRO geral:", e.message));
    return;
  }

  // clique num link: registra a etiqueta e redireciona para a página de venda
  // /r/<conta>/<automação>/<usuário>/<passo>  (e os formatos antigos /r/<conta>/<automação>/<usuário> e /r/<conta>/<usuário>)
  const m = url.pathname.match(/^\/r\/(\d+)\/([\w-]+)(?:\/([\w-]+))?(?:\/(\d+))?$/);
  if (req.method === "GET" && m && contas[m[1]]) {
    const autoId = m[3] ? m[2] : null;
    const usuarioId = m[3] || m[2];
    const a = acharAutomacao(m[1], autoId) || contas[m[1]].automacoes[0];
    const p = a && ((a.passos[Number(m[4])] && a.passos[Number(m[4])].link ? a.passos[Number(m[4])] : null) || a.passos.find((x) => x.acao === "link" && x.link));
    if (!p) {
      res.writeHead(404);
      return res.end();
    }
    cancelarLembrete(m[1], usuarioId, a.id);
    registrar(m[1], a.id, usuarioId, "link", { etiqueta: a.etiqueta });
    log(`[${contas[m[1]].nome} · ${a.nome}] ${usuarioId} clicou no link → etiqueta ${a.etiqueta}`);
    res.writeHead(302, { Location: p.link });
    return res.end();
  }

  if (url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Automação Lari — no ar ✨");
  }

  res.writeHead(404);
  res.end();
});

server.listen(PORT, () => {
  log(`servidor no ar na porta ${PORT}`);
  if (!VERIFY_TOKEN) log("AVISO: VERIFY_TOKEN não definido");
  if (!APP_SECRET) log("AVISO: APP_SECRET não definido — assinaturas não serão verificadas");
  if (!PAINEL_SENHA) log("AVISO: PAINEL_SENHA não definida — o painel fica bloqueado");
  for (const [id, c] of Object.entries(contas)) {
    const t = tokenDe(id);
    log(`perfil @${c.nome}: ${t ? `token ok (${t.slice(0, 3)}…, ${t.length} caracteres)` : "SEM TOKEN (TOKEN_" + id + ")"}`);
    if (t) assinarWebhook(id, c.nome, t);
  }
});

// Plano B: se a Meta não avisar uma DM pelo webhook, o servidor confere a caixa de entrada a cada 20 s.
// Só olha mensagens que chegaram depois que o servidor ligou; a mesma DM nunca dispara duas vezes.
const INICIO = Date.now();
const errosConsulta = {};
const recebeDmPorWebhook = {}; // perfis cujas DMs já chegam pelo webhook não precisam do plano B
async function consultarConta(id, c) {
  {
    try {
      const r = await chamarApi(id, `/${id}/conversations?platform=instagram&fields=updated_time,messages.limit(5){id,message,from,created_time}&limit=10`);
      for (const conv of r.data || []) {
        if (new Date(conv.updated_time).getTime() < INICIO - 60e3) continue;
        const msgs = ((conv.messages && conv.messages.data) || []).slice().reverse();
        for (const m of msgs) {
          if (!m.message || !m.from || String(m.from.id) === id) continue;
          if (new Date(m.created_time).getTime() < INICIO) continue;
          if (vistos.has(`m:${m.id}`)) continue;
          log(`[${c.nome}] DM encontrada na caixa de entrada (sem webhook) de ${m.from.id}: "${m.message}"`);
          await tratarMensagem(id, { _consulta: true, sender: { id: String(m.from.id) }, message: { mid: m.id, text: m.message } });
        }
      }
      errosConsulta[id] = 0;
    } catch (e) {
      const n = (errosConsulta[id] = (errosConsulta[id] || 0) + 1);
      if (n === 1 || n % 30 === 0) log(`[${c.nome}] não consegui consultar a caixa de entrada: ${e.message.slice(0, 300)}`);
    }
  }
}
// Normalmente confere a cada 10 s. Logo depois de mandar a mensagem 1, confere a cada 3 s
// por 3 minutos, para o "Simm ✨" ser respondido na hora.
const rapidoAte = {};
const ultimaConsulta = {};
const consultando = {};
function modoRapido(contaId) {
  rapidoAte[contaId] = Date.now() + 3 * 60e3;
}
// Plano B DESLIGADO: consultar a caixa de entrada sem parar fez a Meta bloquear as contas
// por excesso de chamadas (erro #80002). Para religar, crie a variável PLANO_B=1 no Ambiente.
const PLANO_B_LIGADO = process.env.PLANO_B === "1";
if (!PLANO_B_LIGADO) log("Plano B desligado: DMs e comentários só pelo webhook");
setInterval(async () => {
  if (!PLANO_B_LIGADO) return;
  for (const [id, c] of Object.entries(contas)) {
    if (!tokenDe(id) || recebeDmPorWebhook[id] || consultando[id]) continue;
    const intervalo = Date.now() < (rapidoAte[id] || 0) ? 30e3 : 180e3; // se religar, bem mais devagar
    if (Date.now() - (ultimaConsulta[id] || 0) < intervalo) continue;
    ultimaConsulta[id] = Date.now();
    consultando[id] = true;
    consultarConta(id, c).finally(() => (consultando[id] = false));
  }
}, 1e3);

// Pede para a Meta mandar comentários e DMs deste perfil para o app (e mostra o que ficou assinado)
async function assinarWebhook(id, nome, token) {
  const campos = "comments,messages,messaging_postbacks";
  for (const alvo of [id, "me"]) {
    try {
      const url = `${apiDe(token)}/${alvo}/subscribed_apps?subscribed_fields=${campos}&access_token=${encodeURIComponent(token)}`;
      const r = await fetch(url, { method: "POST" });
      const j = await r.json().catch(() => ({}));
      if (r.ok && !j.error) {
        const g = await fetch(`${apiDe(token)}/${alvo}/subscribed_apps?access_token=${encodeURIComponent(token)}`);
        const gj = await g.json().catch(() => ({}));
        log(`perfil @${nome}: assinatura de webhook ok · ${JSON.stringify(gj.data || gj)}`);
        return;
      }
      log(`perfil @${nome}: assinatura via /${alvo} falhou · ${(j.error && j.error.message) || r.status}`);
    } catch (e) {
      log(`perfil @${nome}: assinatura via /${alvo} falhou · ${e.message}`);
    }
  }
}
