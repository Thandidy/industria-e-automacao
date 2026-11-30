// api/config-chefe.js
import { FieldValue } from 'firebase-admin/firestore';
import dbPadrao from './firebase.js';
import { enviarEmail } from './email.js';

const DEFAULT_TELEFONE_CHEFE = () =>
  (process.env.TELEFONE_CHEFE || '').trim().replace(/['"]/g, '');
const DEFAULT_EMAIL_CHEFE = () =>
  (process.env.EMAIL_CHEFE || '').trim();
const DEFAULT_LID_CHEFE = () =>
  (process.env.LID_CHEFE || '').trim();

const configCache = {
  telefoneChefe: '',
  emailChefe: '',
  lidChefe: '',
  atualizadoEm: null,
  atualizadoPorNome: null,
  carregado: false,
};

let observadorConfigIniciado = false;
let observadorOtpIniciado = false;
const otpEmProcessamento = new Set();

export function normalizarTelefone(tel) {
  const digitos = String(tel || '').replace(/\D/g, '');
  if (!digitos) return '';
  if (digitos.length === 10 || digitos.length === 11) {
    return `55${digitos}`;
  }
  return digitos;
}

export function getTelefoneChefe() {
  return (configCache.telefoneChefe || DEFAULT_TELEFONE_CHEFE()).trim();
}

export function getEmailChefe() {
  return (configCache.emailChefe || DEFAULT_EMAIL_CHEFE()).trim();
}

export function getLidChefe() {
  return (configCache.lidChefe || DEFAULT_LID_CHEFE()).trim();
}

export async function obterConfigChefeAtual(db = dbPadrao) {
  if (!configCache.carregado && db) {
    try {
      const snap = await db.collection('config').doc('chefe').get();
      if (snap.exists) {
        const dados = snap.data() || {};
        configCache.telefoneChefe = (dados.telefoneChefe || '').trim();
        configCache.emailChefe = (dados.emailChefe || '').trim();
        configCache.lidChefe = (dados.lidChefe || '').trim();
        configCache.atualizadoEm = dados.atualizadoEm || null;
        configCache.atualizadoPorNome = dados.atualizadoPorNome || null;
      }
      configCache.carregado = true;
    } catch (err) {
      console.warn('[config-chefe] Erro ao ler config/chefe:', err?.message || err);
    }
  }

  return {
    telefoneChefe: getTelefoneChefe(),
    emailChefe: getEmailChefe(),
    lidChefe: getLidChefe(),
    usandoPadraoTelefone: !configCache.telefoneChefe,
    usandoPadraoEmail: !configCache.emailChefe,
    atualizadoEm: configCache.atualizadoEm?.toDate?.()?.toISOString?.() || null,
    atualizadoPorNome: configCache.atualizadoPorNome || null,
  };
}

export function iniciarObservadorConfigChefe(db = dbPadrao) {
  if (observadorConfigIniciado || !db) return;
  observadorConfigIniciado = true;

  db.collection('config').doc('chefe').onSnapshot(
    (snap) => {
      if (snap.exists) {
        const dados = snap.data() || {};
        configCache.telefoneChefe = (dados.telefoneChefe || '').trim();
        configCache.emailChefe = (dados.emailChefe || '').trim();
        configCache.lidChefe = (dados.lidChefe || '').trim();
        configCache.atualizadoEm = dados.atualizadoEm || null;
        configCache.atualizadoPorNome = dados.atualizadoPorNome || null;
      } else {
        configCache.telefoneChefe = '';
        configCache.emailChefe = '';
        configCache.lidChefe = '';
        configCache.atualizadoEm = null;
        configCache.atualizadoPorNome = null;
      }
      configCache.carregado = true;
      console.log(
        `[config-chefe] Configuração ativa -> Telefone: ${getTelefoneChefe() || '(vazio)'} | E-mail: ${getEmailChefe() || '(vazio)'}`
      );
    },
    (err) => {
      console.error('[config-chefe] Erro no listener config/chefe:', err?.message || err);
    }
  );
}

function gerarHtmlOtpConfig({ nome, codigo, novoTelefone, novoEmail }) {
  return `
  <!DOCTYPE html>
  <html>
  <head><meta charset="utf-8"><title>Autorização de Alteração - SIGE</title></head>
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; background-color: #f8fafc; margin: 0; padding: 24px;">
    <div style="max-width: 520px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0;">
      <div style="background: #0f172a; padding: 24px; text-align: center;">
        <h1 style="color: #ffffff; font-size: 19px; margin: 0;">🏭 SIGE - Alteração de Contato do Chefe</h1>
      </div>
      <div style="padding: 28px; color: #334155;">
        <p style="font-size: 14px;">Olá, <strong>${nome || 'Gestor'}</strong>.</p>
        <p style="font-size: 14px; line-height: 1.5;">
          Foi solicitada a alteração das credenciais de notificação do chefe no SIGE:
        </p>
        <div style="background: #f8fafc; padding: 12px 16px; border-radius: 8px; border: 1px solid #e2e8f0; font-size: 13px; margin-bottom: 20px;">
          ${novoTelefone ? `<div><strong>Novo Telefone:</strong> ${novoTelefone}</div>` : ''}
          ${novoEmail ? `<div><strong>Novo E-mail:</strong> ${novoEmail}</div>` : ''}
        </div>
        <div style="margin: 20px 0; background: #f1f5f9; border: 2px dashed #0284c7; border-radius: 10px; padding: 18px; text-align: center;">
          <div style="font-size: 12px; text-transform: uppercase; letter-spacing: 1.5px; color: #0369a1; font-weight: 600; margin-bottom: 6px;">
            Código de Autorização
          </div>
          <div style="font-size: 34px; font-weight: 800; letter-spacing: 8px; color: #0f172a; font-family: monospace;">
            ${codigo}
          </div>
          <div style="font-size: 12px; color: #64748b; margin-top: 6px;">
            ⏰ Validade: <strong>15 minutos</strong>
          </div>
        </div>
        <p style="font-size: 12px; color: #b45309; background: #fffbeb; padding: 10px 12px; border-radius: 6px; border-left: 4px solid #f59e0b;">
          ⚠️ Se você não reconhece esta solicitação, não compartilhe este código e altere sua senha imediatamente.
        </p>
      </div>
    </div>
  </body>
  </html>`;
}

export function iniciarObservadorAlteracaoChefe({ db = dbPadrao, enviarMensagem } = {}) {
  if (observadorOtpIniciado || !db) return;
  observadorOtpIniciado = true;

  db.collection('solicitacoes_alteracao_chefe')
    .where('status', '==', 'pendente')
    .onSnapshot(
      (snapshot) => {
        snapshot.docChanges().forEach(async (change) => {
          if (change.type !== 'added') return;

          const id = change.doc.id;
          const dados = change.doc.data() || {};
          if (otpEmProcessamento.has(id)) return;
          otpEmProcessamento.add(id);

          try {
            const canal = (dados.canal || 'whatsapp').toLowerCase();
            const codigo = String(dados.codigo || '');
            const solicitante = dados.solicitanteNome || 'Gestor';
            const novoTelefone = dados.novoTelefone || '';
            const novoEmail = dados.novoEmail || '';

            const telAtual = normalizarTelefone(dados.telefoneDestino || getTelefoneChefe());
            const emailAtual = (dados.emailDestino || getEmailChefe()).trim();

            let enviado = false;

            if (canal === 'whatsapp') {
              if (!telAtual || typeof enviarMensagem !== 'function') {
                throw new Error('WhatsApp do chefe não disponível para envio do OTP.');
              }
              const msg =
                `🔐 *SIGE - AUTORIZAÇÃO DE ALTERAÇÃO*\n\n` +
                `Solicitante: *${solicitante}*\n` +
                (novoTelefone ? `📱 Novo Telefone: *${novoTelefone}*\n` : '') +
                (novoEmail ? `📧 Novo E-mail: *${novoEmail}*\n` : '') +
                `\nSeu código de verificação é:\n` +
                `👉 *${codigo}* 👈\n\n` +
                `⏰ *Validade:* 15 minutos.\n` +
                `⚠️ Se não reconhece esta ação, ignore e verifique sua conta.`;

              const resWa = await enviarMensagem(telAtual, msg);
              enviado = Boolean(resWa?.sucesso);
              if (!enviado) {
                throw new Error(resWa?.erro || 'Falha ao enviar OTP no WhatsApp.');
              }
            } else {
              if (!emailAtual) {
                throw new Error('E-mail do chefe não configurado para envio do OTP.');
              }
              const resEmail = await enviarEmail({
                to: emailAtual,
                subject: `🔐 Código de Autorização (${codigo}) - Alteração de Contato do Chefe`,
                html: gerarHtmlOtpConfig({
                  nome: solicitante,
                  codigo,
                  novoTelefone,
                  novoEmail,
                }),
              });
              enviado = Boolean(resEmail?.sucesso);
              if (!enviado) {
                throw new Error(resEmail?.erro || 'Falha ao enviar OTP por e-mail.');
              }
            }

            if (enviado) {
              await db.collection('solicitacoes_alteracao_chefe').doc(id).update({
                status: 'enviado',
                enviadoEm: FieldValue.serverTimestamp(),
              });
            }
          } catch (err) {
            console.error(`[config-chefe] Erro ao processar OTP ${id}:`, err?.message || err);
            await db
              .collection('solicitacoes_alteracao_chefe')
              .doc(id)
              .update({
                status: 'erro_envio',
                erroEnvio: err?.message || String(err),
              })
              .catch(() => {});
          } finally {
            setTimeout(() => otpEmProcessamento.delete(id), 15_000);
          }
        });
      },
      (err) => {
        console.error('[config-chefe] Erro no listener solicitacoes_alteracao_chefe:', err?.message || err);
      }
    );
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method === 'GET') {
    const config = await obterConfigChefeAtual(dbPadrao);
    return res.status(200).json(config);
  }

  if (req.method === 'POST') {
    const {
      acao,
      telefoneAnterior,
      telefoneNovo,
      emailAnterior,
      emailNovo,
      alteradoPorNome,
    } = req.body || {};

    if (acao === 'notificar_alteracao') {
      try {
        const { enviarMensagemWhatsApp } = await import('./whatsapp.js');
        const resumo =
          `🛡️ *SIGE - CONTATO DO CHEFE ATUALIZADO*\n\n` +
          `👤 *Alterado por:* ${alteradoPorNome || 'Gestor Industrial'}\n` +
          (telefoneNovo ? `📱 *Telefone ativo:* ${telefoneNovo}\n` : '') +
          (emailNovo ? `📧 *E-mail ativo:* ${emailNovo}\n` : '') +
          `\nAs notificações e aprovações do sistema passam a utilizar estes dados.`;

        if (telefoneNovo) {
          await enviarMensagemWhatsApp(telefoneNovo, resumo).catch(() => {});
        }
        if (telefoneAnterior && telefoneAnterior !== telefoneNovo) {
          await enviarMensagemWhatsApp(
            telefoneAnterior,
            `⚠️ *SIGE - AVISO DE SEGURANÇA*\n\nO telefone do chefe foi alterado por *${alteradoPorNome || 'Gestor'}* para *${telefoneNovo}*.`
          ).catch(() => {});
        }
        const emailDestino = emailNovo || emailAnterior || getEmailChefe();
        if (emailDestino) {
          await enviarEmail({
            to: emailDestino,
            subject: '🛡️ SIGE - Contato do Chefe Atualizado',
            html: `<p>Olá,</p><p>O contato do chefe no SIGE foi atualizado por <strong>${alteradoPorNome || 'Gestor Industrial'}</strong>.</p><ul><li><strong>Telefone:</strong> ${telefoneNovo || '-'}</li><li><strong>E-mail:</strong> ${emailNovo || '-'}</li></ul>`,
          }).catch(() => {});
        }
        return res.status(200).json({ sucesso: true });
      } catch (err) {
        return res.status(500).json({ sucesso: false, erro: err?.message || String(err) });
      }
    }

    return res.status(400).json({ erro: 'Ação inválida.' });
  }

  return res.status(405).json({ erro: 'Método não permitido.' });
}
