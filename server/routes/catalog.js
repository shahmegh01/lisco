const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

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
    const categories = await db.query(
      `SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS product_count
       FROM categories c ORDER BY c.name ASC`
    );
    res.json({ categories });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/categories', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { name, description } = req.body || {};
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Category name is required' });
    }
    const result = await db.run(
      'INSERT INTO categories (name, description) VALUES (?, ?)',
      [name.trim(), (description || '').trim()]
    );
    const created = await db.get('SELECT * FROM categories WHERE id = ?', [result.lastInsertRowid]);
    res.status(201).json({ category: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/categories/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { name, description } = req.body || {};
    const existing = await db.get('SELECT * FROM categories WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Category not found' });

    await db.run(
      'UPDATE categories SET name = ?, description = ? WHERE id = ?',
      [(name ?? existing.name).trim(), (description ?? existing.description).trim(), id]
    );
    const updated = await db.get('SELECT * FROM categories WHERE id = ?', [id]);
    res.json({ category: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/categories/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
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
    const { categoryId, search, activeOnly } = req.query;
    let sql = `
      SELECT p.*, c.name AS category_name
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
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
      sql += ' AND (LOWER(p.name) LIKE ? OR LOWER(p.sku) LIKE ? OR LOWER(p.description) LIKE ? OR LOWER(COALESCE(c.name, \'\')) LIKE ?)';
      params.push(q, q, q, q);
    }

    sql += ' ORDER BY p.created_at DESC, p.id DESC';
    const products = await db.query(sql, params);
    res.json({ products });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/products', requireAuth, requireAdmin, upload.single('image'), async (req, res) => {
  try {
    const { name, sku, category_id, description, unit_price, unit_label, is_active, image_url } = req.body || {};
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Product name is required' });
    }
    const parsedPrice = Number(unit_price || 0);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      return res.status(400).json({ error: 'Unit price must be a non-negative number' });
    }
    const finalSku = (sku && sku.trim()) ? sku.trim().toUpperCase() : `PRD-${Date.now().toString(36).toUpperCase()}`;
    const uploadedUrl = req.file ? `/uploads/products/${req.file.filename}` : (image_url || '');

    const result = await db.run(
      `INSERT INTO products (category_id, sku, name, description, unit_price, unit_label, image_url, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        category_id ? Number(category_id) : null,
        finalSku,
        name.trim(),
        (description || '').trim(),
        parsedPrice,
        (unit_label || 'Unit').trim(),
        uploadedUrl,
        is_active === 'false' || is_active === false || is_active === '0' ? 0 : 1,
      ]
    );

    const created = await db.get(
      'SELECT p.*, c.name AS category_name FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?',
      [result.lastInsertRowid]
    );
    res.status(201).json({ product: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/products/:id', requireAuth, requireAdmin, upload.single('image'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT * FROM products WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const { name, sku, category_id, description, unit_price, unit_label, is_active, image_url } = req.body || {};
    const finalImageUrl = req.file
      ? `/uploads/products/${req.file.filename}`
      : (image_url !== undefined ? image_url : existing.image_url);

    const activeFlag = is_active === undefined
      ? existing.is_active
      : (is_active === 'false' || is_active === false || is_active === '0' || is_active === 0 ? 0 : 1);

    await db.run(
      `UPDATE products
       SET category_id = ?, sku = ?, name = ?, description = ?, unit_price = ?, unit_label = ?, image_url = ?, is_active = ?
       WHERE id = ?`,
      [
        category_id !== undefined ? (category_id ? Number(category_id) : null) : existing.category_id,
        (sku ?? existing.sku).trim().toUpperCase(),
        (name ?? existing.name).trim(),
        (description ?? existing.description).trim(),
        unit_price !== undefined ? Number(unit_price) : existing.unit_price,
        (unit_label ?? existing.unit_label).trim(),
        finalImageUrl,
        activeFlag,
        id,
      ]
    );

    const updated = await db.get(
      'SELECT p.*, c.name AS category_name FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?',
      [id]
    );
    res.json({ product: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/products/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const used = await db.get('SELECT COUNT(*) AS cnt FROM enquiry_products WHERE product_id = ?', [id]);
    if (used && used.cnt > 0) {
      await db.run('UPDATE products SET is_active = 0 WHERE id = ?', [id]);
      return res.json({ success: true, deactivated: true, message: 'Product has existing enquiries so it was deactivated from active catalog.' });
    }
    await db.run('DELETE FROM products WHERE id = ?', [id]);
    res.json({ success: true, deactivated: false });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
