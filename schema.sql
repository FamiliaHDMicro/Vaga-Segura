-- Excursao App - schema D1 (SQLite)
-- Novo banco:  npx wrangler d1 execute excursao-db --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS excursions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  destination TEXT NOT NULL,
  date TEXT NOT NULL,
  departure_time TEXT NOT NULL,
  meeting_point TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  total_seats INTEGER NOT NULL CHECK (total_seats > 0),
  min_seats INTEGER NOT NULL CHECK (min_seats > 0),
  description TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '',
  docs_required TEXT NOT NULL DEFAULT 'RG',
  -- quem pagou tudo e nao embarcou: devolver o saldo ou reter (precisa estar claro no termo)
  noshow_policy TEXT NOT NULL DEFAULT 'refund_balance' CHECK (noshow_policy IN ('refund_balance','retain')),
  upfront_pct INTEGER NOT NULL DEFAULT 30 CHECK (upfront_pct BETWEEN 10 AND 50),   -- % cobrado como entrada
  deposit_hours INTEGER NOT NULL DEFAULT 48 CHECK (deposit_hours BETWEEN 6 AND 168), -- prazo para pagar a entrada
  balance_days INTEGER NOT NULL DEFAULT 5 CHECK (balance_days BETWEEN 2 AND 30),     -- saldo vence X dias antes
  deposit_deadline TEXT,       -- definido ao abrir as entradas
  balance_due_date TEXT,       -- definido ao confirmar a excursao
  organizer_name TEXT NOT NULL,
  organizer_contact TEXT NOT NULL,
  organizer_doc TEXT NOT NULL DEFAULT '',
  -- open = pre-reservas (sem cobranca) | deposit = entradas abertas | confirmed = minimo de entradas pagas, saldo aberto
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','deposit','confirmed','cancelled','completed')),
  created_at TEXT NOT NULL,
  CHECK (min_seats <= total_seats)
);

CREATE TABLE IF NOT EXISTS passengers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  whatsapp TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bookings (
  id TEXT PRIMARY KEY,
  excursion_id TEXT NOT NULL REFERENCES excursions(id),
  passenger_id TEXT NOT NULL REFERENCES passengers(id),
  seats INTEGER NOT NULL CHECK (seats BETWEEN 1 AND 10),
  total_cents INTEGER NOT NULL CHECK (total_cents > 0),
  deposit_cents INTEGER NOT NULL CHECK (deposit_cents > 0),
  balance_cents INTEGER NOT NULL CHECK (balance_cents >= 0),
  -- interested = pre-reserva sem pagar | awaiting_deposit = pode pagar a entrada | deposit_paid = falta o saldo
  -- paid = tudo pago (tem QR) | checked_in = embarcou | expired = perdeu a vaga | refund_needed = pagou fora das regras
  status TEXT NOT NULL DEFAULT 'interested'
    CHECK (status IN ('interested','awaiting_deposit','deposit_paid','paid','checked_in','expired','cancelled','refund_needed')),
  upfront_pct INTEGER NOT NULL,
  terms_json TEXT NOT NULL DEFAULT '',   -- termo de responsabilidade gravado no momento do aceite
  accepted_at TEXT,
  qr_token TEXT NOT NULL UNIQUE,
  access_key TEXT NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'pix',
  observation TEXT NOT NULL DEFAULT '',
  due_at TEXT,                           -- prazo da entrada (quando aplicavel)
  checkin_at TEXT,
  checkin_by TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  booking_id TEXT NOT NULL REFERENCES bookings(id),
  kind TEXT NOT NULL CHECK (kind IN ('deposit','balance')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  -- refund_due = pagamento fora das regras (duplicado, sem vaga): nao conta como recebido e deve ser devolvido
  status TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid','refund_due','refunded','refund_failed')),
  mp_payment_id TEXT,
  created_at TEXT NOT NULL,
  refunded_at TEXT
);

CREATE TABLE IF NOT EXISTS offline_sales (
  id TEXT PRIMARY KEY,
  excursion_id TEXT NOT NULL REFERENCES excursions(id),
  seats INTEGER NOT NULL CHECK (seats > 0),
  buyer_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- custos: planned = previsto (aparece no termo); paid = gasto real lancado (prestacao de contas)
CREATE TABLE IF NOT EXISTS cost_items (
  id TEXT PRIMARY KEY,
  excursion_id TEXT NOT NULL REFERENCES excursions(id),
  kind TEXT NOT NULL CHECK (kind IN ('planned','paid')),
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  supplier TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  prepay INTEGER NOT NULL DEFAULT 0,
  proof_url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cost_exc ON cost_items(excursion_id, kind);
CREATE INDEX IF NOT EXISTS idx_bookings_exc ON bookings(excursion_id, status);
CREATE INDEX IF NOT EXISTS idx_bookings_due ON bookings(status, due_at);
CREATE INDEX IF NOT EXISTS idx_payments_booking ON payments(booking_id, kind, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_mp ON payments(mp_payment_id) WHERE mp_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_offline_exc ON offline_sales(excursion_id);
CREATE INDEX IF NOT EXISTS idx_exc_status_date ON excursions(status, date);
