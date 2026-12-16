require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const helmet  = require('helmet');
const rateLimit = require('express-rate-limit');
require('./middleware/auth');   // JWT_SECRET না থাকলে এখানেই (DB-র আগে) server বন্ধ হবে
const { initDb } = require('./database/db');

const app  = express();
const PORT = process.env.PORT || 5000;

// Render-এর মতো reverse proxy-এর পেছনে থাকলে client-এর আসল IP পেতে এটি দরকার
// (না হলে rate-limit সবাইকে এক IP হিসেবে দেখে, অথবা ভুল IP নিয়ে ব্লক করবে)
app.set('trust proxy', 1);

// ── নিরাপত্তা HTTP হেডার (XSS/clickjacking/MIME-sniffing ইত্যাদি প্রতিরোধ) ──
// এই সার্ভার শুধু JSON ও PDF পাঠায় (কোনো HTML/স্ক্রিপ্ট নয়), তাই CSP সবচেয়ে কড়া রাখা যায়।
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc:     ["'none'"],
      frameAncestors: ["'none'"],   // কেউ এই API ফ্রেমে ঢুকাতে পারবে না
      baseUri:        ["'none'"],
      formAction:     ["'none'"],
    },
  },
  frameguard:      { action: 'deny' },                               // X-Frame-Options: DENY
  referrerPolicy:  { policy: 'strict-origin-when-cross-origin' },    // Referrer-Policy
  crossOriginResourcePolicy: { policy: 'cross-origin' },             // ফ্রন্টএন্ড (github.io) থেকে PDF/JSON নিতে দরকার
  // X-Content-Type-Options: nosniff — helmet নিজেই দেয়
}));
// Permissions-Policy (helmet-এ নেই, তাই হাতে)
app.use((req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// ── লগইনে brute-force আটকাতে: ১৫ মিনিটে সর্বোচ্চ ৩ বার ভুল চেষ্টা, তারপর ১৫ মিনিট ব্লক ──
// দুটো আলাদা গণনা চলে (যেকোনো একটা পূর্ণ হলেই ব্লক):
//  ১) ব্যবহারকারীর নাম ধরে — Render-এর প্রক্সিতে IP বদলে গেলেও এটা কাজ করে
//  ২) IP ধরে — একই জায়গা থেকে অনেক আলাদা নাম চেষ্টা আটকায়
// শুধু ভুল চেষ্টা গোনা হয় (সফল লগইন গোনা হয় না)।
const LOGIN_MAX_FAILS = 3;
// ব্লক হলে ফ্রন্টএন্ডকে জানানো হয় কত সেকেন্ড পর আবার চেষ্টা করা যাবে
const loginBlockedHandler = (req, res) => {
  const resets = [req.loginUserRL?.resetTime, req.loginIpRL?.resetTime].filter(Boolean).map(d => d.getTime());
  const resetAt = resets.length ? Math.max(...resets) : Date.now() + 15 * 60 * 1000;
  const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
  res.status(429).json({
    error: 'অনেকবার ভুল চেষ্টা হয়েছে। লগইন সাময়িকভাবে বন্ধ।',
    code: 'LOGIN_BLOCKED',
    retryAfterSeconds,
    maxAttempts: LOGIN_MAX_FAILS,
  });
};
const loginLimiterOpts = {
  windowMs: 15 * 60 * 1000,
  limit: LOGIN_MAX_FAILS,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: loginBlockedHandler,
};
const loginUserLimiter = rateLimit({
  ...loginLimiterOpts,
  requestPropertyName: 'loginUserRL',   // routes/auth.js এখান থেকে বাকি চেষ্টা সংখ্যা পড়ে
  keyGenerator: (req) => 'u:' + String(req.body?.username ?? '').trim().toLowerCase().slice(0, 64),
  validate: { keyGeneratorIpFallback: false },
});
const loginIpLimiter = rateLimit({ ...loginLimiterOpts, requestPropertyName: 'loginIpRL' });

// ── সব API-তে general rate limit (অস্বাভাবিক বট/স্ক্রিপ্ট আটকাতে) ──
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'অনুরোধের সংখ্যা বেশি হয়ে গেছে। একটু পরে আবার চেষ্টা করুন।' }
});
app.use('/api/', apiLimiter);

// ── CORS: শুধু FRONTEND_URL-এ দেওয়া ঠিকানা থেকে ব্রাউজার request চলবে ──
// FRONTEND_URL = https://username.github.io   (একাধিক হলে comma দিয়ে; শেষে / বা path নয়)
const allowedOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map(u => u.trim())
  .filter(Boolean)
  .map(u => { try { return new URL(u).origin; } catch { return u.replace(/\/+$/, ''); } });

if (allowedOrigins.length === 0)
  console.warn('⚠️  FRONTEND_URL সেট নেই: কোনো ব্রাউজার সাইট API ব্যবহার করতে পারবে না।');

app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);                 // curl, UptimeRobot, server-to-server (ব্রাউজার নয়)
    return cb(null, allowedOrigins.includes(origin));   // তালিকায় না থাকলে CORS header দেওয়া হয় না
  },
  credentials: true,
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ── UptimeRobot ping endpoint (keep-alive) ──
app.get('/ping', (req, res) => res.json({ status: 'ok', time: new Date() }));
app.get('/api/health', (req, res) => res.json({ status: 'ok', time: new Date() }));

initDb().then(() => {
  console.log('✅ Database ready');

  app.use('/api/auth/login',  loginUserLimiter, loginIpLimiter);
  app.use('/api/auth',        require('./routes/auth'));
  app.use('/api/users',       require('./routes/users'));
  app.use('/api/records',     require('./routes/records').router);
  app.use('/api/suggestions', require('./routes/suggestions'));
  app.use('/api/pdf',         require('./routes/pdf'));
  app.use('/api/backup',      require('./routes/backup'));
  app.use('/api/stats',       require('./routes/stats'));

  app.listen(PORT, () => {
    console.log(`🚀 Server running at http://localhost:${PORT}`);
  });

}).catch(err => {
  console.error('❌ Failed to start:', err);
  process.exit(1);
});
