# 🤖 TaskMarket Bot — v3.0

Bot Telegram completo com sistema de tarefas, pagamentos xRocket (TON), roles e painel admin.

## 🚀 Instalação

```bash
npm install
node bot.js
```

## 📋 Estrutura de Ficheiros

```
taskmarket-bot/
├── bot.js        ← Bot principal (tudo integrado)
├── .env          ← Variáveis de ambiente
├── package.json
└── schema.sql    ← Corre no Supabase SQL Editor
```

## ⚙️ Configuração

1. **Supabase**: Abre o SQL Editor e corre o conteúdo de `schema.sql`
2. **`.env`**: Já preenchido com as tuas credenciais
3. **Admin**: O teu Telegram ID `7991785009` já está como admin

## 🎭 Roles

| Role | Acesso |
|------|--------|
| `executor` | Ver tarefas, aceitar, submeter, missão diária, referências |
| `advertiser` | Criar tarefas, gerir as suas tarefas + tudo do executor |
| `admin` | Painel de admin + tudo |

### Mudar role via comando:
```
/setrole <telegram_id> <executor|advertiser|admin>
```

### Upgrade via bot:
- O utilizador pode clicar "🚀 Tornar-me Anunciante" no perfil

## 💰 Funcionalidades

- **Depósitos TON** via xRocket → converte para EUR automaticamente
- **Escrow** ao criar tarefas (saldo bloqueado até aprovação)
- **Fluxo completo**: Criação → Aceitar → Submeter → Aprovar/Rejeitar → Pagar
- **Referências**: 0.01 TON por cada novo utilizador, saque com 25+
- **Missão diária**: €0.01 por dia (anti-spam com cooldown 24h)
- **Auto-polling** de invoices pendentes a cada 30 segundos
- **Cancelamento** com devolução de escrow

## 🗄️ Tabelas Supabase

- `users` — utilizadores, saldos, roles
- `tasks` — tarefas com estado
- `transactions` — histórico financeiro
- `deposit_invoices` — invoices xRocket
- `referrals` — sistema de referências
