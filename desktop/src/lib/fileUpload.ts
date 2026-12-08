import { WangControlSession } from './connection';
import { bytesToBase64, FileChunkAck, FileResp } from './protocol';

export function supportsBinaryUpload(agentVersion?: string): boolean {
  if (!agentVersion) return false;
  const parts = agentVersion
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const maj = parts[0] || 0;
  const min = parts[1] || 0;
  return maj > 0 || min >= 5;
}

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function sanitizeRemoteFileName(name: string, isWindows: boolean): string {
  const trimmed = name.replace(/[\x00/\\]/g, '_');
  if (!isWindows) {
    if (!trimmed || trimmed === '.' || trimmed === '..') return 'untitled_file';
    return trimmed;
  }
  // Replace Windows-forbidden characters (< > : " / \ | ? *) and strip trailing dots/spaces
  let cleaned = trimmed
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'untitled_file';
  if (WINDOWS_RESERVED_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return cleaned;
}

export function joinRemoteRelativePath(
  baseDir: string,
  relativeParts: string[],
  isWindows: boolean
): string {
  const sep = isWindows ? '\\' : '/';
  const safeParts = relativeParts
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => sanitizeRemoteFileName(seg, isWindows));
  if (safeParts.length === 0) return baseDir;
  const cleanBase =
    baseDir.endsWith(sep) && baseDir.length > (isWindows ? 3 : 1)
      ? baseDir.slice(0, -1)
      : baseDir;
  const prefix = cleanBase.endsWith(sep) ? cleanBase : cleanBase + sep;
  return prefix + safeParts.join(sep);
}

interface DropFsEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: DropFsEntry[]) => void,
      error?: (err: unknown) => void
    ) => void;
  };
}

export interface CapturedDropSource {
  entries: DropFsEntry[];
  fallbackFiles: File[];
  hasDirectory: boolean;
  topLevelNames: string[];
}

export interface UploadFileItem {
  file: File;
  /** Path segments relative to destination directory, e.g. ["Folder", "sub", "a.png"] */
  relativeParts: string[];
  /** Human-readable relative path joined with "/" */
  displayPath: string;
}

export interface ExpandedUploadBatch {
  files: UploadFileItem[];
  /** Relative folder paths to explicitly mkdir (every top-level folder + every empty leaf subfolder) */
  mkdirDirs: string[][];
  topLevelFolders: string[];
  topLevelFiles: string[];
  skippedUnreadable: number;
  totalBytes: number;
}

/**
 * MUST be called synchronously inside the DOM `drop` event handler BEFORE any `await`,
 * because Chromium clears `DataTransferItemList` as soon as the event loop yields.
 */
export function captureDroppedPayload(dt: DataTransfer | null | undefined): CapturedDropSource {
  const entries: DropFsEntry[] = [];
  const fallbackFiles: File[] = [];
  const topLevelNames: string[] = [];
  let hasDirectory = false;

  const items = dt?.items;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind !== 'file') continue;
      const entry = (
        it as DataTransferItem & { webkitGetAsEntry?: () => DropFsEntry | null }
      ).webkitGetAsEntry?.();
      if (entry) {
        entries.push(entry);
        if (entry.isDirectory) hasDirectory = true;
        if (entry.name) topLevelNames.push(entry.name);
      } else {
        const f = it.getAsFile();
        if (f) {
          fallbackFiles.push(f);
          if (f.name) topLevelNames.push(f.name);
        }
      }
    }
  } else if (dt?.files && dt.files.length > 0) {
    for (const f of Array.from(dt.files)) {
      fallbackFiles.push(f);
      if (f.name) topLevelNames.push(f.name);
    }
  }

  return { entries, fallbackFiles, hasDirectory, topLevelNames };
}

function readAllDirEntries(dirEntry: DropFsEntry): Promise<DropFsEntry[]> {
  return new Promise((resolve, reject) => {
    if (!dirEntry.createReader) {
      resolve([]);
      return;
    }
    const reader = dirEntry.createReader();
    const collected: DropFsEntry[] = [];
    // Chromium's readEntries() returns at most 100 entries per call; loop until empty batch!
    const readNext = () => {
      reader.readEntries(
        (batch) => {
          if (!batch || batch.length === 0) {
            resolve(collected);
            return;
          }
          collected.push(...batch);
          readNext();
        },
        (err) => reject(err)
      );
    };
    readNext();
  });
}

function readEntryFile(fileEntry: DropFsEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    if (!fileEntry.file) {
      reject(new Error('无法读取文件条目'));
      return;
    }
    fileEntry.file(resolve, reject);
  });
}

const MAX_FOLDER_DEPTH = 32;

export async function expandDroppedPayload(
  captured: CapturedDropSource,
  opts?: {
    shouldAbort?: () => boolean;
    onProgress?: (foundFiles: number, foundFolders: number) => void;
  }
): Promise<ExpandedUploadBatch> {
  const files: UploadFileItem[] = [];
  const mkdirDirs: string[][] = [];
  const topLevelFolders: string[] = [];
  const topLevelFiles: string[] = [];
  let skippedUnreadable = 0;
  let totalBytes = 0;
  let scannedFolders = 0;
  let lastProgressAt = 0;

  const emitProgress = (force = false) => {
    if (!opts?.onProgress) return;
    const now = performance.now();
    if (!force && now - lastProgressAt < 90) return;
    lastProgressAt = now;
    opts.onProgress(files.length, scannedFolders);
  };

  const walkDirectory = async (
    dirEntry: DropFsEntry,
    dirParts: string[],
    depth: number
  ): Promise<void> => {
    if (opts?.shouldAbort?.()) return;
    if (depth > MAX_FOLDER_DEPTH) {
      skippedUnreadable += 1;
      return;
    }
    scannedFolders += 1;
    // Always create top-level dropped folders explicitly so they appear immediately on the remote side.
    if (dirParts.length === 1) {
      mkdirDirs.push(dirParts);
    }
    emitProgress();

    let children: DropFsEntry[];
    try {
      children = await readAllDirEntries(dirEntry);
    } catch {
      if (dirParts.length > 1) mkdirDirs.push(dirParts);
      skippedUnreadable += 1;
      return;
    }

    children.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    let hasDirectFile = false;
    let hasSubDir = false;

    for (const child of children) {
      if (opts?.shouldAbort?.()) return;
      if (!child.name || child.name === '.' || child.name === '..') continue;
      if (child.isDirectory) {
        hasSubDir = true;
        await walkDirectory(child, [...dirParts, child.name], depth + 1);
      } else if (child.isFile) {
        try {
          const f = await readEntryFile(child);
          hasDirectFile = true;
          const rel = [...dirParts, child.name];
          files.push({ file: f, relativeParts: rel, displayPath: rel.join('/') });
          totalBytes += f.size;
          emitProgress();
        } catch {
          skippedUnreadable += 1;
        }
      }
    }

    // Preserve empty nested subfolders too (os.MkdirAll automatically creates intermediate parents).
    if (!hasDirectFile && !hasSubDir && dirParts.length > 1) {
      mkdirDirs.push(dirParts);
    }
  };

  for (const entry of captured.entries) {
    if (opts?.shouldAbort?.()) break;
    if (entry.isDirectory) {
      const folderName = entry.name || 'folder';
      topLevelFolders.push(folderName);
      await walkDirectory(entry, [folderName], 1);
    } else if (entry.isFile) {
      try {
        const f = await readEntryFile(entry);
        const name = entry.name || f.name || 'file';
        topLevelFiles.push(name);
        files.push({ file: f, relativeParts: [name], displayPath: name });
        totalBytes += f.size;
        emitProgress();
      } catch {
        skippedUnreadable += 1;
      }
    }
  }

  for (const f of captured.fallbackFiles) {
    if (opts?.shouldAbort?.()) break;
    const relRaw = (f as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const relParts = relRaw
      .split('/')
      .filter((s) => s && s !== '.' && s !== '..');
    if (relParts.length > 1) {
      const topDir = relParts[0];
      if (!topLevelFolders.includes(topDir)) {
        topLevelFolders.push(topDir);
        mkdirDirs.push([topDir]);
      }
      files.push({ file: f, relativeParts: relParts, displayPath: relParts.join('/') });
    } else {
      const name = f.name || 'file';
      topLevelFiles.push(name);
      files.push({ file: f, relativeParts: [name], displayPath: name });
    }
    totalBytes += f.size;
  }

  emitProgress(true);
  return {
    files,
    mkdirDirs,
    topLevelFolders,
    topLevelFiles,
    skippedUnreadable,
    totalBytes,
  };
}

export function buildUploadBatchFromFileList(fileList: FileList | File[]): ExpandedUploadBatch {
  const files: UploadFileItem[] = [];
  const mkdirDirs: string[][] = [];
  const topLevelFolders: string[] = [];
  const topLevelFiles: string[] = [];
  let totalBytes = 0;

  for (const f of Array.from(fileList)) {
    const relRaw = (f as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const relParts = relRaw
      .split('/')
      .filter((s) => s && s !== '.' && s !== '..');
    if (relParts.length > 1) {
      const topDir = relParts[0];
      if (!topLevelFolders.includes(topDir)) {
        topLevelFolders.push(topDir);
        mkdirDirs.push([topDir]);
      }
      files.push({ file: f, relativeParts: relParts, displayPath: relParts.join('/') });
    } else {
      const name = f.name || 'file';
      topLevelFiles.push(name);
      files.push({ file: f, relativeParts: [name], displayPath: name });
    }
    totalBytes += f.size;
  }

  return {
    files,
    mkdirDirs,
    topLevelFolders,
    topLevelFiles,
    skippedUnreadable: 0,
    totalBytes,
  };
}

export function buildBatchDoneSummary(
  batch: ExpandedUploadBatch,
  uploadedFiles: number,
  actionTarget: string
): string {
  const dirCount = batch.topLevelFolders.length;
  const looseCount = batch.topLevelFiles.length;
  const skippedSuffix =
    batch.skippedUnreadable > 0 ? `（跳过 ${batch.skippedUnreadable} 项不可读）` : '';

  if (dirCount > 0 && looseCount === 0) {
    if (dirCount === 1) {
      return uploadedFiles === 0
        ? `空文件夹「${batch.topLevelFolders[0]}」已${actionTarget}${skippedSuffix}`
        : `文件夹「${batch.topLevelFolders[0]}」已${actionTarget}${skippedSuffix}`;
    }
    return `全部 ${dirCount} 个文件夹已${actionTarget}${skippedSuffix}`;
  }
  if (dirCount > 0 && looseCount > 0) {
    return `${dirCount} 个文件夹与 ${looseCount} 个文件已${actionTarget}${skippedSuffix}`;
  }
  return uploadedFiles === 1
    ? `已${actionTarget}${skippedSuffix}`
    : `全部 ${uploadedFiles} 个文件已${actionTarget}${skippedSuffix}`;
}

export interface PipelinedUploadOptions {
  session: WangControlSession;
  file: File;
  remotePath: string;
  transferId: string;
  useBinary: boolean;
  shouldAbort: () => boolean;
  sendFileReqTracked: (req: Record<string, unknown>, timeoutMs?: number) => Promise<FileResp>;
  registerChunkAck: (fn: (ack: FileChunkAck) => void) => () => void;
  onBytesConfirmed: (confirmedFileBytes: number) => void;
}

/**
 * Streams a single file over the E2EE session.
 * - On agents >= v0.5.0: uses raw binary MsgFileChunkBin (0x22) with a 12-chunk x 512KB (6MB) sliding window
 *   (zero Base64, zero JSON, zero stop-and-wait RTT stalls -> saturates full Gigabit LAN / Wi-Fi bandwidth!).
 * - On older agents (< v0.5.0): seamlessly falls back to legacy JSON upload_chunk.
 */
export async function streamUploadFile(opts: PipelinedUploadOptions): Promise<void> {
  const {
    session,
    file,
    remotePath,
    transferId,
    useBinary,
    shouldAbort,
    sendFileReqTracked,
    registerChunkAck,
    onBytesConfirmed,
  } = opts;

  const startResp = await sendFileReqTracked(
    { op: 'upload_start', path: remotePath, transfer_id: transferId },
    45000
  );
  if (!startResp.ok) {
    throw new Error(startResp.error || `无法创建远程文件 ${file.name}`);
  }

  if (file.size === 0) {
    const endResp = await sendFileReqTracked({ op: 'upload_end', transfer_id: transferId }, 45000);
    if (!endResp.ok) {
      throw new Error(endResp.error || `完成写入失败: ${file.name}`);
    }
    return;
  }

  if (!useBinary) {
    // Legacy compatibility mode for < v0.5.0 agents
    const chunkSize = 512 * 1024;
    for (let off = 0; off < file.size; off += chunkSize) {
      if (shouldAbort()) break;
      const slice = file.slice(off, Math.min(file.size, off + chunkSize));
      const buf = new Uint8Array(await slice.arrayBuffer());
      const chunkResp = await sendFileReqTracked(
        {
          op: 'upload_chunk',
          transfer_id: transferId,
          offset: off,
          data: bytesToBase64(buf),
        },
        90000
      );
      if (!chunkResp.ok) {
        throw new Error(chunkResp.error || `上传分块失败: ${file.name}`);
      }
      onBytesConfirmed(Math.min(file.size, off + buf.byteLength));
    }
    const endResp = await sendFileReqTracked({ op: 'upload_end', transfer_id: transferId }, 45000);
    if (!shouldAbort() && !endResp.ok) {
      throw new Error(endResp.error || `完成写入失败: ${file.name}`);
    }
    return;
  }

  // High-speed Gigabit Pipelined Raw Binary Mode (12 x 512 KB = 6 MB sliding window)
  const chunkSize = 512 * 1024;
  const maxInFlight = 12;
  const inflight = new Map<number, number>(); // seq -> chunkByteLength
  let confirmedBytes = 0;
  let chunkErr: Error | null = null;
  let wakeWaiter: (() => void) | null = null;
  let lastAckAt = performance.now();

  const notify = () => {
    if (wakeWaiter) {
      const fn = wakeWaiter;
      wakeWaiter = null;
      fn();
    }
  };

  const unsubAck = registerChunkAck((ack) => {
    if (ack.transfer_id !== transferId) return;
    lastAckAt = performance.now();
    const byteLen = inflight.get(ack.seq);
    if (byteLen !== undefined) {
      inflight.delete(ack.seq);
      if (!ack.ok) {
        chunkErr = new Error(ack.error || `远程写入失败: ${file.name}`);
      } else {
        confirmedBytes = Math.min(file.size, confirmedBytes + byteLen);
        onBytesConfirmed(confirmedBytes);
      }
      notify();
    }
  });

  const waitForWindowSlot = (targetMax: number): Promise<void> => {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (chunkErr) {
          reject(chunkErr);
          return true;
        }
        if (inflight.size <= targetMax) {
          resolve();
          return true;
        }
        if (performance.now() - lastAckAt > 90000) {
          reject(new Error(`传输超时（远程超过 90 秒未确认）: ${file.name}`));
          return true;
        }
        return false;
      };
      if (check()) return;
      const timer = window.setInterval(() => {
        if (check()) clearInterval(timer);
      }, 250);
      wakeWaiter = () => {
        if (check()) clearInterval(timer);
      };
    });
  };

  try {
    let seq = 0;
    for (let off = 0; off < file.size; off += chunkSize) {
      if (shouldAbort()) break;
      await waitForWindowSlot(maxInFlight - 1);
      if (chunkErr) throw chunkErr;
      if (shouldAbort()) break;

      const end = Math.min(file.size, off + chunkSize);
      const buf = new Uint8Array(await file.slice(off, end).arrayBuffer());
      seq += 1;
      inflight.set(seq, buf.byteLength);
      session.sendFileChunkBin(seq, transferId, buf);
    }

    // Drain all remaining in-flight ACKs before closing remote file
    if (!shouldAbort()) {
      await waitForWindowSlot(0);
      if (chunkErr) throw chunkErr;
    }
  } finally {
    unsubAck();
  }

  const endResp = await sendFileReqTracked({ op: 'upload_end', transfer_id: transferId }, 60000);
  if (!shouldAbort() && !endResp.ok) {
    throw new Error(endResp.error || `完成写入失败: ${file.name}`);
  }
}
