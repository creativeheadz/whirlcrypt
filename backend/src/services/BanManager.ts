import { Pool } from 'pg';
import ipaddr, { IPv6 } from 'ipaddr.js';
import { DatabaseConnection } from '../database/connection';
import { isFilesystemFallback } from './fileManagerService';
import { AttackInfo } from '../middleware/attackDetection';

import { createLogger } from '../utils/logger';

const log = createLogger('services/BanManager');

export interface BanEntry {
  id: string;
  ip: string;
  banType: 'permanent' | 'temporary';
  reason: string;
  category: string;
  offendingRequest: string;
  userAgent: string;
  country?: string;
  bannedAt: Date;
  expiresAt?: Date;
  isActive: boolean;
}

export interface WallOfShameEntry {
  ip: string;
  maskedIP: string; // For privacy: 123.45.67.xxx
  country?: string;
  countryFlag?: string;
  banType: 'permanent' | 'temporary';
  reason: string;
  category: string;
  offendingRequest: string;
  userAgent: string;
  bannedAt: Date;
  expiresAt?: Date;
  timeLeft?: string; // For temporary bans
  sarcasticComment: string;
}

export class BanManager {
  private pool: Pool;

  // Default whitelist: loopback and RFC 1918 private networks. Additional
  // deployment-specific IPs/CIDRs come from BAN_WHITELIST_IPS (comma-separated).
  private static readonly DEFAULT_WHITELIST_IPS = [
    '127.0.0.1',
    '::1',
    '10.0.0.0/8',    // Private networks
    '172.16.0.0/12', // Private networks
    '192.168.0.0/16' // Private networks
  ];

  private static readonly CACHE_TTL_MS = 30_000;
  private static readonly MAX_CACHE_ENTRIES = 10_000;

  private readonly whitelistIps: string[];
  private readonly banCache = new Map<string, { banned: boolean; expiresAt: number }>();

  constructor(extraWhitelist?: string[]) {
    this.pool = DatabaseConnection.getPool();
    const fromEnv = (process.env.BAN_WHITELIST_IPS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    this.whitelistIps = [
      ...BanManager.DEFAULT_WHITELIST_IPS,
      ...fromEnv,
      ...(extraWhitelist ?? []),
    ];
  }

  private setCache(ip: string, banned: boolean, ttlMs: number = BanManager.CACHE_TTL_MS): void {
    const now = Date.now();
    if (this.banCache.size >= BanManager.MAX_CACHE_ENTRIES && !this.banCache.has(ip)) {
      for (const [key, entry] of this.banCache.entries()) {
        if (entry.expiresAt <= now) {
          this.banCache.delete(key);
        }
      }
      if (this.banCache.size >= BanManager.MAX_CACHE_ENTRIES) {
        const oldest = this.banCache.keys().next().value;
        if (oldest !== undefined) {
          this.banCache.delete(oldest);
        }
      }
    }
    this.banCache.set(ip, { banned, expiresAt: now + ttlMs });
  }

  /**
   * Check if IP is whitelisted. CIDR entries match the whole range
   * (the old prefix check only covered e.g. 10.0.0.x of 10/8, so most
   * private-range clients could be banned). Unparseable input is not
   * whitelisted.
   */
  isIPWhitelisted(ip: string): boolean {
    let addr: ReturnType<typeof ipaddr.parse>;
    try {
      addr = ipaddr.parse(ip);
    } catch {
      return false;
    }
    if (addr.kind() === 'ipv6' && (addr as IPv6).isIPv4MappedAddress()) {
      addr = (addr as IPv6).toIPv4Address();
    }
    return this.whitelistIps.some((entry) => {
      try {
        if (entry.includes('/')) {
          const [network, prefix] = ipaddr.parseCIDR(entry);
          return addr.kind() === network.kind() && addr.match(network, prefix);
        }
        return addr.toString() === ipaddr.parse(entry).toString();
      } catch {
        return false;
      }
    });
  }

  /**
   * Check if an IP is currently banned (backed by a short bounded TTL cache so
   * every HTTP request doesn't hit PostgreSQL, and bypassed in no-DB fallback).
   */
  async isBanned(ip: string): Promise<boolean> {
    // Never ban whitelisted IPs
    if (this.isIPWhitelisted(ip)) {
      return false;
    }

    if (isFilesystemFallback()) {
      return false;
    }

    const now = Date.now();
    const cached = this.banCache.get(ip);
    if (cached && cached.expiresAt > now) {
      return cached.banned;
    }
    if (cached) {
      this.banCache.delete(ip);
    }

    const query = `
      SELECT 1 FROM banned_ips
      WHERE ip = $1
      AND is_active = true
      AND (expires_at IS NULL OR expires_at > NOW())
    `;

    try {
      const result = await this.pool.query(query, [ip]);
      const banned = result.rows.length > 0;
      this.setCache(ip, banned);
      return banned;
    } catch (error) {
      log.error('Error checking ban status:', error);
      return false;
    }
  }

  /**
   * Apply permanent ban
   */
  async permanentBan(ip: string, attackInfo: AttackInfo): Promise<void> {
    // Never ban whitelisted IPs
    if (this.isIPWhitelisted(ip)) {
      log.info(`Skipping ban for whitelisted IP: ${ip}`);
      return;
    }
    const query = `
      INSERT INTO banned_ips (
        ip, ban_type, reason, category, offending_request, 
        user_agent, country, banned_at, is_active
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (ip) DO UPDATE SET
        ban_type = 'permanent',
        reason = EXCLUDED.reason,
        category = EXCLUDED.category,
        offending_request = EXCLUDED.offending_request,
        user_agent = EXCLUDED.user_agent,
        banned_at = EXCLUDED.banned_at,
        expires_at = NULL,
        is_active = true
    `;

    const values = [
      ip,
      'permanent',
      attackInfo.reason,
      attackInfo.category,
      attackInfo.path,
      attackInfo.userAgent,
      attackInfo.country || await this.getCountryFromIP(ip),
      attackInfo.timestamp,
      true
    ];

    try {
      await this.pool.query(query, values);
      this.setCache(ip, true);
      log.info(`PERMANENT BAN: ${ip} for ${attackInfo.category} (${attackInfo.path})`);
    } catch (error) {
      log.error('Error applying permanent ban:', error);
    }
  }

  /**
   * Apply temporary ban
   */
  async temporaryBan(ip: string, attackInfo: AttackInfo, durationMinutes: number): Promise<void> {
    // Never ban whitelisted IPs
    if (this.isIPWhitelisted(ip)) {
      log.info(`Skipping temporary ban for whitelisted IP: ${ip}`);
      return;
    }
    const expiresAt = new Date(Date.now() + durationMinutes * 60 * 1000);

    const query = `
      INSERT INTO banned_ips (
        ip, ban_type, reason, category, offending_request, 
        user_agent, country, banned_at, expires_at, is_active
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (ip) DO UPDATE SET
        ban_type = CASE 
          WHEN banned_ips.ban_type = 'permanent' THEN 'permanent'
          ELSE 'temporary'
        END,
        reason = EXCLUDED.reason,
        category = EXCLUDED.category,
        offending_request = EXCLUDED.offending_request,
        user_agent = EXCLUDED.user_agent,
        banned_at = EXCLUDED.banned_at,
        expires_at = CASE 
          WHEN banned_ips.ban_type = 'permanent' THEN NULL
          ELSE EXCLUDED.expires_at
        END,
        is_active = true
    `;

    const values = [
      ip,
      'temporary',
      attackInfo.reason,
      attackInfo.category,
      attackInfo.path,
      attackInfo.userAgent,
      attackInfo.country || await this.getCountryFromIP(ip),
      attackInfo.timestamp,
      expiresAt,
      true
    ];

    try {
      await this.pool.query(query, values);
      this.setCache(ip, true, Math.min(BanManager.CACHE_TTL_MS, Math.max(1000, durationMinutes * 60 * 1000)));
      log.info(`TEMPORARY BAN: ${ip} for ${durationMinutes} minutes (${attackInfo.path})`);
    } catch (error) {
      log.error('Error applying temporary ban:', error);
    }
  }

  /**
   * Exact active ban counts (untruncated). Used by /api/admin/security-summary
   * instead of getWallOfShame() which caps rows with LIMIT 50 / LIMIT 20.
   */
  async getBanCounts(): Promise<{ permanent: number; temporary: number; total: number }> {
    const query = `
      SELECT
        COUNT(*) FILTER (WHERE ban_type = 'permanent' AND is_active = true) AS permanent,
        COUNT(*) FILTER (WHERE ban_type = 'temporary' AND is_active = true AND expires_at > NOW()) AS temporary
      FROM banned_ips
    `;

    try {
      const result = await this.pool.query(query);
      const row = result.rows[0] || {};
      const permanent = parseInt(row.permanent || '0', 10);
      const temporary = parseInt(row.temporary || '0', 10);
      return { permanent, temporary, total: permanent + temporary };
    } catch (error) {
      log.error('Error getting ban counts:', error);
      return { permanent: 0, temporary: 0, total: 0 };
    }
  }

  /**
   * Get Wall of Shame entries for public display
   */
  async getWallOfShame(): Promise<{
    permanentBans: WallOfShameEntry[];
    temporaryBans: WallOfShameEntry[];
  }> {
    try {
      // Get permanent bans
      const permanentQuery = `
        SELECT * FROM banned_ips
        WHERE ban_type = 'permanent' AND is_active = true
        ORDER BY banned_at DESC
        LIMIT 50
      `;

      // Get active temporary bans
      const temporaryQuery = `
        SELECT * FROM banned_ips
        WHERE ban_type = 'temporary' 
        AND is_active = true 
        AND expires_at > NOW()
        ORDER BY expires_at ASC
        LIMIT 20
      `;

      const [permanentResult, temporaryResult] = await Promise.all([
        this.pool.query(permanentQuery),
        this.pool.query(temporaryQuery)
      ]);

      const permanentBans = permanentResult.rows.map(row => this.formatWallOfShameEntry(row));
      const temporaryBans = temporaryResult.rows.map(row => this.formatWallOfShameEntry(row));

      return { permanentBans, temporaryBans };
    } catch (error) {
      log.error('Error getting Wall of Shame entries:', error);
      return { permanentBans: [], temporaryBans: [] };
    }
  }

  /**
   * Format database row for Wall of Shame display
   */
  private formatWallOfShameEntry(row: any): WallOfShameEntry {
    const maskedIP = this.maskIP(row.ip);
    const timeLeft = row.expires_at ? this.getTimeLeft(row.expires_at) : undefined;
    const sarcasticComment = this.getSarcasticComment(row.category);

    return {
      ip: row.ip,
      maskedIP,
      country: row.country,
      countryFlag: this.getCountryFlag(row.country),
      banType: row.ban_type,
      reason: row.reason,
      category: row.category,
      offendingRequest: row.offending_request,
      userAgent: row.user_agent,
      bannedAt: row.banned_at,
      expiresAt: row.expires_at,
      timeLeft,
      sarcasticComment
    };
  }

  /**
   * Mask IP address for privacy (show first 3 octets)
   */
  private maskIP(ip: string): string {
    const parts = ip.split('.');
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.${parts[2]}.xxx`;
    }
    return ip; // Return as-is if not IPv4
  }

  /**
   * Get time left for temporary bans
   */
  private getTimeLeft(expiresAt: Date): string {
    const now = new Date();
    const timeLeft = expiresAt.getTime() - now.getTime();
    
    if (timeLeft <= 0) return 'Expired';
    
    const minutes = Math.floor(timeLeft / (1000 * 60));
    const hours = Math.floor(minutes / 60);
    
    if (hours > 0) {
      return `${hours}h ${minutes % 60}m`;
    } else {
      return `${minutes}m`;
    }
  }

  /**
   * Get ISO country code for a country name (for admin telemetry display)
   */
  private getCountryFlag(country: string | null): string {
    if (!country) return 'XX';
    
    // Map country names to ISO 3166-1 alpha-2 codes (simplified)
    const flagMap: { [key: string]: string } = {
      'Russia': 'RU',
      'China': 'CN',
      'United States': 'US',
      'Germany': 'DE',
      'France': 'FR',
      'United Kingdom': 'GB',
      'Netherlands': 'NL',
      'Brazil': 'BR',
      'India': 'IN',
      'Japan': 'JP'
    };
    
    return flagMap[country] || 'XX';
  }

  /**
   * Get sarcastic comment based on attack category
   */
  private getSarcasticComment(category: string): string {
    const comments: { [key: string]: string[] } = {
      wordpress: [
        "Still looking for WordPress? Try WordPress.com!",
        "This isn't your grandma's blog, script kiddie!",
        "wp-admin? More like wp-BANNED!"
      ],
      admin: [
        "Admin panel? The only admin here is the ban hammer!",
        "PHPMyAdmin? More like PHPMyBAN!",
        "Nice try, but this isn't 2005!"
      ],
      env: [
        "Looking for secrets? Here's one: you're banned!",
        "The only .env you'll find is .env-BANNED!",
        "Secrets are for friends, not script kiddies!"
      ],
      scanner: [
        "Automated tools? How original!",
        "Beep boop, you're banned!",
        "Nice scanner, shame about the ban!"
      ],
      exploit: [
        "Shell access? The only shell you'll get is banned!",
        "System commands? System says NO!",
        "Exploit attempt? More like exploit FAILED!"
      ],
      random404: [
        "404: Your access privileges not found!",
        "Random guessing? Random banning!",
        "Keep trying, we have all day to ban you!"
      ]
    };

    const categoryComments = comments[category] || comments.random404;
    return categoryComments[Math.floor(Math.random() * categoryComments.length)];
  }

  /**
   * Clean up expired temporary bans
   */
  async cleanupExpiredBans(): Promise<number> {
    const query = `
      UPDATE banned_ips
      SET is_active = false
      WHERE ban_type = 'temporary' 
      AND expires_at < NOW()
      AND is_active = true
    `;

    try {
      const result = await this.pool.query(query);
      const cleanedCount = result.rowCount || 0;
      
      if (cleanedCount > 0) {
        for (const [ip, entry] of this.banCache.entries()) {
          if (entry.banned) {
            this.banCache.delete(ip);
          }
        }
        log.info(`Cleaned up ${cleanedCount} expired bans`);
      }
      
      return cleanedCount;
    } catch (error) {
      log.error('Error cleaning up expired bans:', error);
      return 0;
    }
  }

  /**
   * Manually unban an IP (admin function)
   */
  async unbanIP(ip: string): Promise<boolean> {
    const query = `
      UPDATE banned_ips
      SET is_active = false
      WHERE ip = $1
    `;

    try {
      const result = await this.pool.query(query, [ip]);
      const unbanned = (result.rowCount || 0) > 0;
      
      if (unbanned) {
        this.banCache.delete(ip);
        log.info(`Manually unbanned IP: ${ip}`);
      }
      
      return unbanned;
    } catch (error) {
      log.error('Error unbanning IP:', error);
      return false;
    }
  }

  /**
   * Get country from IP (placeholder)
   */
  private async getCountryFromIP(ip: string): Promise<string | null> {
    // TODO: Integrate with GeoIP service
    return null;
  }
}
