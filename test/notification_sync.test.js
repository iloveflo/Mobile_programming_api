import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'integration-test-secret-only-01234567890123456789';
process.env.RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.OTP_DELIVERY = 'console';
process.env.CORS_ORIGIN = '';

const { default: pool } = await import('../src/config/db.js');
const { default: app } = await import('../src/app.js');

let db;
let server;
let base;
let authToken;
let userId;
const originalLog = console.log;
console.log = () => {};

function createMutex() {
  let queue = Promise.resolve();
  return () => {
    let release;
    const next = new Promise(resolve => { release = resolve; });
    const prev = queue;
    queue = next;
    return prev.then(() => release);
  };
}
const lock = createMutex();

async function query(sql, params = []) {
  const result = await db.query(sql, params);
  return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
}

async function request(path, { method = 'GET', body, auth = authToken } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth) headers.Authorization = `Bearer ${auth}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, data: json.data ?? json };
}

before(async () => {
  db = new PGlite();
  await db.exec(await readFile(new URL('../credit_health_db.sql', import.meta.url), 'utf8'));
  pool.query = async (sql, params) => {
    const release = await lock();
    try { return await query(sql, params); } finally { release(); }
  };
  pool.connect = async () => {
    const release = await lock();
    return { query, release };
  };

  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  await request('/api/v1/auth/register', {
    auth: null,
    method: 'POST',
    body: {
      full_name: 'Notif Sync User',
      email: 'notif_sync@example.com',
      password: 'Password123!',
      monthly_income: 30000000,
    },
  });
  await pool.query("UPDATE users SET is_active=TRUE WHERE email='notif_sync@example.com'");
  const uRow = await pool.query("SELECT user_id FROM users WHERE email='notif_sync@example.com'");
  userId = uRow.rows[0].user_id;

  const loginRes = await request('/api/v1/auth/login', {
    auth: null,
    method: 'POST',
    body: { identifier: 'notif_sync@example.com', password: 'Password123!' },
  });
  authToken = loginRes.data.accessToken;
});

after(async () => {
  console.log = originalLog;
  if (server) {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
  if (db) await db.close();
  await pool.end();
});

test('PUT /notifications/preference tự động đồng bộ scheduled_at, hủy/tạo lại kênh và thanh toán kỳ hủy nhắc nợ cũ', async () => {
  // Tạo khoản vay có kỳ trả nợ đầu tiên
  const loanRes = await request('/api/v1/loans', {
    method: 'POST',
    body: {
      loan_name: 'Vay test nhắc nợ',
      lender_name: 'Techcombank',
      loan_type_code: 'CONSUMER',
      principal_amount: 12000000,
      interest_rate: 12,
      term_months: 12,
      start_date: '2030-01-01',
    },
  });
  assert.equal(loanRes.status, 201);
  const loanId = loanRes.data.loan_id;
  const schedules = (await request(`/api/v1/payment-schedules?loan_id=${loanId}`)).data;
  const firstScheduleId = schedules[0].schedule_id;

  // 1. Đổi reminder_days = 7 -> tự động tạo & tính scheduled_at = due_date - 7 ngày
  const pref7 = await request('/api/v1/notifications/preference', {
    method: 'PUT',
    body: { reminder_days: 7, push_enabled: true, email_enabled: true },
  });
  assert.equal(pref7.status, 200);

  const notifs7 = (await pool.query(
    "SELECT channel, status, title, message, scheduled_at::date::text AS sched_day FROM notifications WHERE user_id=$1 AND schedule_id=$2 AND notification_type='PAYMENT_REMINDER' ORDER BY channel",
    [userId, firstScheduleId],
  )).rows;
  assert.equal(notifs7.length, 2);
  assert.equal(notifs7[0].sched_day, '2030-01-25'); // 2030-02-01 - 7 ngày
  assert.match(notifs7[0].title, /Vay test nhắc nợ/);
  assert.match(notifs7[0].message, /Techcombank/);
  assert.match(notifs7[0].message, /01\/02\/2030/);
  assert.match(notifs7[0].message, /Gốc/);
  assert.match(notifs7[0].message, /Lãi/);

  // Nhắc nợ tương lai (2030-01-25) KHÔNG được hiển thị trong GET /notifications khi chưa đến hạn nhắc
  const visibleBeforeDue = (await request('/api/v1/notifications')).data;
  assert.equal(
    visibleBeforeDue.filter(n => n.notification_type === 'PAYMENT_REMINDER').length,
    0,
  );

  // 2. Đổi reminder_days = 3 -> tự động cập nhật scheduled_at = 2030-01-29 (không tạo trùng)
  await request('/api/v1/notifications/preference', {
    method: 'PUT',
    body: { reminder_days: 3 },
  });
  const notifs3 = (await pool.query(
    "SELECT channel, status, scheduled_at::date::text AS sched_day FROM notifications WHERE user_id=$1 AND schedule_id=$2 AND notification_type='PAYMENT_REMINDER' AND status='PENDING' ORDER BY channel",
    [userId, firstScheduleId],
  )).rows;
  assert.equal(notifs3.length, 2);
  assert.equal(notifs3[0].sched_day, '2030-01-29');

  // 3. Tắt Email -> nhắc nợ EMAIL PENDING bị CANCELLED ngay lập tức
  await request('/api/v1/notifications/preference', {
    method: 'PUT',
    body: { email_enabled: false },
  });
  const emailAfterOff = (await pool.query(
    "SELECT status FROM notifications WHERE user_id=$1 AND schedule_id=$2 AND channel='EMAIL' AND notification_type='PAYMENT_REMINDER' ORDER BY notification_id DESC LIMIT 1",
    [userId, firstScheduleId],
  )).rows[0];
  assert.equal(emailAfterOff.status, 'CANCELLED');

  // 4. Bật lại Email -> nhắc nợ EMAIL PENDING được tạo lại ngay
  await request('/api/v1/notifications/preference', {
    method: 'PUT',
    body: { email_enabled: true },
  });
  const emailAfterOn = (await pool.query(
    "SELECT status FROM notifications WHERE user_id=$1 AND schedule_id=$2 AND channel='EMAIL' AND notification_type='PAYMENT_REMINDER' ORDER BY notification_id DESC LIMIT 1",
    [userId, firstScheduleId],
  )).rows[0];
  assert.equal(emailAfterOn.status, 'PENDING');

  // 5. Thanh toán kỳ 1 -> nhắc nợ PENDING kỳ 1 bị CANCELLED, kỳ 2 tự động có nhắc nợ PENDING
  const payRes = await request(`/api/v1/payment-schedules/${firstScheduleId}/pay`, {
    method: 'POST',
    body: {},
  });
  assert.equal(payRes.status, 200);
  const oldReminders = (await pool.query(
    "SELECT status FROM notifications WHERE user_id=$1 AND schedule_id=$2 AND notification_type='PAYMENT_REMINDER' AND status='PENDING'",
    [userId, firstScheduleId],
  )).rows;
  assert.equal(oldReminders.length, 0);

  const nextSchedules = (await request(`/api/v1/payment-schedules?loan_id=${loanId}`)).data;
  const secondSchedule = nextSchedules.find(s => s.period_number === 2);
  const nextReminders = (await pool.query(
    "SELECT status FROM notifications WHERE user_id=$1 AND schedule_id=$2 AND notification_type='PAYMENT_REMINDER' AND status='PENDING'",
    [userId, secondSchedule.schedule_id],
  )).rows;
  assert.equal(nextReminders.length, 2);
});
