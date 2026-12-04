import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'integration-test-secret-only-01234567890123456789';
process.env.RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.OTP_DELIVERY = 'console';
process.env.CORS_ORIGIN = '';

const { default: pool } = await import('../src/config/db.js');
const { default: app } = await import('../src/app.js');
const {
  appraiseCollateralForUser,
  callGeminiVision,
  validateAppraisalResult,
  normalizeVietnamese,
  normalizeCertificateNumber,
} = await import('../src/services/appraisal.service.js');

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

  const regRes = await request('/api/v1/auth/register', {
    auth: null,
    method: 'POST',
    body: {
      full_name: 'NGUYỄN VĂN BÌNH',
      email: 'appraisal_test@example.com',
      password: 'Password123!',
      monthly_income: 50000000,
    },
  });
  await pool.query(
    `UPDATE users
     SET is_active=TRUE, is_ekyc_verified=TRUE, id_card_number='034205014023', full_name='NGUYỄN VĂN BÌNH'
     WHERE email='appraisal_test@example.com'`,
  );
  const uRow = await pool.query("SELECT user_id FROM users WHERE email='appraisal_test@example.com'");
  userId = uRow.rows[0].user_id;

  const loginRes = await request('/api/v1/auth/login', {
    auth: null,
    method: 'POST',
    body: {
      identifier: 'appraisal_test@example.com',
      password: 'Password123!',
    },
  });
  authToken = loginRes.data.accessToken;
  if (!authToken) {
    throw new Error(`Login failed in appraisal.test.js: ${JSON.stringify(loginRes)}`);
  }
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

test('POST /collaterals từ chối hoàn toàn luồng nhập tay (thiếu appraisal_id)', async () => {
  const res = await request('/api/v1/collaterals', {
    method: 'POST',
    body: {
      asset_name: 'Xe tự nhập tay',
      asset_type: 'VEHICLE',
      estimated_value: 900000000,
    },
  });
  assert.equal(res.status, 400);
  assert.match(res.data.message, /thẩm định/i);
});

test('callGeminiVision gọi đúng model gemini-3.5-flash-lite với inlineData base64 và parse JSON', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevModel = process.env.GEMINI_MODEL;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GEMINI_MODEL = 'gemini-3.5-flash-lite';

  let calledUrl = '';
  let calledHeaders = null;
  let calledBody = null;
  const fakeFetch = async (url, init) => {
    calledUrl = url;
    calledHeaders = init.headers;
    calledBody = JSON.parse(init.body);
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
                    is_valid_document: true,
                    document_category: 'VALUATION_CERTIFICATE',
                    asset_type_detected: 'VEHICLE',
                    suspected_tampering: false,
                    is_invalid_status: false,
                    owner_name: 'NGUYỄN VĂN BÌNH',
                    owner_id_card: '034205014023',
                    asset_name: 'Ô tô VinFast VF8 Plus 2024 – BKS 17A-388.99',
                    certificate_number: 'CT-2026/8899-FINVALUE',
                    issuer_name: 'Công ty Thẩm định giá FINVALUE',
                    valuation_date: '2026-11-10',
                    expiry_date: null,
                    appraised_value: 750000000,
                    confidence_score: 0.97,
                    appraisal_summary: 'Chứng thư thẩm định giá hợp lệ từ FINVALUE.',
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
    const parsed = await callGeminiVision({
      imageBuffer: Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4]),
      mimeType: 'image/jpeg',
      selectedAssetType: 'VEHICLE',
      todayIso: '2026-12-03',
      fetchFn: fakeFetch,
    });
    assert.ok(calledUrl.endsWith('/models/gemini-3.5-flash-lite:generateContent'));
    assert.equal(calledHeaders['x-goog-api-key'], 'test-gemini-key');
    assert.equal(calledBody.contents[0].parts[1].inlineData.mimeType, 'image/jpeg');
    assert.equal(parsed.appraised_value, 750000000);
    assert.equal(parsed.certificate_number, 'CT-2026/8899-FINVALUE');
  } finally {
    process.env.GEMINI_API_KEY = prevKey;
    process.env.GEMINI_MODEL = prevModel;
  }
});

test('validateAppraisalResult kiểm tra chặt chẽ các trường hợp hợp lệ và từ chối gian lận / sai chủ / hết hạn', () => {
  const user = { full_name: 'NGUYỄN VĂN BÌNH', id_card_number: '034205014023' };

  // 1. Mẫu hợp lệ: Sổ tiết kiệm FINBANK
  const okSavings = validateAppraisalResult(
    {
      is_valid_document: true,
      asset_type_detected: 'SAVINGS',
      suspected_tampering: false,
      is_invalid_status: false,
      owner_name: 'NGUYỄN VĂN BÌNH',
      owner_id_card: '034205014023',
      asset_name: 'Sổ tiết kiệm FINBANK TK-8899001122',
      certificate_number: 'TK-8899001122',
      valuation_date: '2026-06-15',
      expiry_date: '2027-06-15',
      appraised_value: 250000000,
      confidence_score: 0.95,
      appraisal_summary: 'Sổ tiết kiệm có kỳ hạn đang hiệu lực.',
    },
    { selectedAssetType: 'SAVINGS', user, todayIso: '2026-12-03' },
  );
  assert.equal(okSavings.appraised_value, 250000000);
  assert.equal(okSavings.certificate_number, 'TK-8899001122');

  // 2. Từ chối nếu suspected_tampering = true
  assert.throws(
    () =>
      validateAppraisalResult(
        {
          is_valid_document: true,
          asset_type_detected: 'REAL_ESTATE',
          suspected_tampering: true,
          tampering_reason: 'Ảnh chụp lại từ màn hình máy tính',
          confidence_score: 0.9,
        },
        { selectedAssetType: 'REAL_ESTATE', user, todayIso: '2026-12-03' },
      ),
    err => err.statusCode === 422 && /bất thường|chỉnh sửa/i.test(err.message),
  );

  // 3. Từ chối nếu sai chính chủ (khác CCCD)
  assert.throws(
    () =>
      validateAppraisalResult(
        {
          is_valid_document: true,
          asset_type_detected: 'VEHICLE',
          suspected_tampering: false,
          is_invalid_status: false,
          owner_name: 'TRẦN VĂN CƯỜNG',
          owner_id_card: '099999999999',
          asset_name: 'Ô tô test',
          appraised_value: 500000000,
          confidence_score: 0.9,
        },
        { selectedAssetType: 'VEHICLE', user, todayIso: '2026-12-03' },
      ),
    err => err.statusCode === 422 && /chính chủ/i.test(err.message),
  );

  // 4. Từ chối nếu hết hạn
  assert.throws(
    () =>
      validateAppraisalResult(
        {
          is_valid_document: true,
          asset_type_detected: 'SAVINGS',
          suspected_tampering: false,
          is_invalid_status: false,
          owner_name: 'NGUYỄN VĂN BÌNH',
          owner_id_card: '034205014023',
          asset_name: 'Sổ tiết kiệm cũ',
          expiry_date: '2026-01-01',
          appraised_value: 250000000,
          confidence_score: 0.9,
        },
        { selectedAssetType: 'SAVINGS', user, todayIso: '2026-12-03' },
      ),
    err => err.statusCode === 422 && /hết hạn/i.test(err.message),
  );

  // 5. Từ chối nếu sai loại tài sản
  assert.throws(
    () =>
      validateAppraisalResult(
        {
          is_valid_document: true,
          asset_type_detected: 'VEHICLE',
          suspected_tampering: false,
          is_invalid_status: false,
          owner_name: 'NGUYỄN VĂN BÌNH',
          owner_id_card: '034205014023',
          asset_name: 'Ô tô VF8',
          appraised_value: 750000000,
          confidence_score: 0.9,
        },
        { selectedAssetType: 'REAL_ESTATE', user, todayIso: '2026-12-03' },
      ),
    err => err.statusCode === 422 && /không khớp/i.test(err.message),
  );
});

test('Luồng thẩm định -> lưu tài sản -> chống trùng lặp ảnh, số chứng từ, và dùng lại appraisal_id', async () => {
  // Tạo confirmed upload cho ảnh mẫu 1 (VF8)
  const fileKey1 = `legal-documents/${userId}/vf8_cert.jpg`;
  await pool.query(
    `INSERT INTO storage_uploads (user_id, file_key, folder, is_public, content_type, confirmed_at)
     VALUES ($1,$2,'legal-documents',FALSE,'image/jpeg',NOW())`,
    [userId, fileKey1],
  );

  const img1 = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);

  const appraisal = await appraiseCollateralForUser(
    { userId, assetType: 'VEHICLE', fileKey: fileKey1 },
    {
      readImageBuffer: async () => img1,
      geminiResult: {
        is_valid_document: true,
        document_category: 'VALUATION_CERTIFICATE',
        asset_type_detected: 'VEHICLE',
        suspected_tampering: false,
        is_invalid_status: false,
        owner_name: 'NGUYỄN VĂN BÌNH',
        owner_id_card: '034205014023',
        asset_name: 'Ô tô VinFast VF8 Plus 2024 – BKS 17A-388.99',
        certificate_number: 'CT-2026/8899-FINVALUE',
        issuer_name: 'Công ty Thẩm định giá FINVALUE',
        valuation_date: '2026-11-10',
        expiry_date: null,
        appraised_value: 750000000,
        confidence_score: 0.98,
        appraisal_summary: 'Chứng thư thẩm định giá ô tô VinFast VF8 hợp lệ.',
      },
      now: new Date('2026-12-03T03:00:00Z'),
    },
  );
  assert.equal(appraisal.appraisal_provider, 'GEMINI_3_5_FLASH_LITE');
  assert.equal(appraisal.appraised_value, 750000000);

  // Lưu tài sản từ appraisal_id (chỉ gửi appraisal_id, không cho gửi giá tay)
  const created = await request('/api/v1/collaterals', {
    method: 'POST',
    body: { appraisal_id: appraisal.appraisal_id },
  });
  assert.equal(created.status, 201);
  assert.equal(Number(created.data.estimated_value), 750000000);
  assert.equal(created.data.appraisal_provider, 'GEMINI_3_5_FLASH_LITE');
  assert.equal(created.data.certificate_number, 'CT-2026/8899-FINVALUE');

  // 1. Dùng lại appraisal_id đã CONSUMED -> 409
  const reuse = await request('/api/v1/collaterals', {
    method: 'POST',
    body: { appraisal_id: appraisal.appraisal_id },
  });
  assert.equal(reuse.status, 409);

  // 2. Upload ảnh y hệt (trùng image_hash) -> 409
  const fileKeyDupImg = `legal-documents/${userId}/vf8_cert_copy.jpg`;
  await pool.query(
    `INSERT INTO storage_uploads (user_id, file_key, folder, is_public, content_type, confirmed_at)
     VALUES ($1,$2,'legal-documents',FALSE,'image/jpeg',NOW())`,
    [userId, fileKeyDupImg],
  );
  await assert.rejects(
    () =>
      appraiseCollateralForUser(
        { userId, assetType: 'VEHICLE', fileKey: fileKeyDupImg },
        { readImageBuffer: async () => img1 },
      ),
    err => err.statusCode === 409,
  );

  // 3. Ảnh mới nhưng trùng số chứng từ (khác hoa thường/khoảng trắng) -> 409
  const fileKeyDupCert = `legal-documents/${userId}/vf8_cert_2.jpg`;
  await pool.query(
    `INSERT INTO storage_uploads (user_id, file_key, folder, is_public, content_type, confirmed_at)
     VALUES ($1,$2,'legal-documents',FALSE,'image/jpeg',NOW())`,
    [userId, fileKeyDupCert],
  );
  const img2 = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 99, 88, 77, 66, 55, 44, 33, 22, 11, 0, 1, 2]);
  await assert.rejects(
    () =>
      appraiseCollateralForUser(
        { userId, assetType: 'VEHICLE', fileKey: fileKeyDupCert },
        {
          readImageBuffer: async () => img2,
          geminiResult: {
            is_valid_document: true,
            asset_type_detected: 'VEHICLE',
            suspected_tampering: false,
            is_invalid_status: false,
            owner_name: 'NGUYỄN VĂN BÌNH',
            owner_id_card: '034205014023',
            asset_name: 'Ô tô VinFast VF8 Plus khác tên',
            certificate_number: '  ct-2026/8899-finvalue ',
            appraised_value: 750000000,
            confidence_score: 0.95,
          },
        },
      ),
    err => err.statusCode === 409 && /CT-2026\/8899-FINVALUE/i.test(err.message),
  );
});

test('Helper normalizeVietnamese và normalizeCertificateNumber hoạt động chính xác', () => {
  assert.equal(normalizeVietnamese('  NGUYỄN  Văn   Đức '), 'nguyen van duc');
  assert.equal(normalizeCertificateNumber('  ct-2026 /  8899  '), 'CT-2026 / 8899');
  assert.equal(normalizeCertificateNumber('   '), null);
});
