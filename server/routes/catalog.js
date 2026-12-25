const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const { InputError, text, textOr, isUniqueViolation, queryString } = require('../utils/validate');
// A price in rupees has at most 2 decimals (paise), whatever its size.
const { hasPaiseOnly } = require('../utils/sales');

const router = express.Router();

function catalogError(res, err, uniqueMsg) {
  if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
  if (isUniqueViolation(err)) return res.status(409).json({ error: uniqueMsg });
  if (String(err && err.message).includes('FOREIGN KEY') || (err && err.code === '23503')) return res.status(400).json({ error: 'The selected category does not exist' });
  return res.status(400).json({ error: err.message });
}

// The browser says what type a file is; the first bytes say what it really is.
function isRealImageFile(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return true;
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true;
    if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return true;
    return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  } catch {
    return false;
  }
}

function discardUpload(req) {
  if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
}

// Runs before a product handler: a file that is not really an image is removed and refused.
function checkUploadedImage(req, res, next) {
  if (req.file && !isRealImageFile(req.file.path)) {
    discardUpload(req);
    return res.status(400).json({ error: 'The uploaded file is not a valid JPG, PNG, WEBP or GIF image' });
  }
  next();
}

const uploadDir = path.join(__dirname, '..', '..', 'public', 'uploads', 'products');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const ALLOWED_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const safeExt = ALLOWED_IMAGE_EXT.has(ext) ? ext : '.png';
    const safeName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${safeExt}`;
    cb(null, safeName);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_IMAGE_MIME.has(file.mimetype) || (ext && !ALLOWED_IMAGE_EXT.has(ext))) {
      return cb(new Error('Only JPG, PNG, WEBP, and GIF image files are allowed'));
    }
    cb(null, true);
  },
});

// Categories
router.get('/categories', requireAuth, async (req, res) => {
  try {
    const activeOnly = req.query.activeOnly === 'true' || req.user.role !== 'admin';
    const categories = await db.query(
      `SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS product_count
       FROM categories c
       ${activeOnly ? 'WHERE COALESCE(c.is_active, 1) = 1' : ''}
       ORDER BY c.name ASC`
    );
    res.json({ categories });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Category names are unique whatever the case ("QA Valves" and "qa valves" are the same category).
async function checkCategoryName(name, exceptId = 0) {
  const same = await db.get('SELECT id FROM categories WHERE LOWER(name) = LOWER(?) AND id <> ?', [name, exceptId]);
  if (same) throw new InputError('A category with this name already exists', 409);
}

router.post('/categories', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { is_active } = req.body || {};
    const name = text(req.body?.name, 'Category name', { max: 60, required: true });
    const description = text(req.body?.description, 'Description', { max: 500 });
    await checkCategoryName(name);
    const result = await db.run(
      'INSERT INTO categories (name, description, is_active) VALUES (?, ?, ?)',
      [name, description, is_active === false ? 0 : 1]
    );
    const created = await db.get('SELECT * FROM categories WHERE id = ?', [result.lastInsertRowid]);
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'category',
      entityId: created.id,
      action: 'category.create',
      ipAddress: req.ip || '',
    });
    res.status(201).json({ category: created });
  } catch (err) {
    catalogError(res, err, 'A category with this name already exists');
  }
});

router.put('/categories/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { is_active } = req.body || {};
    const existing = await db.get('SELECT * FROM categories WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Category not found' });
    const name = textOr(req.body?.name, existing.name, 'Category name', { max: 60, required: true });
    const description = textOr(req.body?.description, existing.description, 'Description', { max: 500 });
    await checkCategoryName(name, id);

    await db.run(
      'UPDATE categories SET name = ?, description = ?, is_active = ? WHERE id = ?',
      [
        name,
        description,
        is_active === undefined ? (existing.is_active ?? 1) : (is_active ? 1 : 0),
        id,
      ]
    );
    const updated = await db.get('SELECT * FROM categories WHERE id = ?', [id]);
    res.json({ category: updated });
  } catch (err) {
    catalogError(res, err, 'A category with this name already exists');
  }
});

router.delete('/categories/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT id FROM categories WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Category not found' });
    await db.run('UPDATE products SET category_id = NULL WHERE category_id = ?', [id]);
    await db.run('DELETE FROM categories WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Products
router.get('/products', requireAuth, async (req, res) => {
  try {
    const { categoryId, activeOnly } = req.query;
    const search = queryString(req.query.search);
    let sql = `
      SELECT p.*, c.name AS category_name, t.name AS tax_name
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      LEFT JOIN tax_templates t ON t.id = p.tax_template_id
      WHERE 1=1
    `;
    const params = [];

    if (activeOnly === 'true' || req.user.role !== 'admin') {
      sql += ' AND p.is_active = 1';
    }
    if (categoryId) {
      sql += ' AND p.category_id = ?';
      params.push(Number(categoryId));
    }
    if (search && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      sql += " AND (LOWER(p.name) LIKE ? OR LOWER(p.sku) LIKE ? OR LOWER(p.description) LIKE ? OR LOWER(COALESCE(c.name, '')) LIKE ?)";
      params.push(q, q, q, q);
    }

    sql += ' ORDER BY p.created_at DESC, p.id DESC';
    const products = await db.query(sql, params);
    res.json({ products });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/products/:id', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid product ID' });
    }
    const product = await db.get(
      'SELECT p.*, c.name AS category_name FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?',
      [id]
    );
    if (!product || (req.user.role !== 'admin' && !product.is_active)) {
      return res.status(404).json({ error: 'Product not found' });
    }
    res.json({ product });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// HSN is 4 to 8 digits; spaces and dots as people often write it ("8481 80", "8481.80") are
// removed. The GST comes from a tax rate (Settings > Taxes): either the chosen tax_template_id,
// or the rate whose GST % matches gst_rate (made if there is none yet).
async function taxFields(body, existing = {}) {
  const hsnRaw = body?.hsn_code;
  const gstRaw = body?.gst_rate;
  const taxRaw = body?.tax_template_id;
  const hsn = hsnRaw === undefined ? (existing.hsn_code || '') : text(hsnRaw, 'HSN code', { max: 20 }).replace(/[\s.]/g, '');
  if (hsn && !/^\d{4,8}$/.test(hsn)) return { error: 'HSN code must be 4 to 8 digits' };
  let gst = existing.gst_rate ?? null;
  let taxId = existing.tax_template_id ?? null;
  if (taxRaw !== undefined && taxRaw !== '' && taxRaw !== null) {
    const t = await db.get('SELECT id, gst_rate, is_active FROM tax_templates WHERE id = ?', [Number(taxRaw)]);
    if (!t || !Number(t.is_active)) return { error: 'Choose a valid tax rate' };
    taxId = Number(t.id);
    gst = Number(t.gst_rate);
  } else if (gstRaw !== undefined && gstRaw !== '') {
    gst = Number(gstRaw);
    if (!Number.isFinite(gst) || gst < 0 || gst > 40) return { error: 'GST % must be between 0 and 40' };
    gst = Math.round(gst * 100) / 100;
    const match = await db.get('SELECT id FROM tax_templates WHERE gst_rate = ? AND is_active = 1 ORDER BY is_default DESC, id LIMIT 1', [gst]);
    if (match) taxId = Number(match.id);
    else {
      const r = await db.run('INSERT INTO tax_templates (name, gst_rate, is_active) VALUES (?, ?, 1)', [`GST ${gst}%`, gst]);
      taxId = Number(r.insertId ?? r.lastInsertRowid ?? r.lastID);
    }
  }
  if (taxId === null && gst !== null) {
    const match = await db.get('SELECT id FROM tax_templates WHERE gst_rate = ? ORDER BY is_active DESC, is_default DESC, id LIMIT 1', [Number(gst)]);
    if (match) taxId = Number(match.id);
  }
  if (gst === null || taxId === null) {
    const def = await db.get('SELECT id, gst_rate FROM tax_templates WHERE is_active = 1 ORDER BY is_default DESC, gst_rate = 18 DESC, id LIMIT 1');
    if (def) { taxId = taxId ?? Number(def.id); gst = gst ?? Number(def.gst_rate); } else { gst = gst ?? 18; }
  }
  return { hsn, gst, taxId };
}

router.post('/products', requireAuth, requireAdmin, upload.single('image'), checkUploadedImage, async (req, res) => {
  try {
    const { category_id, unit_price, is_active, image_url } = req.body || {};
    const name = text(req.body?.name, 'Product name', { max: 160, required: true });
    const sku = text(req.body?.sku, 'SKU', { max: 60 });
    const description = text(req.body?.description, 'Description', { max: 2000 });
    const unitLabel = text(req.body?.unit_label, 'Unit label', { max: 40 }) || 'Unit';
    const parsedPrice = Number(unit_price || 0);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      discardUpload(req);
      return res.status(400).json({ error: 'Unit price must be a non-negative number' });
    }
    if (!hasPaiseOnly(parsedPrice)) {
      discardUpload(req);
      return res.status(400).json({ error: 'Unit price can have at most 2 decimal places' });
    }
    const tax = await taxFields(req.body);
    if (tax.error) {
      discardUpload(req);
      return res.status(400).json({ error: tax.error });
    }
    const finalSku = sku ? sku.toUpperCase() : `PRD-${Date.now().toString(36).toUpperCase()}`;
    const uploadedUrl = req.file ? `/uploads/products/${req.file.filename}` : (image_url || '');

    const result = await db.run(
      `INSERT INTO products (category_id, sku, name, description, unit_price, unit_label, image_url, is_active, hsn_code, gst_rate, tax_template_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        category_id ? Number(category_id) : null,
        finalSku,
        name,
        description,
        parsedPrice,
        unitLabel,
        uploadedUrl,
        is_active === 'false' || is_active === false || is_active === '0' ? 0 : 1,
        tax.hsn,
        tax.gst,
        tax.taxId,
      ]
    );

    const created = await db.get(
      'SELECT p.*, c.name AS category_name FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?',
      [result.lastInsertRowid]
    );
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'product',
      entityId: created.id,
      action: 'product.create',
      details: { sku: finalSku },
      ipAddress: req.ip || '',
    });
    res.status(201).json({ product: created });
  } catch (err) {
    discardUpload(req);
    catalogError(res, err, 'A product with this SKU already exists');
  }
});

router.put('/products/:id', requireAuth, requireAdmin, upload.single('image'), checkUploadedImage, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      discardUpload(req);
      return res.status(400).json({ error: 'Invalid product ID' });
    }
    const existing = await db.get('SELECT * FROM products WHERE id = ?', [id]);
    if (!existing) {
      discardUpload(req);
      return res.status(404).json({ error: 'Product not found' });
    }

    const { category_id, unit_price, is_active, image_url } = req.body || {};
    const name = textOr(req.body?.name, existing.name, 'Product name', { max: 160, required: true });
    const sku = textOr(req.body?.sku, existing.sku, 'SKU', { max: 60, required: true });
    const description = textOr(req.body?.description, existing.description, 'Description', { max: 2000 });
    const unitLabel = textOr(req.body?.unit_label, existing.unit_label, 'Unit label', { max: 40 }) || 'Unit';
    // MySQL hands DECIMAL columns back as text ("1250.00"), so the stored price is converted too.
    const parsedPrice = Number(unit_price !== undefined ? unit_price : existing.unit_price);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      discardUpload(req);
      return res.status(400).json({ error: 'Unit price must be a non-negative number' });
    }
    if (unit_price !== undefined && !hasPaiseOnly(parsedPrice)) {
      discardUpload(req);
      return res.status(400).json({ error: 'Unit price can have at most 2 decimal places' });
    }

    const tax = await taxFields(req.body, existing);
    if (tax.error) {
      discardUpload(req);
      return res.status(400).json({ error: tax.error });
    }

    const finalImageUrl = req.file
      ? `/uploads/products/${req.file.filename}`
      : (image_url !== undefined ? image_url : existing.image_url);

    const activeFlag = is_active === undefined
      ? existing.is_active
      : (is_active === 'false' || is_active === false || is_active === '0' || is_active === 0 ? 0 : 1);

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run(
      `UPDATE products
       SET category_id = ?, sku = ?, name = ?, description = ?, unit_price = ?, unit_label = ?, image_url = ?, is_active = ?, hsn_code = ?, gst_rate = ?, tax_template_id = ?, updated_at = ?
       WHERE id = ?`,
      [
        category_id !== undefined ? (category_id ? Number(category_id) : null) : existing.category_id,
        sku.toUpperCase(),
        name,
        description,
        parsedPrice,
        unitLabel,
        finalImageUrl,
        activeFlag,
        tax.hsn,
        tax.gst,
        tax.taxId,
        nowStr,
        id,
      ]
    );

    const updated = await db.get(
      'SELECT p.*, c.name AS category_name FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?',
      [id]
    );
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'product',
      entityId: id,
      action: 'product.update',
      ipAddress: req.ip || '',
    });
    res.json({ product: updated });
  } catch (err) {
    discardUpload(req);
    catalogError(res, err, 'A product with this SKU already exists');
  }
});

router.delete('/products/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT id FROM products WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Product not found' });
    // A product on an enquiry, quotation or invoice is only switched off, so those keep pointing at it.
    const used = await db.get(
      `SELECT (SELECT COUNT(*) FROM enquiry_products WHERE product_id = ?)
            + (SELECT COUNT(*) FROM sales_document_items WHERE product_id = ?) AS cnt`,
      [id, id]
    );
    if (used && Number(used.cnt) > 0) {
      await db.run('UPDATE products SET is_active = 0 WHERE id = ?', [id]);
      return res.json({ success: true, deactivated: true, message: 'Product is used on enquiries or sales documents, so it was deactivated from the active catalog.' });
    }
    await db.run('DELETE FROM products WHERE id = ?', [id]);
    res.json({ success: true, deactivated: false });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
