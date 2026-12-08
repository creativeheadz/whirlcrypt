import { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { randomBytes } from 'crypto';
import { config } from '../config/config';

import { createLogger } from '../utils/logger';

const log = createLogger('middleware/security');

/**
 * Generate CSP nonce for inline scripts/styles
 */
export const generateCSPNonce = (): string => {
  return randomBytes(16).toString('base64');
};

/**
 * Enhanced Content Security Policy configuration - Wormhole-inspired strict CSP
 * Removes 'unsafe-inline' and implements nonce-based approach
 */
export const cspMiddleware = (req: Request, res: Response, next: NextFunction) => {
  // Generate unique nonce for this request
  const nonce = generateCSPNonce();
  res.locals.cspNonce = nonce;

  // Set strict CSP headers
  const cspDirectives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    `style-src 'self' 'nonce-${nonce}' https://fonts.googleapis.com`,
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "font-src 'self' https://fonts.gstatic.com",
    "object-src 'none'",
    "media-src 'self' blob:",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "block-all-mixed-content",
    "upgrade-insecure-requests"
  ].join('; ');

  res.setHeader('Content-Security-Policy', cspDirectives);

  // Also set report-only header for monitoring (without upgrade-insecure-requests)
  const reportOnlyDirectives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    `style-src 'self' 'nonce-${nonce}' https://fonts.googleapis.com`,
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "font-src 'self' https://fonts.gstatic.com",
    "object-src 'none'",
    "media-src 'self' blob:",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "block-all-mixed-content",
    "report-uri /api/security/csp-report"
  ].join('; ');
  res.setHeader('Content-Security-Policy-Report-Only', reportOnlyDirectives);

  next();
};

/**
 * Extract normalized CSP violation fields from either a legacy
 * `application/csp-report` wrapper (`{ "csp-report": { ... } }`), a Reporting
 * API v1 array (`application/reports+json`), or a flat object.
 */
export function extractCspViolation(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object') {
    return null;
  }
  if (Array.isArray(body)) {
    const first = body[0];
    if (first && typeof first === 'object' && 'body' in first && first.body && typeof first.body === 'object') {
      return first.body as Record<string, unknown>;
    }
    return null;
  }
  const obj = body as Record<string, unknown>;
  const nested = obj['csp-report'];
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return nested as Record<string, unknown>;
  }
  return obj;
}

/**
 * CSP Violation Report Handler
 */
export const handleCSPViolation = (req: Request, res: Response) => {
  const violation = extractCspViolation(req.body);

  if (violation) {
    // Log CSP violations for security monitoring
    log.warn('CSP Violation Report:', {
      timestamp: new Date().toISOString(),
      userAgent: req.headers['user-agent'],
      ip: req.ip,
      violation: {
        documentURI: violation['document-uri'] ?? violation.documentURL,
        referrer: violation.referrer,
        violatedDirective: violation['violated-directive'],
        effectiveDirective: violation['effective-directive'] ?? violation.effectiveDirective,
        originalPolicy: violation['original-policy'] ?? violation.originalPolicy,
        blockedURI: violation['blocked-uri'] ?? violation.blockedURL,
        statusCode: violation['status-code'] ?? violation.statusCode,
        sourceFile: violation['source-file'] ?? violation.sourceFile,
        lineNumber: violation['line-number'] ?? violation.lineNumber,
        columnNumber: violation['column-number'] ?? violation.columnNumber
      }
    });
  }

  res.status(204).end();
};

/**
 * Rate-limit bucket key. req.ip ONLY: Express derives it from
 * X-Forwarded-For according to the trust proxy setting (see index.ts).
 * Never parse proxy headers here - the leftmost X-Forwarded-For entry is
 * client-controlled and would let anyone pick a fresh bucket per request.
 */
export const clientIpKeyGenerator = (req: Request): string => {
  return req.ip || 'unknown';
};

/**
 * Paths exempt from the general rate limiter. Static assets only - API
 * routes (including downloads) are always limited.
 */
export const shouldSkipRateLimit = (req: Request): boolean => {
  return req.path.startsWith('/assets/') ||
         req.path.startsWith('/favicon') ||
         req.path.endsWith('.js') ||
         req.path.endsWith('.css') ||
         req.path.endsWith('.png') ||
         req.path.endsWith('.ico');
};

/**
 * Rate limiting middleware
 */
export const rateLimitMiddleware = rateLimit({
  windowMs: config.rateLimiting.windowMs,
  max: config.rateLimiting.maxRequests,
  message: {
    error: 'Too many requests, please try again later'
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKeyGenerator,
  skip: shouldSkipRateLimit
});

/**
 * Download rate limiting. Full-file downloads cost real bandwidth, so they
 * get their own bucket on top of the general limiter. Applied to
 * GET /api/download/:id only - metadata (/info) stays under the general
 * limiter so clients can check a link without spending download budget.
 */
export const downloadRateLimitMiddleware = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,
  message: {
    error: 'Too many downloads, please try again later'
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKeyGenerator
});

/**
 * Upload rate limiting (stricter)
 */
export const uploadRateLimitMiddleware = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // Limit each IP to 10 uploads per windowMs
  message: {
    error: 'Too many uploads, please try again later'
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKeyGenerator
});

/**
 * Security headers middleware - Enhanced with Wormhole-inspired headers
 */
export const securityHeaders = (req: Request, res: Response, next: NextFunction) => {
  // Prevent clickjacking
  res.setHeader('X-Frame-Options', 'DENY');

  // Prevent MIME type sniffing
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // XSS Protection
  res.setHeader('X-XSS-Protection', '1; mode=block');

  // Referrer policy
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  // HSTS (only in production)
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  }

  // Cross-Origin Resource Policy - Prevent other origins from accessing data
  // Mitigates side-channel hardware vulnerabilities (Meltdown, Spectre)
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  // Cross-Origin Embedder Policy - Enable cross-origin isolation
  // Ensures browsers load Whirlcrypt in separate renderer process
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');

  // Permissions Policy - Disable unnecessary browser features
  // Following Wormhole's approach to disable camera, microphone, etc.
  res.setHeader('Permissions-Policy', [
    'camera=()',
    'microphone=()',
    'geolocation=()',
    'payment=()',
    'usb=()',
    'magnetometer=()',
    'gyroscope=()',
    'accelerometer=()',
    'autoplay=()',
    'encrypted-media=()',
    'fullscreen=(self)',
    'picture-in-picture=()'
  ].join(', '));

  // Cross-Origin Opener Policy - Prevent window.opener access
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');

  next();
};

/**
 * File type validation
 */
export const validateFileType = (allowedTypes?: string[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!allowedTypes || allowedTypes.length === 0) {
      return next();
    }
    
    const file = req.file;
    if (file) {
      const fileExtension = file.originalname.split('.').pop()?.toLowerCase();
      
      if (!fileExtension || !allowedTypes.includes(fileExtension)) {
        return res.status(400).json({
          error: `File type not allowed. Allowed types: ${allowedTypes.join(', ')}`
        });
      }
    }
    
    next();
  };
};