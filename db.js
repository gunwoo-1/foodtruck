// 데이터베이스(PostgreSQL / Amazon RDS) 연결, 스키마 생성, 초기 메뉴 등록
const fs = require('fs');
const { Pool, types } = require('pg');

// DATE 컬럼은 'YYYY-MM-DD' 문자열 그대로 사용 (시간대 변환으로 날짜가 밀리는 문제 방지)
types.setTypeParser(1082, (v) => v);
// COUNT/SUM 결과(bigint, numeric)를 숫자로 변환
types.setTypeParser(20, (v) => parseInt(v, 10));
types.setTypeParser(1700, (v) => Number(v));

function sslConfig() {
  if (process.env.DB_SSL === 'false') return false;
  const caPath = process.env.DB_SSL_CA;
  if (caPath && fs.existsSync(caPath)) {
    // RDS 인증서 번들로 서버 인증서까지 검증
    return { ca: fs.readFileSync(caPath, 'utf8'), rejectUnauthorized: true };
  }
  return { rejectUnauthorized: false };
}

const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: sslConfig(), max: 10 })
  : new Pool({
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'foodtruck',
      ssl: sslConfig(),
      max: 10,
    });

pool.on('error', (err) => console.error('[db] idle client error', err.message));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS trucks (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS menus (
  id          SERIAL PRIMARY KEY,
  truck_id    INT NOT NULL REFERENCES trucks(id),
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price       INT  NOT NULL CHECK (price >= 0),
  emoji       TEXT NOT NULL DEFAULT '🍽️',
  sold_out    BOOLEAN NOT NULL DEFAULT false,
  sort_order  INT  NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 트럭별·영업일별 주문번호 발급용 카운터 (매일 1번부터 다시 시작)
CREATE TABLE IF NOT EXISTS daily_counters (
  truck_id      INT  NOT NULL REFERENCES trucks(id),
  business_date DATE NOT NULL,
  last_no       INT  NOT NULL,
  PRIMARY KEY (truck_id, business_date)
);

CREATE TABLE IF NOT EXISTS orders (
  id              SERIAL PRIMARY KEY,
  truck_id        INT  NOT NULL REFERENCES trucks(id),
  business_date   DATE NOT NULL,
  order_no        INT  NOT NULL,
  channel         TEXT NOT NULL CHECK (channel IN ('ONSITE', 'MOBILE')),
  status          TEXT NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED', 'COOKING', 'DONE')),
  payment_method  TEXT NOT NULL,
  payment_status  TEXT NOT NULL DEFAULT 'PAID',
  total_amount    INT  NOT NULL CHECK (total_amount >= 0),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  cooking_at      TIMESTAMPTZ,
  done_at         TIMESTAMPTZ,
  UNIQUE (truck_id, business_date, order_no)
);
CREATE INDEX IF NOT EXISTS idx_orders_truck_date ON orders (truck_id, business_date, id);

CREATE TABLE IF NOT EXISTS order_items (
  id          SERIAL PRIMARY KEY,
  order_id    INT  NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_id     INT  REFERENCES menus(id),
  menu_name   TEXT NOT NULL,   -- 주문 당시 메뉴명/가격을 그대로 보관 (나중에 메뉴가 바뀌어도 내역 유지)
  unit_price  INT  NOT NULL,
  quantity    INT  NOT NULL CHECK (quantity > 0)
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items (order_id);

-- v2: 모바일 주문 일시중지
ALTER TABLE trucks ADD COLUMN IF NOT EXISTS accepting_mobile BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE trucks ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;
-- v5: 동시 대기 주문 한도 (접수+조리중이 이 수에 도달하면 모바일 주문 자동 중단)
ALTER TABLE trucks ADD COLUMN IF NOT EXISTS max_active_orders INT NOT NULL DEFAULT 15;

-- v6: 현장(A-번호)·모바일(M-번호) 주문번호 분리, 모바일 대기 한도(모바일 주문만 셈, 기본 10)
ALTER TABLE trucks ADD COLUMN IF NOT EXISTS max_mobile_active INT NOT NULL DEFAULT 10;
ALTER TABLE daily_counters ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'ALL';
ALTER TABLE daily_counters DROP CONSTRAINT IF EXISTS daily_counters_pkey;
ALTER TABLE daily_counters ADD PRIMARY KEY (truck_id, business_date, channel);
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_truck_id_business_date_order_no_key;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_no_per_channel;
ALTER TABLE orders ADD CONSTRAINT orders_no_per_channel UNIQUE (truck_id, business_date, channel, order_no);

-- v3: 메뉴 삭제는 숨김 처리 (지난 주문 내역이 메뉴를 참조하므로 실제로 지우지 않음)
ALTER TABLE menus ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false;

-- v4: 메뉴 사진 (메뉴 목록 조회를 가볍게 하려고 별도 테이블, 사진이 바뀔 때마다 버전 증가 → 브라우저 캐시 갱신)
ALTER TABLE menus ADD COLUMN IF NOT EXISTS image_version INT;
CREATE TABLE IF NOT EXISTS menu_images (
  menu_id      INT PRIMARY KEY REFERENCES menus(id),
  content_type TEXT  NOT NULL,
  data         BYTEA NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v2: 주문 취소 + 환불 추적 (결제는 외부 POS/계좌에서 처리하므로 환불 여부만 기록)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS canceled_at   TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_at   TIMESTAMPTZ;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check
  CHECK (status IN ('RECEIVED', 'COOKING', 'DONE', 'CANCELED'));
`;

const SEED_MENUS = [
  ['불고기 타코', '달콤짭짤한 불고기와 신선한 채소', 6000, '🌮', 1],
  ['치즈 핫도그', '쭉 늘어나는 모짜렐라 치즈 핫도그', 4500, '🌭', 2],
  ['회오리 감자', '바삭하게 튀긴 회오리 감자 + 시즈닝', 4000, '🥔', 3],
  ['수제 레몬에이드', '직접 담근 레몬청으로 만든 에이드', 3500, '🍋', 4],
];

async function init() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(424242)'); // 서버 여러 대가 동시에 시작해도 안전
    await client.query(SCHEMA);
    const { rows: trucks } = await client.query('SELECT id FROM trucks WHERE id = 1');
    if (trucks.length === 0) {
      await client.query("INSERT INTO trucks (id, name) VALUES (1, $1)", [process.env.TRUCK_NAME || '행복 푸드트럭']);
      await client.query("SELECT setval(pg_get_serial_sequence('trucks','id'), (SELECT MAX(id) FROM trucks))");
    }
    const { rows: menus } = await client.query('SELECT COUNT(*)::int AS n FROM menus WHERE truck_id = 1');
    if (menus[0].n === 0) {
      for (const [name, description, price, emoji, sort] of SEED_MENUS) {
        await client.query(
          'INSERT INTO menus (truck_id, name, description, price, emoji, sort_order) VALUES (1, $1, $2, $3, $4, $5)',
          [name, description, price, emoji, sort]
        );
      }
      console.log('[db] 초기 메뉴 등록 완료');
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// RDS가 아직 준비되지 않았을 수 있으므로 재시도
async function initWithRetry(maxTries = 60, delayMs = 5000) {
  for (let i = 1; i <= maxTries; i++) {
    try {
      await init();
      console.log('[db] 데이터베이스 준비 완료');
      return;
    } catch (e) {
      console.error(`[db] 연결 실패 (${i}/${maxTries}): ${e.message}`);
      if (i === maxTries) throw e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

module.exports = { pool, initWithRetry };
