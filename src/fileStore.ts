/** @format */

import fs from 'fs';
import path from 'path';
import { FailedRequest, FileStoreConfig, FailureStore } from './types';

const writeQueues = new Map<string, Promise<void>>();
const noop = () => {};

export class FileStore implements FailureStore {
  private filePath: string;
  private maxFileSizeBytes?: number;
  private maxFiles: number;

  constructor(filePath?: string, storeConfig?: FileStoreConfig) {
    this.filePath = filePath || path.join(process.cwd(), 'smart-retry-log.json');
    this.maxFileSizeBytes = storeConfig?.maxFileSizeBytes;
    this.maxFiles = storeConfig?.maxFiles ?? 5;
    this.ensureFileExists();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const key = path.resolve(this.filePath);
    const tail = writeQueues.get(key) ?? Promise.resolve();
    const run = tail.then(
      () => operation(),
      () => operation()
    );
    writeQueues.set(key, run.then(noop, noop));
    return run;
  }

  private ensureFileExists(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        fs.writeFileSync(this.filePath, JSON.stringify([], null, 2), 'utf-8');
      }
    } catch {
      // fs unavailable or read-only (browser, edge runtime, serverless FS); degrade to no-op.
    }
  }

  async save(request: FailedRequest): Promise<void> {
    return this.enqueue(async () => {
      try {
        this.rotateIfNeeded();

        const logs = this.readForWrite();
        // The body would be written as junk such as `{}`, or fail the whole write.
        logs.push(request.bodyNotSerializable ? { ...request, body: undefined } : request);
        this.writeLogs(logs);
      } catch {
        // best-effort logging; ignore write failures
      }
    });
  }

  /**
   * Reads the current entries before a write. A missing file means an empty
   * log, but a file that exists and can't be parsed as an array (e.g. a write
   * cut short by a crash) is moved aside to `<name>.corrupt-<timestamp>.json`
   * rather than silently overwritten, so its entries can still be recovered.
   */
  private readForWrite(): FailedRequest[] {
    let content: string;
    try {
      content = fs.readFileSync(this.filePath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return [];
      }
      throw error;
    }

    try {
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // fall through to back up the unreadable file
    }

    const dir = path.dirname(this.filePath);
    const baseName = path.basename(this.filePath, '.json');
    fs.renameSync(this.filePath, path.join(dir, `${baseName}.corrupt-${Date.now()}.json`));
    return [];
  }

  /**
   * Writes to a temporary file and renames it into place, so a crash mid-write
   * can't leave a truncated log behind. Falls back to a direct write if the
   * rename is refused (e.g. the file is held open by another process on Windows).
   */
  private writeLogs(logs: FailedRequest[]): void {
    const content = JSON.stringify(logs, null, 2);
    const tempPath = `${this.filePath}.${process.pid}.tmp`;

    try {
      fs.writeFileSync(tempPath, content, 'utf-8');
      fs.renameSync(tempPath, this.filePath);
    } catch {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // temp file may not exist
      }
      fs.writeFileSync(this.filePath, content, 'utf-8');
    }
  }

  private rotateIfNeeded(): void {
    if (!this.maxFileSizeBytes) return;

    try {
      const stats = fs.statSync(this.filePath);
      if (stats.size >= this.maxFileSizeBytes) {
        this.rotateFiles();
      }
    } catch {
      // File might not exist yet, ignore stat errors
    }
  }

  // Reads are intentionally unqueued: callers that await a write promise
  // observe a consistent state, and fs.readFileSync is synchronous.
  async loadAll(): Promise<FailedRequest[]> {
    try {
      const content = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(content);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async findById(id: string): Promise<FailedRequest | undefined> {
    const logs = await this.loadAll();
    return logs.find((log) => log.id === id);
  }

  async remove(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      try {
        const logs = await this.loadAll();
        const filtered = logs.filter((log) => log.id !== id);

        if (filtered.length === logs.length) {
          return false;
        }

        this.writeLogs(filtered);
        return true;
      } catch {
        return false;
      }
    });
  }

  async clear(): Promise<void> {
    return this.enqueue(async () => {
      try {
        this.writeLogs([]);
      } catch {
        // best-effort logging; ignore write failures
      }
    });
  }

  async count(): Promise<number> {
    const logs = await this.loadAll();
    return logs.length;
  }

  getFilePath(): string {
    return this.filePath;
  }

  private rotateFiles(): void {
    const dir = path.dirname(this.filePath);
    const baseName = path.basename(this.filePath, '.json');

    const oldestFile = path.join(dir, `${baseName}.${this.maxFiles}.json`);
    if (fs.existsSync(oldestFile)) {
      fs.unlinkSync(oldestFile);
    }

    for (let i = this.maxFiles - 1; i >= 1; i--) {
      const current = path.join(dir, `${baseName}.${i}.json`);
      const next = path.join(dir, `${baseName}.${i + 1}.json`);
      if (fs.existsSync(current)) {
        fs.renameSync(current, next);
      }
    }

    const rotatedName = path.join(dir, `${baseName}.1.json`);
    fs.renameSync(this.filePath, rotatedName);

    this.ensureFileExists();
  }
}
