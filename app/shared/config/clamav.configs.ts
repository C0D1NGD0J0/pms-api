import Logger from 'bunyan';
import NodeClam from 'clamscan';
import { Readable } from 'stream';
import { createLogger } from '@utils/index';
import { envVariables } from '@shared/config';

interface ScanResult {
  /** Indicates if the scanned item contains viruses */
  isInfected: boolean;
  /** List of detected viruses */
  viruses: string[];
}

export class ClamScannerService {
  private clamscan: NodeClam | null = null;
  private initPromise: Promise<void> | null = null;
  private readonly options: Record<string, any> = {};
  private readonly log: Logger;
  private readonly isDisabled: boolean;

  constructor() {
    this.log = createLogger('ClamAVScannerService');
    this.isDisabled = !envVariables.CLAMAV.ENABLED;

    if (this.isDisabled) {
      this.log.info('ClamAV is disabled via ENABLE_CLAMAV environment variable');
      return;
    }

    const devConfig = {
      clamdscan: {
        socket: envVariables.CLAMAV.SOCKET,
        timeout: 120000,
        path: '/usr/local/bin/clamdscan',
      },
      preference: 'clamdscan',
    };

    const prodConfig = {
      clamdscan: {
        host: envVariables.CLAMAV.HOST,
        port: envVariables.CLAMAV.PORT,
        timeout: 120000,
      },
      preference: 'clamdscan',
    };

    const envConfig = envVariables.SERVER.ENV === 'production' ? prodConfig : devConfig;

    this.options = {
      removeInfected: false,
      quarantineInfected: false,
      scanLog: null, // Disable scan logging to reduce I/O
      scanRecursively: false, // Don't scan recursively for better performance
      maxFileSize: 26214400, // 25MB
      clamscan: {
        active: false, // Disable fallback to clamscan binary
      },
      ...envConfig,
    };

    // Start connecting now; a failure is logged and retried on the next scan
    void this.ensureReady();
  }

  /** Disabled, or connected to clamd. */
  isReady(): boolean {
    return this.isDisabled || this.clamscan !== null;
  }

  /**
   * Connects to clamd if not connected yet. Never throws: on failure it logs and leaves the
   * scanner unavailable, and the next call tries again (so a restarted clamd is picked up).
   */
  async ensureReady(): Promise<boolean> {
    if (this.isReady()) return true;

    if (!this.initPromise) {
      this.initPromise = new NodeClam()
        .init(this.options)
        .then((clam) => {
          this.clamscan = clam;
          this.log.info('ClamAV scanner initialized successfully');
        })
        .catch((err: any) => {
          const connectionInfo =
            envVariables.SERVER.ENV === 'production'
              ? `${envVariables.CLAMAV.HOST}:${envVariables.CLAMAV.PORT}`
              : `socket ${envVariables.CLAMAV.SOCKET}`;
          this.log.error(
            { err: err?.message },
            err?.message?.includes('virus database') || err?.message?.includes('freshclam')
              ? 'ClamAV database is outdated or missing. Run "freshclam" on the server.'
              : `ClamAV could not connect to clamd at ${connectionInfo}`
          );
        })
        .finally(() => {
          this.initPromise = null;
        });
    }

    await this.initPromise;
    return this.isReady();
  }

  /** Scans a file on disk. Throws if scanning is on but clamd can't be reached. */
  async scanFile(filePath: string): Promise<ScanResult> {
    if (!filePath) throw new Error('No file path provided');
    if (this.isDisabled) return { isInfected: false, viruses: [] };

    const clamscan = await this.getScanner();
    try {
      const result = await clamscan.scanFile(filePath);
      if (result.isInfected) {
        this.log.warn(`Virus detected in ${filePath}: ${result.viruses.join(', ')}`);
      }
      return result;
    } catch (error: any) {
      this.log.error(`Error scanning file ${filePath}:`, error);
      if (error.code === 'ENOENT') {
        throw new Error(`File not found at path: ${filePath}`);
      }
      throw new Error(`Failed to scan file: ${error.message}`);
    }
  }

  /** Scans a stream, e.g. a file read straight from S3. Throws if clamd can't be reached. */
  async scanStream(stream: Readable): Promise<ScanResult> {
    if (this.isDisabled) return { isInfected: false, viruses: [] };

    const clamscan = await this.getScanner();
    const result = await clamscan.scanStream(stream);
    return { isInfected: !!result.isInfected, viruses: result.viruses ?? [] };
  }

  private async getScanner(): Promise<NodeClam> {
    await this.ensureReady();
    if (!this.clamscan) throw new Error('ClamAV scanner is not available');
    return this.clamscan;
  }
}
