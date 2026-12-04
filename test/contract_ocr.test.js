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
const {
  scanLoanContractForUser,
  callGeminiContractOcr,
  validateContractOcrResult,
  matchUserCollateralHint,
} = await import('../src/services/contract_ocr.service.js');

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
  return { status: res.status, data: json.data ?? json, raw: json };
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
      full_name: 'NGUYỄN VĂN BÌNH',
      email: 'contract_ocr_test@example.com',
      password: 'Password123!',
      monthly_income: 50000000,
    },
  });
  await pool.query(
    `UPDATE users
     SET is_active=TRUE, is_ekyc_verified=TRUE, id_card_number='034205014023', full_name='NGUYỄN VĂN BÌNH'
     WHERE email='contract_ocr_test@example.com'`,
  );
  const uRow = await pool.query("SELECT user_id FROM users WHERE email='contract_ocr_test@example.com'");
  userId = uRow.rows[0].user_id;

  const loginRes = await request('/api/v1/auth/login', {
    auth: null,
    method: 'POST',
    body: {
      identifier: 'contract_ocr_test@example.com',
      password: 'Password123!',
    },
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

test('callGeminiContractOcr gọi đúng gemini-3.5-flash-lite và parse JSON hợp đồng', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevModel = process.env.GEMINI_MODEL;
  process.env.GEMINI_API_KEY = 'test-ocr-key';
  process.env.GEMINI_MODEL = 'gemini-3.5-flash-lite';

  let calledUrl = '';
  let calledHeaders = null;
  const fakeFetch = async (url, init) => {
    calledUrl = url;
    calledHeaders = init.headers;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    is_valid_contract: true,
                    document_category: 'LOAN_CONTRACT',
                    suspected_tampering: false,
                    borrower_name: 'NGUYỄN VĂN BÌNH',
                    borrower_id_card: '034205014023',
                    contract_number: 'HD-VCB/2026-1122',
                    lender_name: 'Vietcombank',
                    loan_type: 'MORTGAGE',
                    loan_name: 'Vay tiêu dùng cầm cố sổ tiết kiệm',
                    principal_amount: 200000000,
                    interest_rate: 7.5,
                    tenor_months: 12,
                    start_date: '2026-11-01',
                    collateral_hint: 'Sổ tiết kiệm FinBank TK-8899001122',
                    confidence_score: 0.97,
                    summary: 'Hợp đồng cầm cố sổ tiết kiệm Vietcombank hợp lệ.',
                  }),
                },
              ],
            },
          },
        ],
      }),
    };
  };

  try {
    const parsed = await callGeminiContractOcr({
      imageBuffer: Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4]),
      mimeType: 'image/jpeg',
      documentCategory: 'LOAN_CONTRACT',
      todayIso: '2026-12-03',
      fetchFn: fakeFetch,
    });
    assert.ok(calledUrl.endsWith('/models/gemini-3.5-flash-lite:generateContent'));
    assert.equal(calledHeaders['x-goog-api-key'], 'test-ocr-key');
    assert.equal(parsed.contract_number, 'HD-VCB/2026-1122');
    assert.equal(parsed.principal_amount, 200000000);
  } finally {
    process.env.GEMINI_API_KEY = prevKey;
    process.env.GEMINI_MODEL = prevModel;
  }
});

test('validateContractOcrResult kiểm tra chính chủ eKYC, loại tài liệu và định dạng ngày', () => {
  const user = { full_name: 'NGUYỄN VĂN BÌNH', id_card_number: '034205014023' };

  const valid = validateContractOcrResult(
    {
      is_valid_contract: true,
      document_category: 'LOAN_CONTRACT',
      suspected_tampering: false,
      borrower_name: 'NGUYỄN VĂN BÌNH',
      borrower_id_card: '034205014023',
      contract_number: '  hd-2026/089 ',
      lender_name: 'Techcombank',
      loan_type: 'MORTGAGE',
      loan_name: 'Vay mua nhà Sunrise Q7',
      principal_amount: 1500000000,
      interest_rate: 9.2,
      tenor_months: 120,
      start_date: '2026-09-15',
      collateral_hint: 'Thửa đất số 142 Khu đô thị Sunrise Quận 7',
      confidence_score: 0.96,
      summary: 'Hợp đồng hợp lệ.',
    },
    { user },
  );
  assert.equal(valid.contract_number, 'HD-2026/089');
  assert.equal(valid.start_date, '15/09/2026');
  assert.equal(valid.start_date_iso, '2026-09-15');

  // Từ chối nếu sai CCCD bên vay
  assert.throws(
    () =>
      validateContractOcrResult(
        {
          is_valid_contract: true,
          suspected_tampering: false,
          borrower_name: 'LÊ THỊ HOA',
          borrower_id_card: '099988887777',
          lender_name: 'MBBank',
          principal_amount: 500000000,
          interest_rate: 8.5,
          tenor_months: 60,
          start_date: '2026-10-20',
          confidence_score: 0.95,
        },
        { user },
      ),
    err => err.statusCode === 422 && /chính chủ/i.test(err.message),
  );

  // Từ chối nếu không phải hợp đồng hợp lệ
  assert.throws(
    () =>
      validateContractOcrResult(
        {
          is_valid_contract: false,
          confidence_score: 0.3,
          summary: 'Đây là hóa đơn siêu thị.',
        },
        { user },
      ),
    err => err.statusCode === 422,
  );
});

test('Quét hợp đồng -> tự khớp TSBĐ -> tạo khoản vay -> chặn trùng lặp 3 lớp (ảnh, số HĐ, tổ hợp)', async () => {
  // Tạo 1 TSBĐ đã thẩm định cho user (Sổ tiết kiệm TK-8899001122)
  await pool.query(
    `INSERT INTO assets (user_id, asset_name, asset_type, asset_value, certificate_number, legal_document_url)
     VALUES ($1, 'Sổ tiết kiệm FINBANK TK-8899001122', 'SAVINGS', 250000000, 'TK-8899001122', 'legal-documents/1/stk.jpg')`,
    [userId],
  );

  const fileKey1 = `contracts/${userId}/hd_vcb_1122.jpg`;
  await pool.query(
    `INSERT INTO storage_uploads (user_id, file_key, folder, is_public, content_type, confirmed_at)
     VALUES ($1,$2,'contracts',FALSE,'image/jpeg',NOW())`,
    [userId, fileKey1],
  );
  const img1 = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

  const ocr = await scanLoanContractForUser(
    { userId, fileKey: fileKey1, documentCategory: 'LOAN_CONTRACT' },
    {
      readImageBuffer: async () => img1,
      geminiResult: {
        is_valid_contract: true,
        document_category: 'LOAN_CONTRACT',
        suspected_tampering: false,
        borrower_name: 'NGUYỄN VĂN BÌNH',
        borrower_id_card: '034205014023',
        contract_number: 'HD-VCB/2026-1122',
        lender_name: 'Vietcombank',
        loan_type: 'MORTGAGE',
        loan_name: 'Vay tiêu dùng cầm cố sổ tiết kiệm',
        principal_amount: 200000000,
        interest_rate: 7.5,
        tenor_months: 12,
        start_date: '2026-11-01',
        collateral_hint: 'Sổ tiết kiệm FinBank TK-8899001122',
        confidence_score: 0.97,
        summary: 'Hợp đồng Vietcombank hợp lệ.',
      },
    },
  );

  assert.equal(ocr.ocr_provider, 'GEMINI_3_5_FLASH_LITE');
  assert.ok(ocr.matched_collateral_id);
  assert.equal(ocr.matched_collateral_name, 'Sổ tiết kiệm FINBANK TK-8899001122');

  // Tạo khoản vay từ kết quả OCR
  const created = await request('/api/v1/loans', {
    method: 'POST',
    body: {
      loan_name: ocr.loan_name,
      lender_name: ocr.lender_name,
      loan_type_code: ocr.loan_type,
      principal_amount: ocr.principal_amount,
      interest_rate: ocr.interest_rate,
      term_months: ocr.tenor_months,
      start_date: ocr.start_date_iso,
      collateral_id: ocr.matched_collateral_id,
      contract_number: ocr.contract_number,
      contract_file_key: ocr.contract_file_key,
      contract_file_hash: ocr.file_hash,
    },
  });
  assert.equal(created.status, 201);

  // Lớp 1: Quét lại ảnh y hệt -> chặn 409 trước khi gọi Gemini
  const fileKeyDup = `contracts/${userId}/hd_vcb_1122_copy.jpg`;
  await pool.query(
    `INSERT INTO storage_uploads (user_id, file_key, folder, is_public, content_type, confirmed_at)
     VALUES ($1,$2,'contracts',FALSE,'image/jpeg',NOW())`,
    [userId, fileKeyDup],
  );
  await assert.rejects(
    () => scanLoanContractForUser({ userId, fileKey: fileKeyDup }, { readImageBuffer: async () => img1 }),
    err => err.statusCode === 409,
  );

  // Lớp 2: Ảnh khác nhưng trùng số hợp đồng -> chặn 409
  const img2 = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 22, 33, 44, 55, 66, 77, 88, 99, 11, 22, 33, 44]);
  await assert.rejects(
    () =>
      scanLoanContractForUser(
        { userId, fileKey: fileKeyDup },
        {
          readImageBuffer: async () => img2,
          geminiResult: {
            is_valid_contract: true,
            document_category: 'LOAN_CONTRACT',
            suspected_tampering: false,
            borrower_name: 'NGUYỄN VĂN BÌNH',
            borrower_id_card: '034205014023',
            contract_number: ' hd-vcb/2026-1122 ',
            lender_name: 'Vietcombank',
            loan_type: 'MORTGAGE',
            principal_amount: 200000000,
            interest_rate: 7.5,
            tenor_months: 12,
            start_date: '2026-11-01',
            confidence_score: 0.96,
          },
        },
      ),
    err => err.statusCode === 409 && /HD-VCB\/2026-1122/i.test(err.message),
  );

  // Lớp 2 qua POST /loans trực tiếp với cùng số hợp đồng -> chặn 409
  const dupLoanRes = await request('/api/v1/loans', {
    method: 'POST',
    body: {
      loan_name: 'Khoản vay trùng số HĐ',
      lender_name: 'Vietcombank',
      loan_type_code: 'MORTGAGE',
      principal_amount: 200000000,
      interest_rate: 7.5,
      term_months: 12,
      start_date: '2026-11-01',
      contract_number: 'HD-VCB/2026-1122',
    },
  });
  assert.equal(dupLoanRes.status, 409);

  // Kiểm tra matchUserCollateralHint không match bừa khi hint không khớp
  const noMatch = await matchUserCollateralHint({
    userId,
    collateralHint: 'Ô tô BMW X5 biển số 30A-999.99',
  });
  assert.equal(noMatch, null);
});
