import { promises as fs } from 'fs';
import { join, dirname, resolve, sep } from 'path';
import { resolveWithinBase } from '../../utils/storagePath';
import { randomUUID } from 'crypto';
import {
  StorageProvider,
  StorageProviderType,
  LocalStorageConfig,
  StorageMetadata,
  StorageStats,
  ProviderHealth
} from '../interfaces';

import { createLogger } from '../../utils/logger';

const log = createLogger('storage/providers/LocalStorageProvider');

export class LocalStorageProvider implements StorageProvider {
  readonly name = 'local';
  readonly type: StorageProviderType = 'local';
  
  private config!: LocalStorageConfig;
  private basePath!: string;

  async initialize(config: LocalStorageConfig): Promise<void> {
    this.config = {
      createSubdirs: true,
      permissions: '0755',
      ...config
    };
    
    this.basePath = this.config.path;
    
    // Ensure base directory exists
    try {
      await fs.access(this.basePath);
    } catch {
      await fs.mkdir(this.basePath, { 
        recursive: true, 
        mode: parseInt(this.config.permissions!, 8) 
      });
    }
  }

  async store(data: Buffer, filename: string, metadata?: StorageMetadata): Promise<string> {
    if (!this.config) {
      throw new Error('Storage provider not initialized');
    }

    // Generate unique path structure
    const fileId = metadata?.fileId || randomUUID();
    const subdir = this.config.createSubdirs ? this.generateSubdirectory(fileId) : '';
    const safeFilename = this.sanitizeFilename(filename);
    const storagePath = join(subdir, `${fileId}-${safeFilename}`);
    const fullPath = join(this.basePath, storagePath);

    // Ensure directory exists
    const dirPath = dirname(fullPath);
    try {
      await fs.access(dirPath);
    } catch {
      await fs.mkdir(dirPath, { 
        recursive: true, 
        mode: parseInt(this.config.permissions!, 8) 
      });
    }

    // Store the file
    await fs.writeFile(fullPath, data);

    // Store metadata as JSON sidecar file if provided
    if (metadata) {
      const metadataPath = `${fullPath}.meta`;
      const metadataContent = JSON.stringify({
        ...metadata,
        storedAt: new Date().toISOString(),
        originalSize: data.length
      }, null, 2);
      
      await fs.writeFile(metadataPath, metadataContent, 'utf8');
    }

    return storagePath;
  }

  async storeFromPath(sourcePath: string, filename: string, metadata?: StorageMetadata): Promise<string> {
    if (!this.config) {
      throw new Error('Storage provider not initialized');
    }

    const fileId = metadata?.fileId || randomUUID();
    const subdir = this.config.createSubdirs ? this.generateSubdirectory(fileId) : '';
    const safeFilename = this.sanitizeFilename(filename);
    const storagePath = join(subdir, `${fileId}-${safeFilename}`);
    const fullPath = join(this.basePath, storagePath);

    const dirPath = dirname(fullPath);
    try {
      await fs.access(dirPath);
    } catch {
      await fs.mkdir(dirPath, {
        recursive: true,
        mode: parseInt(this.config.permissions!, 8),
      });
    }

    // Atomic rename when source and destination are on the same filesystem.
    // Falls back to copy+unlink across filesystems (EXDEV).
    try {
      await fs.rename(sourcePath, fullPath);
    } catch (err: any) {
      if (err?.code === 'EXDEV') {
        await fs.copyFile(sourcePath, fullPath);
        await fs.unlink(sourcePath);
      } else {
        throw err;
      }
    }

    if (metadata) {
      const stats = await fs.stat(fullPath);
      const metadataPath = `${fullPath}.meta`;
      const metadataContent = JSON.stringify(
        {
          ...metadata,
          storedAt: new Date().toISOString(),
          originalSize: stats.size,
        },
        null,
        2,
      );
      await fs.writeFile(metadataPath, metadataContent, 'utf8');
    }

    return storagePath;
  }

  async retrieve(storagePath: string): Promise<Buffer> {
    if (!this.config) {
      throw new Error('Storage provider not initialized');
    }

    const fullPath = resolveWithinBase(this.basePath, storagePath);
    if (!fullPath) {
      throw new Error('Storage path escapes the storage directory');
    }

    try {
      log.info(`Attempting to retrieve file from: ${fullPath}`);
      const data = await fs.readFile(fullPath);
      log.info(`Successfully retrieved file, size: ${data.length} bytes`);
      return data;
    } catch (error: any) {
      log.error(`Error retrieving file from ${fullPath}:`, error);
      if (error.code === 'ENOENT') {
        throw new Error(`File not found: ${storagePath}`);
      }
      throw error;
    }
  }

  async delete(storagePath: string): Promise<void> {
    if (!this.config) {
      throw new Error('Storage provider not initialized');
    }

    const fullPath = resolveWithinBase(this.basePath, storagePath);
    if (!fullPath) {
      throw new Error('Storage path escapes the storage directory');
    }
    const metadataPath = `${fullPath}.meta`;

    try {
      // Delete the main file
      await fs.unlink(fullPath);
    } catch (error: any) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }

    try {
      // Delete metadata file if it exists
      await fs.unlink(metadataPath);
    } catch (error: any) {
      // Ignore if metadata file doesn't exist
      if (error.code !== 'ENOENT') {
        log.warn(`Failed to delete metadata file: ${metadataPath}`, error);
      }
    }

    // Cleanup empty directories
    await this.cleanupEmptyDirectories(dirname(fullPath));
  }

  async exists(storagePath: string): Promise<boolean> {
    if (!this.config) {
      throw new Error('Storage provider not initialized');
    }

    const fullPath = resolveWithinBase(this.basePath, storagePath);
    if (!fullPath) {
      return false;
    }

    try {
      await fs.access(fullPath);
      return true;
    } catch {
      return false;
    }
  }

  async getStats(storagePath: string): Promise<StorageStats> {
    if (!this.config) {
      throw new Error('Storage provider not initialized');
    }

    const fullPath = resolveWithinBase(this.basePath, storagePath);
    if (!fullPath) {
      return { size: 0, lastModified: new Date(0), exists: false };
    }

    try {
      const stats = await fs.stat(fullPath);
      return {
        size: stats.size,
        lastModified: stats.mtime,
        exists: true
      };
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        return {
          size: 0,
          lastModified: new Date(0),
          exists: false
        };
      }
      throw error;
    }
  }

  async healthCheck(): Promise<ProviderHealth> {
    const startTime = Date.now();
    
    try {
      if (!this.config) {
        return {
          status: 'unhealthy',
          message: 'Storage provider not initialized',
          lastCheck: new Date()
        };
      }

      // Test write and read operations using a unique filename per probe so
      // concurrent /api/health and /api/admin/stats calls never race on unlink.
      const testData = Buffer.from('health-check');
      const testPath = join(this.basePath, `.health-check-${randomUUID()}`);

      let readData: Buffer;
      try {
        await fs.writeFile(testPath, testData);
        readData = await fs.readFile(testPath);
      } finally {
        await fs.unlink(testPath).catch(() => {});
      }
      
      if (!testData.equals(readData)) {
        return {
          status: 'unhealthy',
          message: 'Data integrity check failed',
          responseTime: Date.now() - startTime,
          lastCheck: new Date()
        };
      }

      return {
        status: 'healthy',
        responseTime: Date.now() - startTime,
        lastCheck: new Date()
      };
    } catch (error: any) {
      return {
        status: 'unhealthy',
        message: error.message,
        responseTime: Date.now() - startTime,
        lastCheck: new Date()
      };
    }
  }

  async cleanup(): Promise<void> {
    // Nothing specific to cleanup for local storage
    // The provider itself doesn't hold connections
  }

  private generateSubdirectory(fileId: string): string {
    // Create a 2-level directory structure based on file ID
    // e.g., "ab/cd" from fileId starting with "abcd..."
    const id = fileId.replace(/-/g, '');
    return join(id.slice(0, 2), id.slice(2, 4));
  }

  private sanitizeFilename(filename: string): string {
    // Remove or replace characters that could be problematic in filenames
    return filename
      .replace(/[<>:"/\\|?*]/g, '_') // Replace invalid characters
      .replace(/\s+/g, '_') // Replace spaces with underscores
      .slice(0, 100); // Limit filename length
  }

  private async cleanupEmptyDirectories(dirPath: string): Promise<void> {
    const resolvedBase = resolve(this.basePath);
    const resolvedDir = resolve(dirPath);
    if (resolvedDir === resolvedBase || !resolvedDir.startsWith(resolvedBase + sep)) {
      return; // Never delete the base path or anything outside it
    }

    try {
      const entries = await fs.readdir(resolvedDir);
      if (entries.length === 0) {
        await fs.rmdir(resolvedDir);
        // Recursively clean up parent directory
        await this.cleanupEmptyDirectories(dirname(resolvedDir));
      }
    } catch (error) {
      // Ignore errors during cleanup
    }
  }

  // Utility method to get metadata from sidecar file
  async getMetadata(storagePath: string): Promise<StorageMetadata | null> {
    if (!this.config) {
      throw new Error('Storage provider not initialized');
    }

    const fullPath = resolveWithinBase(this.basePath, storagePath);
    if (!fullPath) {
      return null;
    }
    const metadataPath = `${fullPath}.meta`;

    try {
      const metadataContent = await fs.readFile(metadataPath, 'utf8');
      return JSON.parse(metadataContent);
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  // Utility method to list all files (for debugging/admin)
  async listFiles(prefix?: string): Promise<string[]> {
    if (!this.config) {
      throw new Error('Storage provider not initialized');
    }

    const searchPath = prefix ? resolveWithinBase(this.basePath, prefix) : this.basePath;
    if (!searchPath) {
      return [];
    }
    const files: string[] = [];

    const walkDir = async (dir: string, relativePath = ''): Promise<void> => {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        
        for (const entry of entries) {
          const fullPath = join(dir, entry.name);
          const relPath = join(relativePath, entry.name);
          
          if (entry.isDirectory()) {
            await walkDir(fullPath, relPath);
          } else if (entry.isFile() && !entry.name.endsWith('.meta')) {
            files.push(relPath);
          }
        }
      } catch (error) {
        // Ignore directories that can't be read
      }
    };

    await walkDir(searchPath);
    return files;
  }
}