import { createHash } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { r2Client, requireR2 } from '../config/r2.js';
import { one, rows, fail } from '../utils/api.js';
import {
  normalizeVietnamese,
  normalizeCertificateNumber,
  todayVnIso,
} from './appraisal.service.js';

const LOAN_TYPES = ['MORTGAGE', 'CAR', 'CONSUMER', 'CREDIT_CARD', 'OTHER'];
const CONTRACT_CATEGORIES = ['LOAN_CONTRACT', 'CREDIT_CARD_STATEMENT', 'APPENDIX', 'OTHER'];
const MIN_CONFIDENCE_SCORE = 0.55;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

function matchesImageMagicBytes(buf, mimeType) {
  if (!buf || buf.length < 12) return false;
  if (mimeType === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mimeType === 'image/png') return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (mimeType === 'image/webp') {
    return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

function maskIdCard(id) {
  const s = String(id || '').trim();
  return s.length >= 4 ? `****${s.slice(-4)}` : '****';
}

async function readStreamToBuffer(body) {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) {
    if (body.length > MAX_IMAGE_BYTES) fail(413, 'Kích thước ảnh vượt quá giới hạn 15MB.');
    return body;
  }
  if (body instanceof Uint8Array) {
    if (body.length > MAX_IMAGE_BYTES) fail(413, 'Kích thước ảnh vượt quá giới hạn 15MB.');
    return Buffer.from(body);
  }
  if (typeof body.transformToByteArray === 'function') {
    const arr = await body.transformToByteArray();
    if (arr.length > MAX_IMAGE_BYTES) fail(413, 'Kích thước ảnh vượt quá giới hạn 15MB.');
    return Buffer.from(arr);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_IMAGE_BYTES) fail(413, 'Kích thước ảnh vượt quá giới hạn 15MB.');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function normalizeContractNumber(input) {
  return normalizeCertificateNumber(input);
}

function toIsoDate(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
  }
  const vn = /^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})$/.exec(s);
  if (vn) {
    const iso = `${vn[3]}-${vn[2].padStart(2, '0')}-${vn[1].padStart(2, '0')}`;
    const d = new Date(`${iso}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
  }
  return null;
}

function toDisplayDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

export async function checkDuplicateLoanAndContract(
  { userId, contractNumber, fileHash, fileKey, lenderName, loanType, principalAmount, startDate },
  db = null,
) {
  const queryOne = (sql, params) => (db ? db.query(sql, params).then(r => r.rows[0] || null) : one(sql, params));

  if (fileHash || fileKey) {
    const dupDoc = await queryOne(
      `SELECT ld.document_id, l.loan_id, l.loan_name
       FROM loan_documents ld
       JOIN loans l ON l.loan_id = ld.loan_id
       WHERE ($1::text IS NOT NULL AND ld.file_hash = $1)
          OR ($2::text IS NOT NULL AND ld.file_url = $2)
       LIMIT 1`,
      [fileHash || null, fileKey || null],
    );
    if (dupDoc) {
      fail(
        409,
        `Ảnh hợp đồng này đã được sử dụng cho khoản vay "${dupDoc.loan_name}". Không thể tạo trùng lặp.`,
      );
    }
  }

  const normContract = normalizeContractNumber(contractNumber);
  if (userId && normContract) {
    const dupContract = await queryOne(
      `SELECT loan_id, loan_name, contract_number
       FROM loans
       WHERE user_id = $1
         AND contract_number IS NOT NULL
         AND UPPER(REGEXP_REPLACE(TRIM(contract_number), '\\s+', ' ', 'g')) = $2
       LIMIT 1`,
      [userId, normContract],
    );
    if (dupContract) {
      fail(
        409,
        `Hợp đồng số "${dupContract.contract_number}" đã tồn tại trong danh mục khoản vay ("${dupContract.loan_name}").`,
      );
    }
  }

  if (userId && lenderName && loanType && principalAmount && startDate) {
    const dupCombo = await queryOne(
      `SELECT loan_id, loan_name
       FROM loans
       WHERE user_id = $1
         AND LOWER(TRIM(lender_name)) = LOWER(TRIM($2))
         AND loan_type = $3
         AND principal_amount = $4
         AND start_date = $5
         AND status IN ('ACTIVE', 'OVERDUE')
       LIMIT 1`,
      [userId, lenderName, loanType, Number(principalAmount), startDate],
    );
    if (dupCombo) {
      fail(
        409,
        `Khoản vay tương tự tại ${lenderName} (${Number(principalAmount).toLocaleString('vi-VN')} đ, ngày ${toDisplayDate(startDate) || startDate}) đang hoạt động.`,
      );
    }
  }
}

export async function matchUserCollateralHint({ userId, collateralHint }, db = null) {
  if (!userId || !collateralHint) return null;
  const queryRows = (sql, params) => (db ? db.query(sql, params).then(r => r.rows) : rows(sql, params));
  const assets = await queryRows(
    `SELECT asset_id, asset_name, asset_type, asset_value, certificate_number
     FROM assets
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [userId],
  );
  if (!assets.length) return null;

  const hintNorm = normalizeVietnamese(collateralHint);
  const hintCompact = hintNorm.replace(/\s+/g, '');

  for (const a of assets) {
    const certNorm = normalizeVietnamese(a.certificate_number || '').replace(/\s+/g, '');
    if (certNorm.length >= 4 && hintCompact.includes(certNorm)) {
      return {
        matched_collateral_id: String(a.asset_id),
        matched_collateral_name: a.asset_name,
        matched_collateral_value: Number(a.asset_value),
      };
    }
    const nameTokens = normalizeVietnamese(a.asset_name)
      .split(' ')
      .filter(t => t.length >= 4);
    const hitCount = nameTokens.filter(t => hintNorm.includes(t)).length;
    if (nameTokens.length >= 2 && hitCount >= Math.min(3, nameTokens.length)) {
      return {
        matched_collateral_id: String(a.asset_id),
        matched_collateral_name: a.asset_name,
        matched_collateral_value: Number(a.asset_value),
      };
    }
  }
  return null;
}

function buildContractOcrPrompt({ documentCategory, todayIso }) {
  const categoryLabel =
    documentCategory === 'CREDIT_CARD_STATEMENT'
      ? 'Sao kê / Hợp đồng thẻ tín dụng'
      : 'Hợp đồng tín dụng / Vay vốn ngân hàng';
  return [
    'Bạn là chuyên viên thẩm định & bóc tách hợp đồng tín dụng ngân hàng tại Việt Nam.',
    `Ngày hiện tại (UTC+7): ${todayIso}.`,
    `Người dùng chọn loại chứng từ: ${documentCategory} (${categoryLabel}).`,
    '',
    'Hãy đọc kỹ hình ảnh hợp đồng/sao kê và trả về DUY NHẤT một JSON object hợp lệ với cấu trúc sau:',
    '{',
    '  "is_valid_contract": boolean, // true nếu đây là hợp đồng tín dụng, hợp đồng vay vốn hoặc sao kê thẻ tín dụng hợp lệ; false nếu là ảnh mờ không đọc được, ảnh phong cảnh, tin nhắn, hoặc chứng thư thẩm định tài sản không phải hợp đồng vay',
    '  "document_category": "LOAN_CONTRACT" | "CREDIT_CARD_STATEMENT" | "INVALID",',
    '  "suspected_tampering": boolean, // true nếu là ảnh chụp lại màn hình điện thoại/máy tính (moire, thanh UI), cắt ghép photoshop thô hoặc tẩy xóa số liệu. Lưu ý: văn bản in mẫu hợp lệ có chữ ký & con dấu đỏ ngân hàng KHÔNG phải tampering.',
    '  "tampering_reason": string | null,',
    '  "borrower_name": string | null, // Họ tên bên vay / chủ thẻ',
    '  "borrower_id_card": string | null, // Chỉ lấy đúng dãy số CCCD/CMND (12 số nếu có)',
    '  "contract_number": string | null, // Số hợp đồng đầy đủ (VD: "HD-VCB/2026-1122", "HD-2026/089", "HD-MB/2026-388")',
    '  "lender_name": string | null, // Tên ngân hàng / TCTD ngắn gọn chuẩn (VD: "Vietcombank", "Techcombank", "MBBank", "BIDV", "VietinBank", "VPBank", "TPBank", "ACB")',
    '  "loan_type": "MORTGAGE" | "CAR" | "CONSUMER" | "CREDIT_CARD" | "OTHER", // Quy tắc: Mua ô tô/xe => CAR; Thế chấp BĐS hoặc Cầm cố sổ tiết kiệm/TSBĐ => MORTGAGE; Thẻ tín dụng => CREDIT_CARD; Vay tiêu dùng tín chấp không TSBĐ => CONSUMER',
    '  "loan_name": string | null, // Tên khoản vay / mục đích vay ngắn gọn rõ ràng',
    '  "principal_amount": number | null, // Số tiền vay / giải ngân / hạn mức bằng số VNĐ (VD: 200000000, 1500000000)',
    '  "interest_rate": number | null, // Lãi suất %/năm dạng số (VD: 7.5, 9.2, 8.5)',
    '  "tenor_months": number | null, // Kỳ hạn vay quy ra số tháng nguyên (VD: 12, 60, 120)',
    '  "start_date": string | null, // Ngày giải ngân / ngày ký định dạng YYYY-MM-DD',
    '  "collateral_hint": string | null, // Mô tả tài sản bảo đảm ghi trên hợp đồng nếu có (VD: "Sổ tiết kiệm FinBank TK-8899001122")',
    '  "confidence_score": number, // 0.0 đến 1.0',
    '  "summary": string // Nhận xét ngắn gọn bằng tiếng Việt (1-2 câu)',
    '}',
  ].join('\n');
}

export async function callGeminiContractOcr({
  imageBuffer,
  mimeType,
  documentCategory,
  todayIso,
  fetchFn = globalThis.fetch,
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    fail(503, 'Dịch vụ OCR hợp đồng (Gemini API) chưa được cấu hình.');
  }
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const payload = {
    contents: [
      {
        parts: [
          { text: buildContractOcrPrompt({ documentCategory, todayIso }) },
          {
            inlineData: {
              mimeType,
              data: imageBuffer.toString('base64'),
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 1024,
      responseMimeType: 'application/json',
    },
  };

  let response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(75000),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      fail(504, 'Kết nối tới dịch vụ OCR Gemini bị quá thời gian. Vui lòng thử lại.');
    }
    fail(502, 'Không thể kết nối tới dịch vụ OCR Gemini.');
  }

  if (!response.ok) {
    if (response.status === 429) {
      fail(429, 'Dịch vụ OCR Gemini đang quá tải giới hạn miễn phí. Vui lòng thử lại sau.');
    }
    fail(502, `Dịch vụ OCR Gemini trả về lỗi (${response.status}).`);
  }

  let data;
  try {
    data = await response.json();
  } catch {
    fail(502, 'Phản hồi OCR từ Gemini không hợp lệ.');
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText || typeof rawText !== 'string') {
    fail(502, 'Gemini không trả về dữ liệu bóc tách hợp đồng.');
  }

  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    fail(502, 'Không thể phân tích JSON bóc tách hợp đồng từ Gemini.');
  }
}

export function validateContractOcrResult(result, { user }) {
  if (!result || typeof result !== 'object') {
    fail(502, 'Kết quả OCR hợp đồng không hợp lệ.');
  }

  if (!result.is_valid_contract || Number(result.confidence_score ?? 0) < MIN_CONFIDENCE_SCORE) {
    fail(
      422,
      result.summary ||
        'Ảnh không phải hợp đồng tín dụng / sao kê hợp lệ hoặc quá mờ không thể bóc tách.',
    );
  }

  if (result.suspected_tampering) {
    fail(
      422,
      `Hợp đồng có dấu hiệu bất thường hoặc chỉnh sửa: ${result.tampering_reason || 'Không đạt kiểm định hình ảnh.'}`,
    );
  }

  const expectedId = String(user.id_card_number || '').trim();
  const extractedId = String(result.borrower_id_card || '').replace(/\D/g, '');
  if (!extractedId || extractedId.length !== 12) {
    fail(422, 'Không tìm thấy số CCCD 12 số của bên vay trên hợp đồng.');
  }
  if (extractedId !== expectedId) {
    fail(
      422,
      `Hợp đồng không thuộc chính chủ! CCCD bên vay (${maskIdCard(extractedId)}) không khớp với hồ sơ eKYC (${maskIdCard(expectedId)}).`,
    );
  }

  if (user.full_name && result.borrower_name) {
    const expectedName = normalizeVietnamese(user.full_name);
    const extractedName = normalizeVietnamese(result.borrower_name);
    if (
      expectedName.length >= 4 &&
      extractedName.length >= 4 &&
      !extractedName.includes(expectedName) &&
      !expectedName.includes(extractedName)
    ) {
      fail(
        422,
        `Tên bên vay trên hợp đồng (${result.borrower_name}) không khớp với hồ sơ eKYC (${user.full_name}).`,
      );
    }
  }

  const principalAmount = Number(result.principal_amount);
  if (!Number.isFinite(principalAmount) || principalAmount < 1_000_000) {
    fail(422, 'Không đọc được số tiền vay hợp lệ (>= 1.000.000 đ) trên hợp đồng.');
  }

  const interestRate = Number(result.interest_rate);
  if (!Number.isFinite(interestRate) || interestRate < 0 || interestRate > 100) {
    fail(422, 'Không đọc được lãi suất hợp lệ trên hợp đồng.');
  }

  const tenorMonths = Number(result.tenor_months);
  if (!Number.isFinite(tenorMonths) || tenorMonths < 1 || tenorMonths > 600) {
    fail(422, 'Không đọc được kỳ hạn vay hợp lệ trên hợp đồng.');
  }

  const startDateIso = toIsoDate(result.start_date);
  if (!startDateIso) {
    fail(422, 'Không đọc được ngày giải ngân / ngày ký hợp lệ trên hợp đồng.');
  }

  const lenderName = String(result.lender_name || '').trim().slice(0, 100);
  if (lenderName.length < 2) {
    fail(422, 'Không xác định được tên ngân hàng / tổ chức cho vay.');
  }

  const rawType = String(result.loan_type || 'OTHER').toUpperCase();
  const loanType = LOAN_TYPES.includes(rawType) ? rawType : 'OTHER';
  const contractNumber = normalizeContractNumber(result.contract_number);
  const loanName =
    String(result.loan_name || '').trim().slice(0, 150) || `${lenderName} - ${contractNumber || 'Khoản vay'}`;

  return {
    document_category: String(result.document_category || 'LOAN_CONTRACT'),
    contract_number: contractNumber,
    borrower_name: result.borrower_name ? String(result.borrower_name).trim().slice(0, 150) : null,
    borrower_id_card: extractedId,
    lender_name: lenderName,
    loan_type: loanType,
    loan_name: loanName,
    principal_amount: Math.round(principalAmount),
    interest_rate: Math.round(interestRate * 100) / 100,
    tenor_months: Math.round(tenorMonths),
    start_date_iso: startDateIso,
    start_date: toDisplayDate(startDateIso),
    collateral_hint: result.collateral_hint ? String(result.collateral_hint).trim().slice(0, 300) : null,
    confidence_score: Math.min(1, Math.max(0, Number(result.confidence_score || 0))),
    summary: String(result.summary || 'Bóc tách hợp đồng thành công.').trim(),
  };
}

export async function scanLoanContractForUser(
  { userId, fileKey, documentCategory = 'LOAN_CONTRACT' },
  deps = {},
) {
  if (!fileKey || typeof fileKey !== 'string') {
    fail(400, 'Vui lòng cung cấp contract_file_key đã tải lên.');
  }
  if (!CONTRACT_CATEGORIES.includes(documentCategory)) {
    fail(400, 'document_category không hợp lệ.');
  }

  const user = await one(
    'SELECT user_id, full_name, id_card_number, is_ekyc_verified FROM users WHERE user_id=$1',
    [userId],
  );
  if (!user || !user.is_ekyc_verified || !/^\d{12}$/.test(String(user.id_card_number || '').trim())) {
    fail(403, 'Vui lòng xác thực định danh eKYC CCCD ở Hồ sơ cá nhân trước khi quét hợp đồng vay.');
  }

  const uploadRow = await one(
    `SELECT file_key, folder, is_public, content_type, confirmed_at
     FROM storage_uploads
     WHERE file_key=$1 AND user_id=$2 AND folder IN ('contracts','legal-documents') AND confirmed_at IS NOT NULL`,
    [fileKey, userId],
  );
  if (!uploadRow) {
    fail(400, 'Ảnh hợp đồng chưa được tải lên và xác nhận trên hệ thống.');
  }
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(uploadRow.content_type)) {
    fail(400, 'Hệ thống OCR chỉ hỗ trợ tệp ảnh (JPEG, PNG, WEBP).');
  }

  let imageBuffer;
  if (deps.readImageBuffer) {
    imageBuffer = await deps.readImageBuffer(uploadRow);
  } else {
    requireR2();
    const bucket = uploadRow.is_public ? process.env.R2_BUCKET_PUBLIC : process.env.R2_BUCKET_PRIVATE;
    const obj = await r2Client.send(new GetObjectCommand({ Bucket: bucket, Key: fileKey }));
    imageBuffer = await readStreamToBuffer(obj?.Body);
  }

  if (!imageBuffer || imageBuffer.length < 16) {
    fail(400, 'Không đọc được dữ liệu ảnh hợp đồng từ bộ nhớ lưu trữ.');
  }
  if (!deps.readImageBuffer && !matchesImageMagicBytes(imageBuffer, uploadRow.content_type)) {
    fail(400, 'Nội dung ảnh hợp đồng không khớp định dạng JPEG/PNG/WEBP hợp lệ.');
  }

  const fileHash = createHash('sha256').update(imageBuffer).digest('hex');

  // Lớp 1: Chặn trùng lặp ảnh hợp đồng trước khi gọi Gemini
  await checkDuplicateLoanAndContract({ fileHash, fileKey });

  const todayIso = todayVnIso(deps.now);
  const rawGemini = deps.geminiResult
    ? deps.geminiResult
    : await callGeminiContractOcr({
        imageBuffer,
        mimeType: uploadRow.content_type,
        documentCategory,
        todayIso,
        fetchFn: deps.fetchFn,
      });

  const verified = validateContractOcrResult(rawGemini, { user });

  // Lớp 2 & 3: Chặn trùng số hợp đồng và tổ hợp khoản vay đang mở
  await checkDuplicateLoanAndContract({
    userId,
    contractNumber: verified.contract_number,
    fileHash,
    fileKey,
    lenderName: verified.lender_name,
    loanType: verified.loan_type,
    principalAmount: verified.principal_amount,
    startDate: verified.start_date_iso,
  });

  const matchedCollateral = await matchUserCollateralHint({
    userId,
    collateralHint: verified.collateral_hint,
  });

  return {
    ...verified,
    contract_file_key: fileKey,
    file_hash: fileHash,
    ocr_provider: 'GEMINI_3_5_FLASH_LITE',
    matched_collateral_id: matchedCollateral?.matched_collateral_id ?? null,
    matched_collateral_name: matchedCollateral?.matched_collateral_name ?? null,
    matched_collateral_value: matchedCollateral?.matched_collateral_value ?? null,
  };
}
