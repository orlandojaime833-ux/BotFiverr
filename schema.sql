-- ════════════════════════════════════════════════════════════════
--  TaskMarket — Schema Supabase (corre no SQL Editor)
-- ════════════════════════════════════════════════════════════════

-- USERS
CREATE TABLE IF NOT EXISTS users (
  id              BIGSERIAL PRIMARY KEY,
  telegram_id     TEXT UNIQUE NOT NULL,
  username        TEXT,
  role            TEXT DEFAULT 'executor',   -- executor | advertiser | admin
  balance         NUMERIC(12,4) DEFAULT 0,
  ton_balance     NUMERIC(12,6) DEFAULT 0,
  referral_count  INTEGER DEFAULT 0,
  referred_by     BIGINT REFERENCES users(id),
  last_daily      TEXT,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- TASKS
CREATE TABLE IF NOT EXISTS tasks (
  id              BIGSERIAL PRIMARY KEY,
  advertiser_id   BIGINT REFERENCES users(id),
  executor_id     BIGINT REFERENCES users(id),
  title           TEXT NOT NULL,
  description     TEXT,
  reward          NUMERIC(12,4) NOT NULL,
  deadline        TEXT,
  status          TEXT DEFAULT 'open',       -- open | in_progress | pending_review | completed | cancelled
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()  -- usado para lembrete de revisão
);

-- Auto-actualiza updated_at ao mudar status
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$;
DROP TRIGGER IF EXISTS tasks_updated_at ON tasks;
CREATE TRIGGER tasks_updated_at
  BEFORE UPDATE ON tasks
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- TRANSACTIONS
CREATE TABLE IF NOT EXISTS transactions (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT REFERENCES users(id),
  task_id    BIGINT REFERENCES tasks(id),
  type       TEXT,   -- deposit | payment | receipt | ton_withdrawal | daily_bonus
  amount     NUMERIC(12,4),
  note       TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- DEPOSIT INVOICES
CREATE TABLE IF NOT EXISTS deposit_invoices (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT REFERENCES users(id),
  invoice_id  TEXT UNIQUE NOT NULL,
  amount_ton  NUMERIC(12,6),
  status      TEXT DEFAULT 'pending',  -- pending | paid | expired
  paid_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- REFERRALS
CREATE TABLE IF NOT EXISTS referrals (
  id                BIGSERIAL PRIMARY KEY,
  referrer_id       BIGINT REFERENCES users(id),
  referred_telegram TEXT,
  ton_credited      NUMERIC(12,6),
  created_at        TIMESTAMPTZ DEFAULT NOW()
);

-- DISPUTES  (NOVO)
CREATE TABLE IF NOT EXISTS disputes (
  id                    BIGSERIAL PRIMARY KEY,
  task_id               BIGINT REFERENCES tasks(id),
  opener_id             BIGINT REFERENCES users(id),   -- quem abriu a disputa
  reason                TEXT NOT NULL,
  status                TEXT DEFAULT 'open',            -- open | resolved | rejected
  resolved_in_favor_of  TEXT,                           -- 'executor' | 'advertiser'
  created_at            TIMESTAMPTZ DEFAULT NOW()
);

-- ════════════════════════════════════════════════════════════════
--  MIGRAÇÕES (se já tinhas tabelas antigas)
-- ════════════════════════════════════════════════════════════════
-- ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'executor';
-- ALTER TABLE users ADD COLUMN IF NOT EXISTS last_daily TEXT;
-- ALTER TABLE users ADD COLUMN IF NOT EXISTS ton_balance NUMERIC(12,6) DEFAULT 0;
-- ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_count INTEGER DEFAULT 0;
-- ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by BIGINT;
-- ALTER TABLE tasks ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- ════════════════════════════════════════════════════════════════
--  RPC pay_executor (opcional — o bot tem fallback manual)
-- ════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION pay_executor(task_id BIGINT)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  t tasks%ROWTYPE;
BEGIN
  SELECT * INTO t FROM tasks WHERE id = task_id;
  UPDATE users SET balance = balance + t.reward WHERE id = t.executor_id;
  INSERT INTO transactions(user_id, task_id, type, amount, note)
    VALUES (t.executor_id, task_id, 'receipt', t.reward, 'Pagamento por tarefa concluída');
END;
$$;
