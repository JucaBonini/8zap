const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const { logProjeto } = require('./logger');

// Diretório base onde as credenciais das sessões são salvas
const diretorioSessoes = path.join(__dirname, '..', 'sessions');

// Garante que o diretório de sessões exista
if (!fs.existsSync(diretorioSessoes)) {
  fs.mkdirSync(diretorioSessoes, { recursive: true });
}

// Logger silencioso do Pino para evitar ruídos do Baileys no console
const loggerSilencioso = pino({ level: 'silent' });

/**
 * Estrutura do mapa de sessões em memória
 * {
 *   [projectId]: {
 *     sock: WASocket | null,
 *     status: 'conectando' | 'aguardando_qr' | 'connected' | 'desconectado' | 'reconectando',
 *     qrCodeBase64: string | null,
 *     rawQr: string | null,
 *     usuarioConectado: string | null,
 *     ultimaAtualizacao: string,
 *     tentativasReconexao: number,
 *     filaEnvio: Array<Function>,
 *     processandoFila: boolean,
 *     timerReconexao: NodeJS.Timeout | null,
 *     mensagensCache: Map<string, any>
 *   }
 * }
 */
const sessoes = new Map();

/**
 * Retorna o atraso de rate limiting configurado em milissegundos
 */
function obterDelayEnvio() {
  const delay = parseInt(process.env.DELAY_ENTRE_ENVIOS_MS, 10);
  return !isNaN(delay) && delay >= 1000 ? delay : 1500;
}

/**
 * Limpa e formata o destinatário para o formato de JID do WhatsApp
 * @param {string} to - Número de telefone ou ID de canal/grupo
 * @returns {string} - JID formatado
 */
function formatarJid(to) {
  if (!to || typeof to !== 'string') {
    throw new Error('Destinatário ("to") inválido ou não informado');
  }

  const destinatarioLimpo = to.trim();

  // Se já tiver sufixo oficial do WhatsApp (@s.whatsapp.net, @g.us, @newsletter, @broadcast)
  if (destinatarioLimpo.includes('@')) {
    return destinatarioLimpo;
  }

  // Remove caracteres especiais mantendo apenas números
  const apenasNumeros = destinatarioLimpo.replace(/\D/g, '');
  if (!apenasNumeros) {
    throw new Error('Número de telefone inválido após remoção de caracteres');
  }

  return `${apenasNumeros}@s.whatsapp.net`;
}

/**
 * Processa a fila de envios de uma sessão de forma serializada (Rate Limiting)
 * @param {string} projectId
 */
async function processarFilaSessao(projectId) {
  const sessao = sessoes.get(projectId);
  if (!sessao || sessao.processandoFila) {
    return;
  }

  sessao.processandoFila = true;

  while (sessao.filaEnvio.length > 0) {
    const tarefa = sessao.filaEnvio.shift();
    try {
      await tarefa();
    } catch (err) {
      logProjeto(projectId, 'ERRO_FILA_ENVIO', `Erro ao processar item da fila: ${err.message}`, 'error');
    }

    // Aplica o intervalo mínimo entre envios com Jitter Anti-Ban para evitar padrão mecânico
    const delayBase = obterDelayEnvio();
    let delay = delayBase;
    try {
      const antiBanManager = require('./antiBanManager');
      delay = antiBanManager.aplicarJitterIntervalo(delayBase, projectId);
    } catch (_) {
      delay = delayBase;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  sessao.processandoFila = false;
}

/**
 * Enfileira uma ação de envio de mensagem garantindo execução sequencial
 * @param {string} projectId
 * @param {Function} acaoEnvio
 * @returns {Promise<any>}
 */
function enfileirarEnvio(projectId, acaoEnvio) {
  return new Promise((resolve, reject) => {
    let sessao = sessoes.get(projectId);
    if (!sessao) {
      return reject(new Error(`Sessão do projeto "${projectId}" não foi encontrada`));
    }

    sessao.filaEnvio.push(async () => {
      try {
        const resultado = await acaoEnvio();
        resolve(resultado);
      } catch (err) {
        reject(err);
      }
    });

    processarFilaSessao(projectId);
  });
}

/**
 * Obtém a versão mais recente do WhatsApp Web com fallback em cascata
 * evitando o erro 405 (Connection Failure) causado por versões antigas embutidas.
 * @param {string} projectId
 * @returns {Promise<{ version: number[], fonte: string }>}
 */
async function obterVersaoWhatsApp(projectId) {
  // 1. Tenta buscar direto do WhatsApp Web (sw.js)
  if (typeof fetchLatestWaWebVersion === 'function') {
    try {
      const wa = await fetchLatestWaWebVersion({ timeout: 6000 });
      if (wa && wa.isLatest && Array.isArray(wa.version) && wa.version.length === 3) {
        return { version: wa.version, fonte: 'wa-web' };
      }
    } catch (_) {}
  }

  // 2. Fallback: repositório oficial do Baileys
  try {
    const b = await fetchLatestBaileysVersion({ timeout: 6000 });
    if (b && b.isLatest && Array.isArray(b.version) && b.version.length === 3) {
      return { version: b.version, fonte: 'baileys-github' };
    }
  } catch (_) {}

  // 3. Fallback seguro recente (evita versão defasada do pacote que gera 405)
  const versaoSeguraFallback = [2, 3000, 1057630035];
  logProjeto(
    projectId,
    'VERSAO_FALLBACK',
    `Não foi possível consultar versão online. Usando versão segura ${versaoSeguraFallback.join('.')}.`,
    'warn'
  );
  return { version: versaoSeguraFallback, fonte: 'fallback' };
}

/**
 * Remove apenas os arquivos de credenciais dentro da pasta da sessão mantendo o projeto visível
 * @param {string} pastaAuth
 */
function limparArquivosCredenciais(pastaAuth) {
  if (fs.existsSync(pastaAuth)) {
    fs.rmSync(pastaAuth, { recursive: true, force: true });
  }
  fs.mkdirSync(pastaAuth, { recursive: true });
}

/**
 * Inicia ou retoma uma sessão do WhatsApp com Baileys
 * @param {string} projectId - Identificador único do projeto
 * @param {boolean} forcarReinicio - Se true, encerra socket anterior antes de criar novo
 * @param {boolean} limparCredenciais - Se true, apaga as credenciais antes de conectar para forçar novo QR
 * @param {boolean} isAutoReconexao - Uso interno do timer de reconexão
 * @returns {Promise<object>} - Estado atual da sessão
 */
async function iniciarSessao(projectId, forcarReinicio = false, limparCredenciais = false, isAutoReconexao = false) {
  if (!projectId || typeof projectId !== 'string') {
    throw new Error('O projectId é obrigatório e deve ser uma string');
  }

  // Sanitiza o projectId para evitar nomes de pasta inválidos
  const idSanitizado = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');

  let sessao = sessoes.get(idSanitizado);

  // Nunca derruba uma sessão já conectada a menos que limparCredenciais seja explicitamente solicitado
  if (sessao && sessao.status === 'connected' && sessao.sock && !limparCredenciais) {
    logProjeto(idSanitizado, 'INFO', `Sessão já conectada. Mantendo conexão ativa.`, 'info');
    return obterStatusSessao(idSanitizado);
  }

  // Prevenção de Socket Duplicado quando não for reinício forçado
  if (sessao && sessao.sock && !forcarReinicio && !limparCredenciais) {
    if (sessao.status === 'conectando' || sessao.status === 'aguardando_qr') {
      logProjeto(idSanitizado, 'INFO', `Sessão já em andamento com status "${sessao.status}". Evitando socket duplicado.`, 'info');
      return obterStatusSessao(idSanitizado);
    }
  }

  // Se houver um socket anterior pendente ou timer de reconexão ativo, limpa antes de criar novo
  if (sessao) {
    if (sessao.timerReconexao) {
      clearTimeout(sessao.timerReconexao);
      sessao.timerReconexao = null;
    }
    if (sessao.sock) {
      try {
        sessao.sock.ev.removeAllListeners();
        sessao.sock.end(undefined);
      } catch (_) {}
      sessao.sock = null;
    }
    sessao.status = 'conectando';
    sessao.qrCodeBase64 = null;
    sessao.rawQr = null;
    sessao.ultimoErro = null;
    sessao.codigoDesconexao = null;
    sessao.ultimaAtualizacao = new Date().toISOString();
    if (!isAutoReconexao) {
      sessao.tentativasReconexao = 0;
    }
    if (!sessao.mensagensCache) {
      sessao.mensagensCache = new Map();
    }
  } else {
    sessao = {
      sock: null,
      status: 'conectando',
      qrCodeBase64: null,
      rawQr: null,
      usuarioConectado: null,
      ultimoErro: null,
      codigoDesconexao: null,
      ultimaAtualizacao: new Date().toISOString(),
      tentativasReconexao: 0,
      filaEnvio: [],
      processandoFila: false,
      timerReconexao: null,
      mensagensCache: new Map()
    };
    sessoes.set(idSanitizado, sessao);
  }

  logProjeto(idSanitizado, 'CONEXAO', 'Iniciando autenticação e socket do Baileys...', 'info');

  const pastaAuth = path.join(diretorioSessoes, idSanitizado);
  if (limparCredenciais) {
    try {
      limparArquivosCredenciais(pastaAuth);
      sessao.usuarioConectado = null;
      logProjeto(idSanitizado, 'LIMPEZA_CREDS', 'Credenciais antigas limpas. Preparando novo QR Code...', 'info');
    } catch (limpErr) {
      logProjeto(idSanitizado, 'ERRO_LIMPEZA', `Falha ao limpar credenciais: ${limpErr.message}`, 'error');
    }
  } else if (!fs.existsSync(pastaAuth)) {
    fs.mkdirSync(pastaAuth, { recursive: true });
  }

  try {
    const { state, saveCreds } = await useMultiFileAuthState(pastaAuth);
    const { version, fonte } = await obterVersaoWhatsApp(idSanitizado);

    logProjeto(idSanitizado, 'VERSAO_BAILEYS', `Utilizando versão ${version.join('.')} (Fonte: ${fonte})`, 'info');

    const sock = makeWASocket({
      version,
      logger: loggerSilencioso,
      printQRInTerminal: false,
      auth: state,
      browser: Browsers.windows('Desktop'),
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      getMessage: async (key) => {
        if (sessao.mensagensCache && key && key.id) {
          return sessao.mensagensCache.get(key.id) || undefined;
        }
        return undefined;
      }
    });

    sessao.sock = sock;

    // Salva credenciais atualizadas
    sock.ev.on('creds.update', saveCreds);

    // Auto-descoberta e registro em tempo de execução de canais (@newsletter)
    const interceptarCanais = (chatsArray) => {
      if (!Array.isArray(chatsArray)) return;
      try {
        const destinosManager = require('./destinos');
        chatsArray.forEach((c) => {
          const jid = c?.id || c?.jid;
          if (jid && String(jid).includes('@newsletter')) {
            const role = c.role || c.viewer_metadata?.role || '';
            const ehDono = role === 'OWNER';
            const ehAdmin = role === 'ADMIN' || ehDono;
            const badge = ehDono ? ' (Dono)' : ehAdmin ? ' (Admin)' : '';
            const nome = (c.name || c.subject || jid) + badge;
            destinosManager.registrarCanalDescoberto(idSanitizado, {
              jid,
              nome,
              dono: ehDono,
              admin: ehAdmin
            });
          }
        });
      } catch (_) {}
    };

    sock.ev.on('chats.set', ({ chats }) => interceptarCanais(chats));
    sock.ev.on('chats.upsert', (chats) => interceptarCanais(chats));
    sock.ev.on('messaging-history.set', ({ chats }) => interceptarCanais(chats));

    // Listener de mensagens recebidas com Desacoplamento e Roteamento por Template / Nicho
    sock.ev.on('messages.upsert', async (upsert) => {
      try {
        // Intercepta mensagens de canais para registrar o canal automaticamente
        if (upsert && Array.isArray(upsert.messages)) {
          for (const m of upsert.messages) {
            const jidRemoto = m?.key?.remoteJid;
            if (jidRemoto && String(jidRemoto).includes('@newsletter')) {
              try {
                const destinosManager = require('./destinos');
                destinosManager.registrarCanalDescoberto(idSanitizado, {
                  jid: jidRemoto,
                  nome: `📢 Canal (${jidRemoto.split('@')[0]})`
                });
              } catch (_) {}
            }
          }
        }

        // 1. Camada de Segurança Anti-Ban (Opt-out / Blacklist) - ativa para toda e qualquer instância
        const antiBanManager = require('./antiBanManager');
        await antiBanManager.processarMensagensRecebidas(idSanitizado, sock, upsert);

        // 2. Isolamento por Nicho / Template
        const perfilManager = require('./perfilManager');
        const template = perfilManager.obterTemplate(idSanitizado);

        if (template === 'RECEITAS') {
          // Instância de Receitas: executa fluxos isolados de receitas se configurados
          // Mantém 100% de estabilidade sem interferência em outros nichos
        } else if (template === 'GENERICO') {
          // Instância Universal / Genérica: ignora receitas e aciona o motor universal
          try {
            const automacaoUniversalManager = require('./automacaoUniversalManager');
            await automacaoUniversalManager.processarMensagensRecebidas(idSanitizado, sock, upsert);
          } catch (errUniversal) {
            // Se o módulo universal ainda não foi instanciado nesta etapa, não trava o Baileys
            if (errUniversal.code !== 'MODULE_NOT_FOUND') {
              logProjeto(idSanitizado, 'ERRO_UNIVERSAL', `Falha ao processar mensagem no motor universal: ${errUniversal.message}`, 'error');
            }
          }
        }
      } catch (errUpsert) {
        logProjeto(idSanitizado, 'ERRO_UPSERT_MSG', `Erro ao processar mensagem recebida: ${errUpsert.message}`, 'error');
      }
    });

    // Manipulação de eventos de conexão
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        sessao.rawQr = qr;
        sessao.status = 'aguardando_qr';
        sessao.ultimoErro = null;
        sessao.codigoDesconexao = null;
        sessao.ultimaAtualizacao = new Date().toISOString();

        try {
          sessao.qrCodeBase64 = await QRCode.toDataURL(qr, {
            errorCorrectionLevel: 'M',
            margin: 2,
            scale: 6
          });
          logProjeto(idSanitizado, 'QR_CODE', 'Novo QR Code gerado. Aguardando leitura no aplicativo.', 'info');
        } catch (qrErr) {
          logProjeto(idSanitizado, 'ERRO_QR', `Falha ao converter QR Code para Base64: ${qrErr.message}`, 'error');
        }
      }

      if (connection === 'open') {
        sessao.status = 'connected';
        sessao.qrCodeBase64 = null;
        sessao.rawQr = null;
        sessao.tentativasReconexao = 0;
        sessao.ultimoErro = null;
        sessao.codigoDesconexao = null;
        sessao.usuarioConectado = sock.user ? sock.user.id : 'Conectado';
        sessao.ultimaAtualizacao = new Date().toISOString();

        logProjeto(
          idSanitizado,
          'CONECTADO',
          `Sessão conectada com sucesso! Usuário: ${sessao.usuarioConectado}`,
          'success'
        );

        // Dispara varredura automática de canais do usuário em background
        setTimeout(async () => {
          try {
            const destinosManager = require('./destinos');
            await destinosManager.listarDestinosDisponiveis(idSanitizado, true);
          } catch (_) {}
        }, 1500);
      }

      if (connection === 'close') {
        const codigoStatus = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.statusCode;
        const motivoErro = lastDisconnect?.error?.message || 'Motivo desconhecido';
        const deslogado = codigoStatus === DisconnectReason.loggedOut || codigoStatus === 401;
        const proibido = codigoStatus === DisconnectReason.forbidden || codigoStatus === 403;
        const sessaoSubstituida = codigoStatus === DisconnectReason.connectionReplaced || codigoStatus === 440;
        const sessaoCorrompida = codigoStatus === DisconnectReason.badSession || codigoStatus === 500 || codigoStatus === DisconnectReason.multideviceMismatch || codigoStatus === 411;
        const qrExpirado = (codigoStatus === DisconnectReason.timedOut || codigoStatus === 408) && motivoErro.toLowerCase().includes('qr refs');
        const reinicioObrigatorio = codigoStatus === DisconnectReason.restartRequired || codigoStatus === 515;

        logProjeto(
          idSanitizado,
          'DESCONECTADO',
          `Conexão fechada. Código: ${codigoStatus || 'N/A'}. Motivo: ${motivoErro}`,
          (deslogado || proibido || sessaoSubstituida) ? 'warn' : 'info'
        );

        sessao.sock = null;
        sessao.qrCodeBase64 = null;
        sessao.rawQr = null;
        sessao.codigoDesconexao = codigoStatus || null;

        if (deslogado) {
          sessao.status = 'desconectado';
          sessao.usuarioConectado = null;
          sessao.ultimoErro = 'Sessão deslogada pelo WhatsApp (401). Clique em "Iniciar / Gerar QR" para parear novamente.';
          sessao.ultimaAtualizacao = new Date().toISOString();
          logProjeto(idSanitizado, 'LOGOUT', 'Sessão deslogada pelo WhatsApp. Removendo credenciais locais...', 'warn');

          try {
            limparArquivosCredenciais(pastaAuth);
          } catch (cleanErr) {
            logProjeto(idSanitizado, 'ERRO_LIMPEZA', `Erro ao remover credenciais: ${cleanErr.message}`, 'error');
          }
        } else if (proibido) {
          sessao.status = 'desconectado';
          sessao.ultimoErro = `Conexão recusada pelo WhatsApp (403). Verifique o aplicativo no celular antes de tentar novamente.`;
          sessao.ultimaAtualizacao = new Date().toISOString();
        } else if (sessaoSubstituida) {
          sessao.status = 'desconectado';
          sessao.ultimoErro = `Sessão substituída por outra conexão ativa (440). Feche outras sessões abertas e clique em Iniciar.`;
          sessao.ultimaAtualizacao = new Date().toISOString();
        } else if (qrExpirado && sessao.tentativasReconexao >= 2) {
          sessao.status = 'desconectado';
          sessao.ultimoErro = 'Tempo do QR Code esgotado (ninguém escaneou). Clique em "Iniciar Sessão" quando estiver com o celular pronto.';
          sessao.ultimaAtualizacao = new Date().toISOString();
          logProjeto(idSanitizado, 'QR_EXPIRADO', 'Limite de renovação de QR atingido. Aguardando ação manual.', 'info');
        } else if (codigoStatus === 405 && sessao.tentativasReconexao >= 3) {
          sessao.status = 'desconectado';
          sessao.ultimoErro = 'Falha de handshake com o WhatsApp (405). Clique em "Limpar Credenciais & Novo QR" para reconectar.';
          sessao.ultimaAtualizacao = new Date().toISOString();
          logProjeto(idSanitizado, 'ERRO_405', 'Erro 405 persistente. Aguardando limpeza manual de credenciais para gerar novo QR.', 'error');
        } else if (sessaoCorrompida && sessao.tentativasReconexao >= 3) {
          sessao.status = 'desconectado';
          sessao.ultimoErro = `Sessão inválida (${codigoStatus}). Clique em "Limpar Credenciais & Novo QR" para parear novamente.`;
          sessao.ultimaAtualizacao = new Date().toISOString();
        } else {
          if (sessaoCorrompida && sessao.tentativasReconexao >= 1) {
            try {
              limparArquivosCredenciais(pastaAuth);
              logProjeto(idSanitizado, 'AUTO_CURA_CREDS', 'Credenciais corrompidas removidas automaticamente para gerar novo QR.', 'warn');
            } catch (_) {}
          }

          sessao.status = 'reconectando';
          if (!reinicioObrigatorio) {
            sessao.tentativasReconexao += 1;
          }
          sessao.ultimoErro = `Conexão encerrada (${codigoStatus || 'rede'}: ${motivoErro}). Tentando reconectar...`;
          sessao.ultimaAtualizacao = new Date().toISOString();

          const delayReconexao = reinicioObrigatorio
            ? 1000
            : Math.min(2000 * Math.pow(1.5, sessao.tentativasReconexao), 60000);

          logProjeto(
            idSanitizado,
            'RECONEXAO',
            `Tentativa de reconexão #${sessao.tentativasReconexao} agendada para daqui a ${(delayReconexao / 1000).toFixed(1)}s...`,
            'warn'
          );

          if (sessao.timerReconexao) {
            clearTimeout(sessao.timerReconexao);
          }

          sessao.timerReconexao = setTimeout(() => {
            const atual = sessoes.get(idSanitizado);
            if (atual && (atual.status === 'reconectando' || atual.status === 'desconectado')) {
              iniciarSessao(idSanitizado, true, false, true).catch((e) => {
                logProjeto(idSanitizado, 'ERRO_RECONEXAO', `Falha ao tentar reconectar: ${e.message}`, 'error');
              });
            }
          }, delayReconexao);
        }
      }
    });

    return obterStatusSessao(idSanitizado);
  } catch (erro) {
    sessao.status = 'desconectado';
    sessao.ultimoErro = erro.message;
    sessao.ultimaAtualizacao = new Date().toISOString();
    logProjeto(idSanitizado, 'ERRO_INICIALIZACAO', `Erro ao iniciar sessão: ${erro.message}`, 'error');
    throw erro;
  }
}

/**
 * Obtém o status completo de uma sessão específica
 * @param {string} projectId
 * @returns {object}
 */
function obterStatusSessao(projectId) {
  const idSanitizado = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const sessao = sessoes.get(idSanitizado);
  const pastaExiste = fs.existsSync(path.join(diretorioSessoes, idSanitizado));

  let perfil = null;
  try {
    const perfilManager = require('./perfilManager');
    perfil = perfilManager.obterPerfil(idSanitizado);
  } catch (_) {}

  const isReceita = idSanitizado.toLowerCase().includes('receita') || idSanitizado === 'Receitas';
  const template = perfil?.template || (isReceita ? 'RECEITAS' : 'GENERICO');
  const icone = perfil?.icone || (template === 'RECEITAS' ? '🍳' : '🌐');
  const nomeNicho = perfil?.nomeNicho || (template === 'RECEITAS' ? 'Culinária & Receitas (Mary)' : 'Universal / Genérico');
  const modulos = perfil?.modulos || {
    receitasIa: template === 'RECEITAS',
    autoResposta: template === 'GENERICO',
    capturaLeads: template === 'GENERICO'
  };
  const nicho = perfil?.nicho || (template === 'RECEITAS' ? 'culinaria' : 'geral');

  if (!sessao) {
    return {
      projectId: idSanitizado,
      template,
      nicho,
      nomeNicho,
      icone,
      modulos,
      status: pastaExiste ? 'desconectado' : 'nao_iniciado',
      temCredenciaisSalvas: pastaExiste,
      usuarioConectado: null,
      ultimaAtualizacao: null
    };
  }

  return {
    projectId: idSanitizado,
    template,
    nicho,
    nomeNicho,
    icone,
    modulos,
    status: sessao.status,
    temCredenciaisSalvas: pastaExiste,
    usuarioConectado: sessao.usuarioConectado,
    ultimoErro: sessao.ultimoErro || null,
    codigoDesconexao: sessao.codigoDesconexao || null,
    ultimaAtualizacao: sessao.ultimaAtualizacao,
    itensNaFilaEnvio: sessao.filaEnvio.length
  };
}

/**
 * Retorna o QR Code em base64 e status da sessão
 * @param {string} projectId
 * @returns {object} { qr: string|null, status: string }
 */
function obterQrCode(projectId) {
  const idSanitizado = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const sessao = sessoes.get(idSanitizado);
  const statusDetalhado = obterStatusSessao(idSanitizado);

  if (!sessao) {
    return {
      projectId: idSanitizado,
      status: statusDetalhado.status || 'nao_iniciado',
      qr: null,
      usuarioConectado: null,
      ultimoErro: null,
      codigoDesconexao: null,
      template: statusDetalhado.template,
      nicho: statusDetalhado.nicho,
      icone: statusDetalhado.icone,
      nomeNicho: statusDetalhado.nomeNicho,
      modulos: statusDetalhado.modulos
    };
  }

  if (sessao.status === 'connected') {
    return {
      projectId: idSanitizado,
      status: 'connected',
      qr: null,
      usuarioConectado: sessao.usuarioConectado,
      ultimoErro: null,
      codigoDesconexao: null,
      template: statusDetalhado.template,
      nicho: statusDetalhado.nicho,
      icone: statusDetalhado.icone,
      nomeNicho: statusDetalhado.nomeNicho,
      modulos: statusDetalhado.modulos
    };
  }

  return {
    projectId: idSanitizado,
    status: sessao.status,
    qr: sessao.qrCodeBase64,
    usuarioConectado: sessao.usuarioConectado,
    ultimoErro: sessao.ultimoErro || null,
    codigoDesconexao: sessao.codigoDesconexao || null,
    template: statusDetalhado.template,
    nicho: statusDetalhado.nicho,
    icone: statusDetalhado.icone,
    nomeNicho: statusDetalhado.nomeNicho,
    modulos: statusDetalhado.modulos
  };
}

/**
 * Lista todas as sessões conhecidas (em memória e no disco)
 * @returns {object[]}
 */
function listarSessoes() {
  const projetos = new Set();

  // 1. Coleta projetos com pastas salvas em disco
  if (fs.existsSync(diretorioSessoes)) {
    const pastas = fs.readdirSync(diretorioSessoes, { withFileTypes: true });
    pastas.forEach((item) => {
      if (item.isDirectory()) {
        projetos.add(item.name);
      }
    });
  }

  // 2. Coleta projetos em memória
  for (const id of sessoes.keys()) {
    projetos.add(id);
  }

  // 3. Monta o status de cada um
  const resultado = [];
  for (const id of projetos) {
    resultado.push(obterStatusSessao(id));
  }

  return resultado;
}

/**
 * Resolve a origem de uma mídia: se for um upload local (/uploads/...) ou se o arquivo físico
 * existir na pasta public/uploads/, utiliza o caminho de arquivo absoluto direto do disco.
 * Isso garante velocidade máxima e evita falhas de loopback de rede HTTP.
 * Se for uma URL web externa (http/https externa), mantém a URL intacta para download do Baileys.
 * @param {string} urlOuCaminho
 * @returns {string}
 */
function resolverOrigemMidia(urlOuCaminho) {
  if (!urlOuCaminho || typeof urlOuCaminho !== 'string') return urlOuCaminho;

  const urlLimpa = urlOuCaminho.trim();

  // Caso 1: Caminho relativo que começa com /uploads/ ou uploads/
  if (urlLimpa.startsWith('/uploads/') || urlLimpa.startsWith('uploads/')) {
    const nomeArquivo = path.basename(urlLimpa.split('?')[0]);
    const caminhoFisico = path.join(__dirname, '..', 'public', 'uploads', nomeArquivo);
    if (fs.existsSync(caminhoFisico)) {
      return caminhoFisico;
    }
  }

  // Caso 2: URL completa apontando para /uploads/ no próprio servidor
  if (urlLimpa.includes('/uploads/')) {
    const partes = urlLimpa.split('/uploads/');
    const nomeArquivo = path.basename(partes[1].split('?')[0]);
    const caminhoFisico = path.join(__dirname, '..', 'public', 'uploads', nomeArquivo);
    if (fs.existsSync(caminhoFisico)) {
      return caminhoFisico;
    }
  }

  return urlLimpa;
}

/**
 * Envia uma mensagem pelo WhatsApp através de uma sessão conectada
 * @param {string} projectId - Identificador do projeto
 * @param {object} dadosMensagem - { to, type, texto, url, legenda }
 * @returns {Promise<object>}
 */
async function enviarMensagem(projectId, dadosMensagem) {
  const idSanitizado = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const sessao = sessoes.get(idSanitizado);

  if (!sessao || sessao.status !== 'connected' || !sessao.sock) {
    throw new Error(
      `Sessão "${idSanitizado}" não está conectada ao WhatsApp (Status atual: ${sessao ? sessao.status : 'não iniciada'})`
    );
  }

  const { to, type = 'texto', texto, url, legenda } = dadosMensagem;
  const jid = formatarJid(to);

  // Verificação Anti-Ban de Blacklist (Opt-out)
  const antiBanManager = require('./antiBanManager');
  if (antiBanManager.estaNaBlacklist(idSanitizado, jid)) {
    logProjeto(
      idSanitizado,
      'ANTIBAN_ENVIO_BLOQUEADO',
      `Envio cancelado: o destinatário ${jid} está na Blacklist de descadastro (Opt-out).`,
      'warn'
    );
    return {
      sucesso: false,
      bloqueadoBlacklist: true,
      mensagem: `Destinatário ${jid} está na Blacklist de descadastro (Opt-out). Envio bloqueado para segurança do chip.`
    };
  }

  return enfileirarEnvio(idSanitizado, async () => {
    let payload = null;
    const tipoNormalizado = (type || 'texto').toLowerCase();

    if (tipoNormalizado === 'texto') {
      if (!texto || typeof texto !== 'string' || !texto.trim()) {
        throw new Error('O campo "texto" é obrigatório para mensagens do tipo texto');
      }
      payload = { text: texto };
    } else if (tipoNormalizado === 'imagem') {
      if (!url) {
        // Fallback seguro: se não tiver imagem anexada, envia como mensagem de texto formatada
        const textoDisparo = (legenda || texto || '').trim();
        if (!textoDisparo) {
          throw new Error('Mensagem vazia: informe um texto ou uma imagem para enviar.');
        }
        payload = { text: textoDisparo };
      } else {
        const midiaFinal = resolverOrigemMidia(url);
        payload = {
          image: { url: midiaFinal },
          caption: legenda || texto || ''
        };
      }
    } else if (tipoNormalizado === 'video') {
      if (!url) {
        throw new Error('O campo "url" é obrigatório para mensagens do tipo video');
      }
      const midiaFinal = resolverOrigemMidia(url);
      payload = {
        video: { url: midiaFinal },
        caption: legenda || texto || ''
      };
    } else if (tipoNormalizado === 'audio') {
      if (!url) {
        throw new Error('O campo "url" é obrigatório para mensagens do tipo audio');
      }
      const midiaFinal = resolverOrigemMidia(url);
      payload = {
        audio: { url: midiaFinal },
        mimetype: 'audio/mp4',
        ptt: true
      };
    } else if (tipoNormalizado === 'documento' || tipoNormalizado === 'document') {
      if (!url) {
        throw new Error('O campo "url" é obrigatório para mensagens do tipo documento');
      }
      const midiaFinal = resolverOrigemMidia(url);
      const nomeDoc = dadosMensagem.nomeArquivo || path.basename(midiaFinal) || 'documento.pdf';
      const isPdf = nomeDoc.toLowerCase().endsWith('.pdf') || String(url).toLowerCase().includes('.pdf');
      const mime = dadosMensagem.mimetype || (isPdf ? 'application/pdf' : 'application/octet-stream');

      // Se for caminho em disco ou URL
      const docPayload = midiaFinal.startsWith('http')
        ? { url: midiaFinal }
        : (fs.existsSync(midiaFinal) ? fs.readFileSync(midiaFinal) : { url: midiaFinal });

      payload = {
        document: docPayload,
        fileName: nomeDoc,
        mimetype: mime,
        caption: legenda || texto || ''
      };
    } else {
      throw new Error(`Tipo de mensagem não suportado: "${type}". Use "texto", "imagem", "video", "audio" ou "documento".`);
    }

    // Para grupos (@g.us), sincroniza a metadata e SenderKeys para garantir entrega aos participantes
    if (jid.endsWith('@g.us')) {
      try {
        await sessao.sock.groupMetadata(jid);
      } catch (metaErr) {
        logProjeto(idSanitizado, 'AVISO_GRUPO_META', `Não foi possível atualizar metadata do grupo antes do envio: ${metaErr.message}`, 'info');
      }
    }

    // Simulação de presença humanizada Anti-Ban ("digitando..." ou "gravando áudio...")
    // Aplica para conversas individuais e grupos; nunca em canais (@newsletter)
    const textoDisparo = (legenda || texto || '').trim();
    await antiBanManager.simularPresencaHumanizada(idSanitizado, sessao.sock, jid, tipoNormalizado, textoDisparo);

    logProjeto(
      idSanitizado,
      'ENVIO_MENSAGEM',
      `Enviando [${tipoNormalizado}] para ${jid}...`,
      'info'
    );

    const resultado = await sessao.sock.sendMessage(jid, payload);

    // Salva mensagem no cache para responder a solicitações de retry de decodificação
    if (resultado && resultado.key && resultado.key.id) {
      if (!sessao.mensagensCache) sessao.mensagensCache = new Map();
      sessao.mensagensCache.set(resultado.key.id, resultado.message);
    }

    logProjeto(
      idSanitizado,
      'ENVIO_SUCESSO',
      `Mensagem enviada com sucesso para ${jid} (ID: ${resultado?.key?.id || 'N/A'})`,
      'success'
    );

    return {
      sucesso: true,
      mensagemId: resultado?.key?.id,
      destinatario: jid,
      tipo: tipoNormalizado,
      enviadoEm: new Date().toISOString()
    };
  });
}

/**
 * Encerra ou desloga uma sessão
 * @param {string} projectId
 * @param {boolean} apagarCredenciais - Se true, remove as credenciais do disco
 */
async function encerrarSessao(projectId, apagarCredenciais = false) {
  const idSanitizado = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const sessao = sessoes.get(idSanitizado);

  if (sessao) {
    if (sessao.timerReconexao) {
      clearTimeout(sessao.timerReconexao);
      sessao.timerReconexao = null;
    }

    if (sessao.sock) {
      try {
        sessao.sock.ev.removeAllListeners();
        sessao.sock.end(undefined);
      } catch (e) {
        // Ignora erro ao fechar socket
      }
    }

    sessao.sock = null;
    sessao.status = 'desconectado';
    sessao.qrCodeBase64 = null;
    sessao.rawQr = null;
    sessao.usuarioConectado = null;
    sessao.ultimaAtualizacao = new Date().toISOString();
  }

  if (apagarCredenciais) {
    const pastaAuth = path.join(diretorioSessoes, idSanitizado);
    if (fs.existsSync(pastaAuth)) {
      try {
        fs.rmSync(pastaAuth, { recursive: true, force: true });
        logProjeto(idSanitizado, 'SESSAO_REMOVIDA', 'Credenciais da sessão excluídas.', 'info');
      } catch (err) {
        logProjeto(idSanitizado, 'ERRO_EXCLUSAO', `Erro ao remover credenciais: ${err.message}`, 'error');
      }
    }
    sessoes.delete(idSanitizado);
  }

  return { sucesso: true, projectId: idSanitizado, status: 'desconectado' };
}

/**
 * Encerra todas as sessões ativas (usado no Graceful Shutdown)
 */
async function encerrarTodasSessoes() {
  console.log('[SessionManager] Encerrando todas as sessões ativas com segurança...');
  for (const [projectId] of sessoes.entries()) {
    try {
      await encerrarSessao(projectId, false);
    } catch (_) {}
  }
}

/**
 * Restaura automaticamente todas as sessões que já possuem credenciais salvas em disco
 */
async function restaurarSessoesSalvas() {
  if (!fs.existsSync(diretorioSessoes)) {
    return;
  }

  try {
    const itens = fs.readdirSync(diretorioSessoes, { withFileTypes: true });
    const pastasProjetos = itens.filter((i) => i.isDirectory()).map((i) => i.name);

    if (pastasProjetos.length === 0) {
      console.log('[SessionManager] Nenhuma sessão salva previamente para restaurar.');
      return;
    }

    console.log(`[SessionManager] Restaurando ${pastasProjetos.length} sessão(ões) salva(s)...`);

    for (const projectId of pastasProjetos) {
      try {
        const credsPath = path.join(diretorioSessoes, projectId, 'creds.json');
        if (fs.existsSync(credsPath)) {
          await iniciarSessao(projectId);
        } else {
          logProjeto(projectId, 'INFO', 'Sessão sem credenciais pareadas no disco. Aguardando início manual (QR Code).', 'info');
        }
      } catch (err) {
        console.error(`[SessionManager] Falha ao auto-iniciar sessão ${projectId}:`, err.message);
      }
    }
  } catch (err) {
    console.error('[SessionManager] Erro ao restaurar sessões salvas:', err.message);
  }
}

/**
 * Obtém o socket ativo do Baileys para uma sessão específica (se conectada)
 * @param {string} projectId
 * @returns {WASocket|null}
 */
function obterSocket(projectId) {
  const idSanitizado = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const sessao = sessoes.get(idSanitizado);
  return sessao ? sessao.sock : null;
}

module.exports = {
  iniciarSessao,
  obterStatusSessao,
  obterQrCode,
  listarSessoes,
  enviarMensagem,
  obterSocket,
  encerrarSessao,
  encerrarTodasSessoes,
  restaurarSessoesSalvas
};
