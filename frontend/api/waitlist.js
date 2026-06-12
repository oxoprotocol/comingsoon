export default async function handler(req, res) {
    const isProduction = process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
    const allowedOrigins = (process.env.WAITLIST_ALLOWED_ORIGINS || process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(origin => origin.trim())
        .filter(Boolean);
    if (isProduction && allowedOrigins.length === 0) {
        return res.status(500).json({ error: 'Server config error.' });
    }

    const origin = req.headers.origin || '';
    const corsOrigin = allowedOrigins.length === 0
        ? '*'
        : allowedOrigins.includes(origin) ? origin : '';

    if (!corsOrigin) return res.status(403).json({ error: 'Origin not allowed.' });

    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-turnstile-token');
    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
    if (!allowRate(ip)) {
        return res.status(429).json({ error: 'Too many requests. Try again later.' });
    }

    const { email } = req.body || {};

    if (!email || typeof email !== 'string') {
        return res.status(400).json({ error: 'Email required.' });
    }
    const normalized = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) || normalized.length > 254) {
        return res.status(400).json({ error: 'Invalid email address.' });
    }

    const DISPOSABLE = new Set([
        'mailinator.com','guerrillamail.com','tempmail.com','yopmail.com',
        'throwam.com','trashmail.com','trashmail.io','maildrop.cc','spam4.me',
        'temp-mail.org','dispostable.com','sharklasers.com','grr.la',
    ]);
    if (DISPOSABLE.has(normalized.split('@')[1])) {
        return res.status(400).json({ error: 'Disposable emails not allowed.' });
    }

    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;

    if (!SUPABASE_URL || !SUPABASE_KEY) {
        return res.status(500).json({ error: 'Server config error.' });
    }

    const turnstileSecret = process.env.TURNSTILE_SECRET_KEY;
    if (isProduction && !turnstileSecret) {
        return res.status(500).json({ error: 'Server config error.' });
    }
    if (turnstileSecret) {
        const token = req.headers['x-turnstile-token'] || req.body?.turnstileToken;
        const ok = await verifyTurnstile(turnstileSecret, token, ip);
        if (!ok) return res.status(400).json({ error: 'Verification failed.' });
    }

    const headers = {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json',
    };

    // Duplicate kontrolü
    const checkRes = await fetch(
        `${SUPABASE_URL}/rest/v1/waitlist?email=eq.${encodeURIComponent(normalized)}&select=id`,
        { headers }
    );
    const existing = await checkRes.json();
    if (Array.isArray(existing) && existing.length > 0) {
        const total = await fetchWaitlistCount(SUPABASE_URL, headers);
        return res.status(200).json({ success: true, duplicate: true, position: total });
    }

    // Kaydet
    const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/waitlist`, {
        method: 'POST',
        headers: { ...headers, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ email: normalized, ip }),
    });

    if (!insertRes.ok) {
        console.error('Supabase insert error:', await insertRes.text());
        return res.status(500).json({ error: 'Failed to save.' });
    }

    // Toplam sayı (insert sonrası)
    const total = await fetchWaitlistCount(SUPABASE_URL, headers);

    return res.status(200).json({ success: true, position: total });
}

const buckets = globalThis.__oxoWaitlistRateLimit || new Map();
globalThis.__oxoWaitlistRateLimit = buckets;

function allowRate(ip) {
    const now = Date.now();
    const windowMs = Number(process.env.WAITLIST_RATE_WINDOW_MS || 60 * 60 * 1000);
    const max = Number(process.env.WAITLIST_RATE_MAX || 5);
    const bucket = buckets.get(ip) || { count: 0, resetAt: now + windowMs };
    if (bucket.resetAt <= now) {
        bucket.count = 0;
        bucket.resetAt = now + windowMs;
    }
    bucket.count += 1;
    buckets.set(ip, bucket);
    return bucket.count <= max;
}

async function verifyTurnstile(secret, token, ip) {
    if (!token || typeof token !== 'string') return false;
    try {
        const body = new URLSearchParams();
        body.set('secret', secret);
        body.set('response', token);
        if (ip && ip !== 'unknown') body.set('remoteip', ip);

        const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            body,
        });
        const data = await response.json();
        return data.success === true;
    } catch (e) {
        console.error('Turnstile verification failed:', e.message);
        return false;
    }
}

async function fetchWaitlistCount(url, headers) {
    const response = await fetch(`${url}/rest/v1/waitlist?select=id`, {
        method: 'HEAD',
        headers: { ...headers, Prefer: 'count=exact' },
    });
    const range = response.headers.get('content-range') || '';
    const total = Number(range.split('/')[1]);
    return Number.isFinite(total) ? total : null;
}
