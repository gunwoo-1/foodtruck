// 푸드트럭 통합 운영 서비스 - API 서버 + 정적 화면 제공
const path = require('path');
const express = require('express');
const { pool, initWithRetry } = require('./db');

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PIN = process.env.ADMIN_PIN || '1234';
const TRUCK_ID = 1; // 현재는 트럭 1대. 다른 트럭 확장 시 truck_id로 데이터 분리
const TODAY_SQL = "(now() AT TIME ZONE 'Asia/Seoul')::date"; // 영업일 = 한국 시간 기준 날짜

const NEXT_STATUS = { RECEIVED: 'COOKING', COOKING: 'DONE' };
const PAYMENT_METHODS = {
  ONSITE: ['CARD_POS', 'BANK_TRANSFER', 'CASH'], // 현장: 휴대용 POS 카드 / 계좌이체 확인 / 현금
  MOBILE: ['MOBILE_PAY'],                       // 모바일: 앱 결제 (실제 PG 연동은 구현하지 않음 - 모의 결제)
};

const app = express();
app.disable('x-powered-by');
// 일반 요청은 50KB까지, 메뉴 사진 업로드만 2MB까지 허용
const smallJson = express.json({ limit: '50kb' });
const imageJson = express.json({ limit: '2mb' });
app.use((req, res, next) => (/^\/api\/admin\/menus\/\d+\/image$/.test(req.path) ? imageJson : smallJson)(req, res, next));

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function requireAdmin(req, res, next) {
  if (req.get('x-admin-pin') !== ADMIN_PIN) {
    return res.status(401).json({ error: '운영자 PIN이 올바르지 않습니다.' });
  }
  next();
}

function parseDate(value) {
  if (value === undefined || value === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) throw new HttpError(400, '날짜 형식은 YYYY-MM-DD 입니다.');
  return String(value);
}

const ORDER_SELECT = `
  SELECT o.id, o.business_date, o.order_no,
         CASE o.channel WHEN 'ONSITE' THEN 'A-' ELSE 'M-' END || o.order_no AS display_no, o.channel, o.status, o.payment_method, o.payment_status,
         o.total_amount, o.created_at, o.cooking_at, o.done_at, o.canceled_at, o.cancel_reason, o.refunded_at,
         COALESCE(json_agg(json_build_object('name', i.menu_name, 'qty', i.quantity, 'price', i.unit_price)
                  ORDER BY i.id) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
  FROM orders o
  LEFT JOIN order_items i ON i.order_id = o.id`;

// ---------- 공통 / 손님 API ----------

app.get('/health', wrap(async (req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true, db: 'connected', time: new Date().toISOString() });
}));

// 트럭 상태 + 현재 대기 주문 수(접수+조리중)
async function getTruck() {
  const { rows } = await pool.query(
    `SELECT t.id, t.name, t.accepting_mobile, t.paused_at, t.max_mobile_active,
            (SELECT COUNT(*) FROM orders o
             WHERE o.truck_id = t.id AND o.business_date = ${TODAY_SQL} AND o.status IN ('RECEIVED', 'COOKING')) AS active_orders,
            (SELECT COUNT(*) FROM orders o
             WHERE o.truck_id = t.id AND o.business_date = ${TODAY_SQL} AND o.status IN ('RECEIVED', 'COOKING')
               AND o.channel = 'MOBILE') AS active_mobile,
            ${TODAY_SQL} AS today
     FROM trucks t WHERE t.id = $1`,
    [TRUCK_ID]
  );
  return rows[0];
}

app.get('/api/truck', wrap(async (req, res) => {
  res.json(await getTruck());
}));

app.get('/api/menus', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name, description, price, emoji, sold_out,
            CASE WHEN image_version IS NULL THEN NULL ELSE '/api/menus/' || id || '/image?v=' || image_version END AS image_url
     FROM menus WHERE truck_id = $1 AND NOT is_deleted ORDER BY sort_order, id`,
    [TRUCK_ID]
  );
  res.json(rows);
}));

// 메뉴 사진 (주소에 버전이 붙어 있어 내용이 바뀌면 주소도 바뀜 → 길게 캐시해도 안전)
app.get('/api/menus/:id/image', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT content_type, data FROM menu_images WHERE menu_id = $1', [Number(req.params.id)]);
  if (rows.length === 0) return res.status(404).end();
  res.set('Content-Type', rows[0].content_type);
  res.set('Cache-Control', 'public, max-age=604800');
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(rows[0].data);
}));

// 손님 모바일 주문 (결제는 모의 처리 후 주문 생성)
app.post('/api/orders', wrap(async (req, res) => {
  const order = await createOrder({ channel: 'MOBILE', items: req.body.items, paymentMethod: req.body.paymentMethod });
  res.status(201).json(order);
}));

// 손님 주문 상태 조회 (오늘 영업일 기준 주문번호)
app.get('/api/orders/lookup', wrap(async (req, res) => {
  // "M-12", "m12", "A-3", "12" 모두 허용. 앞 글자가 없으면 모바일 → 현장 순으로 찾음
  const m = /^\s*([AaMm])?\s*-?\s*(\d{1,6})\s*$/.exec(String(req.query.no || ''));
  if (!m) throw new HttpError(400, '주문 번호를 정확히 입력해 주세요. (예: M-12)');
  const no = Number(m[2]);
  const channels = !m[1] ? ['MOBILE', 'ONSITE'] : m[1].toUpperCase() === 'A' ? ['ONSITE'] : ['MOBILE'];
  const date = parseDate(req.query.date);
  const { rows } = await pool.query(
    `${ORDER_SELECT}
     WHERE o.truck_id = $1 AND o.business_date = COALESCE($2::date, ${TODAY_SQL}) AND o.order_no = $3
       AND o.channel = ANY($4::text[])
     GROUP BY o.id
     ORDER BY (o.channel = 'MOBILE') DESC`,
    [TRUCK_ID, date, no, channels]
  );
  if (rows.length === 0) throw new HttpError(404, '오늘 접수된 주문 중 해당 번호가 없습니다.');
  const order = rows[0];
  order.waiting_ahead = 0;
  if (order.status === 'RECEIVED' || order.status === 'COOKING') {
    // 현장 손님 우선: 모바일 주문 앞 = 대기 중인 현장 주문 전부 + 먼저 들어온 모바일 주문
    //                 현장 주문 앞 = 먼저 들어온 현장 주문
    const { rows: ahead } = await pool.query(
      `SELECT COUNT(*) AS n FROM orders
       WHERE truck_id = $1 AND business_date = $2 AND status IN ('RECEIVED', 'COOKING') AND id <> $3
         AND ((channel = 'ONSITE' AND ($4::text = 'MOBILE' OR id < $3))
           OR (channel = 'MOBILE' AND $4::text = 'MOBILE' AND id < $3))`,
      [TRUCK_ID, order.business_date, order.id, order.channel]
    );
    order.waiting_ahead = ahead[0].n;
  }
  res.json(order);
}));

// ---------- 운영자 API ----------

app.get('/api/admin/verify', requireAdmin, (req, res) => res.json({ ok: true }));

// 현장 주문 접수 (운영자가 POS/계좌이체로 결제 확인 후 입력)
app.post('/api/admin/orders', requireAdmin, wrap(async (req, res) => {
  const order = await createOrder({ channel: 'ONSITE', items: req.body.items, paymentMethod: req.body.paymentMethod });
  res.status(201).json(order);
}));

// 주문 목록 (현장+모바일 한 목록, 접수 순서)
app.get('/api/admin/orders', requireAdmin, wrap(async (req, res) => {
  const date = parseDate(req.query.date);
  const { rows } = await pool.query(
    `${ORDER_SELECT}
     WHERE o.truck_id = $1 AND o.business_date = COALESCE($2::date, ${TODAY_SQL})
     GROUP BY o.id
     ORDER BY o.created_at, o.id`,
    [TRUCK_ID, date]
  );
  res.json(rows);
}));

// 주문 상태 변경: 접수 → 조리중 → 완료 (한 단계씩만)
app.patch('/api/admin/orders/:id/status', requireAdmin, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const next = req.body.status;
  const { rows: cur } = await pool.query('SELECT status FROM orders WHERE id = $1 AND truck_id = $2', [id, TRUCK_ID]);
  if (cur.length === 0) throw new HttpError(404, '주문을 찾을 수 없습니다.');
  const from = cur[0].status;
  if (NEXT_STATUS[from] !== next) {
    throw new HttpError(409, `현재 상태(${from})에서 ${next}(으)로 변경할 수 없습니다.`);
  }
  const stampCol = next === 'COOKING' ? 'cooking_at' : 'done_at';
  const { rowCount } = await pool.query(
    `UPDATE orders SET status = $1, ${stampCol} = now() WHERE id = $2 AND status = $3`,
    [next, id, from] // status 조건으로 동시 변경(두 기기에서 동시에 누름) 방지
  );
  if (rowCount === 0) throw new HttpError(409, '다른 기기에서 이미 상태가 변경되었습니다. 새로고침 해주세요.');
  res.json({ ok: true, id, status: next });
}));

// 주문 취소 (접수/조리중만 가능) → 결제는 '환불 필요'로 표시
app.post('/api/admin/orders/:id/cancel', requireAdmin, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const reason = String(req.body.reason || '').trim().slice(0, 100);
  if (!reason) throw new HttpError(400, '취소 사유를 선택해 주세요.');
  const { rows } = await pool.query(
    `UPDATE orders
     SET status = 'CANCELED', canceled_at = now(), cancel_reason = $1, payment_status = 'REFUND_PENDING'
     WHERE id = $2 AND truck_id = $3 AND status IN ('RECEIVED', 'COOKING')
     RETURNING id, order_no, status, payment_status`,
    [reason, id, TRUCK_ID]
  );
  if (rows.length === 0) {
    const { rows: cur } = await pool.query('SELECT status FROM orders WHERE id = $1 AND truck_id = $2', [id, TRUCK_ID]);
    if (cur.length === 0) throw new HttpError(404, '주문을 찾을 수 없습니다.');
    throw new HttpError(409, '완료되었거나 이미 취소된 주문은 취소할 수 없습니다.');
  }
  console.log(`[order] #${rows[0].order_no} 취소 (${reason})`);
  res.json(rows[0]);
}));

// 취소 주문 환불 완료 처리 (POS 취소 / 계좌 환불을 마친 뒤)
app.patch('/api/admin/orders/:id/refund', requireAdmin, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE orders SET payment_status = 'REFUNDED', refunded_at = now()
     WHERE id = $1 AND truck_id = $2 AND status = 'CANCELED' AND payment_status = 'REFUND_PENDING'
     RETURNING id, order_no, payment_status`,
    [Number(req.params.id), TRUCK_ID]
  );
  if (rows.length === 0) throw new HttpError(409, '환불 대기 중인 취소 주문이 아닙니다.');
  res.json(rows[0]);
}));

// 모바일 주문 일시중지 / 재개, 동시 대기 한도 변경
app.patch('/api/admin/truck', requireAdmin, wrap(async (req, res) => {
  const { acceptingMobile, maxMobileActive } = req.body;
  if (acceptingMobile === undefined && maxMobileActive === undefined) throw new HttpError(400, '변경할 내용이 없습니다.');
  if (acceptingMobile !== undefined) {
    if (typeof acceptingMobile !== 'boolean') throw new HttpError(400, 'acceptingMobile(true/false) 값이 필요합니다.');
    await pool.query(
      `UPDATE trucks SET accepting_mobile = $1::boolean, paused_at = CASE WHEN $1::boolean THEN NULL ELSE now() END WHERE id = $2`,
      [acceptingMobile, TRUCK_ID]
    );
    console.log(`[truck] 모바일 주문 ${acceptingMobile ? '재개' : '일시중지'}`);
  }
  if (maxMobileActive !== undefined) {
    const n = Number(maxMobileActive);
    if (!Number.isInteger(n) || n < 1 || n > 200) throw new HttpError(400, '대기 한도는 1~200 사이 숫자로 입력해 주세요.');
    await pool.query('UPDATE trucks SET max_mobile_active = $1 WHERE id = $2', [n, TRUCK_ID]);
    console.log(`[truck] 모바일 대기 한도 ${n}건`);
  }
  res.json(await getTruck());
}));

// 메뉴 입력값 검증 (추가/수정 공통)
function validateMenu(body, partial) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (name.length < 1 || name.length > 30) throw new HttpError(400, '메뉴 이름은 1~30자로 입력해 주세요.');
    out.name = name;
  }
  if (!partial || body.price !== undefined) {
    const price = Number(body.price);
    if (!Number.isInteger(price) || price < 0 || price > 1000000) throw new HttpError(400, '가격은 0~1,000,000원 사이 정수로 입력해 주세요.');
    out.price = price;
  }
  if (!partial || body.description !== undefined) out.description = String(body.description || '').trim().slice(0, 100);
  if (!partial || body.emoji !== undefined) out.emoji = String(body.emoji || '').trim().slice(0, 8) || '🍽️';
  return out;
}

// 메뉴 추가
app.post('/api/admin/menus', requireAdmin, wrap(async (req, res) => {
  const m = validateMenu(req.body, false);
  const { rows } = await pool.query(
    `INSERT INTO menus (truck_id, name, description, price, emoji, sort_order)
     VALUES ($1, $2, $3, $4, $5, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM menus WHERE truck_id = $1))
     RETURNING id, name, description, price, emoji, sold_out, NULL::text AS image_url`,
    [TRUCK_ID, m.name, m.description, m.price, m.emoji]
  );
  console.log(`[menu] 추가: ${m.name} ${m.price}원`);
  res.status(201).json(rows[0]);
}));

// 메뉴 수정 / 품절 처리·해제 (보낸 항목만 변경)
app.patch('/api/admin/menus/:id', requireAdmin, wrap(async (req, res) => {
  const m = validateMenu(req.body, true);
  if (req.body.soldOut !== undefined) {
    if (typeof req.body.soldOut !== 'boolean') throw new HttpError(400, 'soldOut(true/false) 값이 필요합니다.');
    m.sold_out = req.body.soldOut;
  }
  const cols = Object.keys(m);
  if (cols.length === 0) throw new HttpError(400, '변경할 내용이 없습니다.');
  const sets = cols.map((c, i) => `${c} = $${i + 1}`).join(', '); // 컬럼명은 서버가 정한 값만 사용
  const { rows } = await pool.query(
    `UPDATE menus SET ${sets}, updated_at = now()
     WHERE id = $${cols.length + 1} AND truck_id = $${cols.length + 2} AND NOT is_deleted
     RETURNING id, name, description, price, emoji, sold_out`,
    [...cols.map((c) => m[c]), Number(req.params.id), TRUCK_ID]
  );
  if (rows.length === 0) throw new HttpError(404, '메뉴를 찾을 수 없습니다.');
  res.json(rows[0]);
}));

// 메뉴 사진 등록/교체 (브라우저에서 축소한 data URL을 받음)
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
app.put('/api/admin/menus/:id/image', requireAdmin, wrap(async (req, res) => {
  const match = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.dataUrl || ''));
  if (!match || !IMAGE_TYPES.includes(match[1])) throw new HttpError(400, 'JPG, PNG, WebP 사진만 올릴 수 있습니다.');
  const data = Buffer.from(match[2], 'base64');
  if (data.length === 0 || data.length > 1024 * 1024) throw new HttpError(400, '사진은 1MB 이하만 올릴 수 있습니다.');
  const id = Number(req.params.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE menus SET image_version = COALESCE(image_version, 0) + 1, updated_at = now()
       WHERE id = $1 AND truck_id = $2 AND NOT is_deleted RETURNING id, name, image_version`,
      [id, TRUCK_ID]
    );
    if (rows.length === 0) throw new HttpError(404, '메뉴를 찾을 수 없습니다.');
    await client.query(
      `INSERT INTO menu_images (menu_id, content_type, data, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (menu_id) DO UPDATE SET content_type = EXCLUDED.content_type, data = EXCLUDED.data, updated_at = now()`,
      [id, match[1], data]
    );
    await client.query('COMMIT');
    console.log(`[menu] 사진 등록: ${rows[0].name} (${Math.round(data.length / 1024)}KB)`);
    res.json({ ok: true, image_url: `/api/menus/${id}/image?v=${rows[0].image_version}` });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

// 메뉴 사진 삭제 → 아이콘으로 표시
app.delete('/api/admin/menus/:id/image', requireAdmin, wrap(async (req, res) => {
  const id = Number(req.params.id);
  await pool.query('DELETE FROM menu_images WHERE menu_id = $1', [id]);
  await pool.query('UPDATE menus SET image_version = NULL, updated_at = now() WHERE id = $1 AND truck_id = $2', [id, TRUCK_ID]);
  res.json({ ok: true });
}));

// 메뉴 삭제 (숨김 처리 → 손님 화면/현장 주문에서 사라지고, 지난 주문 내역은 유지)
app.delete('/api/admin/menus/:id', requireAdmin, wrap(async (req, res) => {
  const { rows } = await pool.query(
    'UPDATE menus SET is_deleted = true, updated_at = now() WHERE id = $1 AND truck_id = $2 AND NOT is_deleted RETURNING id, name',
    [Number(req.params.id), TRUCK_ID]
  );
  if (rows.length === 0) throw new HttpError(404, '메뉴를 찾을 수 없습니다.');
  console.log(`[menu] 삭제: ${rows[0].name}`);
  res.json({ ok: true, ...rows[0] });
}));

// 영업 내역 요약 (영업 종료 후 조회)
app.get('/api/admin/summary', requireAdmin, wrap(async (req, res) => {
  const date = parseDate(req.query.date);
  const params = [TRUCK_ID, date];
  const where = `truck_id = $1 AND business_date = COALESCE($2::date, ${TODAY_SQL})`;
  const [{ rows: totals }, { rows: byMenu }, { rows: dates }] = await Promise.all([
    pool.query(
      `SELECT COALESCE($2::date, ${TODAY_SQL}) AS business_date,
              COUNT(*) AS total_orders,
              COUNT(*) FILTER (WHERE status = 'DONE') AS done_orders,
              COUNT(*) FILTER (WHERE status IN ('RECEIVED', 'COOKING')) AS open_orders,
              COUNT(*) FILTER (WHERE status = 'CANCELED') AS canceled_orders,
              COUNT(*) FILTER (WHERE payment_status = 'REFUND_PENDING') AS refund_pending,
              COALESCE(SUM(total_amount) FILTER (WHERE status = 'CANCELED'), 0) AS canceled_amount,
              COUNT(*) FILTER (WHERE channel = 'ONSITE' AND status <> 'CANCELED') AS onsite_orders,
              COUNT(*) FILTER (WHERE channel = 'MOBILE' AND status <> 'CANCELED') AS mobile_orders,
              COALESCE(SUM(total_amount) FILTER (WHERE status <> 'CANCELED'), 0) AS revenue,
              COALESCE(SUM(total_amount) FILTER (WHERE channel = 'ONSITE' AND status <> 'CANCELED'), 0) AS onsite_revenue,
              COALESCE(SUM(total_amount) FILTER (WHERE channel = 'MOBILE' AND status <> 'CANCELED'), 0) AS mobile_revenue
       FROM orders WHERE ${where}`,
      params
    ),
    pool.query(
      `SELECT i.menu_name, SUM(i.quantity) AS qty, SUM(i.quantity * i.unit_price) AS amount
       FROM order_items i JOIN orders o ON o.id = i.order_id
       WHERE o.truck_id = $1 AND o.business_date = COALESCE($2::date, ${TODAY_SQL}) AND o.status <> 'CANCELED'
       GROUP BY i.menu_name ORDER BY qty DESC`,
      params
    ),
    pool.query(
      `SELECT business_date, COUNT(*) AS orders FROM orders WHERE truck_id = $1
       GROUP BY business_date ORDER BY business_date DESC LIMIT 60`,
      [TRUCK_ID]
    ),
  ]);
  res.json({ ...totals[0], by_menu: byMenu, dates });
}));

// ---------- 주문 생성 (현장/모바일 공통) ----------

async function createOrder({ channel, items, paymentMethod }) {
  if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, '메뉴를 1개 이상 선택해 주세요.');
  if (!PAYMENT_METHODS[channel].includes(paymentMethod)) throw new HttpError(400, '결제 수단이 올바르지 않습니다.');

  const qtyByMenu = new Map();
  for (const it of items) {
    const menuId = Number(it && it.menuId);
    const qty = Number(it && it.qty);
    if (!Number.isInteger(menuId) || !Number.isInteger(qty) || qty < 1 || qty > 20) {
      throw new HttpError(400, '메뉴 또는 수량이 올바르지 않습니다. (메뉴당 1~20개)');
    }
    qtyByMenu.set(menuId, (qtyByMenu.get(menuId) || 0) + qty);
  }
  const menuIds = [...qtyByMenu.keys()];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (channel === 'MOBILE') {
      // FOR UPDATE: 모바일 주문을 한 건씩 차례로 처리 → 동시에 몰려도 대기 한도를 넘지 않음
      const { rows: t } = await client.query(
        'SELECT accepting_mobile, max_mobile_active FROM trucks WHERE id = $1 FOR UPDATE',
        [TRUCK_ID]
      );
      // 운영자가 모바일 주문을 일시중지했으면 거부 (현장 주문은 운영자 판단으로 계속 가능)
      if (!t[0] || !t[0].accepting_mobile) {
        throw new HttpError(409, '지금은 주문이 많아 모바일 주문을 잠시 받지 않습니다. 잠시 후 다시 시도해 주세요.', { paused: true });
      }
      // 모바일 대기 한도: 접수+조리중인 모바일 주문이 한도에 도달하면 자동 거부, 줄어들면 자동으로 다시 받음
      // (현장 손님이 우선이라 현장 주문은 세지 않고 막지도 않음)
      const { rows: a } = await client.query(
        `SELECT COUNT(*) AS n FROM orders
         WHERE truck_id = $1 AND business_date = ${TODAY_SQL} AND status IN ('RECEIVED', 'COOKING') AND channel = 'MOBILE'`,
        [TRUCK_ID]
      );
      if (a[0].n >= t[0].max_mobile_active) {
        throw new HttpError(409, `지금 주문이 많이 밀려 있어요 (대기 ${a[0].n}건). 조리가 끝나는 대로 다시 받을게요. 잠시 후 다시 시도해 주세요.`, { busy: true });
      }
    }
    // FOR SHARE: 주문 처리 중에 품절 변경이 끼어들지 못하게 메뉴 행을 잠금
    const { rows: menus } = await client.query(
      'SELECT id, name, price, sold_out FROM menus WHERE truck_id = $1 AND id = ANY($2::int[]) AND NOT is_deleted FOR SHARE',
      [TRUCK_ID, menuIds]
    );
    if (menus.length !== menuIds.length) throw new HttpError(409, '판매가 종료된 메뉴가 포함되어 있습니다. 메뉴를 다시 확인해 주세요.');
    const soldOut = menus.filter((m) => m.sold_out);
    if (soldOut.length > 0) {
      throw new HttpError(409, `품절된 메뉴가 있어 주문할 수 없습니다: ${soldOut.map((m) => m.name).join(', ')}`, {
        soldOutMenuIds: soldOut.map((m) => m.id),
      });
    }
    const total = menus.reduce((sum, m) => sum + m.price * qtyByMenu.get(m.id), 0);

    // 오늘 영업일 주문번호 발급: 현장(A-)·모바일(M-) 따로, 동시 주문에도 겹치지 않도록 원자적 증가
    // (처음 발급할 때는 그 채널의 오늘 기존 최대 번호 다음부터 → 번호 체계를 바꾼 날에도 충돌 없음)
    const { rows: counter } = await client.query(
      `INSERT INTO daily_counters (truck_id, business_date, channel, last_no)
       VALUES ($1, ${TODAY_SQL}, $2::text, COALESCE((SELECT MAX(order_no) FROM orders
                 WHERE truck_id = $1 AND business_date = ${TODAY_SQL} AND channel = $2::text), 0) + 1)
       ON CONFLICT (truck_id, business_date, channel) DO UPDATE SET last_no = daily_counters.last_no + 1
       RETURNING business_date, last_no`,
      [TRUCK_ID, channel]
    );
    const { business_date, last_no } = counter[0];

    const { rows: orderRows } = await client.query(
      `INSERT INTO orders (truck_id, business_date, order_no, channel, status, payment_method, payment_status, total_amount)
       VALUES ($1, $2, $3, $4, 'RECEIVED', $5, 'PAID', $6)
       RETURNING id, business_date, order_no, channel, status, payment_method, payment_status, total_amount, created_at`,
      [TRUCK_ID, business_date, last_no, channel, paymentMethod, total]
    );
    const order = orderRows[0];
    order.display_no = (channel === 'ONSITE' ? 'A-' : 'M-') + order.order_no;
    order.items = [];
    for (const m of menus) {
      const qty = qtyByMenu.get(m.id);
      await client.query(
        'INSERT INTO order_items (order_id, menu_id, menu_name, unit_price, quantity) VALUES ($1, $2, $3, $4, $5)',
        [order.id, m.id, m.name, m.price, qty]
      );
      order.items.push({ name: m.name, qty, price: m.price });
    }
    await client.query('COMMIT');
    console.log(`[order] ${order.display_no} ${total}원`);
    return order;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------- 화면 ----------

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/architecture', (req, res) => res.sendFile(path.join(__dirname, 'public', 'architecture.html')));

app.use('/api', (req, res) => res.status(404).json({ error: '없는 API입니다.' }));

app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: '요청 형식이 올바르지 않습니다.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: '보낸 데이터가 너무 큽니다. (사진은 1MB 이하)' });
  console.error('[error]', err);
  res.status(500).json({ error: '서버 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' });
});

initWithRetry()
  .then(() => app.listen(PORT, () => console.log(`[server] http://0.0.0.0:${PORT} 에서 실행 중`)))
  .catch((e) => {
    console.error('[server] 데이터베이스 초기화 실패로 종료합니다.', e);
    process.exit(1);
  });
