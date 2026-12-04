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
      full_name: 'Multi Collateral User',
      email: 'multi_col@example.com',
      password: 'Password123!',
      monthly_income: 80000000,
    },
  });
  await pool.query("UPDATE users SET is_active=TRUE WHERE email='multi_col@example.com'");
  const uRow = await pool.query("SELECT user_id FROM users WHERE email='multi_col@example.com'");
  userId = uRow.rows[0].user_id;

  const loginRes = await request('/api/v1/auth/login', {
    auth: null,
    method: 'POST',
    body: { identifier: 'multi_col@example.com', password: 'Password123!' },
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

test('1 khoản vay gắn 2 tài sản phân bổ secured_amount pro-rata, tính đúng hạn mức còn lại khi mở thêm khoản vay & trả nợ', async () => {
  // Tạo 2 tài sản:
  // - Nhà đất: 1.000.000.000 đ (Max LTV 80% => 800.000.000 đ)
  // - Ô tô: 500.000.000 đ (Max LTV 70% => 350.000.000 đ)
  const houseRes = await pool.query(
    `INSERT INTO assets (user_id, asset_name, asset_type, asset_value, legal_document_url)
     VALUES ($1, 'Nhà phố Sunrise', 'REAL_ESTATE', 1000000000, 'legal-documents/1/house.jpg') RETURNING asset_id`,
    [userId],
  );
  const carRes = await pool.query(
    `INSERT INTO assets (user_id, asset_name, asset_type, asset_value, legal_document_url)
     VALUES ($1, 'Ô tô VinFast VF8', 'VEHICLE', 500000000, 'legal-documents/1/car.jpg') RETURNING asset_id`,
    [userId],
  );
  const houseId = houseRes.rows[0].asset_id;
  const carId = carRes.rows[0].asset_id;

  // Tổng hạn mức = 800tr + 350tr = 1.150tr.
  // Tạo Khoản vay A = 1.200tr (> 1.150tr) -> bị từ chối 400
  const overRes = await request('/api/v1/loans', {
    method: 'POST',
    body: {
      loan_name: 'Vay vượt tổng hạn mức',
      lender_name: 'Vietcombank',
      loan_type_code: 'MORTGAGE',
      principal_amount: 1200000000,
      interest_rate: 8.5,
      term_months: 120,
      start_date: '2030-01-01',
      collateral_ids: [houseId, carId],
    },
  });
  assert.equal(overRes.status, 400);

  // Tạo Khoản vay A = 1.000tr gắn 2 tài sản
  // Phân bổ pro-rata: Nhà gánh 800/1150 * 1000 = 695.652.173.91 -> còn ~104.347.826 đ
  //                   Xe gánh 350/1150 * 1000 = 304.347.826.09 -> còn ~45.652.174 đ
  const loanARes = await request('/api/v1/loans', {
    method: 'POST',
    body: {
      loan_name: 'Khoản vay A 2 TSBĐ',
      lender_name: 'Vietcombank',
      loan_type_code: 'MORTGAGE',
      principal_amount: 1000000000,
      interest_rate: 8.5,
      term_months: 10,
      start_date: '2030-01-01',
      collateral_ids: [houseId, carId],
    },
  });
  assert.equal(loanARes.status, 201);
  assert.equal(loanARes.data.collaterals.length, 2);

  const assetsAfterA = (await request('/api/v1/collaterals')).data;
  const houseAfterA = assetsAfterA.find(a => String(a.asset_id) === String(houseId));
  const carAfterA = assetsAfterA.find(a => String(a.asset_id) === String(carId));
  assert.ok(houseAfterA.remaining_collateral_capacity > 104000000 && houseAfterA.remaining_collateral_capacity < 105000000);
  assert.ok(carAfterA.remaining_collateral_capacity > 45000000 && carAfterA.remaining_collateral_capacity < 46000000);

  // Tạo Khoản vay B = 150tr chỉ chọn Nhà (vượt ~104.35tr) -> bị từ chối 400
  const loanBFail = await request('/api/v1/loans', {
    method: 'POST',
    body: {
      loan_name: 'Khoản vay B vượt hạn mức còn lại',
      lender_name: 'Techcombank',
      loan_type_code: 'MORTGAGE',
      principal_amount: 150000000,
      interest_rate: 9.0,
      term_months: 12,
      start_date: '2030-02-01',
      collateral_ids: [houseId],
    },
  });
  assert.equal(loanBFail.status, 400);

  // Tạo Khoản vay B = 100tr chỉ chọn Nhà (<= ~104.35tr) -> thành công 201!
  const loanBOk = await request('/api/v1/loans', {
    method: 'POST',
    body: {
      loan_name: 'Khoản vay B hợp lệ',
      lender_name: 'Techcombank',
      loan_type_code: 'MORTGAGE',
      principal_amount: 100000000,
      interest_rate: 9.0,
      term_months: 12,
      start_date: '2030-02-01',
      collateral_ids: [houseId],
    },
  });
  assert.equal(loanBOk.status, 201);

  // Trả 1 kỳ của Khoản vay A (gốc giảm 100tr = 10% -> Nhà giảm gánh ~69.56tr -> hạn mức còn lại tăng lên)
  const schedulesA = (await request(`/api/v1/payment-schedules?loan_id=${loanARes.data.loan_id}`)).data;
  const payA = await request(`/api/v1/payment-schedules/${schedulesA[0].schedule_id}/pay`, {
    method: 'POST',
    body: {},
  });
  assert.equal(payA.status, 200);

  const assetsAfterPay = (await request('/api/v1/collaterals')).data;
  const houseAfterPay = assetsAfterPay.find(a => String(a.asset_id) === String(houseId));
  // Trước trả: ~4.35tr (sau khi trừ 100tr của Loan B); sau trả 10% Loan A: tăng thêm ~69.56tr => ~73.9tr
  assert.ok(houseAfterPay.remaining_collateral_capacity > 73000000);

  // Kiểm tra editLoan hỗ trợ cập nhật collateral_ids từ [carId] -> [houseId, carId] trên khoản vay chưa trả
  const loanEdit = await request('/api/v1/loans', {
    method: 'POST',
    body: {
      loan_name: 'Khoản vay sửa TSBĐ',
      lender_name: 'MBBank',
      loan_type_code: 'CAR',
      principal_amount: 40000000,
      interest_rate: 8.5,
      term_months: 12,
      start_date: '2030-03-01',
      collateral_ids: [carId],
    },
  });
  assert.equal(loanEdit.status, 201);
  const edited = await request(`/api/v1/loans/${loanEdit.data.loan_id}`, {
    method: 'PUT',
    body: { collateral_ids: [houseId, carId] },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.collaterals.length, 2);

  // Khoản vay A đã có kỳ PAID -> bị chặn 409 khi gọi POST /collaterals/:assetId/link
  const thirdAssetRes = await pool.query(
    `INSERT INTO assets (user_id, asset_name, asset_type, asset_value, legal_document_url)
     VALUES ($1, 'Sổ tiết kiệm phụ', 'SAVINGS', 200000000, 'legal-documents/1/stk2.jpg') RETURNING asset_id`,
    [userId],
  );
  const linkPaidLoan = await request(`/api/v1/collaterals/${thirdAssetRes.rows[0].asset_id}/link`, {
    method: 'POST',
    body: { loan_id: loanARes.data.loan_id },
  });
  assert.equal(linkPaidLoan.status, 409);
});

test('Tài sản đã thế chấp hết hạn mức (hoặc dư < 1 đ) trả về remaining_collateral_capacity = 0, bị loại khi available_only=true và bị từ chối khi tạo khoản vay mới', async () => {
  // Tạo 1 ô tô 750tr (LTV tối đa 70% => 525tr)
  const vf8Res = await pool.query(
    `INSERT INTO assets (user_id, asset_name, asset_type, asset_value, legal_document_url)
     VALUES ($1, 'Ô tô VinFast VF8 Plus 2024', 'VEHICLE', 750000000, 'legal-documents/1/vf8plus.jpg') RETURNING asset_id`,
    [userId],
  );
  const vf8Id = vf8Res.rows[0].asset_id;

  // Vay 524,999,999.99 đ (để lại dư 0.01 đ < 1 đ)
  const fullLoanRes = await request('/api/v1/loans', {
    method: 'POST',
    body: {
      loan_name: 'Vay mua xe VF8 hết hạn mức',
      lender_name: 'Techcombank',
      loan_type_code: 'CAR',
      principal_amount: 524999999.99,
      interest_rate: 8.5,
      term_months: 24,
      start_date: '2030-04-01',
      collateral_ids: [vf8Id],
    },
  });
  assert.equal(fullLoanRes.status, 201);

  const allAssets = (await request('/api/v1/collaterals')).data;
  const vf8All = allAssets.find(a => String(a.asset_id) === String(vf8Id));
  assert.equal(vf8All.remaining_collateral_capacity, 0);

  const availAssets = (await request('/api/v1/collaterals?available_only=true')).data;
  assert.equal(availAssets.some(a => String(a.asset_id) === String(vf8Id)), false);

  const secondLoanFail = await request('/api/v1/loans', {
    method: 'POST',
    body: {
      loan_name: 'Khoản vay thứ 2 dùng xe đã hết hạn mức',
      lender_name: 'VPBank',
      loan_type_code: 'CAR',
      principal_amount: 10000000,
      interest_rate: 9.0,
      term_months: 12,
      start_date: '2030-05-01',
      collateral_ids: [vf8Id],
    },
  });
  assert.equal(secondLoanFail.status, 400);
});
