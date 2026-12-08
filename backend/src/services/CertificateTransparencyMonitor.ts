import axios from 'axios';
import { createHash } from 'crypto';

import { createLogger } from '../utils/logger';

const log = createLogger('services/CertificateTransparencyMonitor');

/**
 * Certificate Transparency Monitor - Wormhole-inspired security monitoring
 * Monitors CT logs for certificate misissuance and potential attacks
 */

export interface CTLogEntry {
  logId: string;
  timestamp: Date;
  leafInput: string;
  extraData: string;
  certificate?: ParsedCertificate;
}

export interface ParsedCertificate {
  subject: string;
  issuer: string;
  serialNumber: string;
  notBefore: Date;
  notAfter: Date;
  subjectAltNames: string[];
  fingerprint: string;
}

export interface CTMonitoringResult {
  domain: string;
  certificates: CTLogEntry[];
  suspiciousCertificates: CTLogEntry[];
  lastChecked: Date;
  totalFound: number;
  newCertificates: number;
}

/** Strict RFC 1123 hostname validation (rejects URLs, paths, spaces, IPs, etc.). */
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function isValidDomain(domain: unknown): domain is string {
  return typeof domain === 'string' && DOMAIN_RE.test(domain.trim());
}

export class CertificateTransparencyMonitor {
  private static readonly SUSPICIOUS_PATTERNS = [
    /phishing/i,
    /malware/i,
    /fake/i,
    /scam/i,
    /fraud/i,
    /suspicious/i,
    /test/i,
    /dev/i,
    /staging/i
  ];

  private knownCertificates: Set<string> = new Set();
  private monitoredDomains: string[] = [];
  private lastMonitoring?: Date;

  constructor(domains: string[] = []) {
    this.monitoredDomains = domains
      .map(d => d.trim().toLowerCase())
      .filter(d => isValidDomain(d));
  }

  /**
   * Add domain to monitoring list
   */
  addDomain(domain: string): void {
    const normalized = domain.trim().toLowerCase();
    if (!isValidDomain(normalized)) {
      throw new Error(`Invalid domain name: ${domain}`);
    }
    if (!this.monitoredDomains.includes(normalized)) {
      this.monitoredDomains.push(normalized);
      log.info(`Added domain to CT monitoring: ${normalized}`);
    }
  }

  /**
   * Remove domain from monitoring
   */
  removeDomain(domain: string): void {
    const normalized = domain.trim().toLowerCase();
    const index = this.monitoredDomains.indexOf(normalized);
    if (index > -1) {
      this.monitoredDomains.splice(index, 1);
      log.info(`Removed domain from CT monitoring: ${normalized}`);
    }
  }

  /**
   * Return a copy of the currently monitored domains list
   */
  getMonitoredDomains(): string[] {
    return [...this.monitoredDomains];
  }

  /**
   * Monitor all configured domains for new certificates
   */
  async monitorAllDomains(): Promise<CTMonitoringResult[]> {
    const results: CTMonitoringResult[] = [];
    
    for (const domain of this.monitoredDomains) {
      try {
        const result = await this.monitorDomain(domain);
        results.push(result);
        
        // Alert on suspicious certificates
        if (result.suspiciousCertificates.length > 0) {
          await this.alertSuspiciousCertificates(domain, result.suspiciousCertificates);
        }
        
        // Alert on new certificates
        if (result.newCertificates > 0) {
          log.info(`Found ${result.newCertificates} new certificates for ${domain}`);
        }
        
      } catch (error) {
        log.error(`CT monitoring failed for ${domain}:`, error);
      }
    }
    
    return results;
  }

  /**
   * Monitor a specific domain for certificates via crt.sh (which already
   * aggregates across public CT logs — querying once per domain avoids
   * duplicate entries and rate-limit storms).
   */
  async monitorDomain(domain: string): Promise<CTMonitoringResult> {
    log.info(`Monitoring CT logs for domain: ${domain}`);
    
    const allCertificates: CTLogEntry[] = [];
    const suspiciousCertificates: CTLogEntry[] = [];
    let newCertificates = 0;

    try {
      const certificates = await this.queryCrtSh(domain);

      for (const cert of certificates) {
        const certHash = this.getCertificateHash(cert);

        // Check if this is a new certificate
        if (!this.knownCertificates.has(certHash)) {
          this.knownCertificates.add(certHash);
          newCertificates++;
        }

        allCertificates.push(cert);

        // Check for suspicious patterns
        if (this.isSuspiciousCertificate(cert, domain)) {
          suspiciousCertificates.push(cert);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      log.warn(`Failed to query crt.sh for ${domain}:`, message);
    }

    const checkedAt = new Date();
    this.lastMonitoring = checkedAt;

    return {
      domain,
      certificates: allCertificates,
      suspiciousCertificates,
      lastChecked: checkedAt,
      totalFound: allCertificates.length,
      newCertificates
    };
  }

  /**
   * Query crt.sh for domain certificates
   */
  private async queryCrtSh(domain: string): Promise<CTLogEntry[]> {
    try {
      const crtShUrl = `https://crt.sh/?q=${encodeURIComponent(domain)}&output=json`;
      
      const response = await axios.get(crtShUrl, {
        timeout: 10000,
        headers: {
          'User-Agent': 'Whirlcrypt-CT-Monitor/1.0'
        }
      });

      if (!Array.isArray(response.data)) {
        return [];
      }

      return response.data.map((entry: any) => ({
        logId: 'crt.sh',
        timestamp: new Date(entry.not_before || entry.entry_timestamp),
        leafInput: entry.id?.toString() || '',
        extraData: '',
        certificate: {
          subject: entry.name_value || entry.common_name || '',
          issuer: entry.issuer_name || '',
          serialNumber: entry.serial_number || '',
          notBefore: new Date(entry.not_before),
          notAfter: new Date(entry.not_after),
          subjectAltNames: entry.name_value ? entry.name_value.split('\n') : [],
          fingerprint: this.generateFingerprint(entry)
        }
      }));

    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      log.warn(`Failed to query crt.sh for ${domain}:`, message);
      return [];
    }
  }

  /**
   * Check if a certificate is suspicious
   */
  private isSuspiciousCertificate(cert: CTLogEntry, expectedDomain: string): boolean {
    if (!cert.certificate) return false;

    const { subject, subjectAltNames } = cert.certificate;
    const allNames = [subject, ...subjectAltNames].join(' ').toLowerCase();
    const expectedLower = expectedDomain.toLowerCase();

    // Check for suspicious patterns
    for (const pattern of CertificateTransparencyMonitor.SUSPICIOUS_PATTERNS) {
      if (pattern.test(allNames)) {
        return true;
      }
    }

    // Check for typosquatting (similar but not exact domain)
    if (allNames.includes(expectedLower.replace(/\./g, '')) && !allNames.includes(expectedLower)) {
      return true;
    }

    // Check for suspicious TLDs with similar domain names
    const suspiciousTlds = ['.tk', '.ml', '.ga', '.cf', '.gq'];
    for (const tld of suspiciousTlds) {
      if (allNames.includes(expectedLower.replace(/\.[^.]+$/, tld))) {
        return true;
      }
    }

    return false;
  }

  /**
   * Generate certificate hash for deduplication
   */
  private getCertificateHash(cert: CTLogEntry): string {
    const data = `${cert.logId}-${cert.timestamp.getTime()}-${cert.leafInput}`;
    return createHash('sha256').update(data).digest('hex');
  }

  /**
   * Generate certificate fingerprint
   */
  private generateFingerprint(certData: any): string {
    const data = JSON.stringify(certData);
    return createHash('sha256').update(data).digest('hex').substring(0, 16);
  }

  /**
   * Alert on suspicious certificates
   */
  private async alertSuspiciousCertificates(domain: string, certificates: CTLogEntry[]): Promise<void> {
    log.warn(`SUSPICIOUS CERTIFICATES DETECTED for ${domain}:`);
    
    for (const cert of certificates) {
      if (cert.certificate) {
        log.warn(`  - Subject: ${cert.certificate.subject}`);
        log.warn(`  - Issuer: ${cert.certificate.issuer}`);
        log.warn(`  - SANs: ${cert.certificate.subjectAltNames.join(', ')}`);
        log.warn(`  - Fingerprint: ${cert.certificate.fingerprint}`);
        log.warn(`  - Issued: ${cert.certificate.notBefore.toISOString()}`);
        log.warn('  ---');
      }
    }

    // In production, you might want to:
    // - Send alerts to security team
    // - Log to security monitoring system
    // - Trigger automated response
    // - Update threat intelligence feeds
  }

  /**
   * Get monitoring statistics
   */
  getStatistics(): {
    monitoredDomains: number;
    monitoredDomainList: string[];
    knownCertificates: number;
    lastMonitoring?: Date;
  } {
    return {
      monitoredDomains: this.monitoredDomains.length,
      monitoredDomainList: this.getMonitoredDomains(),
      knownCertificates: this.knownCertificates.size,
      lastMonitoring: this.lastMonitoring
    };
  }

  /**
   * Clear known certificates cache
   */
  clearCache(): void {
    this.knownCertificates.clear();
    log.info('Cleared CT monitoring certificate cache');
  }
}
