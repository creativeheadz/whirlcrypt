// Must be the first import: loads .env before any module reads process.env.
import 'dotenv/config';
import express from 'express';
import { Server } from 'http';
import cors from 'cors';
import cron, { ScheduledTask } from 'node-cron';
import swaggerUi from 'swagger-ui-express';
import { parse as parseYaml } from 'yaml';
import { readFileSync } from 'fs';
import { join } from 'path';

import { config } from './config/config';
import { FileManagerV2 } from './storage/FileManagerV2';
import { FileManager } from './storage/fileManager';
import { DatabaseConnection } from './database/connection';
import { setFileManager } from './services/fileManagerService';
import { certificateMonitoringJob } from './jobs/certificateMonitoring';
import { buildCleanupCron } from './jobs/cleanupSchedule';
import {
  cspMiddleware,
  rateLimitMiddleware,
  uploadRateLimitMiddleware,
  securityHeaders,
  handleCSPViolation
} from './middleware/security';

// Import routes
import uploadRouter from './routes/upload';
import downloadRouter from './routes/download';
import configRouter from './routes/config';
import adminRouter from './routes/admin';
import adminAuthRouter from './routes/admin-auth';
import securityRouter from './routes/security';

// Import attack detection middleware
import { AttackDetectionMiddleware } from './middleware/attackDetection';

import { createLogger } from './utils/logger';
import { sweepStaleTempFiles } from './utils/tempSweep';

const log = createLogger('index');

/** Upload root for the temp sweeper; mirrors the fallback in routes/upload. */
function resolveUploadDir(): string {
  return config.storage.local?.path ?? join(process.cwd(), 'uploads');
}

const app = express();
let fileManager: FileManagerV2 | FileManager;
let httpServer: Server | null = null;
let cleanupTask: ScheduledTask | null = null;
let shuttingDown = false;

// Trust proxy hops from loopback and private networks (local nginx, docker
// bridge). req.ip is then the real client IP everywhere, including behind
// the compose nginx container; direct internet clients cannot spoof it.
app.set('trust proxy', 'loopback, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16');

// Security middleware
app.use(securityHeaders);

// Serve static assets BEFORE attack detection and rate limiting
if (config.nodeEnv === 'production') {
  const frontendPath = join(__dirname, '../../frontend/dist');

  // Serve static assets (JS, CSS, images) without any middleware interference
  app.use('/assets', express.static(join(frontendPath, 'assets')));
  app.use('/favicon.ico', express.static(join(frontendPath, 'favicon.ico')));
  app.use('/favicon.png', express.static(join(frontendPath, 'favicon.png')));
}

// Apply rate limiting and attack detection AFTER static assets
app.use(rateLimitMiddleware);

// Attack detection middleware (before routes)
app.use(AttackDetectionMiddleware.detect());

// CORS configuration
app.use(cors({
  origin: config.corsOrigin,
  credentials: false,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Body parsing (accept standard JSON plus browser CSP violation reports)
app.use(express.json({
  limit: '1mb',
  type: ['application/json', 'application/*+json', 'application/csp-report', 'application/reports+json']
}));

// Load OpenAPI spec (parsed once at boot; the file is ours, not user input)
const swaggerDocument = parseYaml(readFileSync(join(__dirname, '../../docs/openapi.yaml'), 'utf8'));

// API Documentation
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument, {
  customCss: '.swagger-ui .topbar { display: none }',
  customSiteTitle: 'Whirlcrypt API Documentation',
  customfavIcon: '/favicon.ico'
}));

// Health check endpoint (unauthenticated: report liveness/component status
// only — never expose DB version strings, environment, or storage internals)
app.get('/api/health', async (_req, res) => {
  try {
    const dbHealth = await DatabaseConnection.healthCheck();

    let storageStatus: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';
    if (fileManager && 'healthCheck' in fileManager) {
      const fileSystemHealth = await fileManager.healthCheck();
      storageStatus = fileSystemHealth.status;
    }

    const isHealthy = dbHealth.status === 'healthy' && storageStatus === 'healthy';

    res.status(isHealthy ? 200 : 503).json({
      status: isHealthy ? 'healthy' : 'degraded',
      timestamp: new Date().toISOString(),
      database: dbHealth.status,
      storage: storageStatus
    });
  } catch (error) {
    log.error('Health check error:', error);
    res.status(503).json({
      status: 'unhealthy',
      timestamp: new Date().toISOString()
    });
  }
});

// Routes
app.use('/api/upload', uploadRateLimitMiddleware, uploadRouter);
app.use('/api/download', downloadRouter);
app.use('/api/config', configRouter);
app.use('/api/admin/auth', adminAuthRouter);
app.use('/api/admin', adminRouter);
app.use('/api/security', securityRouter); // Now only /api/security/csp-report; public dashboard retired

// Serve static frontend files in production
if (config.nodeEnv === 'production') {
  const frontendPath = join(__dirname, '../../frontend/dist');
  const indexPath = join(frontendPath, 'index.html');
  let cachedIndexHtml: string | null = null;
  try {
    cachedIndexHtml = readFileSync(indexPath, 'utf8');
  } catch (error) {
    log.warn('Could not preload frontend/dist/index.html at boot:', (error as Error).message);
  }

  // Serve index.html for all non-API routes (SPA routing) with CSP nonce injection
  // NOTE: Express 5 (path-to-regexp v8) spells the wildcard /{*splat}; bare '*' throws at boot.
  app.get('/{*splat}', cspMiddleware, (req, res) => {
    // Skip API routes — return JSON 404 rather than SPA HTML
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Not found' });
    }

    try {
      let html = cachedIndexHtml ?? readFileSync(indexPath, 'utf8');
      if (cachedIndexHtml === null) {
        cachedIndexHtml = html;
      }
      const nonce = res.locals.cspNonce;

      if (nonce) {
        // Add nonce to script tags
        html = html.replace(/<script/g, `<script nonce="${nonce}"`);
        // Add nonce to style tags if any
        html = html.replace(/<style/g, `<style nonce="${nonce}"`);

        // Remove conflicting CSP meta tag (server CSP takes precedence)
        html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/i, '');
      }

      res.send(html);
    } catch (error) {
      log.error('Error serving index.html:', error);
      res.status(500).send('Internal Server Error');
    }
  });

  // Non-GET API 404s in production (e.g. POST /api/nonexistent)
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });
} else {
  // 404 handler for development (frontend served separately). No mount path:
  // matches everything not handled above on Express 4 and 5 alike.
  app.use(AttackDetectionMiddleware.handle404());
}

// Global error handler
app.use((err: Error, req: express.Request, res: express.Response, next: express.NextFunction) => {
  log.error('Unhandled error:', err);

  if (res.headersSent) {
    return next(err);
  }

  res.status(500).json({ error: 'Internal server error' });
});

// Schedule cleanup cron job (started after initializeApp so fileManager is ready)
function startCleanupJob(): void {
  let cleanupCron = buildCleanupCron(config.retention.cleanupIntervalMinutes);
  if (!cron.validate(cleanupCron)) {
    log.warn(`Invalid cleanup schedule "${cleanupCron}", falling back to hourly`);
    cleanupCron = '0 * * * *';
  }
  log.info(`File cleanup scheduled: ${cleanupCron}`);
  cleanupTask = cron.schedule(cleanupCron, async () => {
    try {
      const cleanedCount = await fileManager.cleanupExpiredFiles();
      log.info(`File cleanup completed: ${cleanedCount} expired files removed`);

      // Also cleanup security logs, expired bans, and expired admin sessions
      const { AttackLogger } = await import('./services/AttackLogger');
      const { BanManager } = await import('./services/BanManager');
      const { AdminSessionRepository } = await import('./database/models/AdminUser');

      const attackLogger = new AttackLogger();
      const banManager = new BanManager();
      const sessionRepo = new AdminSessionRepository();

      const oldLogsCleanup = await attackLogger.cleanupOldLogs();
      const expiredBansCleanup = await banManager.cleanupExpiredBans();
      const expiredSessionsCleanup = await sessionRepo.cleanupExpiredSessions().catch(() => 0);

      log.info(
        `Security cleanup completed: ${oldLogsCleanup} old logs, ${expiredBansCleanup} expired bans, ${expiredSessionsCleanup} expired admin sessions`
      );

      const sweptTemps = await sweepStaleTempFiles(resolveUploadDir());
      if (sweptTemps > 0) {
        log.info(`Temp cleanup completed: ${sweptTemps} abandoned upload temps removed`);
      }
    } catch (error) {
      log.error('Cleanup error:', error);
    }
  });
}

// Initialize application
async function initializeApp() {
  try {
    log.info('Initializing Whirlcrypt...');
    
    // Test database connection
    const dbConnected = await DatabaseConnection.testConnection();
    
    if (dbConnected) {
      log.info('Database connected - using FileManagerV2');
      
      // Initialize database schema
      if (config.nodeEnv === 'development') {
        try {
          await DatabaseConnection.initializeSchema();
        } catch (error) {
          log.warn('Could not initialize database schema (may already exist):', (error as Error).message);
        }
      }

      // Initialize FileManagerV2 with database
      fileManager = new FileManagerV2();
      await fileManager.initialize();
      setFileManager(fileManager);
    } else {
      log.warn('Database not available - falling back to FileManager (filesystem only)');
      log.warn('For full functionality, set up PostgreSQL and configure DB_* environment variables');
      
      // Initialize old FileManager without database
      fileManager = new FileManager();
      setFileManager(fileManager);
    }

    // One sweep at boot: crashes leave multer temps that no route will unlink.
    const sweptAtBoot = await sweepStaleTempFiles(resolveUploadDir());
    if (sweptAtBoot > 0) {
      log.info(`Removed ${sweptAtBoot} abandoned upload temps at boot`);
    }

    log.info('Application initialized successfully');
    return true;
  } catch (error) {
    log.error('Failed to initialize application:', error);
    return false;
  }
}

// Graceful shutdown
const gracefulShutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('Shutting down gracefully...');

  try {
    // Stop background jobs first
    if (cleanupTask) {
      cleanupTask.stop();
      cleanupTask = null;
    }
    certificateMonitoringJob.stop();

    // Stop accepting new HTTP connections and drain in-flight requests (capped at 10s)
    if (httpServer) {
      const server = httpServer;
      httpServer = null;
      await Promise.race([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref()),
      ]);
    }

    // Cleanup file manager if it has a cleanup method
    if (fileManager && 'cleanup' in fileManager) {
      await fileManager.cleanup();
    }

    // Close database connection
    await DatabaseConnection.close();
    log.info('Cleanup completed');
  } catch (error) {
    log.error('Error during cleanup:', error);
  }

  process.exit(0);
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

// Start server
const port = config.port;

initializeApp().then((initialized) => {
  if (!initialized) {
    log.error('Application failed to initialize');
    process.exit(1);
  }

  startCleanupJob();

  httpServer = app.listen(port, '0.0.0.0', () => {
    log.info(`Whirlcrypt API v2.0 running on port ${port}`);
    log.info(`Server listening on http://0.0.0.0:${port}`);
    log.info(`Database: ${config.database.host}:${config.database.port}/${config.database.database}`);
    log.info(`Storage: ${config.storage.provider} (${config.storage.local?.path || 'configured'})`);
    log.info(`Default retention: ${config.retention.defaultRetentionHours} hours`);
    log.info(`Cleanup runs every ${config.retention.cleanupIntervalMinutes} minutes`);
    log.info(`Max file size: ${Math.round(config.retention.maxFileSize / 1024 / 1024)}MB`);
    log.info(`Environment: ${config.nodeEnv}`);

    // Start certificate transparency monitoring
    if (process.env.CT_MONITOR_ENABLED !== 'false') {
      certificateMonitoringJob.start();
      log.info(`Certificate Transparency monitoring enabled`);
    }
  });
}).catch((error) => {
  log.error('Failed to start server:', error);
  process.exit(1);
});

export default app;