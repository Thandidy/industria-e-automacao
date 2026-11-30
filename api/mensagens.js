// api/mensagens.js
import { FieldValue } from 'firebase-admin/firestore';
import dbPadrao from './firebase.js';
import { enviarParaDestinatariosEmail, gerarTemplateNotificacao } from './email.js';
import { getTelefoneChefe, getEmailChefe } from './config-chefe.js';

// Trava em memória para evitar notificações repetidas em disparos paralelos (TTL de 15 segundos)
const notificacoesRecentes = new Map();

function jaFoiNotificadoRecentemente(chave) {
  const agora = Date.now();
  if (notificacoesRecentes.has(chave)) {
    const tempo = notificacoesRecentes.get(chave);
    if (agora - tempo < 15000) {
      return true;
    }
  }
  notificacoesRecentes.set(chave, agora);
  // Limpeza periódica do mapa
  if (notificacoesRecentes.size > 200) {
    for (const [k, t] of notificacoesRecentes.entries()) {
      if (agora - t > 30000) notificacoesRecentes.delete(k);
    }
  }
  return false;
}

/**
 * Busca dados complementares da máquina na coleção 'maquinas'
 */
export async function buscarMaquina(db = dbPadrao, { id, tag } = {}) {
  if (!db) return null;
  try {
    if (id) {
      const doc = await db.collection('maquinas').doc(id).get();
      if (doc.exists) {
        return { id: doc.id, ...doc.data() };
      }
    }
    if (tag) {
      const snap = await db.collection('maquinas').where('tag', '==', tag).limit(1).get();
      if (!snap.empty) {
        return { id: snap.docs[0].id, ...snap.docs[0].data() };
      }
    }
  } catch (err) {
    console.error('[mensagens.js] Erro ao buscar máquina:', err?.message || err);
  }
  return null;
}

// Helper para normalizar textos removendo acentos e convertendo para minúsculas
export function normalizarTexto(txt) {
  return (txt || '')
    .toString()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Busca usuários com perfis específicos que tenham telefone cadastrado
 * Ex: perfis = ['tecnico', 'supervisor'] ou ['gestor', 'supervisor']
 */
export async function buscarUsuariosPorPerfis(db = dbPadrao, perfis = []) {
  if (!db || !perfis.length) return [];
  try {
    const snap = await db.collection('usuarios').get();
    const resultados = [];
    const perfisNorm = perfis.map(normalizarTexto);

    snap.forEach((doc) => {
      const data = doc.data();
      const p = normalizarTexto(data.perfil);
      const tel = (data.telefone || '').toString().trim();
      const email = (data.email || '').toString().trim();

      if (perfisNorm.some((perfil) => p.includes(perfil))) {
        resultados.push({
          id: doc.id,
          nome: data.nome || data.nomeFuncionario || 'Colaborador',
          perfil: p,
          telefone: tel,
          email: email
        });
      }
    });

    return resultados;
  } catch (err) {
    console.error('[mensagens.js] Erro ao buscar usuários por perfil:', err?.message || err);
    return [];
  }
}

/**
 * Busca um usuário por ID ou Nome na coleção 'usuarios' (com fallback para solicitacoes_login)
 */
export async function buscarUsuarioPorIdOuNome(db = dbPadrao, { id, nome } = {}) {
  if (!db) return null;
  try {
    let usuario = null;

    if (id) {
      const doc = await db.collection('usuarios').doc(id).get();
      if (doc.exists) {
        usuario = { id: doc.id, ...doc.data() };
      }
    }

    if (!usuario && nome) {
      const snap = await db.collection('usuarios').where('nome', '==', nome).limit(1).get();
      if (!snap.empty) {
        usuario = { id: snap.docs[0].id, ...snap.docs[0].data() };
      } else {
        const todos = await db.collection('usuarios').get();
        const nomeNorm = normalizarTexto(nome);
        for (const d of todos.docs) {
          const uNome = normalizarTexto(d.data().nome || d.data().nomeFuncionario);
          if (uNome === nomeNorm || uNome.includes(nomeNorm) || nomeNorm.includes(uNome)) {
            usuario = { id: d.id, ...d.data() };
            break;
          }
        }
      }
    }

    // Se o usuário não tem telefone registrado em 'usuarios', busca em 'solicitacoes_login'
    if ((!usuario || !usuario.telefone) && (id || nome)) {
      if (id) {
        const sDoc = await db.collection('solicitacoes_login').doc(id).get();
        if (sDoc.exists) {
          const sData = sDoc.data();
          if (usuario) {
            usuario.telefone = usuario.telefone || sData.telefone;
          } else {
            usuario = { id: sDoc.id, ...sData };
          }
        }
      }
      if ((!usuario || !usuario.telefone) && nome) {
        const todosS = await db.collection('solicitacoes_login').get();
        const nomeNorm = normalizarTexto(nome);
        for (const d of todosS.docs) {
          const sNome = normalizarTexto(d.data().nome || d.data().nomeFuncionario);
          if (sNome === nomeNorm || sNome.includes(nomeNorm)) {
            const sData = d.data();
            if (usuario) {
              usuario.telefone = usuario.telefone || sData.telefone;
            } else {
              usuario = { id: d.id, ...sData };
            }
            break;
          }
        }
      }
    }

    return usuario;
  } catch (err) {
    console.error('[mensagens.js] Erro ao buscar usuário:', err?.message || err);
  }
  return null;
}

/**
 * Envia uma mensagem para múltiplos destinatários via WhatsApp, evitando números duplicados
 */
export async function enviarParaDestinatarios(enviarMensagem, telefones = [], mensagem) {
  if (typeof enviarMensagem !== 'function') {
    console.error('[mensagens.js] enviarMensagem não é uma função.');
    return;
  }
  const enviados = new Set();
  for (const tel of telefones) {
    if (!tel) continue;
    let sanitizado = tel.replace(/\D/g, '');
    if (!sanitizado) continue;
    if (sanitizado.length === 10 || sanitizado.length === 11) {
      sanitizado = '55' + sanitizado;
    }
    if (enviados.has(sanitizado)) continue;
    enviados.add(sanitizado);

    try {
      await enviarMensagem(sanitizado, mensagem);
    } catch (e) {
      console.error(`[mensagens.js] Falha ao enviar WhatsApp para ${sanitizado}:`, e?.message || e);
    }
  }
}

/**
 * 1. Notifica sempre que uma máquina parar:
 *    - Envia para o TELEFONE_CHEFE
 *    - Envia para todos os Técnicos e Supervisores com telefone cadastrado
 */
export async function notificarParadaMaquina({ db = dbPadrao, enviarMensagem, telefoneChefe, maquina, ocorrencia }) {
  const chave = `parada_${ocorrencia?._id || ocorrencia?.id || maquina?.id}_${maquina?.tag || ''}`;
  if (jaFoiNotificadoRecentemente(chave)) return;

  const nome = maquina?.nome || ocorrencia?.equipamentoNome || 'Máquina';
  const tag = maquina?.tag || ocorrencia?.equipamentoTag || maquina?.codigo || 'N/A';
  const localizacao = maquina?.localizacao || 'Chão de Fábrica';
  
  // Extrai a prioridade real da ocorrência (ex: "Crítica", "Alta", "Média", "Baixa")
  const prioridadeNome = ocorrencia?.prioridade || maquina?.prioridade || (ocorrencia?.grauCritico || maquina?.grauCritico ? 'Crítica' : 'Normal');
  const pLower = String(prioridadeNome).toLowerCase().trim();
  const ehCritica = ocorrencia?.grauCritico === true || maquina?.grauCritico === true ||
                    pLower.includes('crit');

  let badgeClassificacao = '';
  if (ehCritica) {
    badgeClassificacao = '🔴 Crítica (Exige aprovação do Supervisor)';
  } else if (pLower.includes('alta') || pLower === 'alto') {
    badgeClassificacao = '🟠 Alta';
  } else if (pLower.includes('med') || pLower.includes('méd')) {
    badgeClassificacao = '🟡 Média';
  } else if (pLower.includes('baix')) {
    badgeClassificacao = '🟢 Baixa';
  } else {
    badgeClassificacao = `🟢 ${prioridadeNome}`;
  }

  const motivo = ocorrencia?.motivo || ocorrencia?.descricao || maquina?.motivoParada || 'Parada operacional registrada';
  const solicitante = ocorrencia?.solicitante || 'Operador de Produção';
  const horario = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  const mensagem = `🚨 *ALERTA DE PARADA: MÁQUINA ${tag}*\n\n` +
                   `A máquina *${nome}* (TAG: *${tag}*) localizada em *${localizacao}* acabou de PARAR!\n\n` +
                   `📌 *Motivo da Parada:* ${motivo}\n` +
                   `⚠️ *Classificação:* ${badgeClassificacao}\n` +
                   `👤 *Registrado por:* ${solicitante}\n` +
                   `🕒 *Horário:* ${horario}\n\n` +
                   `👉 Acesse o seu *Painel Técnico* no aplicativo SIGE para verificar a máquina e os procedimentos necessários.`;

  // Destinatários: Chefe + Técnicos + Supervisores + Gestores
  const equipeAlerta = await buscarUsuariosPorPerfis(db, ['tecnico', 'supervisor', 'gestor']);
  const telefones = [telefoneChefe, ...equipeAlerta.map((u) => u.telefone)].filter(Boolean);

  console.log(`[WhatsApp] Notificando parada da máquina ${nome} (${tag}) - Prioridade: "${prioridadeNome}" - Motivo: "${motivo}" para ${telefones.length} destinatário(s)...`);
  await enviarParaDestinatarios(enviarMensagem, telefones, mensagem);

  // Envio análogo por E-mail (Sistema Híbrido)
  const emailChefe = getEmailChefe() || 'nathansoaresalves@outlook.com';
  const emails = [emailChefe, ...equipeAlerta.map((u) => u.email)].filter(Boolean);

  const html = gerarTemplateNotificacao({
    titulo: `🚨 ALERTA DE PARADA: ${tag}`,
    subtitulo: `A máquina ${nome} parou no chão de fábrica`,
    corHeader: '#dc2626',
    itens: [
      { label: 'Máquina', valor: `${nome} (${tag})` },
      { label: 'Localização', valor: localizacao },
      { label: 'Motivo', valor: motivo },
      { label: 'Classificação', valor: badgeClassificacao },
      { label: 'Registrado por', valor: solicitante },
      { label: 'Horário', valor: horario }
    ],
    rodape: '👉 Acesse o SIGE para assumir a manutenção ou atribuir um técnico.'
  });

  await enviarParaDestinatariosEmail(emails, {
    subject: `🚨 [SIGE] Parada de Máquina: ${nome} (${tag})`,
    html,
    text: `A máquina ${nome} (${tag}) parou! Motivo: ${motivo}. Registrado por: ${solicitante}.`
  });
}

/**
 * 2. Notifica quando a máquina precisar de suprimentos / insumos:
 *    - Envia para o TELEFONE_CHEFE
 *    - Envia para todos os Supervisores com telefone cadastrado
 */
export async function notificarFaltaMaterial({ db = dbPadrao, enviarMensagem, telefoneChefe, maquina, ocorrencia }) {
  const chave = `suprimento_${ocorrencia?._id || ocorrencia?.id || maquina?.id}`;
  if (jaFoiNotificadoRecentemente(chave)) return;

  const nome = maquina?.nome || ocorrencia?.equipamentoNome || 'Máquina';
  const tag = maquina?.tag || ocorrencia?.equipamentoTag || 'N/A';
  const localizacao = maquina?.localizacao || 'Parque Industrial';
  const tecResponsavel = ocorrencia?.tecnicoDesignado || ocorrencia?.tecnicoResponsavel || maquina?.tecnicoDesignado || 'Técnico';
  const motivoPausa = ocorrencia?.motivoPausaMaterial || ocorrencia?.motivoPausa || maquina?.motivoPausaMaterial || ocorrencia?.descricao || maquina?.motivoPausa || 'Aguardando peças/materiais';

  const mensagem = `📦 *SOLICITAÇÃO DE SUPRIMENTOS (SIGE)*\n\n` +
                   `A máquina *${nome}* (${tag}) necessita de suprimentos para prosseguir!\n` +
                   `📍 *Localização:* ${localizacao}\n` +
                   `🛠️ *Técnico:* ${tecResponsavel}\n` +
                   `📝 *Material em Falta:* ${motivoPausa}\n\n` +
                   `👉 *Ação necessária:* Acesse a aba *"Suprir Materiais"* no Painel do Supervisor no SIGE para realizar a entrega e liberar a manutenção.`;

  // Destinatários: Chefe + Supervisores
  const supervisores = await buscarUsuariosPorPerfis(db, ['supervisor']);
  const telefones = [telefoneChefe, ...supervisores.map((u) => u.telefone)].filter(Boolean);

  console.log(`[WhatsApp] Notificando necessidade de suprimentos para ${telefones.length} supervisor(es)...`);
  await enviarParaDestinatarios(enviarMensagem, telefones, mensagem);

  // Envio análogo por E-mail (Sistema Híbrido)
  const emailChefe = getEmailChefe() || 'nathansoaresalves@outlook.com';
  const emails = [emailChefe, ...supervisores.map((u) => u.email)].filter(Boolean);

  const html = gerarTemplateNotificacao({
    titulo: `📦 NECESSIDADE DE SUPRIMENTOS: ${tag}`,
    subtitulo: `A máquina ${nome} precisa de peças/materiais para prosseguir`,
    corHeader: '#d97706',
    itens: [
      { label: 'Máquina', valor: `${nome} (${tag})` },
      { label: 'Localização', valor: localizacao },
      { label: 'Técnico', valor: tecResponsavel },
      { label: 'Material Solicitado', valor: motivoPausa }
    ],
    rodape: '👉 Acesse a aba <b>Suprir Materiais</b> no Painel do Supervisor no SIGE para realizar a entrega.'
  });

  await enviarParaDestinatariosEmail(emails, {
    subject: `📦 [SIGE] Solicitação de Suprimentos: ${nome} (${tag})`,
    html,
    text: `A máquina ${nome} (${tag}) precisa de suprimentos: ${motivoPausa}. Técnico: ${tecResponsavel}.`
  });
}

/**
 * 3. Notifica o técnico que foi designado exclusivamente para um serviço:
 *    - Mensagem personalizada no WhatsApp do próprio técnico designado
 */
export async function notificarDesignacaoTecnico({ db = dbPadrao, enviarMensagem, maquina, ocorrencia, supervisorNome, tecnicoId, tecnicoNome }) {
  const tecId = tecnicoId || ocorrencia?.tecnicoDesignadoId || maquina?.tecnicoDesignadoId;
  const tecNome = tecnicoNome || ocorrencia?.tecnicoDesignado || maquina?.tecnicoDesignado;

  if (!tecId && !tecNome) return;

  const chave = `designacao_${ocorrencia?._id || ocorrencia?.id || maquina?.id}_${tecId || tecNome}`;
  if (jaFoiNotificadoRecentemente(chave)) return;

  const tecnico = await buscarUsuarioPorIdOuNome(db, { id: tecId, nome: tecNome });
  if (!tecnico) return;

  const supNome = supervisorNome || ocorrencia?.supervisorResponsavel || 'o Supervisor';
  const nomeMaquina = maquina?.nome || ocorrencia?.equipamentoNome || 'Máquina';
  const tagMaquina = maquina?.tag || ocorrencia?.equipamentoTag || 'N/A';
  const motivo = ocorrencia?.motivo || ocorrencia?.descricao || maquina?.motivoParada || 'Parada crítica';
  const ehCritica = ocorrencia?.grauCritico === true || maquina?.grauCritico === true;

  const mensagem = `🔧 *SIGE - DESIGNAÇÃO DE MANUTENÇÃO*\n\n` +
                   `Olá, *${tecnico.nome || tecNome}*! 👋\n` +
                   `O supervisor *${supNome}* te designou para iniciar a manutenção na máquina *${nomeMaquina}* (${tagMaquina}) que teve a ocorrência:\n` +
                   `📌 *${motivo}*\n` +
                   `⚠️ *Grau:* ${ehCritica ? 'Crítico (Exclusivo)' : 'Normal'}\n\n` +
                   `👉 Abra o aplicativo SIGE e acerte o atendimento no seu *Painel Técnico*.`;

  if (tecnico.telefone) {
    console.log(`[WhatsApp] Notificando técnico ${tecnico.nome} (${tecnico.telefone}) sobre designação de serviço...`);
    await enviarParaDestinatarios(enviarMensagem, [tecnico.telefone], mensagem);
  }

  // Envio análogo por E-mail (Sistema Híbrido)
  const emailDestinatarios = [];
  if (tecnico.email) emailDestinatarios.push(tecnico.email);
  const emailChefe = getEmailChefe() || 'nathansoaresalves@outlook.com';
  if (emailChefe) emailDestinatarios.push(emailChefe);

  const html = gerarTemplateNotificacao({
    titulo: `🔧 DESIGNAÇÃO DE MANUTENÇÃO: ${tagMaquina}`,
    subtitulo: `Você foi designado pelo supervisor ${supNome}`,
    corHeader: '#0284c7',
    itens: [
      { label: 'Técnico Designado', valor: tecnico.nome || tecNome },
      { label: 'Máquina', valor: `${nomeMaquina} (${tagMaquina})` },
      { label: 'Designado por', valor: supNome },
      { label: 'Motivo / Ocorrência', valor: motivo },
      { label: 'Grau de Prioridade', valor: ehCritica ? '🔴 Crítico' : '🟢 Normal' }
    ],
    rodape: '👉 Abra o aplicativo SIGE e inicie o atendimento através do seu <b>Painel Técnico</b>.'
  });

  await enviarParaDestinatariosEmail(emailDestinatarios, {
    subject: `🔧 [SIGE] Designação de Manutenção: ${nomeMaquina} (${tagMaquina})`,
    html,
    text: `Olá ${tecnico.nome}! Você foi designado para a manutenção da máquina ${nomeMaquina} (${tagMaquina}). Motivo: ${motivo}.`
  });
}

/**
 * 3.B. Notifica Gestores, Supervisores e o Chefe quando um técnico ASSUMIR uma manutenção
 */
export async function notificarManutencaoAssumida({ db = dbPadrao, enviarMensagem, telefoneChefe, maquina, ocorrencia }) {
  const chave = `assumida_${ocorrencia?._id || ocorrencia?.id || maquina?.id}`;
  if (jaFoiNotificadoRecentemente(chave)) return;

  const nome = maquina?.nome || ocorrencia?.equipamentoNome || 'Máquina';
  const tag = maquina?.tag || ocorrencia?.equipamentoTag || 'N/A';
  const localizacao = maquina?.localizacao || 'Chão de Fábrica';
  const motivo = ocorrencia?.motivo || maquina?.motivoParada || 'Manutenção corretiva';
  const tecnicoNome = ocorrencia?.tecnicoResponsavel ||
                      ocorrencia?.tecnicoDesignado ||
                      maquina?.tecnicoResponsavel ||
                      'Técnico';
  const horario = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });

  const mensagem = `🛠️ *MANUTENÇÃO ASSUMIDA (SIGE)*\n\n` +
                   `O técnico *${tecnicoNome}* acabou de assumir a manutenção da máquina *${nome}* (TAG: *${tag}*).\n\n` +
                   `📍 *Localização:* ${localizacao}\n` +
                   `📌 *Motivo:* ${motivo}\n` +
                   `🕒 *Início:* ${horario}\n\n` +
                   `⚙️ *Status:* Em andamento.`;

  const lideranca = await buscarUsuariosPorPerfis(db, ['supervisor', 'gestor']);
  const telefones = [
    telefoneChefe,
    ...lideranca.map((u) => u.telefone),
  ].filter(Boolean);

  console.log(`[WhatsApp] Notificando supervisores e gestores que ${tecnicoNome} assumiu ${nome} (${tag})...`);
  await enviarParaDestinatarios(enviarMensagem, telefones, mensagem);

  const emailChefe = getEmailChefe() || 'nathansoaresalves@outlook.com';
  const emails = [
    emailChefe,
    ...lideranca.map((u) => u.email),
  ].filter(Boolean);

  const html = gerarTemplateNotificacao({
    titulo: `🛠️ MANUTENÇÃO ASSUMIDA: ${tag}`,
    subtitulo: `O técnico ${tecnicoNome} iniciou o atendimento`,
    corHeader: '#0284c7',
    itens: [
      { label: 'Técnico Responsável', valor: tecnicoNome },
      { label: 'Máquina', valor: `${nome} (${tag})` },
      { label: 'Localização', valor: localizacao },
      { label: 'Motivo', valor: motivo },
      { label: 'Início', valor: horario },
    ],
    rodape: 'A manutenção está em andamento e pode ser acompanhada pelo aplicativo SIGE.'
  });

  await enviarParaDestinatariosEmail(emails, {
    subject: `🛠️ [SIGE] ${tecnicoNome} assumiu a manutenção: ${nome} (${tag})`,
    html,
    text: `O técnico ${tecnicoNome} assumiu a manutenção da máquina ${nome} (${tag}) em ${localizacao}. Motivo: ${motivo}.`
  });
}

/**
 * 4. Notifica quando o reparo/manutenção for finalizado:
 *    - Notifica a Equipe Técnica (todos os técnicos cadastrados)
 *    - Notifica o Supervisor, Gestores e o Telefone do Chefe
 *    - Destaca: Técnico responsável e Laudo Técnico detalhado
 */
export async function notificarReparoFinalizado({ db = dbPadrao, enviarMensagem, telefoneChefe, maquina, ocorrencia }) {
  const chave = `finalizado_${ocorrencia?._id || ocorrencia?.id || maquina?.id}`;
  if (jaFoiNotificadoRecentemente(chave)) return;

  if (!ocorrencia && maquina?.id && db) {
    try {
      const snap = await db.collection('ocorrencias')
        .where('equipamentoId', '==', maquina.id)
        .limit(10)
        .get();
      if (!snap.empty) {
        const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        docs.sort((a, b) => new Date(b.dataFim || b.dataAbertura || 0) - new Date(a.dataFim || a.dataAbertura || 0));
        ocorrencia = docs.find((d) => {
          const s = String(d.status ?? '').toLowerCase();
          return s === 'finalizada' || s === '4' || s === '3';
        }) || docs[0];
      }
    } catch (e) {
      console.error('[mensagens.js] Falha ao recuperar ocorrência finalizada:', e?.message || e);
    }
  }

  const nome = maquina?.nome || ocorrencia?.equipamentoNome || 'Máquina';
  const tag = maquina?.tag || ocorrencia?.equipamentoTag || 'N/A';
  const localizacao = maquina?.localizacao || 'Chão de Fábrica';

  let tecFinalizou = ocorrencia?.tecnicoFinalizou ||
                     ocorrencia?.tecnicoResponsavel ||
                     maquina?.tecnicoFinalizou ||
                     maquina?.tecnicoResponsavel ||
                     ocorrencia?.tecnicoDesignado ||
                     maquina?.tecnicoDesignado;

  if (!tecFinalizou && Array.isArray(ocorrencia?.historico)) {
    const itemFin = [...ocorrencia.historico].reverse().find(
      (h) => h.tipo === 'finalizacao' || h.tipo === 'inicio'
    );
    if (itemFin?.por) tecFinalizou = itemFin.por;
  }
  if (!tecFinalizou) tecFinalizou = 'Técnico de Manutenção';

  let parecerTecnico = ocorrencia?.laudoTecnico ||
                       ocorrencia?.parecerTecnico ||
                       ocorrencia?.observacaoFinal ||
                       maquina?.laudoTecnico ||
                       maquina?.parecerTecnico ||
                       ocorrencia?.solucao;

  if (!parecerTecnico && Array.isArray(ocorrencia?.historico)) {
    const itemFin = [...ocorrencia.historico].reverse().find((h) => h.tipo === 'finalizacao');
    if (itemFin?.descricao) {
      parecerTecnico = itemFin.descricao.replace(/^Laudo Técnico de Liberação:\s*/i, '');
    }
  }
  if (!parecerTecnico || parecerTecnico.trim() === '') {
    parecerTecnico = 'Manutenção corretiva e preventiva concluída com sucesso. Equipamento testado e liberado para produção.';
  }

  let pecasTexto = '';
  if (Array.isArray(ocorrencia?.pecasTrocadas) && ocorrencia.pecasTrocadas.length > 0) {
    pecasTexto = ocorrencia.pecasTrocadas.join(', ');
  }

  const horario = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  const mensagem = `✅ *SIGE - MANUTENÇÃO FINALIZADA E LIBERADA* 🏭\n\n` +
                   `A máquina *${nome}* (TAG: *${tag}*) teve seu conserto finalizado e já está liberada para operar normalmente!\n\n` +
                   `👷‍♂️ *Técnico Responsável (Assumiu e Finalizou):*\n` +
                   `👉 *${tecFinalizou}*\n\n` +
                   `📋 *PARECER TÉCNICO DE LIBERAÇÃO:*\n` +
                   `"${parecerTecnico.trim()}"\n\n` +
                   (pecasTexto ? `🔩 *Peças Substituídas:* ${pecasTexto}\n\n` : '') +
                   `📍 *Local:* ${localizacao}\n` +
                   `🕒 *Horário:* ${horario}\n` +
                   `🚀 *Status:* Operando 100% no chão de fábrica.`;

  const tecnicos = await buscarUsuariosPorPerfis(db, ['tecnico']);
  const lideranca = await buscarUsuariosPorPerfis(db, ['supervisor', 'gestor']);
  const telefones = [
    telefoneChefe,
    ...tecnicos.map((u) => u.telefone),
    ...lideranca.map((u) => u.telefone)
  ].filter(Boolean);

  console.log(`[WhatsApp] Notificando finalização da manutenção ${tag} para ${telefones.length} destinatário(s)...`);
  await enviarParaDestinatarios(enviarMensagem, telefones, mensagem);

  // Envio análogo por E-mail (Sistema Híbrido)
  const emailChefe = getEmailChefe() || 'nathansoaresalves@outlook.com';
  const emails = [
    emailChefe,
    ...tecnicos.map((u) => u.email),
    ...lideranca.map((u) => u.email)
  ].filter(Boolean);

  const html = gerarTemplateNotificacao({
    titulo: `✅ MANUTENÇÃO FINALIZADA E LIBERADA: ${tag}`,
    subtitulo: `A máquina ${nome} foi reparada e está operando normalmente`,
    corHeader: '#16a34a',
    itens: [
      { label: 'Máquina', valor: `${nome} (${tag})` },
      { label: 'Técnico Responsável', valor: tecFinalizou },
      { label: 'Parecer Técnico', valor: parecerTecnico },
      ...(pecasTexto ? [{ label: 'Peças Trocadas', valor: pecasTexto }] : []),
      { label: 'Localização', valor: localizacao },
      { label: 'Horário', valor: horario },
      { label: 'Status Atual', valor: '🟢 Operando 100%' }
    ],
    rodape: '👉 O equipamento já se encontra apto para produção no chão de fábrica.'
  });

  await enviarParaDestinatariosEmail(emails, {
    subject: `✅ [SIGE] Manutenção Concluída: ${nome} (${tag})`,
    html,
    text: `A máquina ${nome} (${tag}) foi liberada pelo técnico ${tecFinalizou}. Parecer: ${parecerTecnico}.`
  });
}

/**
 * 5. Notifica o Supervisor e o Técnico Responsável quando o operador clica em "Solicitar Atendimento":
 */
export async function notificarSolicitacaoUrgente({ db = dbPadrao, enviarMensagem, telefoneChefe, maquina, ocorrencia, solicitante }) {
  const chaveThrottle = `urgencia_${ocorrencia?._id || ocorrencia?.id || maquina?.id}`;
  if (jaFoiNotificadoRecentemente(chaveThrottle)) return;

  const nome = maquina?.nome || ocorrencia?.equipamentoNome || 'Máquina';
  const tag = maquina?.tag || ocorrencia?.equipamentoTag || 'N/A';
  const localizacao = maquina?.localizacao || 'Chão de Fábrica';
  const motivo = ocorrencia?.motivo || ocorrencia?.descricao || maquina?.motivoParada || 'Parada operacional';
  const opNome = solicitante || ocorrencia?.solicitanteUrgencia || 'Operador de Produção';
  const tecResponsavel = ocorrencia?.tecnicoDesignado || ocorrencia?.tecnicoResponsavel || maquina?.tecnicoDesignado;
  const tecId = ocorrencia?.tecnicoDesignadoId || maquina?.tecnicoDesignadoId;
  const horario = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  const mensagem = `🚨 *SIGE - SOLICITAÇÃO URGENTE DE ATENDIMENTO* 🚨\n\n` +
                   `Atenção! O operador *${opNome}* solicitou atendimento prioritário para a máquina *${nome}* (TAG: *${tag}*)!\n\n` +
                   `📍 *Localização:* ${localizacao}\n` +
                   `⚠️ *Motivo do Entrave:* ${motivo}\n` +
                   `🛠️ *Técnico Responsável:* ${tecResponsavel ? tecResponsavel : 'Pendente de atendimento'}\n` +
                   `⏰ *Horário:* ${horario}\n\n` +
                   `👉 *Ação imediata:* O supervisor e o técnico responsável devem atuar imediatamente para que o entrave seja resolvido o mais rápido possível!`;

  const telefones = new Set();
  if (telefoneChefe) telefones.add(telefoneChefe);

  const supervisores = await buscarUsuariosPorPerfis(db, ['supervisor']);
  supervisores.forEach((s) => s.telefone && telefones.add(s.telefone));

  if (tecId || tecResponsavel) {
    const tecUser = await buscarUsuarioPorIdOuNome(db, { id: tecId, nome: tecResponsavel });
    if (tecUser && tecUser.telefone) {
      telefones.add(tecUser.telefone);
    }
  } else {
    const tecnicos = await buscarUsuariosPorPerfis(db, ['tecnico']);
    tecnicos.forEach((t) => t.telefone && telefones.add(t.telefone));
  }

  console.log(`[WhatsApp] Disparando alerta de urgência da máquina ${tag} para ${telefones.size} destinatário(s)...`);
  await enviarParaDestinatarios(enviarMensagem, Array.from(telefones), mensagem);

  // Envio análogo por E-mail (Sistema Híbrido)
  const emails = new Set();
  const emailChefe = getEmailChefe() || 'nathansoaresalves@outlook.com';
  if (emailChefe) emails.add(emailChefe);

  supervisores.forEach((s) => s.email && emails.add(s.email));

  if (tecId || tecResponsavel) {
    const tecUser = await buscarUsuarioPorIdOuNome(db, { id: tecId, nome: tecResponsavel });
    if (tecUser && tecUser.email) emails.add(tecUser.email);
  } else {
    const tecnicos = await buscarUsuariosPorPerfis(db, ['tecnico']);
    tecnicos.forEach((t) => t.email && emails.add(t.email));
  }

  const html = gerarTemplateNotificacao({
    titulo: `🚨 SOLICITAÇÃO URGENTE DE ATENDIMENTO: ${tag}`,
    subtitulo: `Chamado prioritário aberto pelo operador ${opNome}`,
    corHeader: '#dc2626',
    itens: [
      { label: 'Máquina', valor: `${nome} (${tag})` },
      { label: 'Localização', valor: localizacao },
      { label: 'Motivo do Entrave', valor: motivo },
      { label: 'Técnico Responsável', valor: tecResponsavel || 'Pendente de atendimento' },
      { label: 'Solicitante', valor: opNome },
      { label: 'Horário', valor: horario }
    ],
    rodape: '👉 Ação imediata necessária: verifique a ocorrência no aplicativo SIGE.'
  });

  await enviarParaDestinatariosEmail(Array.from(emails), {
    subject: `🚨 [SIGE URGENTE] Atendimento Prioritário: ${nome} (${tag})`,
    html,
    text: `Atendimento urgente solicitado por ${opNome} para a máquina ${nome} (${tag})! Motivo: ${motivo}.`
  });
}

/**
 * 6. Varre e notifica máquinas paradas há mais de 3 dias (72 horas)
 */
export async function verificarMaquinasParadas3Dias({ db = dbPadrao, enviarMensagem, telefoneChefe } = {}) {
  if (!db || typeof enviarMensagem !== 'function') return;

  try {
    const agora = Date.now();
    const snap = await db.collection('ocorrencias').get();

    for (const doc of snap.docs) {
      const o = doc.data();
      const status = (o.status ?? '').toString().toLowerCase();

      if (status === '4' || status === 'finalizada') continue;
      if (o.alerta3DiasEnviado === true) continue;

      let dataAberturaMs = null;
      if (o.dataAbertura) {
        if (typeof o.dataAbertura.toDate === 'function') {
          dataAberturaMs = o.dataAbertura.toDate().getTime();
        } else if (typeof o.dataAbertura === 'string') {
          dataAberturaMs = new Date(o.dataAbertura).getTime();
        }
      }

      if (!dataAberturaMs) continue;

      const diffHoras = (agora - dataAberturaMs) / (1000 * 60 * 60);
      const diffDias = Math.floor(diffHoras / 24);

      if (diffHoras >= 72) {
        const maquina = await buscarMaquina(db, { id: o.equipamentoId, tag: o.equipamentoTag });
        const nome = maquina?.nome || o.equipamentoNome || 'Máquina';
        const tag = maquina?.tag || o.equipamentoTag || 'N/A';
        const localizacao = maquina?.localizacao || 'Chão de Fábrica';
        const motivo = o.motivo || o.descricao || 'Parada não resolvida';
        const tec = o.tecnicoDesignado || o.tecnicoResponsavel || 'Nenhum técnico designado';
        const tecId = o.tecnicoDesignadoId;
        const dataFormatada = new Date(dataAberturaMs).toLocaleDateString('pt-BR');

        const mensagem = `⏰ *SIGE - ALERTA: MÁQUINA PARADA HÁ ${diffDias} DIAS* ⚠️\n\n` +
                         `Atenção! A máquina *${nome}* (TAG: *${tag}*) está parada há mais de *3 DIAS* (desde ${dataFormatada})!\n\n` +
                         `📌 *Motivo inicial:* ${motivo}\n` +
                         `📍 *Localização:* ${localizacao}\n` +
                         `🛠️ *Técnico Responsável:* ${tec}\n\n` +
                         `👉 *Cobrança de Resolução:* É necessária a ação prioritária do Supervisor e do Técnico Responsável para sanar o entrave técnico/material e restabelecer a operação da máquina o mais rápido possível!`;

        const telefones = new Set();
        if (telefoneChefe) telefones.add(telefoneChefe);

        const supervisores = await buscarUsuariosPorPerfis(db, ['supervisor']);
        supervisores.forEach((s) => s.telefone && telefones.add(s.telefone));

        if (tecId || tec) {
          const tecUser = await buscarUsuarioPorIdOuNome(db, { id: tecId, nome: tec });
          if (tecUser && tecUser.telefone) telefones.add(tecUser.telefone);
        }

        console.log(`[WhatsApp] ⏰ Disparando alerta de 3 dias parado para máquina ${tag}...`);
        await enviarParaDestinatarios(enviarMensagem, Array.from(telefones), mensagem);

        // Envio análogo por E-mail (Sistema Híbrido)
        const emails = new Set();
        const emailChefe = getEmailChefe() || 'nathansoaresalves@outlook.com';
        if (emailChefe) emails.add(emailChefe);

        supervisores.forEach((s) => s.email && emails.add(s.email));
        const gestores = await buscarUsuariosPorPerfis(db, ['gestor']);
        gestores.forEach((g) => g.email && emails.add(g.email));

        if (tecId || tec) {
          const tecUser = await buscarUsuarioPorIdOuNome(db, { id: tecId, nome: tec });
          if (tecUser && tecUser.email) emails.add(tecUser.email);
        }

        const html = gerarTemplateNotificacao({
          titulo: `⏰ ALERTA CRÍTICO: MÁQUINA PARADA HÁ ${diffDias} DIAS`,
          subtitulo: `A máquina ${nome} (${tag}) requer atenção imediata da gestão`,
          corHeader: '#b91c1c',
          itens: [
            { label: 'Máquina', valor: `${nome} (${tag})` },
            { label: 'Dias Parada', valor: `⚠️ ${diffDias} dias consecutivos` },
            { label: 'Data de Abertura', valor: dataFormatada },
            { label: 'Localização', valor: localizacao },
            { label: 'Motivo Inicial', valor: motivo },
            { label: 'Técnico Responsável', valor: tec }
          ],
          rodape: '👉 Cobrança de Resolução: intervenção necessária para restabelecer a operação fabril.'
        });

        await enviarParaDestinatariosEmail(Array.from(emails), {
          subject: `⏰ [SIGE ALERTA CRÍTICO] Máquina Parada há ${diffDias} dias: ${nome} (${tag})`,
          html,
          text: `Atenção! A máquina ${nome} (${tag}) está parada há ${diffDias} dias. Motivo: ${motivo}.`
        });

        await doc.ref.update({
          alerta3DiasEnviado: true,
          dataAlerta3Dias: FieldValue.serverTimestamp()
        });
      }
    }
  } catch (err) {
    console.error('[mensagens.js] Erro ao verificar máquinas paradas há 3 dias:', err?.message || err);
  }
}

/**
 * Observador principal em tempo real de Ocorrências e Máquinas no Firestore
 */
export function observarOcorrencias({
  db = dbPadrao,
  enviarMensagem,
  telefoneChefe,
  nomeColecaoOcorrencias = 'ocorrencias',
  nomeColecaoMaquinas = 'maquinas',
} = {}) {
  if (!db) {
    throw new Error('[mensagens.js] Instância do Firestore não fornecida para observarOcorrencias.');
  }

  const opcoes = {
    db,
    enviarMensagem,
    get telefoneChefe() {
      return telefoneChefe || getTelefoneChefe();
    },
  };
  const ocorrenciasAnteriores = new Map();
  const maquinasAnteriores = new Map();

  let inicializadoOcorrencias = false;
  let inicializadoMaquinas = false;

  console.log('[mensagens.js] Monitor de ocorrências e máquinas iniciado com sucesso.');

  // 1. Escuta alterações na coleção 'ocorrencias'
  db.collection(nomeColecaoOcorrencias).onSnapshot(
    (snapshot) => {
      const docChanges = snapshot.docChanges();

      if (!inicializadoOcorrencias) {
        docChanges.forEach((change) => {
          ocorrenciasAnteriores.set(change.doc.id, change.doc.data());
        });
        inicializadoOcorrencias = true;
        return;
      }

      docChanges.forEach(async (change) => {
        const id = change.doc.id;
        const dados = change.doc.data();
        const ocorrencia = { _id: id, id, ...dados };
        let maquina = await buscarMaquina(db, { id: dados.equipamentoId, tag: dados.equipamentoTag });
        if (dados.prioridade && maquina) {
          maquina.prioridade = dados.prioridade;
        }
        if (dados.grauCritico !== undefined && maquina) {
          maquina.grauCritico = dados.grauCritico;
        }

        if (change.type === 'added') {
          ocorrenciasAnteriores.set(id, dados);
          const status = String(dados.status || '').toLowerCase();
          if (status !== 'finalizada' && status !== '3') {
            await notificarParadaMaquina({ ...opcoes, maquina, ocorrencia });
          }
        } else if (change.type === 'modified') {
          const anterior = ocorrenciasAnteriores.get(id) || {};
          ocorrenciasAnteriores.set(id, dados);

          const statusAtual = String(dados.status || '').toLowerCase();
          const statusAnt = String(anterior.status || '').toLowerCase();

          // Mudança para aguardandoMaterial
          if ((statusAtual === 'aguardandomaterial' || statusAtual === '2') && statusAnt !== statusAtual) {
            await notificarFaltaMaterial({ ...opcoes, maquina, ocorrencia });
          }

          // Técnico assumiu a manutenção (aberta / aguardandoAprovacao -> emAndamento)
          const virouEmAndamento = (statusAtual === 'emandamento' || statusAtual === '1') && statusAnt !== statusAtual;
          const veioDePendente = statusAnt === 'aberta' || statusAnt === '0' || statusAnt === 'aguardandoaprovacao' || statusAnt === '3';
          if (virouEmAndamento && veioDePendente) {
            await notificarManutencaoAssumida({ ...opcoes, maquina, ocorrencia });
          }

          // Designação de técnico
          const tecAtual = dados.tecnicoDesignado || dados.tecnicoDesignadoId;
          const tecAnt = anterior.tecnicoDesignado || anterior.tecnicoDesignadoId;
          if (tecAtual && tecAtual !== tecAnt) {
            let supervisorNome = 'Supervisor';
            if (Array.isArray(dados.historico) && dados.historico.length > 0) {
              const ultimoHistorico = dados.historico[dados.historico.length - 1];
              if (ultimoHistorico?.por) {
                supervisorNome = ultimoHistorico.por;
              }
            }
            await notificarDesignacaoTecnico({
              ...opcoes,
              maquina,
              ocorrencia,
              supervisorNome,
              tecnicoId: dados.tecnicoDesignadoId,
              tecnicoNome: dados.tecnicoDesignado
            });
          }

          // Finalização da ocorrência
          if ((statusAtual === 'finalizada' || statusAtual === '4' || statusAtual === '3') && statusAnt !== statusAtual) {
            await notificarReparoFinalizado({ ...opcoes, maquina, ocorrencia });
          }

          // Solicitação urgente
          if (dados.solicitarAtendimentoUrgente === true && anterior.solicitarAtendimentoUrgente !== true) {
            await notificarSolicitacaoUrgente({
              ...opcoes,
              maquina,
              ocorrencia,
              solicitante: dados.solicitanteUrgencia
            });
          }
        } else if (change.type === 'removed') {
          ocorrenciasAnteriores.delete(id);
        }
      });
    },
    (err) => console.error('[mensagens.js] Erro no listener de ocorrências:', err)
  );

  // 2. Escuta alterações na coleção 'maquinas'
  db.collection(nomeColecaoMaquinas).onSnapshot(
    (snapshot) => {
      const docChanges = snapshot.docChanges();

      if (!inicializadoMaquinas) {
        docChanges.forEach((change) => {
          maquinasAnteriores.set(change.doc.id, change.doc.data());
        });
        inicializadoMaquinas = true;
        return;
      }

      docChanges.forEach(async (change) => {
        const id = change.doc.id;
        const dados = change.doc.data();
        const maquina = { id, ...dados };

        if (change.type === 'modified') {
          const anterior = maquinasAnteriores.get(id) || {};
          maquinasAnteriores.set(id, dados);

          const statusAtual = String(dados.status || '').toLowerCase();
          const statusAnt = String(anterior.status || '').toLowerCase();

          if ((statusAtual === 'parada' || statusAtual === 'aguardandoaprovacao') &&
              (statusAnt !== 'parada' && statusAnt !== 'aguardandoaprovacao')) {
            // Busca a ocorrência ativa para obter a prioridade real sem exigir índice composto
            let ocorrenciaMaquina = null;
            try {
              const ocSnap = await db.collection(nomeColecaoOcorrencias)
                .where('equipamentoId', '==', id)
                .get();
              if (!ocSnap.empty) {
                const ocorrenciasDocs = ocSnap.docs.map(d => ({ _id: d.id, id: d.id, ...d.data() }));
                // Encontra a ocorrência ativa não finalizada
                ocorrenciaMaquina = ocorrenciasDocs.find(o => {
                  const st = String(o.status ?? '').toLowerCase();
                  return st !== 'finalizada' && st !== '3';
                }) || ocorrenciasDocs[ocorrenciasDocs.length - 1];

                if (ocorrenciaMaquina?.prioridade) maquina.prioridade = ocorrenciaMaquina.prioridade;
                if (ocorrenciaMaquina?.grauCritico !== undefined) maquina.grauCritico = ocorrenciaMaquina.grauCritico;
              }
            } catch (err) {
              console.warn('[mensagens.js] Aviso ao buscar ocorrencia vinculada:', err.message);
            }
            await notificarParadaMaquina({ ...opcoes, maquina, ocorrencia: ocorrenciaMaquina });
          }

          if (statusAtual === 'aguardandomaterial' && statusAnt !== 'aguardandomaterial') {
            // Busca a ocorrência ativa para obter motivoPausaMaterial digitado pelo técnico
            let ocorrenciaMaterial = null;
            try {
              const ocSnapM = await db.collection(nomeColecaoOcorrencias)
                .where('equipamentoId', '==', id)
                .get();
              if (!ocSnapM.empty) {
                const ocDocs = ocSnapM.docs.map(d => ({ _id: d.id, id: d.id, ...d.data() }));
                ocorrenciaMaterial = ocDocs.find(o => {
                  const st = String(o.status ?? '').toLowerCase();
                  return st !== 'finalizada' && st !== '3';
                }) || ocDocs[ocDocs.length - 1];
                // Injeta motivoPausaMaterial na máquina para fallback
                if (ocorrenciaMaterial?.motivoPausaMaterial) maquina.motivoPausaMaterial = ocorrenciaMaterial.motivoPausaMaterial;
                if (ocorrenciaMaterial?.tecnicoDesignado) maquina.tecnicoDesignado = ocorrenciaMaterial.tecnicoDesignado;
              }
            } catch (err) {
              console.warn('[mensagens.js] Aviso ao buscar ocorrencia de material:', err.message);
            }
            await notificarFaltaMaterial({ ...opcoes, maquina, ocorrencia: ocorrenciaMaterial });
          }

          const tecAtual = dados.tecnicoDesignado || dados.tecnicoDesignadoId;
          const tecAnt = anterior.tecnicoDesignado || anterior.tecnicoDesignadoId;
          if (tecAtual && tecAtual !== tecAnt && dados.aprovadaManutencao) {
            await notificarDesignacaoTecnico({
              ...opcoes,
              maquina,
              ocorrencia: null,
              supervisorNome: 'Supervisor',
              tecnicoId: dados.tecnicoDesignadoId,
              tecnicoNome: dados.tecnicoDesignado
            });
          }

          if (statusAtual === 'operando' && (statusAnt === 'manutencao' || statusAnt === 'aguardandomaterial')) {
            await notificarReparoFinalizado({ ...opcoes, maquina, ocorrencia: null });
          }

          if (dados.solicitarAtendimentoUrgente === true && anterior.solicitarAtendimentoUrgente !== true) {
            await notificarSolicitacaoUrgente({
              ...opcoes,
              maquina,
              ocorrencia: null,
              solicitante: dados.solicitanteUrgencia
            });
          }
        }
      });
    },
    (err) => console.error('[mensagens.js] Erro no listener de máquinas:', err)
  );

  setTimeout(() => verificarMaquinasParadas3Dias(opcoes), 5000);
  setInterval(() => verificarMaquinasParadas3Dias(opcoes), 30 * 60 * 1000);
}

export default {
  buscarMaquina,
  buscarUsuariosPorPerfis,
  buscarUsuarioPorIdOuNome,
  enviarParaDestinatarios,
  notificarParadaMaquina,
  notificarFaltaMaterial,
  notificarDesignacaoTecnico,
  notificarReparoFinalizado,
  notificarSolicitacaoUrgente,
  verificarMaquinasParadas3Dias,
  observarOcorrencias,
};
