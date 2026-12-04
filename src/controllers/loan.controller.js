import { endpoint, rows, one, found, insert, text, number, choice, date, booleans, id, fail } from '../utils/api.js';
import { assetDto } from '../utils/dto.js';
import { MAX_LTV_BY_ASSET_TYPE } from '../config/constants.js';
import * as service from '../services/loan.service.js';
import { computeUserPortfolioLtv } from '../services/credit.service.js';
import { callProvider } from '../services/provider.service.js';
import { appraiseCollateralForUser, checkDuplicateCollateral } from '../services/appraisal.service.js';
import { scanLoanContractForUser } from '../services/contract_ocr.service.js';
import { withTransaction } from '../config/db.js';
import { deleteR2Object } from '../config/r2.js';
import { notifyBalanceFluctuation } from '../services/notification.service.js';
export const getLoans = endpoint(async req => {
  const params = [req.user.user_id]; let where = 'user_id=$1';
  for (const key of ['status','lender','keyword']) if (req.query[key]) {
    params.push(text(req.query[key], key)); const p = `$${params.length}`;
    where += key === 'status' ? ` AND status=${p}` : key === 'lender' ? ` AND lender_name ILIKE '%' || ${p} || '%'` : ` AND (loan_name ILIKE '%' || ${p} || '%' OR lender_name ILIKE '%' || ${p} || '%' OR loan_id::text ILIKE '%' || ${p} || '%')`;
  }
  const loans = await rows(`SELECT loan_id FROM loans WHERE ${where} ORDER BY created_at DESC`, params);
  return Promise.all(loans.map(l => service.loanDetail(req.user.user_id, l.loan_id)));
});
export const getLoanDetail = endpoint(req => service.loanDetail(req.user.user_id, req.params.loanId));
export const getPortfolioLtvSummary = endpoint(req => computeUserPortfolioLtv(req.user.user_id));
export const createLoan = endpoint(req => service.createLoan(req.user.user_id, req.body), 201);
export const updateLoan = endpoint(req => service.editLoan(req.user.user_id, req.params.loanId, req.body));
export const deleteLoan = endpoint(async req => {
  booleans(req.body, ['soft_delete']);
  const isHardDelete = req.body.soft_delete === false;
  const loanId = id(req.params.loanId);
  const objectsToDelete = [];
  const result = await withTransaction(async db => {
    const existing = found(await one(
      'SELECT loan_id, loan_name, outstanding_amount, status FROM loans WHERE loan_id=$1 AND user_id=$2 FOR UPDATE',
      [loanId, req.user.user_id],
      db,
    ));
    const isClosedOrSettled = ['CLOSED', 'SETTLED'].includes(String(existing.status || '').toUpperCase());
    if (isHardDelete && !isClosedOrSettled) {
      const paidSchedule = await one(
        "SELECT schedule_id FROM payment_schedules WHERE loan_id=$1 AND status='PAID' LIMIT 1",
        [existing.loan_id],
        db,
      );
      if (paidSchedule) {
        fail(409, 'Khoản vay này đã phát sinh giao dịch thanh toán nên không thể xóa.');
      }
    }
    if (isHardDelete) {
      const docs = await rows('SELECT DISTINCT file_url FROM loan_documents WHERE loan_id=$1', [existing.loan_id], db);
      const publicPrefix = process.env.R2_PUBLIC_DOMAIN ? `${process.env.R2_PUBLIC_DOMAIN.replace(/\/$/, '')}/` : '';
      for (const doc of docs) {
        const raw = doc.file_url;
        if (!raw) continue;
        const key = publicPrefix && raw.startsWith(publicPrefix) ? raw.slice(publicPrefix.length) : raw;
        if (!key || /^https?:/i.test(key) || key.includes('..')) continue;
        const usedElsewhere = await one(
          `SELECT 1 FROM loan_documents d JOIN loans l USING(loan_id) WHERE d.file_url=$1 AND l.user_id=$2 AND l.loan_id<>$3
           UNION ALL
           SELECT 1 FROM assets a WHERE a.user_id=$2 AND (a.legal_document_url=$1 OR a.image_url=$1)
           LIMIT 1`,
          [raw, req.user.user_id, existing.loan_id],
          db,
        );
        if (usedElsewhere) continue;
        const uploadRow = await one('SELECT is_public FROM storage_uploads WHERE file_key=$1 AND user_id=$2', [key, req.user.user_id], db);
        objectsToDelete.push({ fileKey: key, isPublic: uploadRow?.is_public ?? false });
        await db.query('DELETE FROM storage_uploads WHERE file_key=$1 AND user_id=$2', [key, req.user.user_id]);
      }
    }
    await db.query(
      "DELETE FROM notifications WHERE user_id=$1 AND notification_type IN ('OVERDUE_ALERT', 'PAYMENT_REMINDER') AND schedule_id IN (SELECT schedule_id FROM payment_schedules WHERE loan_id=$2)",
      [req.user.user_id, existing.loan_id],
    );
    const target = found(await one(
      isHardDelete
        ? 'DELETE FROM loans WHERE loan_id=$1 AND user_id=$2 RETURNING loan_id, loan_name, outstanding_amount'
        : "UPDATE loans SET status='CLOSED', outstanding_amount=0 WHERE loan_id=$1 AND user_id=$2 RETURNING loan_id, loan_name, outstanding_amount",
      [existing.loan_id, req.user.user_id],
      db,
    ));
    await notifyBalanceFluctuation(req.user.user_id, {
      title: isHardDelete ? 'Xóa khoản vay khỏi hệ thống' : 'Đóng / Tất toán khoản vay',
      message: `Khoản vay "${target.loan_name}" đã được ${isHardDelete ? 'xóa khỏi hệ thống' : 'đóng / tất toán'}. Dư nợ trước đó: ${Math.round(Number(target.outstanding_amount || 0)).toLocaleString('vi-VN')} đ.`,
      db,
      io: req.app?.get?.('io'),
    });
    return { loan_id: target.loan_id };
  });
  if (process.env.R2_ENDPOINT && objectsToDelete.length > 0) {
    await Promise.all(objectsToDelete.map(obj => deleteR2Object(obj)));
  }
  return result;
});
export const getLoanAssets = endpoint(async req => {
  const loanId = req.params.loanId || req.query.loan_id;
  if (loanId) await service.ownedLoan(req.user.user_id, loanId);
  const assetList = loanId
    ? await rows(
        `SELECT a.*, lc.priority_order
         FROM assets a
         LEFT JOIN loan_collaterals lc ON lc.asset_id=a.asset_id AND lc.loan_id=$2
         WHERE a.user_id=$1 AND (lc.loan_id=$2 OR a.loan_id=$2)
         ORDER BY COALESCE(lc.priority_order, 1) ASC, a.created_at DESC`,
        [req.user.user_id, id(loanId)],
      )
    : await rows('SELECT * FROM assets WHERE user_id=$1 ORDER BY created_at DESC', [req.user.user_id]);

  const excludeLoanId = req.query.exclude_loan_id || null;
  if (excludeLoanId) await service.ownedLoan(req.user.user_id, excludeLoanId);
  const byAsset = await service.computeUserAssetSecuredBreakdown(req.user.user_id, null, { excludeLoanId });

  const mapped = assetList.map(a => {
    const info = byAsset.get(a.asset_id) || { loanIds: [], debt: 0 };
    const maxLtv = MAX_LTV_BY_ASSET_TYPE[a.asset_type] ?? MAX_LTV_BY_ASSET_TYPE.OTHER;
    const maxCapacity = Number(a.asset_value) * maxLtv;
    const rawRemaining = Math.max(0, Math.round((maxCapacity - info.debt) * 100) / 100);
    return assetDto({
      ...a,
      max_ltv_ratio: maxLtv,
      linked_loan_ids: info.loanIds,
      total_secured_debt: info.debt,
      remaining_collateral_capacity: rawRemaining < 1 ? 0 : rawRemaining,
    });
  });
  if (req.query.available_only === 'true') {
    return mapped.filter(a => Number(a.remaining_collateral_capacity || 0) >= 1);
  }
  return mapped;
});
export const getLoanDocuments = endpoint(async req => {
  await service.ownedLoan(req.user.user_id, req.params.loanId);
  return rows('SELECT * FROM loan_documents WHERE loan_id=$1 ORDER BY created_at DESC', [req.params.loanId]);
});
export const appraiseCollateral = endpoint(async req => {
  const b = req.body || {};
  const assetType = choice(b.asset_type, 'asset_type', ['REAL_ESTATE', 'VEHICLE', 'SAVINGS', 'OTHER']);
  const fileKey = text(b.legal_document_url, 'legal_document_url', 500);
  return await appraiseCollateralForUser({
    userId: req.user.user_id,
    assetType,
    fileKey,
  });
});

export const addCollateral = endpoint(async req => {
  const b = req.body || {};
  if (!b.appraisal_id || typeof b.appraisal_id !== 'string' || !b.appraisal_id.trim()) {
    fail(400, 'Tài sản bảo đảm bắt buộc phải qua bước thẩm định hình ảnh từ bên thứ 3 trước khi lưu.');
  }
  const appraisalId = text(b.appraisal_id, 'appraisal_id', 64);
  if (b.loan_id) await service.ownedLoan(req.user.user_id, b.loan_id);
  let imageUrl = null;
  if (b.image_url) {
    const rawImage = text(b.image_url, 'image_url', 500);
    const publicPrefix = process.env.R2_PUBLIC_DOMAIN ? `${process.env.R2_PUBLIC_DOMAIN.replace(/\/$/, '')}/` : '';
    const imageKey = publicPrefix && rawImage.startsWith(publicPrefix) ? rawImage.slice(publicPrefix.length) : rawImage;
    if (/^https?:/i.test(imageKey) || imageKey.includes('..')) {
      fail(400, 'Đường dẫn ảnh tài sản không hợp lệ.');
    }
    const uploadedImg = await one(
      "SELECT file_key, is_public FROM storage_uploads WHERE file_key=$1 AND user_id=$2 AND folder IN ('collaterals','legal-documents') AND confirmed_at IS NOT NULL",
      [imageKey, req.user.user_id],
    );
    if (!uploadedImg) fail(400, 'Ảnh tài sản chưa được tải lên và xác nhận.');
    imageUrl = uploadedImg.is_public && publicPrefix ? `${publicPrefix}${uploadedImg.file_key}` : uploadedImg.file_key;
  }
  const created = await withTransaction(async db => {
    const appraisalRes = await db.query(
      'SELECT * FROM collateral_appraisals WHERE appraisal_id=$1 AND user_id=$2 FOR UPDATE',
      [appraisalId, req.user.user_id],
    );
    const appraisal = appraisalRes.rows[0];
    if (!appraisal) {
      fail(404, 'Không tìm thấy kết quả thẩm định tài sản hợp lệ.');
    }
    if (appraisal.status === 'CONSUMED') {
      fail(409, 'Kết quả thẩm định này đã được sử dụng để đăng ký tài sản trước đó.');
    }
    if (appraisal.status !== 'APPROVED') {
      fail(400, 'Kết quả thẩm định không ở trạng thái được duyệt.');
    }
    if (new Date(appraisal.expires_at) <= new Date()) {
      await db.query("UPDATE collateral_appraisals SET status='EXPIRED' WHERE appraisal_id=$1", [appraisalId]);
      fail(400, 'Kết quả thẩm định đã hết hiệu lực. Vui lòng thẩm định lại.');
    }

    await checkDuplicateCollateral(
      {
        userId: req.user.user_id,
        assetType: appraisal.asset_type,
        assetName: appraisal.asset_name,
        certificateNumber: appraisal.certificate_number,
        imageHash: appraisal.image_hash,
        fileKey: appraisal.file_key,
      },
      db,
    );

    const asset = await insert('assets', {
      user_id: req.user.user_id,
      loan_id: b.loan_id || null,
      asset_name: appraisal.asset_name,
      asset_type: appraisal.asset_type,
      asset_value: Number(appraisal.appraised_value),
      valuation_date: appraisal.valuation_date || null,
      certificate_number: appraisal.certificate_number || null,
      legal_document_url: appraisal.file_key,
      image_url: imageUrl,
      image_hash: appraisal.image_hash,
      appraisal_provider: appraisal.provider,
      appraisal_reference_id: appraisal.appraisal_id,
      appraisal_status: 'APPROVED',
      appraisal_summary: appraisal.appraisal_summary || null,
      description: b.description ? text(b.description, 'description', 5000) : (appraisal.appraisal_summary || null),
    }, db);

    await db.query("UPDATE collateral_appraisals SET status='CONSUMED' WHERE appraisal_id=$1", [appraisalId]);

    if (b.loan_id) {
      await service.linkCollateralToLoan(req.user.user_id, b.loan_id, asset.asset_id, db);
    }
    return asset;
  });
  return assetDto(created);
}, 201);
export const linkCollateral = endpoint(async req => {
  const assetId = id(req.params.assetId);
  const loanId = id(req.body.loan_id);
  const asset = await withTransaction(db => service.linkCollateralToLoan(req.user.user_id, loanId, assetId, db));
  return assetDto(asset);
});
export const deleteCollateral = endpoint(async req => {
  const assetId = id(req.params.assetId);
  const objectsToDelete = [];
  await withTransaction(async db => {
    const asset = found(await one('SELECT * FROM assets WHERE asset_id=$1 AND user_id=$2 FOR UPDATE', [assetId, req.user.user_id], db));
    const blockingLoan = await one(
      `SELECT l.loan_id, l.loan_name, l.status
       FROM loans l
       WHERE l.user_id=$1
         AND l.status NOT IN ('CLOSED', 'SETTLED')
         AND (
           l.loan_id=$2
           OR EXISTS (SELECT 1 FROM loan_collaterals lc WHERE lc.loan_id=l.loan_id AND lc.asset_id=$3)
         )
       LIMIT 1`,
      [req.user.user_id, asset.loan_id, asset.asset_id],
      db,
    );
    if (blockingLoan) {
      fail(409, `Tài sản đang được thế chấp cho khoản vay "${blockingLoan.loan_name}". Vui lòng tất toán hoặc gỡ thế chấp khỏi khoản vay trước khi xóa.`);
    }
    const publicPrefix = process.env.R2_PUBLIC_DOMAIN ? `${process.env.R2_PUBLIC_DOMAIN.replace(/\/$/, '')}/` : '';
    for (const [col, isPublic] of [['legal_document_url', false], ['image_url', true]]) {
      const raw = asset[col];
      if (!raw) continue;
      const key = publicPrefix && raw.startsWith(publicPrefix) ? raw.slice(publicPrefix.length) : raw;
      if (key && !/^https?:/i.test(key)) {
        objectsToDelete.push({ fileKey: key, isPublic });
        await db.query('DELETE FROM storage_uploads WHERE file_key=$1 AND user_id=$2', [key, req.user.user_id]);
      }
    }
    await db.query('DELETE FROM assets WHERE asset_id=$1 AND user_id=$2', [assetId, req.user.user_id]);
  });
  if (process.env.R2_ENDPOINT && objectsToDelete.length > 0) {
    await Promise.all(objectsToDelete.map(obj => deleteR2Object(obj)));
  }
  return { deleted: true, asset_id: String(assetId) };
});
export const ocrScan = endpoint(async req => {
  const b = req.body || {};
  const fileKey = b.contract_file_key || b.file_key;
  if (fileKey) {
    return await scanLoanContractForUser({
      userId: req.user.user_id,
      fileKey: text(fileKey, 'contract_file_key', 500),
      documentCategory: b.document_category ? text(b.document_category, 'document_category', 50) : 'LOAN_CONTRACT',
    });
  }
  const imagePath = text(b.image_path, 'image_path', 2000);
  if (/^https?:/i.test(imagePath) || imagePath.includes('..')) {
    fail(400, 'Đường dẫn ảnh không hợp lệ.');
  }
  const result = await callProvider('OCR', { image_path: imagePath, user_id: req.user.user_id });
  try {
    return { lender: text(result.lender, 'lender', 100), principal_amount: number(result.principal_amount, 'principal_amount', 0.01), interest_rate: number(result.interest_rate, 'interest_rate', 0, 1000), term_months: number(result.term_months, 'term_months', 1, 600, true), start_date: date(result.start_date, 'start_date') };
  } catch { fail(502, 'Dữ liệu OCR trả về không đúng định dạng.'); }
});
