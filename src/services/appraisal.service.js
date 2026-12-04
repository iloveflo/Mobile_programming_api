import { createHash, randomUUID } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { r2Client, requireR2 } from '../config/r2.js';
import { MAX_LTV_BY_ASSET_TYPE } from '../config/constants.js';
import { one, insert, fail } from '../utils/api.js';

export const ASSET_TYPES = ['REAL_ESTATE', 'VEHICLE', 'SAVINGS', 'OTHER'];

export const ASSET_VALUE_BOUNDS = {
  REAL_ESTATE: { min: 100_000_000, max: 200_000_000_000, label: 'Bất động sản / Nhà đất' },
  VEHICLE: { min: 50_000_000, max: 20_000_000_000, label: 'Phương tiện vận tải / Ô tô' },
  SAVINGS: { min: 10_000_000, max: 100_000_000_000, label: 'Sổ tiết kiệm / Tiền gửi' },
  OTHER: { min: 10_000_000, max: 50_000_000_000, label: 'Tài sản bảo đảm khác' },
};

const APPRAISAL_PROVIDER_NAME = 'GEMINI_3_5_FLASH_LITE';
const APPRAISAL_TTL_MINUTES = 30;
const MIN_CONFIDENCE_SCORE = 0.55;

export function normalizeVietnamese(input) {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeCertificateNumber(input) {
  if (input === null || input === undefined) return null;
  const cleaned = String(input).trim().replace(/\s+/g, ' ').toUpperCase();
  return cleaned.length > 0 ? cleaned : null;
}

export function todayVnIso(now = new Date()) {
  const vnTime = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  return vnTime.toISOString().slice(0, 10);
}

function isValidIsoDate(val) {
  if (!val || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const parsed = new Date(`${val}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === val;
}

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

export async function checkDuplicateCollateral(
  { userId, assetType, assetName, certificateNumber, imageHash, fileKey },
  db = null,
) {
  const queryOne = (sql, params) => (db ? db.query(sql, params).then(r => r.rows[0] || null) : one(sql, params));

  if (imageHash || fileKey) {
    const dupImage = await queryOne(
      `SELECT asset_id, asset_name FROM assets
       WHERE ($1::text IS NOT NULL AND image_hash = $1)
          OR ($2::text IS NOT NULL AND legal_document_url = $2)
       LIMIT 1`,
      [imageHash || null, fileKey || null],
    );
    if (dupImage) {
      fail(409, `Ảnh chứng từ này đã được sử dụng cho tài sản "${dupImage.asset_name}". Không thể thế chấp trùng lặp.`);
    }
  }

  const normCert = normalizeCertificateNumber(certificateNumber);
  if (normCert) {
    const dupCert = await queryOne(
      `SELECT asset_id, asset_name, certificate_number FROM assets
       WHERE certificate_number IS NOT NULL
         AND UPPER(REGEXP_REPLACE(TRIM(certificate_number), '\\s+', ' ', 'g')) = $1
       LIMIT 1`,
      [normCert],
    );
    if (dupCert) {
      fail(409, `Tài sản với mã chứng từ "${dupCert.certificate_number}" đã tồn tại trên hệ thống ("${dupCert.asset_name}").`);
    }
  }

  if (userId && assetType && assetName) {
    const normName = String(assetName).trim().replace(/\s+/g, ' ').toLowerCase();
    const dupName = await queryOne(
      `SELECT asset_id, asset_name FROM assets
       WHERE user_id = $1
         AND asset_type = $2
         AND LOWER(REGEXP_REPLACE(TRIM(asset_name), '\\s+', ' ', 'g')) = $3
       LIMIT 1`,
      [userId, assetType, normName],
    );
    if (dupName) {
      fail(409, `Tài sản "${dupName.asset_name}" đã tồn tại trong danh mục tài sản bảo đảm của bạn.`);
    }
  }
}

function buildAppraisalPrompt({ selectedAssetType, todayIso }) {
  const typeDesc = ASSET_VALUE_BOUNDS[selectedAssetType]?.label || selectedAssetType;
  return [
    'Bạn là hệ thống thẩm định giá & kiểm định chứng từ tài sản bảo đảm độc lập theo chuẩn ngân hàng Việt Nam.',
    `Ngày hiện tại (UTC+7): ${todayIso}.`,
    `Khách hàng đang đăng ký loại tài sản: ${selectedAssetType} (${typeDesc}).`,
    '',
    'Hãy phân tích kỹ hình ảnh đính kèm và trả về DUY NHẤT một JSON object hợp lệ với các trường sau:',
    '{',
    '  "is_valid_document": boolean, // true nếu đây là chứng thư thẩm định giá, sổ đỏ/sổ hồng, giấy đăng ký xe, hoặc sổ tiết kiệm hợp lệ; false nếu ảnh mờ không đọc được, ảnh trắng, ảnh phong cảnh/vật nuôi/người không liên quan',
    '  "document_category": "VALUATION_CERTIFICATE" | "LAND_CERTIFICATE" | "VEHICLE_REGISTRATION" | "SAVINGS_PASSBOOK" | "OTHER_LEGAL_DOC" | "INVALID",',
    '  "asset_type_detected": "REAL_ESTATE" | "VEHICLE" | "SAVINGS" | "OTHER" | "UNKNOWN", // Phân loại theo TÀI SẢN được thẩm định (VD: Chứng thư thẩm định giá Ô tô => VEHICLE; Sổ hồng/Chứng thư BĐS => REAL_ESTATE; Sổ tiết kiệm => SAVINGS)',
    '  "suspected_tampering": boolean, // true nếu ảnh có dấu hiệu chụp lại màn hình điện thoại/máy tính (sọc moire, viền màn hình, thanh UI), cắt ghép photoshop lộ liễu, tẩy xóa số liệu hoặc thiếu hẳn chữ ký/con dấu ở mẫu chứng thư/sổ có mục ký đóng dấu. Lưu ý: các chữ in như "Mẫu kiểm thử", "Mẫu 1D" trên tài liệu có con dấu/chữ ký hợp lệ là tài liệu test hợp lệ, KHÔNG phải tampering.',
    '  "tampering_reason": string | null,',
    '  "is_invalid_status": boolean, // true nếu chứng từ ghi đã tất toán, hết hiệu lực, đã hủy, đã thanh lý, đã thu hồi, quá hạn',
    '  "owner_name": string | null, // Họ tên chủ tài sản / chủ sở hữu / người sử dụng đất',
    '  "owner_id_card": string | null, // Chỉ lấy đúng dãy số CCCD/CMND (thường 12 chữ số), không kèm chữ',
    '  "asset_name": string | null, // Tên tài sản ngắn gọn, rõ ràng (VD: "Ô tô VinFast VF8 Plus 2024 – BKS 17A-388.99", "Sổ tiết kiệm FINBANK TK-8899001122", "Bất động sản Thửa 142 Tờ 18 - Khu đô thị Sunrise Q7")',
    '  "certificate_number": string | null, // Số chứng thư, số tài khoản tiết kiệm, biển số/số khung, hoặc số thửa/tờ bản đồ/số GCN (VD: "CT-2026/8899-FINVALUE", "TK-8899001122", "Thửa 142 - Tờ 18")',
    '  "issuer_name": string | null, // Đơn vị cấp / công ty thẩm định / ngân hàng / sở TNMT',
    '  "valuation_date": string | null, // Định dạng YYYY-MM-DD (ngày định giá, ngày gửi hoặc ngày cấp). Nếu không có thì null.',
    '  "expiry_date": string | null, // Định dạng YYYY-MM-DD (ngày đến hạn / ngày hết hạn). Nếu là sổ đỏ/tài sản không ghi ngày hết hạn thì null.',
    '  "appraised_value": number | null, // Giá trị định giá / số tiền gửi gốc bằng số VNĐ (VD: 750000000). Nếu không đọc được giá trị thì null.',
    '  "confidence_score": number, // Từ 0.0 đến 1.0',
    '  "appraisal_summary": string // Tóm tắt kết quả thẩm định bằng tiếng Việt (1-2 câu)',
    '}',
  ].join('\n');
}

export async function callGeminiVision({
  imageBuffer,
  mimeType,
  selectedAssetType,
  todayIso,
  fetchFn = globalThis.fetch,
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    fail(503, 'Dịch vụ thẩm định bên thứ 3 (Gemini API) chưa được cấu hình.');
  }
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const payload = {
    contents: [
      {
        parts: [
          { text: buildAppraisalPrompt({ selectedAssetType, todayIso }) },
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
      fail(504, 'Kết nối tới đối tác thẩm định Gemini bị quá thời gian. Vui lòng thử lại.');
    }
    fail(502, 'Không thể kết nối tới dịch vụ thẩm định bên thứ 3 (Gemini).');
  }

  if (!response.ok) {
    if (response.status === 429) {
      fail(429, 'Dịch vụ thẩm định Gemini đang quá tải giới hạn miễn phí. Vui lòng thử lại sau ít phút.');
    }
    fail(502, `Đối tác thẩm định Gemini trả về lỗi (${response.status}).`);
  }

  let data;
  try {
    data = await response.json();
  } catch {
    fail(502, 'Phản hồi từ đối tác thẩm định Gemini không hợp lệ.');
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText || typeof rawText !== 'string') {
    fail(502, 'Đối tác thẩm định Gemini không trả về dữ liệu phân tích.');
  }

  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    fail(502, 'Không thể đọc cấu trúc JSON từ đối tác thẩm định Gemini.');
  }
}

export function validateAppraisalResult(result, { selectedAssetType, user, todayIso }) {
  if (!result || typeof result !== 'object') {
    fail(502, 'Kết quả thẩm định từ đối tác không hợp lệ.');
  }

  if (!result.is_valid_document || Number(result.confidence_score ?? 0) < MIN_CONFIDENCE_SCORE) {
    fail(
      422,
      result.appraisal_summary ||
        'Ảnh không phải chứng từ tài sản hợp lệ hoặc quá mờ/không đủ thông tin để thẩm định.',
    );
  }

  if (result.suspected_tampering) {
    fail(
      422,
      `Chứng từ có dấu hiệu bất thường hoặc chỉnh sửa: ${result.tampering_reason || 'Không đạt kiểm định hình ảnh.'}`,
    );
  }

  if (result.is_invalid_status) {
    fail(422, 'Giấy tờ tài sản đã tất toán, hết hiệu lực hoặc bị thu hồi.');
  }

  const detectedType = String(result.asset_type_detected || 'UNKNOWN').toUpperCase();
  if (detectedType !== selectedAssetType) {
    const selectedLabel = ASSET_VALUE_BOUNDS[selectedAssetType]?.label || selectedAssetType;
    const detectedLabel = ASSET_VALUE_BOUNDS[detectedType]?.label || detectedType;
    fail(
      422,
      `Loại tài sản trên chứng từ (${detectedLabel}) không khớp với loại tài sản bạn đã chọn (${selectedLabel}).`,
    );
  }

  // Kiểm tra chính chủ dựa trên hồ sơ eKYC
  const expectedId = String(user.id_card_number || '').trim();
  const extractedId = String(result.owner_id_card || '').replace(/\D/g, '');
  if (!extractedId || extractedId.length !== 12) {
    fail(422, 'Không tìm thấy số CCCD 12 số của chủ tài sản trên chứng từ.');
  }
  if (extractedId !== expectedId) {
    fail(
      422,
      `Chứng từ không thuộc chính chủ! Số CCCD trên giấy tờ (${maskIdCard(extractedId)}) không khớp với hồ sơ eKYC (${maskIdCard(expectedId)}).`,
    );
  }

  if (user.full_name && result.owner_name) {
    const expectedName = normalizeVietnamese(user.full_name);
    const extractedName = normalizeVietnamese(result.owner_name);
    if (
      expectedName.length >= 4 &&
      extractedName.length >= 4 &&
      !extractedName.includes(expectedName) &&
      !expectedName.includes(extractedName)
    ) {
      fail(
        422,
        `Tên chủ tài sản trên chứng từ (${result.owner_name}) không khớp với hồ sơ eKYC (${user.full_name}).`,
      );
    }
  }

  // Kiểm tra ngày hết hạn / ngày định giá
  let expiryDate = null;
  if (result.expiry_date) {
    if (!isValidIsoDate(result.expiry_date)) {
      fail(422, 'Ngày hết hạn trên chứng từ không đúng định dạng.');
    }
    expiryDate = result.expiry_date;
    if (expiryDate < todayIso) {
      fail(422, `Giấy tờ/tài sản bảo đảm đã hết hạn vào ngày ${expiryDate}.`);
    }
  }

  let valuationDate = todayIso;
  if (result.valuation_date) {
    if (isValidIsoDate(result.valuation_date)) {
      const tomorrow = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      if (result.valuation_date > tomorrow) {
        fail(422, `Ngày định giá trên chứng từ (${result.valuation_date}) không hợp lệ (ở tương lai).`);
      }
      valuationDate = result.valuation_date;
    }
  }

  const appraisedValue = Number(result.appraised_value);
  const bounds = ASSET_VALUE_BOUNDS[selectedAssetType] || ASSET_VALUE_BOUNDS.OTHER;
  if (!Number.isFinite(appraisedValue) || appraisedValue < bounds.min || appraisedValue > bounds.max) {
    fail(
      422,
      `Giá trị thẩm định (${Number.isFinite(appraisedValue) ? appraisedValue.toLocaleString('vi-VN') : 'không xác định'} đ) nằm ngoài hạn mức cho phép của ${bounds.label}.`,
    );
  }

  const assetName = String(result.asset_name || '').trim().slice(0, 150);
  if (assetName.length < 3) {
    fail(422, 'Không xác định được tên tài sản bảo đảm từ chứng từ.');
  }

  return {
    asset_name: assetName,
    asset_type: selectedAssetType,
    appraised_value: Math.round(appraisedValue),
    certificate_number: normalizeCertificateNumber(result.certificate_number),
    owner_name: result.owner_name ? String(result.owner_name).trim().slice(0, 150) : null,
    owner_id_card: extractedId,
    issuer_name: result.issuer_name ? String(result.issuer_name).trim().slice(0, 200) : null,
    valuation_date: valuationDate,
    expiry_date: expiryDate,
    confidence_score: Math.min(1, Math.max(0, Number(result.confidence_score || 0))),
    appraisal_summary: String(result.appraisal_summary || 'Đã thẩm định hợp lệ qua đối tác bên thứ 3.').trim(),
  };
}

export async function appraiseCollateralForUser(
  { userId, assetType, fileKey },
  deps = {},
) {
  const selectedAssetType = String(assetType || '').toUpperCase();
  if (!ASSET_TYPES.includes(selectedAssetType)) {
    fail(400, 'Loại tài sản bảo đảm không hợp lệ.');
  }
  if (!fileKey || typeof fileKey !== 'string') {
    fail(400, 'Vui lòng cung cấp file_key ảnh chứng từ đã tải lên.');
  }

  const user = await one(
    'SELECT user_id, full_name, id_card_number, is_ekyc_verified FROM users WHERE user_id=$1',
    [userId],
  );
  if (!user || !user.is_ekyc_verified || !/^\d{12}$/.test(String(user.id_card_number || '').trim())) {
    fail(403, 'Vui lòng xác thực định danh eKYC CCCD ở Hồ sơ cá nhân trước khi thẩm định tài sản bảo đảm.');
  }

  const uploadRow = await one(
    `SELECT file_key, folder, is_public, content_type, confirmed_at
     FROM storage_uploads
     WHERE file_key=$1 AND user_id=$2 AND folder IN ('legal-documents','collaterals') AND confirmed_at IS NOT NULL`,
    [fileKey, userId],
  );
  if (!uploadRow) {
    fail(400, 'Ảnh chứng từ tài sản chưa được tải lên và xác nhận trên hệ thống.');
  }
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(uploadRow.content_type)) {
    fail(400, 'Hệ thống thẩm định chỉ hỗ trợ tệp ảnh (JPEG, PNG, WEBP).');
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
    fail(400, 'Không đọc được dữ liệu ảnh chứng từ từ bộ nhớ lưu trữ.');
  }
  if (!deps.readImageBuffer && !matchesImageMagicBytes(imageBuffer, uploadRow.content_type)) {
    fail(400, 'Nội dung ảnh chứng từ không khớp định dạng JPEG/PNG/WEBP hợp lệ.');
  }

  const imageHash = createHash('sha256').update(imageBuffer).digest('hex');

  // Kiểm tra trùng lặp ảnh trước khi gọi Gemini để tiết kiệm quota
  await checkDuplicateCollateral({ imageHash, fileKey });

  const todayIso = todayVnIso(deps.now);
  const rawGemini = deps.geminiResult
    ? deps.geminiResult
    : await callGeminiVision({
        imageBuffer,
        mimeType: uploadRow.content_type,
        selectedAssetType,
        todayIso,
        fetchFn: deps.fetchFn,
      });

  const verified = validateAppraisalResult(rawGemini, {
    selectedAssetType,
    user,
    todayIso,
  });

  // Kiểm tra trùng lặp sau khi trích xuất số chứng từ & tên tài sản
  await checkDuplicateCollateral({
    userId,
    assetType: selectedAssetType,
    assetName: verified.asset_name,
    certificateNumber: verified.certificate_number,
    imageHash,
    fileKey,
  });

  const appraisalId = `APR-${randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()}`;
  const expiresAt = new Date(Date.now() + APPRAISAL_TTL_MINUTES * 60 * 1000);

  await insert('collateral_appraisals', {
    appraisal_id: appraisalId,
    user_id: userId,
    file_key: fileKey,
    image_hash: imageHash,
    asset_type: verified.asset_type,
    asset_name: verified.asset_name,
    appraised_value: verified.appraised_value,
    certificate_number: verified.certificate_number,
    owner_name: verified.owner_name,
    owner_id_card: verified.owner_id_card,
    valuation_date: verified.valuation_date,
    expiry_date: verified.expiry_date,
    issuer_name: verified.issuer_name,
    confidence_score: verified.confidence_score,
    provider: APPRAISAL_PROVIDER_NAME,
    appraisal_summary: verified.appraisal_summary,
    raw_result: JSON.stringify(rawGemini),
    status: 'APPROVED',
    expires_at: expiresAt,
  });

  return {
    appraisal_id: appraisalId,
    appraisal_provider: APPRAISAL_PROVIDER_NAME,
    appraisal_status: 'APPROVED',
    asset_type: verified.asset_type,
    asset_name: verified.asset_name,
    appraised_value: verified.appraised_value,
    max_ltv_ratio: MAX_LTV_BY_ASSET_TYPE[verified.asset_type] ?? MAX_LTV_BY_ASSET_TYPE.OTHER,
    certificate_number: verified.certificate_number,
    owner_name: verified.owner_name,
    owner_id_card: verified.owner_id_card,
    issuer_name: verified.issuer_name,
    valuation_date: verified.valuation_date,
    expiry_date: verified.expiry_date,
    confidence_score: verified.confidence_score,
    appraisal_summary: verified.appraisal_summary,
    legal_document_url: fileKey,
    expires_at: expiresAt.toISOString(),
  };
}
