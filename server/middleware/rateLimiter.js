import rateLimit from 'express-rate-limit';
import { Command } from 'ioredis';
import { RedisStore } from 'rate-limit-redis';
import { RateLimitError } from './errorHandler.js';
import env from '../config/environment.js';
import logger from '../utils/logger.js';

const redisLimiters = [];
const REDIS_COMMAND_TIMEOUT_MS = 1500;

/**
 * Routes register their limiters during import. Connect the stores after the
 * shared Redis client is ready and before the server accepts requests.
 */
export async function initializeRateLimiters(client) {
  if (!env.REDIS_URL) return;
  if (client?.status !== 'ready') {
    logger.warn('Redis rate-limit store unavailable, using in-memory');
    return;
  }

  const results = await Promise.allSettled(redisLimiters.map(activate => activate(client)));
  const redisCount = results.filter(result => result.status === 'fulfilled').length;
  const memoryCount = results.length - redisCount;
  if (memoryCount) logger.warn('Some rate limiters are using in-memory stores', { redisCount, memoryCount });
  else logger.info('Rate limiters using Redis shared client', { redisCount });
}

export function createRateLimiter({ windowMs, max, prefix = 'default' }) {
  const baseOptions = {
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.user?._id?.toString() || req.ip,
    handler: (_req, _res, next) => {
      next(new RateLimitError(`Rate limit exceeded. Max ${max} requests per ${windowMs / 1000}s.`));
    },
  };

  const memoryLimiter = rateLimit(baseOptions);
  let distributedLimiter;
  let redisClient;

  redisLimiters.push(async client => {
    const store = new RedisStore({
      prefix: `rl:${prefix}:`,
      sendCommand: (name, ...args) => {
        if (client.status !== 'ready') throw new Error('Rate-limit Redis connection is unavailable');
        const command = new Command(name, args, { replyEncoding: 'utf8' });
        command.setTimeout(REDIS_COMMAND_TIMEOUT_MS);
        return client.sendCommand(command);
      },
    });
    await Promise.all([store.incrementScriptSha, store.getScriptSha]);
    distributedLimiter = rateLimit({ ...baseOptions, store });
    redisClient = client;
  });

  return (req, res, next) => {
    if (redisClient?.status !== 'ready') return memoryLimiter(req, res, next);
    return distributedLimiter(req, res, error => {
      if (!error || error instanceof RateLimitError) return next(error);
      return memoryLimiter(req, res, next);
    });
  };
}

// ─── Pre-built Auth Rate Limiters ────────────────────────────────────────────

/** Strict limiter for login/register — 5 attempts per 100 seconds per user/IP. */
export const authLimiter = createRateLimiter({
  windowMs: 100 * 1000,
  max: 5,
  prefix: 'auth',
});

/** Less strict limiter for token refresh — 30 per minute per IP. */
export const refreshLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  prefix: 'refresh',
});

/** Password reset limiter — 3 per 15 minutes per IP. */
export const passwordResetLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 3,
  prefix: 'pwreset',
});

/** File upload limiter — 50 per minute per user/IP. */
export const uploadLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 50,
  prefix: 'upload',
});

/** Message send limiter — 30 messages per minute per user. */
export const messageLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  prefix: 'message',
});

/** Search limiter — 20 searches per minute per user. */
export const searchLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 20,
  prefix: 'search',
});

/** Webhook limiter — 100 webhooks per minute per source IP. */
export const webhookLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 100,
  prefix: 'webhook',
});

/** Invite limiter — 20 invites per hour per user. */
export const inviteLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 20,
  prefix: 'invite',
});
