const express = require('express');
const router  = express.Router();
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');
const { getDb } = require('../database/db');
const { authMiddleware, JWT_SECRET } = require('../middleware/auth');

// ভুল লগইনে জানানো হয় আর কয়বার চেষ্টা করা যাবে (ইউজারনেম ও IP — যেটা কম সেটা)
function badLogin(req, res) {
  const left = [req.loginUserRL?.remaining, req.loginIpRL?.remaining].filter(n => typeof n === 'number');
  const attemptsLeft = left.length ? Math.max(0, Math.min(...left)) : null;
  const body = { error: 'Invalid credentials', attemptsLeft };
  if (attemptsLeft === 0) {   // শেষ চেষ্টাও ভুল → এখনই ব্লক শুরু, কত সেকেন্ড জানানো হয়
    const resets = [req.loginUserRL?.resetTime, req.loginIpRL?.resetTime].filter(Boolean).map(d => d.getTime());
    body.retryAfterSeconds = resets.length ? Math.max(1, Math.ceil((Math.max(...resets) - Date.now()) / 1000)) : 900;
  }
  return res.status(401).json(body);
}

router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

    const db  = getDb();
    const row = await db.execute({ sql: 'SELECT * FROM users WHERE username = ? AND is_active = 1', args: [username] });
    const user = row.rows[0];
    if (!user || !bcrypt.compareSync(password, user.password)) return badLogin(req, res);

    const token = jwt.sign(
      { id: Number(user.id), username: user.username, role: user.role, full_name: user.full_name },
      JWT_SECRET, { expiresIn: '8h' }
    );
    res.json({ token, user: { id: Number(user.id), username: user.username, role: user.role, full_name: user.full_name } });
  } catch(err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/me', authMiddleware, async (req, res) => {
  try {
    const db  = getDb();
    const row = await db.execute({ sql: 'SELECT id, username, role, full_name, created_at FROM users WHERE id = ?', args: [req.user.id] });
    if (!row.rows[0]) return res.status(404).json({ error: 'User not found' });
    res.json(row.rows[0]);
  } catch(err) {
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
