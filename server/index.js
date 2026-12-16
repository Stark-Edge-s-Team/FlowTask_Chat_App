import { ensureAttendanceReportingIndexes } from './modules/reporting/reporting.service.js';
import { ensureScheduledMessageRecoveryIndex } from './modules/messages/ScheduledMessage.model.js';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import huddleRoutes from './modules/huddles/huddle.routes.js';
import {startHuddleSweeper} from './modules/huddles/huddle.sweeper.js';
import {initializeHuddles} from './modules/huddles/huddle.initialize.js';
import helmet from 'helmet';
import { denyPublicUploads } from './middleware/privateUploads.js';
import compression from 'compression';
import morgan from 'morgan';

import env from './config/environment.js';
import redisManager from './config/redisManager.js';
import { createCorsOptions } from './config/cors.js';
import { connectDatabase, disconnectDatabase, isDatabaseConnected, getDatabaseHealth, stopHealthCheck } from './config/database.js';
import logger from './utils/logger.js';
import { errorHandler, NotFoundError } from './middleware/errorHandler.js';
import { initializeRateLimiters } from './middleware/rateLimiter.js';
import { initializeSocket, getConnectionCount, cleanupSocketResources } from './sockets/socketManager.js';

// ─── Route Imports ───────────────────────────────────────────────────────────
import authRoutes from './modules/auth/auth.routes.js';
import channelRoutes from './modules/channels/channel.routes.js';
import messageRoutes, { channelMessageRouter } from './modules/messages/message.routes.js';
import threadRoutes, { channelThreadRouter } from './modules/threads/thread.routes.js';
import readReceiptRoutes, { channelReadRouter } from './modules/readReceipts/readReceipt.routes.js';
import webhookRoutes from './modules/webhooks/webhook.routes.js';
import botRoutes from './modules/bot/bot.routes.js';
import userRoutes from './modules/users/user.routes.js';
import workspaceRoutes from './modules/workspaces/workspace.routes.js';
import notificationRoutes from './modules/notifications/notification.routes.js';
import adminRoutes from './modules/admin/admin.routes.js';
import directoriesRoutes from './modules/directories/directories.routes.js';
import draftRoutes from './modules/drafts/draft.routes.js';
import categoryRoutes from './modules/categories/category.routes.js';
import favoritesRoutes from './modules/favorites/favorites.routes.js';
import canvasRoutes from './modules/canvas/canvas.routes.js';
import pushRoutes from './modules/push/push.routes.js';
import gifsRoutes from './modules/gifs/gifs.routes.js';
import searchRoutes from './modules/search/search.routes.js';
import { registerAllEventHandlers } from './modules/webhooks/registerHandlers.js';
import eventBus from './services/eventBus.js';
import projectChannelSyncService from './modules/flowtask/projectChannelSync.service.js';
import { getPrivacyPolicyHTML } from './utils/privacyPolicyHTML.js';
import channelService from './modules/channels/channel.service.js';
import workspaceService from './modules/workspaces/workspace.service.js';
import { startDeadlineWarningCron, stopDeadlineWarningCron } from './modules/bot/deadlineWarning.js';
import fileCleanupService from './services/fileCleanup.service.js';
import fileUploadService from './services/fileUpload.service.js';
import webhookRetryService from './services/webhookRetry.service.js';
import cache from './services/cache.service.js';

// ─── Express App ─────────────────────────────────────────────────────────────
const app = express();
const httpServer = http.createServer(app);
httpServer.requestTimeout = 600000; // Allow up to 10 minutes for large (100MB) file uploads

// ─── Trust Proxy (required behind nginx / load balancers) ────────────────────
if (env.TRUST_PROXY) {
  app.set('trust proxy', env.TRUST_PROXY);
}

// ─── CORS ────────────────────────────────────────────────────────────────────
if (env.IS_PRODUCTION && !process.env.CORS_ORIGINS) {
  logger.error('CORS_ORIGINS must be explicitly set in production');
  process.exit(1);
}

// CORS_ORIGINS is always an array now (parseCorsOrigins always returns []).
// Log at startup so you can verify the value in Render logs.
const effectiveOrigins = Array.isArray(env.CORS_ORIGINS)
  ? env.CORS_ORIGINS
  : [env.CORS_ORIGINS];
logger.info('CORS: effective allowed origins', { origins: effectiveOrigins });

const corsOptions = createCorsOptions(effectiveOrigins, logger);

// ─── Global Middleware ───────────────────────────────────────────────────────
// CORS must be applied before Helmet and all routes — including an explicit
// handler for OPTIONS preflight so browsers get the CORS headers back
// even when the actual endpoint hasn't been reached yet.
// Handle OPTIONS preflight explicitly to avoid path-to-regexp parsing
// issues when using wildcard route strings like '*' or '/*'. We invoke
// the `cors` middleware directly for OPTIONS requests without registering
// a route string so the router doesn't parse the path pattern.
app.use((req, res, next) => {
  if (req.method === 'OPTIONS') {
    return cors(corsOptions)(req, res, next);
  }
  next();
});
app.use(cors(corsOptions));
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      connectSrc: ["'self'", 'wss:', 'ws:'],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false, // Allow loading external images
}));
app.use(compression());

// ─── Request ID Middleware (cross-service log correlation) ───────────────────
app.use((req, res, next) => {
  req.requestId = req.headers['x-request-id'] || randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  next();
});

// Parse JSON with raw body capture for webhook verification
app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      // Store raw body for HMAC webhook signature verification
      if (req.originalUrl.includes('/webhooks')) {
        req.rawBody = buf;
      }
    },
  }),
);

app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// HTTP request logging
if (env.NODE_ENV !== 'test') {
  app.use(
    morgan('short', {
      stream: { write: (msg) => logger.http(msg.trim()) },
    }),
  );
}

// Request timing — logs slow API requests (>1s)
app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    if (durationMs > 1000) {
      logger.warn('Slow request', {
        metric: 'slow_request',
        method: req.method,
        url: req.originalUrl,
        statusCode: res.statusCode,
        durationMs: Math.round(durationMs),
        userId: req.user?._id?.toString(),
        requestId: req.requestId,
      });
    }
  });
  next();
});

// ─── Health Check ────────────────────────────────────────────────────────────
app.get('/api/chat/health', (_req, res) => {
  const dbHealth = getDatabaseHealth();
  const cacheStatus = cache.getStatus();
  const allHealthy = dbHealth.connected;
  const status = allHealthy ? 'ok' : 'degraded';
  const memUsage = process.memoryUsage();

  res.status(allHealthy ? 200 : 503).json({
    status,
    service: 'TaskChat',
    uptime: Math.floor(process.uptime()),
    connections: getConnectionCount(),
    database: dbHealth,
    cache: cacheStatus,
    eventBus: eventBus.getStatus(),
    memory: {
      rss: Math.round(memUsage.rss / 1024 / 1024),
      heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024),
      heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024),
      external: Math.round(memUsage.external / 1024 / 1024),
    },
    timestamp: new Date().toISOString(),
  });
});

// ─── Public Privacy Policy (No authentication required — Slack style) ──────
const handlePrivacyPolicyRequest = (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(getPrivacyPolicyHTML());
};

app.get('/privacy-policy', handlePrivacyPolicyRequest);
app.get('/privacy', handlePrivacyPolicyRequest);
app.get('/api/chat/privacy-policy', handlePrivacyPolicyRequest);
app.get('/api/chat/privacy', handlePrivacyPolicyRequest);

// ─── API Routes ──────────────────────────────────────────────────────────────
app.use('/api/chat/auth', authRoutes);
app.use('/api/chat/workspaces', workspaceRoutes);
app.use('/api/chat/channels', channelRoutes);
app.use('/api/chat/channels/:channelId', channelMessageRouter);
app.use('/api/chat/channels/:channelId', channelThreadRouter);
app.use('/api/chat/channels/:channelId', channelReadRouter);
app.use('/api/chat/messages', messageRoutes);
app.use('/api/chat/threads', threadRoutes);
if (env.FLOWTASK_ENABLED) {
  app.use('/api/chat/webhooks', webhookRoutes);
}
app.use('/api/chat/bot', botRoutes);
app.use('/api/chat/users', userRoutes);
app.use('/api/chat/notifications', notificationRoutes);
app.use('/api/chat/admin', adminRoutes);
app.use('/api/chat/directories', directoriesRoutes);
app.use('/api/chat/drafts', draftRoutes);
app.use('/api/chat/categories', categoryRoutes);
app.use('/api/chat/favorites', favoritesRoutes);
app.use('/api/chat/canvas', canvasRoutes);
app.use('/api/chat/huddles', huddleRoutes);
app.use('/api/chat/push', pushRoutes);
app.use('/api/chat/gifs', gifsRoutes);
app.use('/api/chat/search', searchRoutes);
app.use('/api/chat', readReceiptRoutes);

// ─── Static File Serving (Uploads) ───────────────────────────────────────────
app.use('/api/chat/uploads', denyPublicUploads);

// ─── 404 Catch-All ───────────────────────────────────────────────────────────
// Use `app.use` with a mounted path to avoid path-to-regexp parsing errors
// for wildcard route strings like '/api/chat/*'. This middleware runs after
// all route registrations and returns a NotFoundError for unmatched
// `/api/chat` requests.
app.use('/api/chat', (req, _res, next) => {
  next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`));
});

// ─── Error Handler ───────────────────────────────────────────────────────────
app.use(errorHandler);

// ─── Start Server ────────────────────────────────────────────────────────────
let memoryMonitorTimer = null;
let stopHuddleSweeper = null;

async function startServer() {
  try {
    // 1. Connect to MongoDB
    await connectDatabase();
    await ensureAttendanceReportingIndexes();
    await ensureScheduledMessageRecoveryIndex();
    if (!isDatabaseConnected()) throw new Error('MongoDB is not ready; startup was stopped before database queries.');
    // Shared Huddle presence and the Socket.IO adapter need initialized clients.
    await redisManager.init();
    await initializeRateLimiters(redisManager.getSharedClient());
    await cache.initialize();
    // The partial unique index is required even when production autoIndex is off.
    await initializeHuddles().catch(error=>logger.warn('Huddles disabled for this server process',{code:error.code}));

    // 2. Register webhook event handlers (only when FlowTask is enabled)
    if (env.FLOWTASK_ENABLED) {
      registerAllEventHandlers();
    }

    // 3. Initialize Socket.IO
    await initializeSocket(httpServer, corsOptions);
    stopHuddleSweeper = startHuddleSweeper();

    // 4. Ensure default workspace exists
    const defaultWorkspace = await workspaceService.ensureDefaultWorkspace();
    logger.info('Default workspace ready', { workspaceId: defaultWorkspace._id, slug: defaultWorkspace.slug });

    // 5. Bootstrap system channels (for default workspace)
    await channelService.bootstrapSystemChannels(defaultWorkspace._id.toString());

    // 6. Start deadline warning cron
    startDeadlineWarningCron();

    // 7. Start file cleanup service
    fileCleanupService.init();

    // 7b. Recover uploads that were interrupted by last shutdown
    await fileUploadService.recoverStuckUploads();

    // 7c. Start webhook retry service (dead letter queue)
    if (env.FLOWTASK_ENABLED) {
      webhookRetryService.start();
    }

    // 7d. Initialize background job queues and start project channel sync recovery loop
    await import('./services/notificationQueue.service.js');
    const { initQueues } = await import('./services/jobQueue.service.js');
    await initQueues();
    const { startOutboxSweeper } = await import('./services/notificationOutbox.service.js');
    startOutboxSweeper();
    if (env.FLOWTASK_ENABLED) {
      projectChannelSyncService.startRecovery();
    }

    // 8. Start memory usage monitor
    memoryMonitorTimer = setInterval(() => {
      const mem = process.memoryUsage();
      const heapUsedMB = Math.round(mem.heapUsed / 1024 / 1024);
      const rssMB = Math.round(mem.rss / 1024 / 1024);

      if (heapUsedMB > 400 || rssMB > 512) {
        logger.warn('High memory usage detected', {
          metric: 'memory_warning',
          heapUsedMB,
          rssMB,
          heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
          externalMB: Math.round(mem.external / 1024 / 1024),
        });
      }
    }, 60000); // Check every 60s

    // 8b. Start scheduled message processor
    const { startScheduledMessageProcessor } = await import('./services/scheduledMessages.service.js');
    startScheduledMessageProcessor();

    // 8c. Start Canvas Collaboration (Hocuspocus WebSocket) server
    try {
      const { startCanvasCollaborationServer } = await import('./modules/canvas/canvasCollaboration.server.js');
      await startCanvasCollaborationServer();
    } catch (collabErr) {
      logger.error('Failed to start canvas collaboration server', { error: collabErr?.message || collabErr });
    }

    // 8d. Background historical message encryption migration (SaaS automated)
    import('./scripts/migrate/encrypt-message-history.js')
      .then(({ migrateHistoricalMessages }) => migrateHistoricalMessages().catch(err => logger.error('History encryption migration error', { error: err.message })))
      .catch((err) => logger.warn('History encryption script import failed', { error: err.message }));

    // 9. Start HTTP server
    httpServer.listen(env.PORT, () => {
      logger.info(`TaskChat server running`, {
        port: env.PORT,
        env: env.NODE_ENV,
        flowtaskEnabled: env.FLOWTASK_ENABLED,
        flowtaskApi: env.FLOWTASK_ENABLED ? env.FLOWTASK_API_URL : 'disabled',
      });
    });
  } catch (error) {
    logger.error('Failed to start server', { error: error.message, stack: error.stack });
    process.exit(1);
  }
}

// ─── Graceful Shutdown ───────────────────────────────────────────────────────
async function shutdown(signal) {
  logger.info(`Received ${signal}. Starting graceful shutdown...`);
  stopHuddleSweeper?.();

  // 1. Stop memory monitor
  if (memoryMonitorTimer) {
    clearInterval(memoryMonitorTimer);
    memoryMonitorTimer = null;
  }

  // 2. Close Socket.IO first (clean disconnect for clients)
  const { getIO } = await import('./sockets/socketManager.js');
  try {
    const io = getIO();
    if (io) {
      io.close();
      logger.info('Socket.IO server closed');
    }
    // Clean up socket-related intervals
    cleanupSocketResources();
  } catch {
    // Socket may not be initialized
  }

  // 3. Stop cron jobs
  stopDeadlineWarningCron();

  // 3b. Stop webhook retry service
  if (env.FLOWTASK_ENABLED) {
    webhookRetryService.stop();
    projectChannelSyncService.stopRecovery();
  }

  // 3c. Stop scheduled message processor
  try {
    const { stopScheduledMessageProcessor } = await import('./services/scheduledMessages.service.js');
    stopScheduledMessageProcessor();
    logger.info('Scheduled message processor stopped');
  } catch {
    // May not be initialized
  }

  // 3d. Stop Canvas Collaboration server
  try {
    const { stopCanvasCollaborationServer } = await import('./modules/canvas/canvasCollaboration.server.js');
    await stopCanvasCollaborationServer();
    logger.info('Canvas collaboration server stopped');
  } catch {
    // May not be initialized
  }

  // 4. Stop DB health check
  stopHealthCheck();

  // 5. Stop accepting new connections, wait for in-flight to drain
  httpServer.close(async () => {
    logger.info('HTTP server closed');

    try {
      const { shutdownQueues } = await import('./services/jobQueue.service.js');
      await shutdownQueues();
      logger.info('Job queues closed');
    } catch (err) {
      logger.error('Error closing job queues', { error: err.message });
    }

    try {
      await redisManager.closeAll();
      await disconnectDatabase();
      logger.info('Graceful shutdown complete');
    } catch (error) {
      logger.error('Error during database disconnect', { error: error.message });
    }

    process.exit(0);
  });

  // Force shutdown after 10s
  setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Unhandled rejections / uncaught exceptions
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Rejection', { reason: reason?.message || reason });
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught Exception', { error: error.message, stack: error.stack });
  process.exit(1);
});

startServer();

export default app;
