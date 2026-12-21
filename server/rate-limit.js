const { getClientIp } = require('./security-config');

function createRateLimiter({ windowMs, max, message }) {
  const requests = new Map();

  return function rateLimiter(req, res, next) {
    const now = Date.now();
    const key = getClientIp(req);
    let entry = requests.get(key);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      requests.set(key, entry);
    }

    for (const [client, current] of requests) {
      if (current.resetAt <= now) requests.delete(client);
    }

    entry.count++;
    if (entry.count > max) {
      const waitSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      const mins = Math.ceil(waitSec / 60);
      res.setHeader('Retry-After', waitSec);
      return res.status(429).json({
        success: false,
        locked: true,
        retry_after_seconds: waitSec,
        error: `${message} (يرجى الانتظار ${mins <= 1 ? `${waitSec} ثانية` : `${mins} دقيقة`})`
      });
    }

    next();
  };
}

module.exports = { createRateLimiter };
