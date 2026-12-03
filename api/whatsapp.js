// api/whatsapp.js
// Implementação usando whatsapp-web.js (Puppeteer + WhatsApp Web oficial)
// Elimina problemas de sincronização de chaves E2EE ("Aguardando mensagem").
// QR Code exibido APENAS no terminal; Flutter mostra só o status.

import pkg from 'whatsapp-web.js';
import qrcodeTerminal from 'qrcode-terminal';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { db, FieldValue } from './firebase.js';
import { getTelefoneChefe, getLidChefe } from './config-chefe.js';

const { Client, LocalAuth } = pkg;

class SafeLocalAuth extends LocalAuth {
  async logout() {
    for (let tentativa = 0; tentativa < 4; tentativa++) {
      try {
        await super.logout();
        return;
      } catch (err) {
        const msg = err?.message || String(err);
        if (msg.includes('EBUSY') || err?.code === 'EBUSY') {
          await new Promise((r) => setTimeout(r, 800 * (tentativa + 1)));
          continue;
        }
        throw err;
      }
    }
    console.warn('[WhatsApp] lockfile ainda em uso no logout; a sessão será limpa na próxima inicialização.');
  }
}

dotenv.config();

// ---------------------------------------------------------------------------
// Firestore – referências
// ---------------------------------------------------------------------------
const CONFIG_REF = db.collection('config').doc('whatsapp');

/** Atualiza o documento de estado do WhatsApp no Firestore */
async function atualizarEstado({ status, reiniciarSessao = undefined } = {}) {
  try {
    const data = {
      status,
      ultimaAtualizacao: FieldValue.serverTimestamp(),
    };
    if (reiniciarSessao !== undefined) data.reiniciarSessao = reiniciarSessao;
    await CONFIG_REF.set(data, { merge: true });
  } catch (e) {
    console.error('[Firestore] Erro ao atualizar estado:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Auth local (.wwebjs_auth) & Browser
// ---------------------------------------------------------------------------
function obterDiretorioAuth() {
  const dir = process.env.VERCEL || process.platform === 'linux'
    ? path.join(os.tmpdir(), 'sige_wwebjs_auth')
    : path.resolve(process.cwd(), '.wwebjs_auth');

  if (!fs.existsSync(dir)) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  }
  return dir;
}

async function limparAuthLocal() {
  const dir = obterDiretorioAuth();
  for (let tentativa = 0; tentativa < 5; tentativa++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log('[WhatsApp] Sessão .wwebjs_auth removida');
      return;
    } catch (err) {
      if (err?.code === 'EBUSY' || (err?.message || '').includes('EBUSY')) {
        await new Promise((r) => setTimeout(r, 800 * (tentativa + 1)));
        continue;
      }
      console.warn('[WhatsApp] Aviso ao limpar .wwebjs_auth:', err?.message || err);
      return;
    }
  }
  console.warn('[WhatsApp] Não foi possível remover .wwebjs_auth imediatamente (arquivo bloqueado pelo navegador).');
}

function resolverChromeExecutable() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH && fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }
  if (process.platform === 'win32') {
    const candidatos = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
    return candidatos.find((p) => fs.existsSync(p));
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Estado runtime
// ---------------------------------------------------------------------------
let client = null;
let connectionStatus = 'disconnected';
let reconectando = false;
const cacheMsgParaSolicitacao = new Map();
const openCallbacks = new Set();

export function getWhatsAppState() {
  return { client, sock: client, status: connectionStatus, cacheMsgParaSolicitacao };
}

// ---------------------------------------------------------------------------
// Resolução de destinatário e Envio de mensagem
// ---------------------------------------------------------------------------
async function resolverChatId(destinatario) {
  let destino = destinatario;
  if (!destino) {
    destino = getTelefoneChefe();
  }
  if (!destino) return null;

  destino = String(destino).trim();

  // Compatibilidade caso algum fluxo passe JID antigo do Baileys
  if (destino.endsWith('@s.whatsapp.net')) {
    destino = destino.replace('@s.whatsapp.net', '@c.us');
  }

  if (destino.endsWith('@c.us') || destino.endsWith('@g.us') || destino.endsWith('@lid')) {
    return destino;
  }

  const digitos = destino.replace(/\D/g, '');
  if (!digitos) return null;

  const numero = (digitos.length === 10 || digitos.length === 11)
    ? `55${digitos}`
    : digitos;

  // Consulta o WhatsApp Web para obter o ID exato (lida com o 9º dígito no Brasil)
  if (client && connectionStatus === 'connected') {
    try {
      const numberId = await client.getNumberId(numero);
      if (numberId?._serialized) {
        return numberId._serialized;
      }
    } catch (_) {}
  }

  return `${numero}@c.us`;
}

export async function enviarMensagemWhatsApp(destinatario, mensagem) {
  if (!client || connectionStatus !== 'connected') {
    console.warn('[WhatsApp] Tentativa de envio sem conexão ativa');
    return { sucesso: false, erro: 'WhatsApp não está conectado' };
  }

  const chatId = await resolverChatId(destinatario);
  if (!chatId) return { sucesso: false, erro: 'Destinatário inválido' };

  try {
    const sent = await client.sendMessage(chatId, mensagem);
    const messageId = sent?.id?._serialized || sent?.id?.id || null;
    console.log(`[WhatsApp] Mensagem enviada para ${chatId}`);
    return { sucesso: true, messageId };
  } catch (e) {
    console.error(`[WhatsApp] Falha ao enviar para ${chatId}:`, e?.message || e);
    return { sucesso: false, erro: e?.message || String(e) };
  }
}

// ---------------------------------------------------------------------------
// Desconexão
// ---------------------------------------------------------------------------
async function desconectarCliente({ fazerLogout = false } = {}) {
  if (client) {
    try {
      await client.destroy();
    } catch (_) {}
    client = null;
  }
  if (fazerLogout) {
    await new Promise((r) => setTimeout(r, 800));
    await limparAuthLocal();
  }
  connectionStatus = 'disconnected';
  await atualizarEstado({ status: 'desconectado' });
}

// ---------------------------------------------------------------------------
// Verificação de remetente (Chefe)
// ---------------------------------------------------------------------------
async function verificarSeEhChefe(jid, contact = null) {
  if (!jid) return false;
  const telefoneChefeConfig = getTelefoneChefe().replace(/\D/g, '');
  const lidChefeConfig = getLidChefe();
  const numeroContato = (contact?.number || '').replace(/\D/g, '');

  const bateTelefone = telefoneChefeConfig && (
    jid.includes(telefoneChefeConfig) ||
    (numeroContato && (
      numeroContato.includes(telefoneChefeConfig) ||
      telefoneChefeConfig.includes(numeroContato)
    ))
  );

  const bateLid = (lidChefeConfig && jid === lidChefeConfig) || jid.includes('@lid');

  return Boolean(bateTelefone || bateLid);
}

// ---------------------------------------------------------------------------
// Conexão principal (whatsapp-web.js)
// ---------------------------------------------------------------------------
export async function conectarCliente() {
  if (reconectando) return;
  reconectando = true;

  try {
    if (client) {
      await desconectarCliente();
    }

    const executablePath = resolverChromeExecutable();
    const puppeteerConfig = {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
      ],
    };
    if (executablePath) {
      puppeteerConfig.executablePath = executablePath;
    }

    client = new Client({
      authStrategy: new SafeLocalAuth({
        clientId: 'sige-bot',
        dataPath: obterDiretorioAuth(),
      }),
      puppeteer: puppeteerConfig,
    });

    // ── QR Code ───────────────────────────────────────────────────────────
    client.on('qr', async (qr) => {
      connectionStatus = 'waiting_qr';
      await atualizarEstado({ status: 'aguardando_qr' });
      console.log('\n====================================================');
      console.log('📱 ESCANEIE O QR CODE ABAIXO COM SEU WHATSAPP:');
      console.log('====================================================');
      qrcodeTerminal.generate(qr, { small: true });
      console.log('====================================================\n');
    });

    client.on('authenticated', () => {
      console.log('[WhatsApp] 🔑 Sessão autenticada com sucesso.');
    });

    // ── Cliente pronto ────────────────────────────────────────────────────
    client.on('ready', async () => {
      connectionStatus = 'connected';
      reconectando = false;
      await atualizarEstado({ status: 'conectado' });
      console.log('[WhatsApp] ✅ Conectado ao WhatsApp via whatsapp-web.js');

      for (const cb of openCallbacks) {
        try { cb(client); } catch (e) { console.error(e); }
      }

      // Notifica o chefe sobre a inicialização do bot
      try {
        const agora = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
        const msgBoasVindas =
          `🟢 *SIGE INDUSTRIAL - BOT ONLINE*\n\n` +
          `Olá! O bot do WhatsApp foi conectado (whatsapp-web.js) e está 100% operacional.\n` +
          `📅 *Data/Hora:* ${agora}\n` +
          `⚙️ *Status:* Monitoramento de solicitações, aprovações e máquinas ativo!`;
        await enviarMensagemWhatsApp(getTelefoneChefe(), msgBoasVindas);
      } catch (errNotif) {
        console.error('[WhatsApp] Falha ao enviar aviso de conexão para o chefe:', errNotif?.message || errNotif);
      }
    });

    // ── Falha de autenticação / Desconexão ────────────────────────────────
    client.on('auth_failure', async (msg) => {
      console.error('[WhatsApp] ❌ Falha na autenticação:', msg);
      connectionStatus = 'disconnected';
      reconectando = false;
      await desconectarCliente({ fazerLogout: true });
      setTimeout(conectarCliente, 5_000);
    });

    client.on('disconnected', async (reason) => {
      console.warn(`[WhatsApp] Conexão encerrada – motivo: ${reason}`);
      connectionStatus = 'disconnected';
      reconectando = false;
      await atualizarEstado({ status: 'desconectado' });

      if (String(reason).toUpperCase().includes('LOGOUT')) {
        await desconectarCliente({ fazerLogout: true });
        setTimeout(conectarCliente, 3_000);
      } else {
        setTimeout(conectarCliente, 5_000);
      }
    });

    // ── Reações recebidas (ex: 👍, ✅, 👎, ❌) ────────────────────────────
    client.on('message_reaction', async (reaction) => {
      try {
        const emoji = (reaction?.reaction || '').trim();
        if (!emoji) return;

        const de = reaction?.senderId || reaction?.id?.remote || '';
        const deChefe = await verificarSeEhChefe(de);
        if (!deChefe) return;

        const emojiAprova = ['👍', '✅', '👌', '👏', '🟢'].some((e) => emoji.includes(e));
        const emojiRejeita = ['👎', '❌', '🚫', '🛑', '🔴'].some((e) => emoji.includes(e));
        if (!emojiAprova && !emojiRejeita) return;

        const targetMsgId = reaction?.msgId?._serialized || reaction?.msgId?.id || null;
        let idSolicitacao = null;

        if (targetMsgId) {
          const snapMsg = await db.collection('solicitacoes_login')
            .where('whatsappMsgId', '==', targetMsgId)
            .where('status', 'in', ['pendente', 'aguardando'])
            .limit(1)
            .get();

          if (!snapMsg.empty) {
            idSolicitacao = snapMsg.docs[0].id;
          }
        }

        if (!idSolicitacao) {
          const snapPendente = await db.collection('solicitacoes_login')
            .where('status', 'in', ['pendente', 'aguardando'])
            .get();
          if (!snapPendente.empty) {
            const sorted = snapPendente.docs.sort(
              (a, b) => ((b.data().criadoEm?.toMillis?.() || 0) - (a.data().criadoEm?.toMillis?.() || 0))
            );
            idSolicitacao = sorted[0].id;
          }
        }

        if (idSolicitacao) {
          const acao = emojiAprova ? 'aprovar' : 'rejeitar';
          console.log(`[WhatsApp Reação] Chefe reagiu ${emoji} -> Executando ${acao} na solicitação ${idSolicitacao}`);

          const { default: handlerDecidir } = await import('./decidir.js');
          const reqMock = { query: { id: idSolicitacao, acao }, headers: { accept: 'application/json' } };
          const resMock = {
            setHeader: () => {},
            status: () => ({ json: () => {}, send: () => {}, end: () => {} }),
          };
          await handlerDecidir(reqMock, resMock);

          const msgConfirmacao = emojiAprova
            ? `✅ Solicitação autorizada via reação (${emoji})!`
            : `❌ Solicitação recusada via reação (${emoji}) e removida.`;
          await enviarMensagemWhatsApp(de, msgConfirmacao);
        }
      } catch (errReacao) {
        console.error('[WhatsApp Reação] Erro ao processar reação do chefe:', errReacao);
      }
    });

    // ── Mensagens de texto recebidas ──────────────────────────────────────
    client.on('message', async (m) => {
      try {
        if (!m || m.fromMe || m.isStatus) return;

        const de = m.from;
        const contact = await m.getContact().catch(() => null);
        const deChefe = await verificarSeEhChefe(de, contact);
        if (!deChefe) return;

        const texto = (m.body || '').trim();
        if (!texto) return;

        const textoLimpo = texto.toLowerCase();
        const ehAprovacao = textoLimpo === 'aprovar' || textoLimpo === 'aprovado' || textoLimpo === 'sim' || textoLimpo.startsWith('aprovar');
        const ehRejeicao = textoLimpo === 'rejeitar' || textoLimpo === 'rejeitado' || textoLimpo === 'nao' || textoLimpo === 'não' || textoLimpo.startsWith('rejeitar');

        if (!ehAprovacao && !ehRejeicao) return;

        const snap = await db.collection('solicitacoes_login')
          .where('status', 'in', ['pendente', 'aguardando'])
          .get();

        if (!snap.empty) {
          const sorted = snap.docs.sort(
            (a, b) => ((b.data().criadoEm?.toMillis?.() || 0) - (a.data().criadoEm?.toMillis?.() || 0))
          );
          const docSolicitacao = sorted[0];
          const idSolicitacao = docSolicitacao.id;
          const acao = ehAprovacao ? 'aprovar' : 'rejeitar';

          console.log(`[WhatsApp Decisão] Chefe respondeu "${texto}" -> Executando ${acao} no ID ${idSolicitacao}`);

          const { default: handlerDecidir } = await import('./decidir.js');
          const reqMock = { query: { id: idSolicitacao, acao }, headers: { accept: 'application/json' } };
          const resMock = {
            setHeader: () => {},
            status: () => ({ json: () => {}, send: () => {}, end: () => {} }),
          };
          await handlerDecidir(reqMock, resMock);

          const msgConfirmacao = ehAprovacao
            ? `✅ Cadastro de *${docSolicitacao.data().nome || 'Colaborador'}* foi *APROVADO* com sucesso!`
            : `❌ Solicitação de *${docSolicitacao.data().nome || 'Colaborador'}* foi *REJEITADA* e removida.`;
          await enviarMensagemWhatsApp(de, msgConfirmacao);
        } else {
          await enviarMensagemWhatsApp(de, 'ℹ️ Nenhuma solicitação de acesso pendente no momento.');
        }
      } catch (errDecisao) {
        console.error('[WhatsApp Decisão] Erro ao processar resposta do chefe:', errDecisao);
      }
    });

    await client.initialize();
  } catch (e) {
    reconectando = false;
    console.error('[WhatsApp] Erro ao conectar:', e?.message || e);
    await atualizarEstado({ status: 'desconectado' });
    setTimeout(conectarCliente, 10_000);
  }
}

// ---------------------------------------------------------------------------
// Listeners Firestore
// ---------------------------------------------------------------------------

/** Reinicia sessão quando a flag é ativada pelo Flutter */
function escutarReinicioSessao() {
  CONFIG_REF.onSnapshot(async (snap) => {
    const data = snap.data() ?? {};
    if (data.reiniciarSessao === true) {
      console.log('[WhatsApp] Flag reiniciarSessao detectada – reconectando');
      await desconectarCliente({ fazerLogout: true });
      await limparAuthLocal();
      await CONFIG_REF.set({ reiniciarSessao: false }, { merge: true });
      setTimeout(conectarCliente, 2_000);
    }
  }, (err) => console.error('[Firestore] Erro no listener config:', err.message));
}

/** Processa fila de mensagens a enviar */
function escutarFilaEnvio() {
  db.collection('fila_envio')
    .where('status', '==', 'pendente')
    .onSnapshot(async (snap) => {
      for (const doc of snap.docs) {
        const { para, texto } = doc.data();
        if (!texto) continue;
        try {
          await enviarMensagemWhatsApp(para, texto);
          await doc.ref.update({
            status: 'enviado',
            enviadoEm: FieldValue.serverTimestamp(),
          });
        } catch (e) {
          console.error('[WhatsApp] Erro ao processar fila_envio:', e.message);
        }
      }
    }, (err) => console.error('[Firestore] Erro no listener fila_envio:', err.message));
}

// ---------------------------------------------------------------------------
// Inicializador
// ---------------------------------------------------------------------------
export async function iniciarWhatsApp() {
  conectarCliente().catch((err) => console.error('[WhatsApp] Erro inicial:', err?.message || err));

  (async () => {
    let conectado = false;
    while (!conectado) {
      try {
        await db.collection('sige_ping').doc('test').get();
        console.log('[Firestore] Conexão OK');
        conectado = true;
        escutarReinicioSessao();
        escutarFilaEnvio();
      } catch (e) {
        console.warn(`[Firestore] Tentando conectar... (${e?.message?.split('\n')[0] || e})`);
        await new Promise((res) => setTimeout(res, 5000));
      }
    }
  })();
}

// Compatibilidade com importações anteriores
export { conectarCliente as connectToWhatsApp };

export function onWhatsAppOpen(cb) {
  if (typeof cb !== 'function') return;
  openCallbacks.add(cb);
  if (connectionStatus === 'connected' && client) {
    try { cb(client); } catch (e) { console.error(e); }
  }
}
