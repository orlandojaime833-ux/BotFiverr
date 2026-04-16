// ═══════════════════════════════════════════════════════════════
//  TaskMarket Bot — xRocket Payments + Roles + Admin + Daily
//  + Paginação · Filtros · Disputas · Notificações automáticas
//  node bot.js
// ═══════════════════════════════════════════════════════════════
require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const { createClient } = require('@supabase/supabase-js');

// ── Clientes ────────────────────────────────────────────────────
const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: true });
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const XROCKET_TOKEN = process.env.XROCKET_TOKEN;
const XROCKET_API   = 'https://pay.xrocket.tg';
const TON_TO_EUR    = parseFloat(process.env.TON_TO_EUR || '5.5');

// IDs de admin
const ADMINS = ['7991785009'];

// Paginação — tarefas por página
const PAGE_SIZE = 5;

// Estado em memória
const wizards = {};         // wizard criação de tarefa
const disputeState = {};    // wizard abertura de disputa

// ════════════════════════════════════════════════════════════════
//  HELPERS — xRocket API
// ════════════════════════════════════════════════════════════════
async function xrocketPost(path, body) {
  const res = await fetch(`${XROCKET_API}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Rocket-Pay-Key': XROCKET_TOKEN,
    },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function xrocketGet(path) {
  const res = await fetch(`${XROCKET_API}${path}`, {
    headers: { 'Rocket-Pay-Key': XROCKET_TOKEN },
  });
  return res.json();
}

async function createInvoice(amountTon, description, payload) {
  const body = {
    currency: 'TONCOIN',
    amount: amountTon,
    description,
    payload,
    expiredIn: 3600,
  };
  const data = await xrocketPost('/tg-invoices', body);
  if (!data.success) throw new Error(data.message || 'xRocket invoice error');
  return { invoice_id: data.data.id, pay_url: data.data.link };
}

async function getInvoiceStatus(invoice_id) {
  const data = await xrocketGet(`/tg-invoices/${invoice_id}`);
  if (!data.success) return null;
  return data.data.status;
}

async function transferToUser(telegramUserId, amountTon, description) {
  const data = await xrocketPost('/transfers', {
    tgUserId: telegramUserId,
    currency: 'TONCOIN',
    amount: amountTon,
    transferId: `tx_${Date.now()}_${telegramUserId}`,
    description,
  });
  return data.success;
}

// ════════════════════════════════════════════════════════════════
//  HELPERS — Supabase
// ════════════════════════════════════════════════════════════════
async function getOrCreateUser(telegramId, username, referredBy = null) {
  let { data: user } = await supabase
    .from('users').select('*').eq('telegram_id', String(telegramId)).single();

  if (!user) {
    const insert = { telegram_id: String(telegramId), username, role: 'executor' };

    if (referredBy) {
      const { data: referrer } = await supabase
        .from('users').select('id,ton_balance,referral_count').eq('telegram_id', String(referredBy)).single();
      if (referrer) {
        insert.referred_by = referrer.id;
        await supabase.from('users').update({
          ton_balance: (parseFloat(referrer.ton_balance || 0) + 0.01).toFixed(6),
          referral_count: (referrer.referral_count || 0) + 1,
        }).eq('id', referrer.id);
        await supabase.from('referrals').insert({
          referrer_id: referrer.id,
          referred_telegram: String(telegramId),
          ton_credited: 0.01,
        });
      }
    }

    const { data: newUser } = await supabase.from('users').insert(insert).select().single();
    user = newUser;
  }

  if (ADMINS.includes(String(telegramId))) user.role = 'admin';
  return user;
}

async function getUser(telegramId) {
  const { data } = await supabase.from('users').select('*').eq('telegram_id', String(telegramId)).single();
  if (data && ADMINS.includes(String(telegramId))) data.role = 'admin';
  return data;
}

// ════════════════════════════════════════════════════════════════
//  HELPERS — Paginação de tarefas
// ════════════════════════════════════════════════════════════════
// filterKey: 'open' | 'in_progress' | 'pending_review' | 'all'
async function getTasksPage(page, filterStatus, advertiserId = null) {
  const from = page * PAGE_SIZE;
  const to   = from + PAGE_SIZE - 1;

  let query = supabase.from('tasks').select('id,title,reward,status,deadline', { count: 'exact' });

  if (advertiserId) {
    query = query.eq('advertiser_id', advertiserId);
  }

  if (filterStatus && filterStatus !== 'all') {
    query = query.eq('status', filterStatus);
  }

  const { data, count } = await query
    .order('created_at', { ascending: false })
    .range(from, to);

  return { tasks: data || [], total: count || 0, pages: Math.ceil((count || 0) / PAGE_SIZE) };
}

function buildTaskListKeyboard(tasks, page, totalPages, filterStatus, context) {
  // context: 'browse' | 'my_tasks'
  const buttons = tasks.map(t => ([{
    text: `#${t.id} ${t.title} — €${parseFloat(t.reward).toFixed(2)} | ${statusLabel(t.status)}`,
    callback_data: `task_view_${t.id}`,
  }]));

  // Filtros
  const filterRow = [];
  const filters = context === 'browse'
    ? [['🟢 Abertas', 'open'], ['🔵 Progresso', 'in_progress'], ['🔍 Todas', 'all']]
    : [['🟢 Abertas', 'open'], ['🔵 Progresso', 'in_progress'], ['🟡 Em Revisão', 'pending_review'], ['🔍 Todas', 'all']];

  for (const [label, val] of filters) {
    filterRow.push({
      text: filterStatus === val ? `✅ ${label}` : label,
      callback_data: `filter_${context}_${val}_0`,
    });
  }
  buttons.push(filterRow);

  // Paginação
  const navRow = [];
  if (page > 0) {
    navRow.push({ text: '⬅️ Anterior', callback_data: `filter_${context}_${filterStatus}_${page - 1}` });
  }
  navRow.push({ text: `${page + 1}/${Math.max(totalPages, 1)}`, callback_data: 'noop' });
  if (page < totalPages - 1) {
    navRow.push({ text: 'Próxima ➡️', callback_data: `filter_${context}_${filterStatus}_${page + 1}` });
  }
  if (navRow.length > 1 || (navRow.length === 1 && navRow[0].callback_data !== 'noop')) {
    buttons.push(navRow);
  }

  buttons.push([{ text: '⬅️ Voltar', callback_data: 'menu_back' }]);
  return { inline_keyboard: buttons };
}

// ════════════════════════════════════════════════════════════════
//  MENUS POR ROLE
// ════════════════════════════════════════════════════════════════
function executorMenu() {
  return {
    inline_keyboard: [
      [{ text: '💸 Ver Tarefas', callback_data: 'menu_tasks' }, { text: '🎯 Missão Diária', callback_data: 'menu_daily' }],
      [{ text: '💰 Depositar', callback_data: 'menu_deposit' }, { text: '💼 Meu Perfil', callback_data: 'menu_profile' }],
      [{ text: '👥 Referências', callback_data: 'menu_referral' }],
    ],
  };
}

function advertiserMenu() {
  return {
    inline_keyboard: [
      [{ text: '➕ Criar Tarefa', callback_data: 'menu_create' }, { text: '📊 Minhas Tarefas', callback_data: 'menu_my_tasks' }],
      [{ text: '💰 Depositar', callback_data: 'menu_deposit' }, { text: '💼 Meu Perfil', callback_data: 'menu_profile' }],
      [{ text: '👁️ Ver Tarefas', callback_data: 'menu_tasks' }, { text: '👥 Referências', callback_data: 'menu_referral' }],
    ],
  };
}

function adminMenu() {
  return {
    inline_keyboard: [
      [{ text: '📊 Estatísticas', callback_data: 'admin_stats' }, { text: '👥 Utilizadores', callback_data: 'admin_users' }],
      [{ text: '💰 Transações', callback_data: 'admin_tx' }, { text: '🚨 Moderação', callback_data: 'admin_tasks' }],
      [{ text: '⚖️ Disputas Pendentes', callback_data: 'admin_disputes' }],
      [{ text: '🏠 Ver como Executor', callback_data: 'menu_tasks' }],
    ],
  };
}

function mainMenu(role) {
  if (role === 'admin') return adminMenu();
  if (role === 'advertiser') return advertiserMenu();
  return executorMenu();
}

function backBtn(data = 'menu_back') {
  return { inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: data }]] };
}

// ════════════════════════════════════════════════════════════════
//  /start
// ════════════════════════════════════════════════════════════════
bot.onText(/\/start(?:\s+(\d+))?/, async (msg, match) => {
  const chatId   = msg.chat.id;
  const userId   = msg.from.id;
  const username = msg.from.username || msg.from.first_name;
  const refId    = match && match[1] ? match[1] : null;

  const user = await getOrCreateUser(userId, username, refId);

  const welcomeText = {
    admin:      `👋 Bem-vindo, *Admin ${username}*!\n\nTens acesso total ao painel de administração.`,
    advertiser: `👋 Bem-vindo de volta, *${username}*!\n\nPodes criar e gerir tarefas no menu abaixo.`,
    executor:   `👋 Bem-vindo ao *TaskMarket*, ${username}!\n\n• 📢 *Publica tarefas* e paga executores\n• ✅ *Completa tarefas* e ganha €\n• 💎 *Ganha TON* por referências`,
  };

  await bot.sendMessage(chatId,
    welcomeText[user.role] || welcomeText.executor,
    { parse_mode: 'Markdown', reply_markup: mainMenu(user.role) }
  );
});

// ════════════════════════════════════════════════════════════════
//  /setrole (admin only) — ex: /setrole 123456 advertiser
// ════════════════════════════════════════════════════════════════
bot.onText(/\/setrole (\d+) (executor|advertiser|admin)/, async (msg, match) => {
  if (!ADMINS.includes(String(msg.from.id))) return;
  const targetId = match[1];
  const newRole  = match[2];
  const { error } = await supabase.from('users').update({ role: newRole }).eq('telegram_id', targetId);
  if (error) return bot.sendMessage(msg.chat.id, `❌ Erro: ${error.message}`);
  bot.sendMessage(msg.chat.id, `✅ Role de ${targetId} alterada para *${newRole}*`, { parse_mode: 'Markdown' });
});

// ════════════════════════════════════════════════════════════════
//  CALLBACK QUERIES
// ════════════════════════════════════════════════════════════════
bot.on('callback_query', async (query) => {
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  const data   = query.data;
  const msgId  = query.message.message_id;

  await bot.answerCallbackQuery(query.id);

  // Ignorar botão de página actual (noop)
  if (data === 'noop') return;

  const user = await getUser(userId);
  if (!user) return;

  // ── Voltar ao menu ──────────────────────────────────────────
  if (data === 'menu_back') {
    return bot.editMessageText('🏠 Menu Principal:', {
      chat_id: chatId, message_id: msgId,
      parse_mode: 'Markdown', reply_markup: mainMenu(user.role),
    });
  }

  // ════════════════════════════════════════════════════════════
  //  ADMIN
  // ════════════════════════════════════════════════════════════
  if (user.role === 'admin') {
    if (data === 'admin_stats') {
      const { count: usersCount } = await supabase.from('users').select('*', { count: 'exact', head: true });
      const { count: tasksCount } = await supabase.from('tasks').select('*', { count: 'exact', head: true });
      const { count: txCount }    = await supabase.from('transactions').select('*', { count: 'exact', head: true });
      const { data: openTasks }   = await supabase.from('tasks').select('reward').eq('status', 'open');
      const { count: disputeCount } = await supabase.from('disputes').select('*', { count: 'exact', head: true }).eq('status', 'open');
      const totalEscrow = openTasks?.reduce((s, t) => s + parseFloat(t.reward || 0), 0) || 0;

      return bot.editMessageText(
        `📊 *Estatísticas TaskMarket*\n\n` +
        `👥 Utilizadores: *${usersCount}*\n` +
        `📋 Tarefas: *${tasksCount}*\n` +
        `💰 Transações: *${txCount}*\n` +
        `🔒 Em escrow: *€${totalEscrow.toFixed(2)}*\n` +
        `⚖️ Disputas abertas: *${disputeCount || 0}*`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
      );
    }

    if (data === 'admin_users') {
      const { data: users } = await supabase.from('users').select('telegram_id,balance,role,referral_count').limit(15);
      const text = users.map(u => `ID: \`${u.telegram_id}\` | €${parseFloat(u.balance).toFixed(2)} | ${u.role} | refs: ${u.referral_count}`).join('\n');
      return bot.editMessageText(`👥 *Utilizadores (últimos 15):*\n\n${text}`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() });
    }

    if (data === 'admin_tx') {
      const { data: txs } = await supabase.from('transactions').select('type,amount,created_at').order('created_at', { ascending: false }).limit(10);
      const text = txs.map(t => `${t.type} | €${parseFloat(t.amount).toFixed(2)}`).join('\n');
      return bot.editMessageText(`💰 *Últimas 10 transações:*\n\n${text}`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() });
    }

    if (data === 'admin_tasks') {
      const { tasks, total, pages } = await getTasksPage(0, 'all');
      if (!tasks.length) {
        return bot.editMessageText(`🚨 Sem tarefas.`,
          { chat_id: chatId, message_id: msgId, reply_markup: backBtn() });
      }
      return bot.editMessageText(
        `🚨 *Moderação — Tarefas* (${total} total):`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
          reply_markup: buildTaskListKeyboard(tasks, 0, pages, 'all', 'my_tasks') }
      );
    }

    // ── DISPUTAS — painel admin ────────────────────────────────
    if (data === 'admin_disputes') {
      const { data: disputes } = await supabase
        .from('disputes')
        .select('id,task_id,reason,created_at,tasks(title)')
        .eq('status', 'open')
        .order('created_at', { ascending: true })
        .limit(10);

      if (!disputes || disputes.length === 0) {
        return bot.editMessageText(`⚖️ Nenhuma disputa pendente.`,
          { chat_id: chatId, message_id: msgId, reply_markup: backBtn() });
      }

      const buttons = disputes.map(d => ([{
        text: `⚖️ Disputa #${d.id} — Tarefa #${d.task_id} "${d.tasks?.title || ''}"`,
        callback_data: `dispute_view_${d.id}`,
      }]));
      buttons.push([{ text: '⬅️ Voltar', callback_data: 'menu_back' }]);

      return bot.editMessageText(
        `⚖️ *Disputas Pendentes* (${disputes.length}):`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: buttons } }
      );
    }

    // ── VER DISPUTA (admin) ────────────────────────────────────
    if (data.startsWith('dispute_view_')) {
      const disputeId = parseInt(data.split('_')[2]);
      const { data: dispute } = await supabase
        .from('disputes')
        .select('*, tasks(*), users!opener_id(username,telegram_id)')
        .eq('id', disputeId)
        .single();

      if (!dispute) return;

      const task = dispute.tasks;
      const text =
        `⚖️ *Disputa #${dispute.id}*\n\n` +
        `📌 Tarefa: *#${task.id} "${task.title}"*\n` +
        `💶 Recompensa: €${parseFloat(task.reward).toFixed(2)}\n` +
        `📊 Estado tarefa: *${statusLabel(task.status)}*\n\n` +
        `👤 Aberta por: @${dispute.users?.username || dispute.users?.telegram_id}\n` +
        `📝 Motivo: _${dispute.reason}_\n\n` +
        `_Escolhe como resolver:_`;

      return bot.editMessageText(text, {
        chat_id: chatId, message_id: msgId,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Pagar Executor', callback_data: `dispute_pay_executor_${disputeId}` },
              { text: '↩️ Devolver Anunciante', callback_data: `dispute_refund_advertiser_${disputeId}` },
            ],
            [{ text: '❌ Rejeitar Disputa', callback_data: `dispute_reject_${disputeId}` }],
            [{ text: '⬅️ Voltar', callback_data: 'admin_disputes' }],
          ],
        },
      });
    }

    // ── RESOLVER DISPUTA — pagar executor ─────────────────────
    if (data.startsWith('dispute_pay_executor_')) {
      const disputeId = parseInt(data.split('_')[3]);
      await resolveDispute(disputeId, 'executor', chatId, msgId);
      return;
    }

    // ── RESOLVER DISPUTA — devolver ao anunciante ─────────────
    if (data.startsWith('dispute_refund_advertiser_')) {
      const disputeId = parseInt(data.split('_')[3]);
      await resolveDispute(disputeId, 'advertiser', chatId, msgId);
      return;
    }

    // ── REJEITAR DISPUTA ──────────────────────────────────────
    if (data.startsWith('dispute_reject_')) {
      const disputeId = parseInt(data.split('_')[2]);
      const { data: dispute } = await supabase.from('disputes').select('*, tasks(*), users!opener_id(telegram_id)').eq('id', disputeId).single();
      if (!dispute) return;
      await supabase.from('disputes').update({ status: 'rejected' }).eq('id', disputeId);
      bot.sendMessage(dispute.users.telegram_id,
        `⚖️ A tua disputa *#${disputeId}* para a tarefa *#${dispute.task_id}* foi *rejeitada* pelo admin.`,
        { parse_mode: 'Markdown' }
      ).catch(() => null);
      return bot.editMessageText(
        `❌ Disputa #${disputeId} rejeitada.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn('admin_disputes') }
      );
    }
  }

  // ════════════════════════════════════════════════════════════
  //  MISSÃO DIÁRIA
  // ════════════════════════════════════════════════════════════
  if (data === 'menu_daily') {
    const today = new Date().toDateString();
    if (user.last_daily === today) {
      return bot.editMessageText(
        `⏳ *Missão diária já recebida!*\n\nVolta amanhã para mais €0.01.`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
      );
    }
    const bonus = 0.01;
    await supabase.from('users').update({
      balance: (parseFloat(user.balance) + bonus).toFixed(4),
      last_daily: today,
    }).eq('id', user.id);
    await supabase.from('transactions').insert({ user_id: user.id, type: 'daily_bonus', amount: bonus, note: 'Missão diária' });
    return bot.editMessageText(
      `🎯 *Missão diária concluída!*\n\n💶 *+€${bonus}* adicionados ao teu saldo!\n\nVolta amanhã para repetir.`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
    );
  }

  // ════════════════════════════════════════════════════════════
  //  PERFIL
  // ════════════════════════════════════════════════════════════
  if (data === 'menu_profile') {
    const roleLabel = { executor: '👷 Executor', advertiser: '📢 Anunciante', admin: '🛡️ Admin' }[user.role] || user.role;
    const text =
      `👤 *Meu Perfil*\n\n` +
      `🆔 Telegram ID: \`${userId}\`\n` +
      `🎭 Role: ${roleLabel}\n` +
      `💶 Saldo EUR: €${parseFloat(user.balance).toFixed(2)}\n` +
      `💎 Saldo TON: ${parseFloat(user.ton_balance || 0).toFixed(4)} TON\n` +
      `👥 Referências: ${user.referral_count || 0}\n\n` +
      `_Podes sacar TON com 25+ referências_`;

    const btns = [
      [{ text: '💎 Sacar TON', callback_data: 'withdraw_ton' }],
    ];
    if (user.role === 'executor') {
      btns.push([{ text: '🚀 Tornar-me Anunciante', callback_data: 'upgrade_advertiser' }]);
    }
    btns.push([{ text: '⬅️ Voltar', callback_data: 'menu_back' }]);

    return bot.editMessageText(text, {
      chat_id: chatId, message_id: msgId,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: btns },
    });
  }

  // ── Upgrade para Anunciante ─────────────────────────────────
  if (data === 'upgrade_advertiser') {
    await supabase.from('users').update({ role: 'advertiser' }).eq('telegram_id', String(userId));
    return bot.editMessageText(
      `🎉 *Conta atualizada para Anunciante!*\n\nAgora podes criar e gerir tarefas.`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '🏠 Menu', callback_data: 'menu_back' }]] } }
    );
  }

  // ════════════════════════════════════════════════════════════
  //  REFERÊNCIAS
  // ════════════════════════════════════════════════════════════
  if (data === 'menu_referral') {
    const me = await bot.getMe();
    const link = `https://t.me/${me.username}?start=${userId}`;
    const text =
      `👥 *Sistema de Referências*\n\n` +
      `💎 Ganhas *0.01 TON* por cada novo utilizador.\n\n` +
      `🔗 O teu link:\n\`${link}\`\n\n` +
      `📊 Total de referências: *${user.referral_count || 0}*\n` +
      `💰 Saldo TON acumulado: *${parseFloat(user.ton_balance || 0).toFixed(4)} TON*\n\n` +
      `_Mínimo para sacar: 25 referências_`;
    return bot.editMessageText(text, {
      chat_id: chatId, message_id: msgId,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '💎 Sacar TON', callback_data: 'withdraw_ton' }],
          [{ text: '⬅️ Voltar', callback_data: 'menu_back' }],
        ],
      },
    });
  }

  // ── SACAR TON ───────────────────────────────────────────────
  if (data === 'withdraw_ton') {
    if ((user.referral_count || 0) < 25) {
      return bot.editMessageText(
        `❌ Precisas de pelo menos *25 referências* para sacar.\n\nActualmente tens *${user.referral_count || 0}* referências.`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn('menu_referral') }
      );
    }
    const tonAmt = parseFloat(user.ton_balance || 0);
    if (tonAmt < 0.01) {
      return bot.editMessageText(`❌ Saldo TON insuficiente (${tonAmt.toFixed(4)} TON).`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn('menu_profile') });
    }
    const ok = await transferToUser(userId, tonAmt, 'Saque de referências TaskMarket');
    if (!ok) {
      return bot.editMessageText(`❌ Erro ao processar transferência. Tenta novamente mais tarde.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn('menu_profile') });
    }
    await supabase.from('users').update({ ton_balance: 0 }).eq('telegram_id', String(userId));
    await supabase.from('transactions').insert({ user_id: user.id, type: 'ton_withdrawal', amount: tonAmt, note: 'Saque via xRocket' });
    return bot.editMessageText(
      `✅ *${tonAmt.toFixed(4)} TON* enviados para a tua carteira via xRocket!`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn('menu_profile') }
    );
  }

  // ════════════════════════════════════════════════════════════
  //  DEPOSITAR
  // ════════════════════════════════════════════════════════════
  if (data === 'menu_deposit') {
    return bot.editMessageText(
      `💰 *Depositar Fundos*\n\nEscolhe o valor a depositar em TON.\nTaxa de conversão: *1 TON = €${TON_TO_EUR}*`,
      {
        chat_id: chatId, message_id: msgId,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: `0.5 TON (~€${(0.5*TON_TO_EUR).toFixed(2)})`, callback_data: 'deposit_0.5' },
             { text: `1 TON (~€${(1*TON_TO_EUR).toFixed(2)})`,     callback_data: 'deposit_1'   }],
            [{ text: `2 TON (~€${(2*TON_TO_EUR).toFixed(2)})`,     callback_data: 'deposit_2'   },
             { text: `5 TON (~€${(5*TON_TO_EUR).toFixed(2)})`,     callback_data: 'deposit_5'   }],
            [{ text: `10 TON (~€${(10*TON_TO_EUR).toFixed(2)})`,   callback_data: 'deposit_10'  }],
            [{ text: '⬅️ Voltar', callback_data: 'menu_back' }],
          ],
        },
      }
    );
  }

  if (data.startsWith('deposit_')) {
    const amtTon = parseFloat(data.split('_')[1]);
    let invoice;
    try {
      invoice = await createInvoice(amtTon, `Depósito TaskMarket — ${amtTon} TON`, `deposit_${user.id}`);
    } catch (e) {
      return bot.editMessageText(`❌ Erro ao gerar invoice: ${e.message}`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn('menu_deposit') });
    }
    await supabase.from('deposit_invoices').insert({
      user_id: user.id, invoice_id: invoice.invoice_id, amount_ton: amtTon, status: 'pending',
    });
    return bot.editMessageText(
      `🧾 *Invoice gerada!*\n\n` +
      `💎 Valor: *${amtTon} TON* (~€${(amtTon*TON_TO_EUR).toFixed(2)})\n` +
      `🆔 Invoice ID: \`${invoice.invoice_id}\`\n\n` +
      `Clica no botão abaixo para pagar via xRocket.\nO saldo é creditado automaticamente após pagamento.`,
      {
        chat_id: chatId, message_id: msgId,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '💳 Pagar com xRocket', url: invoice.pay_url }],
            [{ text: '🔄 Verificar Pagamento', callback_data: `check_${invoice.invoice_id}` }],
            [{ text: '⬅️ Voltar', callback_data: 'menu_back' }],
          ],
        },
      }
    );
  }

  // ── VERIFICAR PAGAMENTO ─────────────────────────────────────
  if (data.startsWith('check_')) {
    const invoiceId = data.replace('check_', '');
    const status    = await getInvoiceStatus(invoiceId);

    if (status === 'paid') {
      const { data: inv } = await supabase.from('deposit_invoices').select('*, users(balance)').eq('invoice_id', invoiceId).single();
      if (inv && inv.status !== 'paid') {
        const eurAmt = (parseFloat(inv.amount_ton) * TON_TO_EUR).toFixed(4);
        await supabase.from('deposit_invoices').update({ status: 'paid', paid_at: new Date() }).eq('invoice_id', invoiceId);
        await supabase.from('users').update({ balance: (parseFloat(inv.users.balance) + parseFloat(eurAmt)).toFixed(4) }).eq('id', inv.user_id);
        await supabase.from('transactions').insert({ user_id: inv.user_id, type: 'deposit', amount: eurAmt, note: `Depósito ${inv.amount_ton} TON` });
      }
      return bot.editMessageText(
        `✅ *Pagamento confirmado!*\n\n💶 Saldo creditado com sucesso.`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
      );
    }
    if (status === 'expired') {
      await supabase.from('deposit_invoices').update({ status: 'expired' }).eq('invoice_id', invoiceId);
      return bot.editMessageText(`⏰ Invoice expirada. Cria um novo depósito.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn('menu_deposit') });
    }
    return bot.editMessageText(
      `⏳ Pagamento ainda pendente.\n\nAguarda alguns segundos e verifica novamente.`,
      {
        chat_id: chatId, message_id: msgId,
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔄 Verificar Novamente', callback_data: `check_${invoiceId}` }],
            [{ text: '⬅️ Voltar', callback_data: 'menu_back' }],
          ],
        },
      }
    );
  }

  // ════════════════════════════════════════════════════════════
  //  VER TAREFAS — com paginação e filtros
  // ════════════════════════════════════════════════════════════
  if (data === 'menu_tasks') {
    const { tasks, total, pages } = await getTasksPage(0, 'open');
    if (!tasks.length) {
      return bot.editMessageText(`📋 Não há tarefas disponíveis de momento.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn() });
    }
    return bot.editMessageText(
      `📋 *Tarefas* (${total} total):\n_Clica numa tarefa para ver detalhes_`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: buildTaskListKeyboard(tasks, 0, pages, 'open', 'browse') }
    );
  }

  // ── Filtro / Paginação de tarefas (browse) ──────────────────
  if (data.startsWith('filter_browse_')) {
    // filter_browse_{status}_{page}
    const parts      = data.split('_');
    const filterStatus = parts[2];
    const page       = parseInt(parts[3]) || 0;
    const { tasks, total, pages } = await getTasksPage(page, filterStatus);
    if (!tasks.length) {
      return bot.editMessageText(`📋 Nenhuma tarefa neste filtro.`,
        { chat_id: chatId, message_id: msgId,
          reply_markup: buildTaskListKeyboard([], page, 0, filterStatus, 'browse') });
    }
    return bot.editMessageText(
      `📋 *Tarefas* (${total} total):\n_Filtro: ${statusLabel(filterStatus)}_`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: buildTaskListKeyboard(tasks, page, pages, filterStatus, 'browse') }
    );
  }

  // ════════════════════════════════════════════════════════════
  //  MINHAS TAREFAS (Anunciante) — com paginação e filtros
  // ════════════════════════════════════════════════════════════
  if (data === 'menu_my_tasks') {
    const { tasks, total, pages } = await getTasksPage(0, 'all', user.id);
    if (!tasks.length) {
      return bot.editMessageText(`📊 Não tens tarefas criadas.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn() });
    }
    return bot.editMessageText(
      `📊 *Minhas Tarefas* (${total} total):`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: buildTaskListKeyboard(tasks, 0, pages, 'all', 'my_tasks') }
    );
  }

  // ── Filtro / Paginação minhas tarefas ───────────────────────
  if (data.startsWith('filter_my_tasks_')) {
    const parts        = data.split('_');
    const filterStatus = parts[3];
    const page         = parseInt(parts[4]) || 0;
    const { tasks, total, pages } = await getTasksPage(page, filterStatus, user.id);
    if (!tasks.length) {
      return bot.editMessageText(`📊 Nenhuma tarefa neste filtro.`,
        { chat_id: chatId, message_id: msgId,
          reply_markup: buildTaskListKeyboard([], page, 0, filterStatus, 'my_tasks') });
    }
    return bot.editMessageText(
      `📊 *Minhas Tarefas* (${total} total):\n_Filtro: ${statusLabel(filterStatus)}_`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: buildTaskListKeyboard(tasks, page, pages, filterStatus, 'my_tasks') }
    );
  }

  // ── VER DETALHE DE TAREFA ───────────────────────────────────
  if (data.startsWith('task_view_')) {
    const taskId = parseInt(data.split('_')[2]);
    const { data: task } = await supabase.from('tasks').select('*, users!advertiser_id(username)').eq('id', taskId).single();
    if (!task) return;

    const isOwner    = task.advertiser_id === user.id;
    const isExecutor = task.executor_id   === user.id;

    const text =
      `📌 *Tarefa #${task.id}*\n\n` +
      `📝 ${task.title}\n` +
      `${task.description ? `📄 ${task.description}\n` : ''}` +
      `💶 Recompensa: *€${parseFloat(task.reward).toFixed(2)}*\n` +
      `⏰ Prazo: ${task.deadline || 'Sem prazo'}\n` +
      `📊 Estado: *${statusLabel(task.status)}*`;

    const buttons = [];
    if (task.status === 'open' && !isOwner) {
      buttons.push([{ text: '✅ Aceitar Tarefa', callback_data: `task_accept_${taskId}` }]);
    }
    if (task.status === 'in_progress' && isExecutor) {
      buttons.push([{ text: '📤 Submeter Conclusão', callback_data: `task_done_${taskId}` }]);
    }
    if (task.status === 'pending_review' && isOwner) {
      buttons.push([
        { text: '✅ Aprovar', callback_data: `task_approve_${taskId}` },
        { text: '❌ Rejeitar', callback_data: `task_reject_${taskId}` },
      ]);
    }
    // Botão de disputa — executor ou anunciante quando tarefa em progresso ou revisão
    if (['in_progress', 'pending_review'].includes(task.status) && (isExecutor || isOwner)) {
      buttons.push([{ text: '⚖️ Abrir Disputa', callback_data: `dispute_open_${taskId}` }]);
    }
    if (isOwner && task.status === 'open') {
      buttons.push([{ text: '🗑️ Cancelar Tarefa', callback_data: `task_cancel_${taskId}` }]);
    }
    if (user.role === 'admin' && !['completed','cancelled'].includes(task.status)) {
      buttons.push([{ text: '🛑 Forçar Cancelar (Admin)', callback_data: `task_cancel_${taskId}` }]);
    }
    buttons.push([{ text: '⬅️ Voltar', callback_data: isOwner ? 'menu_my_tasks' : 'menu_tasks' }]);

    return bot.editMessageText(text, {
      chat_id: chatId, message_id: msgId,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: buttons },
    });
  }

  // ── ACEITAR TAREFA ──────────────────────────────────────────
  if (data.startsWith('task_accept_')) {
    const taskId = parseInt(data.split('_')[2]);
    const { data: task } = await supabase.from('tasks').select('*').eq('id', taskId).single();
    if (!task || task.status !== 'open') {
      return bot.editMessageText(`❌ Esta tarefa já não está disponível.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn('menu_tasks') });
    }
    if (task.advertiser_id === user.id) {
      return bot.editMessageText(`❌ Não podes aceitar a tua própria tarefa.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn('menu_tasks') });
    }
    await supabase.from('tasks').update({ status: 'in_progress', executor_id: user.id }).eq('id', taskId);
    // Notificar anunciante
    const { data: advertiser } = await supabase.from('users').select('telegram_id').eq('id', task.advertiser_id).single();
    if (advertiser) {
      bot.sendMessage(advertiser.telegram_id,
        `🔔 A tua tarefa *#${taskId} "${task.title}"* foi aceite por @${query.from.username || userId}!`,
        { parse_mode: 'Markdown' }
      ).catch(() => null);
    }
    return bot.editMessageText(
      `✅ *Tarefa aceite!*\n\nTarefa: *${task.title}*\nRecompensa: €${parseFloat(task.reward).toFixed(2)}\n\nQuando concluíres, volta aqui para submeter.`,
      {
        chat_id: chatId, message_id: msgId,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '📤 Submeter Conclusão', callback_data: `task_done_${taskId}` }],
            [{ text: '⬅️ Menu', callback_data: 'menu_back' }],
          ],
        },
      }
    );
  }

  // ── SUBMETER CONCLUSÃO ──────────────────────────────────────
  if (data.startsWith('task_done_')) {
    const taskId = parseInt(data.split('_')[2]);
    const { data: task } = await supabase.from('tasks').select('*').eq('id', taskId).single();
    if (!task || task.executor_id !== user.id || task.status !== 'in_progress') {
      return bot.editMessageText(`❌ Operação inválida.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn('menu_tasks') });
    }
    await supabase.from('tasks').update({ status: 'pending_review' }).eq('id', taskId);
    // Notificar anunciante
    const { data: advertiser } = await supabase.from('users').select('telegram_id').eq('id', task.advertiser_id).single();
    if (advertiser) {
      bot.sendMessage(advertiser.telegram_id,
        `📩 A tarefa *#${taskId} "${task.title}"* foi submetida para revisão!\n\nUsa os botões abaixo para aprovar ou rejeitar:`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [[
              { text: '✅ Aprovar', callback_data: `task_approve_${taskId}` },
              { text: '❌ Rejeitar', callback_data: `task_reject_${taskId}` },
            ]],
          },
        }
      ).catch(() => null);
    }
    return bot.editMessageText(
      `📤 *Conclusão submetida!*\n\nAguarda a aprovação do anunciante para receber o pagamento.`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
    );
  }

  // ── APROVAR TAREFA ──────────────────────────────────────────
  if (data.startsWith('task_approve_')) {
    const taskId = parseInt(data.split('_')[2]);
    const { data: task } = await supabase.from('tasks').select('*').eq('id', taskId).single();
    if (!task || task.advertiser_id !== user.id || task.status !== 'pending_review') {
      return bot.editMessageText(`❌ Operação inválida.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn() });
    }
    const { error } = await supabase.rpc('pay_executor', { task_id: taskId });
    if (error) {
      const { data: executor } = await supabase.from('users').select('balance').eq('id', task.executor_id).single();
      if (executor) {
        await supabase.from('users').update({
          balance: (parseFloat(executor.balance) + parseFloat(task.reward)).toFixed(4),
        }).eq('id', task.executor_id);
        await supabase.from('transactions').insert({
          user_id: task.executor_id, type: 'receipt', amount: task.reward, task_id: taskId, note: 'Pagamento por tarefa concluída',
        });
      }
    }
    await supabase.from('tasks').update({ status: 'completed' }).eq('id', taskId);
    // Notificar executor
    const { data: executor } = await supabase.from('users').select('telegram_id').eq('id', task.executor_id).single();
    if (executor) {
      bot.sendMessage(executor.telegram_id,
        `🎉 *Parabéns!* A tua tarefa *#${taskId} "${task.title}"* foi aprovada!\n\n💶 *€${parseFloat(task.reward).toFixed(2)}* creditados no teu saldo.`,
        { parse_mode: 'Markdown' }
      ).catch(() => null);
    }
    return bot.editMessageText(
      `✅ *Tarefa aprovada!*\n\n💶 €${parseFloat(task.reward).toFixed(2)} pagos ao executor.`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
    );
  }

  // ── REJEITAR TAREFA ─────────────────────────────────────────
  if (data.startsWith('task_reject_')) {
    const taskId = parseInt(data.split('_')[2]);
    const { data: task } = await supabase.from('tasks').select('*').eq('id', taskId).single();
    if (!task || task.advertiser_id !== user.id || task.status !== 'pending_review') {
      return bot.editMessageText(`❌ Operação inválida.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn() });
    }
    await supabase.from('tasks').update({ status: 'in_progress' }).eq('id', taskId);
    // Notificar executor
    const { data: executor } = await supabase.from('users').select('telegram_id').eq('id', task.executor_id).single();
    if (executor) {
      bot.sendMessage(executor.telegram_id,
        `⚠️ A tua submissão para a tarefa *#${taskId} "${task.title}"* foi *rejeitada*.\n\nCorrige e resubmete.`,
        { parse_mode: 'Markdown' }
      ).catch(() => null);
    }
    return bot.editMessageText(
      `❌ Submissão rejeitada. O executor foi notificado para corrigir.`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
    );
  }

  // ── CANCELAR TAREFA ─────────────────────────────────────────
  if (data.startsWith('task_cancel_')) {
    const taskId = parseInt(data.split('_')[2]);
    const { data: task } = await supabase.from('tasks').select('*').eq('id', taskId).single();
    if (!task || (task.advertiser_id !== user.id && user.role !== 'admin')) {
      return bot.editMessageText(`❌ Sem permissão.`,
        { chat_id: chatId, message_id: msgId, reply_markup: backBtn() });
    }
    const { data: advertiserUser } = await supabase.from('users').select('balance').eq('id', task.advertiser_id).single();
    if (advertiserUser) {
      await supabase.from('users').update({
        balance: (parseFloat(advertiserUser.balance) + parseFloat(task.reward)).toFixed(4),
      }).eq('id', task.advertiser_id);
    }
    await supabase.from('tasks').update({ status: 'cancelled' }).eq('id', taskId);
    await supabase.from('transactions').insert({ user_id: task.advertiser_id, type: 'receipt', amount: task.reward, task_id: taskId, note: 'Devolução por cancelamento' });
    // Notificar executor se havia um
    if (task.executor_id) {
      const { data: executor } = await supabase.from('users').select('telegram_id').eq('id', task.executor_id).single();
      if (executor) {
        bot.sendMessage(executor.telegram_id,
          `🗑️ A tarefa *#${taskId} "${task.title}"* foi cancelada pelo anunciante.`,
          { parse_mode: 'Markdown' }
        ).catch(() => null);
      }
    }
    return bot.editMessageText(
      `🗑️ Tarefa *#${taskId}* cancelada.\n\n💶 €${parseFloat(task.reward).toFixed(2)} devolvidos ao anunciante.`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
    );
  }

  // ════════════════════════════════════════════════════════════
  //  DISPUTAS — abertura pelo utilizador
  // ════════════════════════════════════════════════════════════
  if (data.startsWith('dispute_open_')) {
    const taskId = parseInt(data.split('_')[2]);
    // Verificar se já existe disputa aberta para esta tarefa
    const { data: existing } = await supabase
      .from('disputes').select('id').eq('task_id', taskId).eq('status', 'open').single();
    if (existing) {
      return bot.editMessageText(
        `⚖️ Já existe uma disputa aberta para esta tarefa (#${existing.id}).\n\nAguarda a resolução pelo admin.`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
      );
    }
    disputeState[chatId] = { taskId };
    return bot.editMessageText(
      `⚖️ *Abrir Disputa — Tarefa #${taskId}*\n\n📝 Descreve o motivo da disputa:`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
    );
  }

  // ── CRIAR TAREFA (início do wizard) ─────────────────────────
  if (data === 'menu_create') {
    if (parseFloat(user.balance) <= 0) {
      return bot.editMessageText(
        `❌ Saldo insuficiente para criar tarefas.\n\nDeposita fundos primeiro.`,
        {
          chat_id: chatId, message_id: msgId,
          reply_markup: {
            inline_keyboard: [
              [{ text: '💰 Depositar', callback_data: 'menu_deposit' }],
              [{ text: '⬅️ Voltar', callback_data: 'menu_back' }],
            ],
          },
        }
      );
    }
    wizards[chatId] = { step: 'title', data: {} };
    return bot.editMessageText(
      `➕ *Criar Tarefa* — Passo 1/4\n\n📝 Escreve o *título* da tarefa:`,
      { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn() }
    );
  }
});

// ════════════════════════════════════════════════════════════════
//  MENSAGENS DE TEXTO — wizard tarefa + wizard disputa
// ════════════════════════════════════════════════════════════════
bot.on('message', async (msg) => {
  if (msg.text && msg.text.startsWith('/')) return;
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const text   = msg.text?.trim();
  if (!text) return;

  // ── Wizard de disputa ─────────────────────────────────────
  const dState = disputeState[chatId];
  if (dState) {
    delete disputeState[chatId];
    const user = await getUser(userId);
    if (!user) return;

    const { data: task } = await supabase.from('tasks').select('*').eq('id', dState.taskId).single();
    if (!task) return bot.sendMessage(chatId, `❌ Tarefa não encontrada.`);

    const { data: dispute } = await supabase.from('disputes').insert({
      task_id:   dState.taskId,
      opener_id: user.id,
      reason:    text,
      status:    'open',
    }).select().single();

    // Notificar todos os admins
    for (const adminId of ADMINS) {
      bot.sendMessage(adminId,
        `⚖️ *Nova Disputa #${dispute.id}*\n\n` +
        `📌 Tarefa: *#${task.id} "${task.title}"*\n` +
        `👤 Aberta por: @${msg.from.username || userId}\n` +
        `📝 Motivo: _${text}_`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [[{ text: '🔍 Ver Disputa', callback_data: `dispute_view_${dispute.id}` }]],
          },
        }
      ).catch(() => null);
    }

    return bot.sendMessage(chatId,
      `✅ *Disputa #${dispute.id} aberta!*\n\nO admin foi notificado e irá resolver em breve.`,
      { parse_mode: 'Markdown', reply_markup: mainMenu(user.role) }
    );
  }

  // ── Wizard de criação de tarefa ──────────────────────────
  const wizard = wizards[chatId];
  if (!wizard) return;

  if (wizard.step === 'title') {
    wizard.data.title = text;
    wizard.step = 'description';
    return bot.sendMessage(chatId,
      `➕ *Criar Tarefa* — Passo 2/4\n\n📄 Escreve a *descrição* (ou envia \"-\" para ignorar):`,
      { parse_mode: 'Markdown' }
    );
  }
  if (wizard.step === 'description') {
    wizard.data.description = text === '-' ? null : text;
    wizard.step = 'reward';
    return bot.sendMessage(chatId,
      `➕ *Criar Tarefa* — Passo 3/4\n\n💶 Qual a *recompensa* em EUR? (ex: 5.00)`,
      { parse_mode: 'Markdown' }
    );
  }
  if (wizard.step === 'reward') {
    const reward = parseFloat(text.replace(',', '.'));
    if (isNaN(reward) || reward <= 0) {
      return bot.sendMessage(chatId, `❌ Valor inválido. Escreve um número positivo (ex: 5.00)`);
    }
    const user = await getUser(userId);
    if (!user || parseFloat(user.balance) < reward) {
      return bot.sendMessage(chatId,
        `❌ Saldo insuficiente! O teu saldo é €${parseFloat(user?.balance || 0).toFixed(2)} e a recompensa é €${reward.toFixed(2)}.`
      );
    }
    wizard.data.reward = reward;
    wizard.step = 'deadline';
    return bot.sendMessage(chatId,
      `➕ *Criar Tarefa* — Passo 4/4\n\n⏰ Qual o *prazo*? (ex: "24h", "3 dias", "-" para sem prazo)`,
      { parse_mode: 'Markdown' }
    );
  }
  if (wizard.step === 'deadline') {
    wizard.data.deadline = text === '-' ? null : text;
    const w = wizard.data;
    delete wizards[chatId];
    const user = await getUser(userId);
    if (!user) return;
    const newBal = (parseFloat(user.balance) - w.reward).toFixed(4);
    await supabase.from('users').update({ balance: newBal }).eq('id', user.id);
    const { data: task } = await supabase.from('tasks').insert({
      advertiser_id: user.id, title: w.title, description: w.description,
      reward: w.reward, deadline: w.deadline, status: 'open',
    }).select().single();
    await supabase.from('transactions').insert({ user_id: user.id, type: 'payment', amount: w.reward, task_id: task.id, note: 'Escrow para tarefa' });
    return bot.sendMessage(chatId,
      `🎉 *Tarefa criada com sucesso!*\n\n` +
      `🆔 ID: *#${task.id}*\n` +
      `📝 Título: ${task.title}\n` +
      `💶 Recompensa: €${parseFloat(task.reward).toFixed(2)} (em escrow)\n` +
      `⏰ Prazo: ${task.deadline || 'Sem prazo'}`,
      { parse_mode: 'Markdown', reply_markup: mainMenu(user.role) }
    );
  }
});

// ════════════════════════════════════════════════════════════════
//  RESOLVER DISPUTA — helper compartilhado
// ════════════════════════════════════════════════════════════════
async function resolveDispute(disputeId, winner, chatId, msgId) {
  const { data: dispute } = await supabase
    .from('disputes')
    .select('*, tasks(*), users!opener_id(telegram_id)')
    .eq('id', disputeId)
    .single();

  if (!dispute) return;
  const task = dispute.tasks;

  if (winner === 'executor') {
    // Pagar executor
    const { data: executor } = await supabase.from('users').select('balance,telegram_id').eq('id', task.executor_id).single();
    if (executor) {
      await supabase.from('users').update({
        balance: (parseFloat(executor.balance) + parseFloat(task.reward)).toFixed(4),
      }).eq('id', task.executor_id);
      await supabase.from('transactions').insert({
        user_id: task.executor_id, type: 'receipt', amount: task.reward, task_id: task.id, note: 'Pagamento via disputa',
      });
      bot.sendMessage(executor.telegram_id,
        `⚖️ *Disputa #${disputeId} resolvida a teu favor!*\n\n💶 €${parseFloat(task.reward).toFixed(2)} creditados no teu saldo.`,
        { parse_mode: 'Markdown' }
      ).catch(() => null);
    }
    // Notificar anunciante
    const { data: advertiserUser } = await supabase.from('users').select('telegram_id').eq('id', task.advertiser_id).single();
    if (advertiserUser) {
      bot.sendMessage(advertiserUser.telegram_id,
        `⚖️ *Disputa #${disputeId}* foi resolvida pelo admin a favor do executor.`,
        { parse_mode: 'Markdown' }
      ).catch(() => null);
    }
  } else {
    // Devolver ao anunciante
    const { data: advertiserUser } = await supabase.from('users').select('balance,telegram_id').eq('id', task.advertiser_id).single();
    if (advertiserUser) {
      await supabase.from('users').update({
        balance: (parseFloat(advertiserUser.balance) + parseFloat(task.reward)).toFixed(4),
      }).eq('id', task.advertiser_id);
      await supabase.from('transactions').insert({
        user_id: task.advertiser_id, type: 'receipt', amount: task.reward, task_id: task.id, note: 'Reembolso via disputa',
      });
      bot.sendMessage(advertiserUser.telegram_id,
        `⚖️ *Disputa #${disputeId} resolvida a teu favor!*\n\n💶 €${parseFloat(task.reward).toFixed(2)} devolvidos ao teu saldo.`,
        { parse_mode: 'Markdown' }
      ).catch(() => null);
    }
    // Notificar executor
    if (task.executor_id) {
      const { data: executorUser } = await supabase.from('users').select('telegram_id').eq('id', task.executor_id).single();
      if (executorUser) {
        bot.sendMessage(executorUser.telegram_id,
          `⚖️ *Disputa #${disputeId}* foi resolvida pelo admin a favor do anunciante.`,
          { parse_mode: 'Markdown' }
        ).catch(() => null);
      }
    }
  }

  await supabase.from('disputes').update({ status: 'resolved', resolved_in_favor_of: winner }).eq('id', disputeId);
  await supabase.from('tasks').update({ status: 'cancelled' }).eq('id', task.id);

  return bot.editMessageText(
    `✅ *Disputa #${disputeId} resolvida.*\n\nDecisão: *${winner === 'executor' ? 'Executor pago' : 'Reembolso ao anunciante'}*`,
    { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: backBtn('admin_disputes') }
  );
}

// ════════════════════════════════════════════════════════════════
//  NOTIFICAÇÕES AUTOMÁTICAS — tarefas em revisão sem resposta
//  (a cada 1h — lembra anunciante que tem tarefa pendente)
// ════════════════════════════════════════════════════════════════
const REVIEW_REMINDER_HOURS = 24;
setInterval(async () => {
  const cutoff = new Date(Date.now() - REVIEW_REMINDER_HOURS * 60 * 60 * 1000).toISOString();
  const { data: staleTasks } = await supabase
    .from('tasks')
    .select('id, title, reward, advertiser_id, users!advertiser_id(telegram_id)')
    .eq('status', 'pending_review')
    .lt('updated_at', cutoff);

  if (!staleTasks) return;
  for (const task of staleTasks) {
    const adTelegramId = task.users?.telegram_id;
    if (!adTelegramId) continue;
    bot.sendMessage(adTelegramId,
      `⏰ *Lembrete!* A tarefa *#${task.id} "${task.title}"* está à espera da tua aprovação há mais de ${REVIEW_REMINDER_HOURS}h.\n\nRevê a submissão e aprova ou rejeita.`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ Aprovar', callback_data: `task_approve_${task.id}` },
            { text: '❌ Rejeitar', callback_data: `task_reject_${task.id}` },
          ]],
        },
      }
    ).catch(() => null);
  }
}, 60 * 60 * 1000); // cada hora

// ════════════════════════════════════════════════════════════════
//  AUTO-POLLING DE INVOICES PENDENTES (a cada 30s)
// ════════════════════════════════════════════════════════════════
setInterval(async () => {
  const { data: pending } = await supabase
    .from('deposit_invoices')
    .select('*, users(telegram_id, balance)')
    .eq('status', 'pending');
  if (!pending) return;
  for (const inv of pending) {
    const status = await getInvoiceStatus(inv.invoice_id).catch(() => null);
    if (!status) continue;
    if (status === 'paid') {
      const eurAmt = (parseFloat(inv.amount_ton) * TON_TO_EUR).toFixed(4);
      await supabase.from('deposit_invoices').update({ status: 'paid', paid_at: new Date() }).eq('invoice_id', inv.invoice_id);
      const newBal = (parseFloat(inv.users.balance) + parseFloat(eurAmt)).toFixed(4);
      await supabase.from('users').update({ balance: newBal }).eq('telegram_id', inv.users.telegram_id);
      await supabase.from('transactions').insert({ user_id: inv.user_id, type: 'deposit', amount: eurAmt, note: `Depósito ${inv.amount_ton} TON via xRocket` });
      bot.sendMessage(inv.users.telegram_id,
        `✅ *Depósito confirmado!*\n\n💶 €${eurAmt} adicionados ao teu saldo.\n_${inv.amount_ton} TON recebidos via xRocket_`,
        { parse_mode: 'Markdown', reply_markup: executorMenu() }
      ).catch(() => null);
    }
    if (status === 'expired') {
      await supabase.from('deposit_invoices').update({ status: 'expired' }).eq('invoice_id', inv.invoice_id);
    }
  }
}, 30_000);

// ════════════════════════════════════════════════════════════════
//  HELPERS EXTRA
// ════════════════════════════════════════════════════════════════
function statusLabel(s) {
  return {
    open:           '🟢 Aberta',
    in_progress:    '🔵 Em Progresso',
    pending_review: '🟡 A Rever',
    completed:      '✅ Concluída',
    cancelled:      '❌ Cancelada',
    all:            '🔍 Todas',
  }[s] || s;
}

process.on('SIGINT',  () => { bot.stopPolling(); process.exit(); });
process.on('SIGTERM', () => { bot.stopPolling(); process.exit(); });

console.log('🚀 TaskMarket Bot iniciado — Paginação · Filtros · Disputas · Notificações');
