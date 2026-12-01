const express = require('express');
const pool    = require('../config/db');
const auth    = require('../middleware/auth');
const sendError = require('../utils/errors');
const router  = express.Router();
const customerFields = new Set(['first_name', 'last_name', 'email', 'phone', 'address', 'individual_discount']);
const normalizeDiscount = value => {
  if (value == null || typeof value === 'string' && !value.trim()) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return false;
  const text = String(value).trim();
  const discount = Number(text);
  return /^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(text) && Number.isFinite(discount) && discount <= 100
    ? discount : false;
};

router.get('/', auth, async (req, res) => {
  try {
    const { rows: all } = await pool.query('SELECT * FROM Customer ORDER BY registration_date DESC');
    const { rows: spend } = await pool.query('SELECT * FROM vw_customer_spend ORDER BY total_spent DESC');
    const map = {};
    spend.forEach(s => { map[s.customer_id] = s; });
    const customers = all.map(c => ({ ...c, ...(map[c.customer_id] || { total_orders:0, total_spent:0 }) }));
    res.json(req.user.role === 'cashier' ? customers.map(({ email, phone, address, ...customer }) => customer) : customers);
  } catch (err) { sendError(res, err); }
});

router.get('/top', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  try {
    const { rows: rows } = await pool.query(`
      SELECT customer_name, total_spent, total_orders, last_purchase FROM vw_customer_spend
      WHERE total_spent > (SELECT AVG(total_amount) FROM Sale WHERE customer_id IS NOT NULL)
      ORDER BY total_spent DESC`);
    res.json(rows);
  } catch (err) { sendError(res, err); }
});

// GET /api/customers/:id/history — all sales with items for a customer
router.get('/:id/history', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  try {
    const { rows: sales } = await pool.query(`
      SELECT s.sale_id, s.sale_date, s.total_amount,
             COUNT(si.sale_item_id) AS item_count
      FROM Sale s JOIN Sale_Item si ON s.sale_id=si.sale_id
      WHERE s.customer_id=$1
      GROUP BY s.sale_id ORDER BY s.sale_date DESC`, [req.params.id]);

    // Get items for each sale
    const result = await Promise.all(sales.map(async sale => {
      const { rows: items } = await pool.query(`
        SELECT si.quantity, si.unit_price, si.product_name_at_sale AS product_name, c.category_name
        FROM Sale_Item si
        JOIN Product p  ON si.product_id  = p.product_id
        JOIN Category c ON p.category_id  = c.category_id
        WHERE si.sale_id=$1`, [sale.sale_id]);
      return { ...sale, items };
    }));
    res.json(result);
  } catch (err) { sendError(res, err); }
});

router.patch('/:id', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  if (!/^[1-9]\d*$/.test(req.params.id) || Number(req.params.id) > 2147483647)
    return res.status(400).json({ error: 'Invalid customer id' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))
    return res.status(400).json({ error: 'Customer fields are required' });

  const fields = Object.keys(req.body);
  if (!fields.length || fields.some(field => !customerFields.has(field)))
    return res.status(400).json({ error: 'Provide valid customer fields to update' });

  const updates = {};
  for (const field of ['first_name', 'last_name']) {
    if (!Object.hasOwn(req.body, field)) continue;
    const value = typeof req.body[field] === 'string' ? req.body[field].trim() : '';
    if (!value || value.length > 80)
      return res.status(400).json({ error: `${field} must be between 1 and 80 characters` });
    updates[field] = value;
  }

  if (Object.hasOwn(req.body, 'email')) {
    const value = req.body.email == null ? '' : typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : null;
    if (value === null || value && (value.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)))
      return res.status(400).json({ error: 'Enter a valid email address' });
    updates.email = value || null;
  }

  if (Object.hasOwn(req.body, 'phone')) {
    const value = req.body.phone == null ? '' : typeof req.body.phone === 'string' ? req.body.phone.trim() : null;
    if (value === null || value && !/^\d{1,10}$/.test(value))
      return res.status(400).json({ error: 'Phone must contain up to 10 digits' });
    updates.phone = value || null;
  }

  if (Object.hasOwn(req.body, 'address')) {
    if (req.body.address != null && typeof req.body.address !== 'string')
      return res.status(400).json({ error: 'Address must be text' });
    updates.address = typeof req.body.address === 'string' && req.body.address.trim() ? req.body.address.trim() : null;
  }

  if (Object.hasOwn(req.body, 'individual_discount')) {
    updates.individual_discount = normalizeDiscount(req.body.individual_discount);
    if (updates.individual_discount === false)
      return res.status(400).json({ error: 'individual_discount must be between 0 and 100 with at most 2 decimal places' });
  }

  try {
    const values = Object.values(updates);
    const assignments = Object.keys(updates).map((field, index) => `${field}=$${index + 1}`);
    values.push(Number(req.params.id));
    const { rows } = await pool.query(
      `UPDATE Customer SET ${assignments.join(', ')} WHERE customer_id=$${values.length}
       RETURNING customer_id,first_name,last_name,email,phone,address,individual_discount,registration_date`,
      values
    );
    if (!rows.length) return res.status(404).json({ error: 'Customer not found' });
    res.json({ message: 'Customer updated', customer: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Email already exists' });
    sendError(res, err);
  }
});

router.post('/', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))
    return res.status(400).json({ error: 'Customer fields are required' });
  const { first_name, last_name, email, phone, address, individual_discount } = req.body;
  const firstName = typeof first_name === 'string' ? first_name.trim() : '';
  const lastName = typeof last_name === 'string' ? last_name.trim() : '';
  if (email != null && typeof email !== 'string' || phone != null && typeof phone !== 'string' || address != null && typeof address !== 'string')
    return res.status(400).json({ error: 'Email, phone, and address must be text' });
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanPhone = typeof phone === 'string' ? phone.trim() : '';
  const cleanAddress = typeof address === 'string' && address.trim() ? address.trim() : null;
  const normalizedDiscount = normalizeDiscount(individual_discount);
  if (!firstName || !lastName || firstName.length > 80 || lastName.length > 80 ||
      (cleanEmail && (cleanEmail.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail))) ||
      (cleanPhone && !/^\d{1,10}$/.test(cleanPhone)))
    return res.status(400).json({ error: 'Enter valid names, email, and a phone number of up to 10 digits' });
  if (normalizedDiscount === false)
    return res.status(400).json({ error: 'individual_discount must be between 0 and 100 with at most 2 decimal places' });
  try {
    const { rows: result } = await pool.query(
      'INSERT INTO Customer (first_name,last_name,email,phone,address,individual_discount) VALUES ($1,$2,$3,$4,$5,$6) RETURNING customer_id',
      [firstName, lastName, cleanEmail||null, cleanPhone||null, cleanAddress,
        normalizedDiscount]
    );
    res.status(201).json({ message: 'Customer added', customer_id: result[0].customer_id });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Email already exists' });
    sendError(res, err);
  }
});

// GET /api/customers/settings/discount — get global discount
router.get('/settings/discount', auth, async (req, res) => {
  try {
    const { rows: rows } = await pool.query(
      "SELECT setting_value FROM Store_Settings WHERE setting_key='registered_customer_discount'"
    );
    res.json({ discount: rows.length ? Number(rows[0].setting_value) : 5 });
  } catch (err) { sendError(res, err); }
});

// PATCH /api/customers/settings/discount — update global discount
router.patch('/settings/discount', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const { discount } = req.body;
  if (discount == null || !Number.isFinite(Number(discount)) || Number(discount) < 0 || Number(discount) > 100)
    return res.status(400).json({ error: 'discount must be 0-100' });
  try {
    await pool.query(`
      INSERT INTO Store_Settings (setting_key, setting_value, updated_by)
      VALUES ('registered_customer_discount', $1, $2)
      ON CONFLICT (setting_key) DO UPDATE
      SET setting_value=EXCLUDED.setting_value, updated_by=EXCLUDED.updated_by`,
      [String(discount), req.user.username]
    );
    res.json({ message: 'Discount updated', discount });
  } catch (err) { sendError(res, err); }
});

module.exports = router;
