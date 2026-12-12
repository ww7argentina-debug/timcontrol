import { WangControlSession } from './connection';
import { bytesToBase64, FileChunkAck, FileEntry, FileResp } from './protocol';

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

export interface UploadableFile {
  name: string;
  size: number;
  lastModified: number;
  slice?: (start?: number, end?: number) => Blob;
  readSlice?: (start: number, end: number) => Promise<Uint8Array>;
}

export interface UploadFileItem {
  file: UploadableFile;
  /** Path segments relative to destination directory, e.g. ["Folder", "sub", "a.png"] */
  relativeParts: string[];
  /** Human-readable relative path joined with "/" */
  displayPath: string;
}

async function readUploadableSlice(file: UploadableFile, start: number, end: number): Promise<Uint8Array> {
  if (file.readSlice) {
    return file.readSlice(start, end);
  }
  if (file.slice) {
    return new Uint8Array(await file.slice(start, end).arrayBuffer());
  }
  throw new Error(`无法读取文件内容: ${file.name}`);
}

export function buildUploadBatchFromLocalPaths(expanded: {
  files: Array<{
    localPath: string;
    name: string;
    size: number;
    lastModified: number;
    relativeParts: string[];
    displayPath: string;
  }>;
  mkdirDirs: string[][];
  topLevelFolders: string[];
  topLevelFiles: string[];
  skippedUnreadable: number;
  totalBytes: number;
}): ExpandedUploadBatch {
  const readChunk = window.wangcontrol?.localReadChunk;
  const files: UploadFileItem[] = expanded.files.map((item) => ({
    file: {
      name: item.name,
      size: item.size,
      lastModified: item.lastModified,
      readSlice: async (start: number, end: number) => {
        if (!readChunk) throw new Error('本地文件分块读取接口不可用');
        const data = await readChunk(item.localPath, start, end - start);
        return data instanceof Uint8Array ? data : new Uint8Array(data);
      },
    },
    relativeParts: item.relativeParts,
    displayPath: item.displayPath,
  }));
  return {
    files,
    mkdirDirs: expanded.mkdirDirs,
    topLevelFolders: expanded.topLevelFolders,
    topLevelFiles: expanded.topLevelFiles,
    skippedUnreadable: expanded.skippedUnreadable,
    totalBytes: expanded.totalBytes,
  };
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
  file: UploadableFile;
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
      const buf = await readUploadableSlice(file, off, Math.min(file.size, off + chunkSize));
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
      const buf = await readUploadableSlice(file, off, end);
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

export type FileConflictAction = 'overwrite' | 'rename' | 'skip' | 'cancel';

export interface FileConflictDecision {
  action: FileConflictAction;
  applyToAll: boolean;
}

export interface FileConflictPromptData {
  fileName: string;
  displayPath: string;
  remotePath: string;
  hostLabel: string;
  sourceSize: number;
  sourceModTimeMs: number;
  existingEntry: FileEntry;
  suggestedRenameName: string;
  conflictIndex: number;
  conflictTotal: number;
}

export interface ResolvedUploadFile {
  item: UploadFileItem;
  remotePath: string;
  finalFileName: string;
  finalDisplayPath: string;
  resolution: 'new' | 'overwrite' | 'rename';
}

export interface ResolvedUploadPlan {
  cancelled: boolean;
  files: ResolvedUploadFile[];
  mkdirDirs: string[][];
  totalBytes: number;
  overwrittenCount: number;
  renamedCount: number;
  skippedCount: number;
}

const COMPOUND_EXT_RE = /\.(tar\.(gz|bz2|xz|zst))$/i;

function splitFileNameStemExt(name: string): { stem: string; ext: string } {
  const compound = name.match(COMPOUND_EXT_RE);
  if (compound && compound.index && compound.index > 0) {
    return {
      stem: name.slice(0, compound.index),
      ext: name.slice(compound.index),
    };
  }
  const dot = name.lastIndexOf('.');
  if (dot <= 0) {
    return { stem: name, ext: '' };
  }
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

function normKey(name: string, caseInsensitive: boolean): string {
  return caseInsensitive ? name.toLowerCase() : name;
}

function pickUniqueRemoteFileName(
  originalName: string,
  occupiedKeys: Set<string>,
  isWindows: boolean,
  caseInsensitive: boolean
): string {
  const { stem, ext } = splitFileNameStemExt(originalName);
  for (let n = 2; n < 10000; n++) {
    const candidate = sanitizeRemoteFileName(`${stem} (${n})${ext}`, isWindows);
    const key = normKey(candidate, caseInsensitive);
    if (!occupiedKeys.has(key)) {
      return candidate;
    }
  }
  const fallback = sanitizeRemoteFileName(`${stem} (${Date.now().toString(36)})${ext}`, isWindows);
  return fallback;
}

export interface ResolveUploadConflictsOptions {
  batch: ExpandedUploadBatch;
  targetDir: string;
  hostLabel: string;
  isWindows: boolean;
  caseInsensitive: boolean;
  sendFileReqTracked: (req: Record<string, unknown>, timeoutMs?: number) => Promise<FileResp>;
  shouldAbort?: () => boolean;
  promptConflict: (data: FileConflictPromptData) => Promise<FileConflictDecision>;
}

/**
 * Pre-scans remote parent directories (cached per unique directory with parent-existence pruning)
 * to detect any same-name file collisions before uploading a single byte, and prompts the user
 * to overwrite, keep both (auto-rename), skip, or cancel.
 */
export async function resolveUploadConflicts(
  opts: ResolveUploadConflictsOptions
): Promise<ResolvedUploadPlan> {
  const {
    batch,
    targetDir,
    hostLabel,
    isWindows,
    caseInsensitive,
    sendFileReqTracked,
    shouldAbort,
    promptConflict,
  } = opts;

  if (batch.files.length === 0) {
    return {
      cancelled: false,
      files: [],
      mkdirDirs: batch.mkdirDirs,
      totalBytes: 0,
      overwrittenCount: 0,
      renamedCount: 0,
      skippedCount: 0,
    };
  }

  // Cache of remote directory listings keyed by normalized dir path.
  // Value is a Map<normalizedEntryName, FileEntry> if dir exists remotely, or null if non-existent.
  const dirEntriesCache = new Map<string, Map<string, FileEntry> | null>();
  // Track occupied names (existing + newly planned) per parent dir so auto-renames never collide.
  const occupiedByDir = new Map<string, Set<string>>();

  const getOccupiedSet = (dirKey: string, existingMap: Map<string, FileEntry> | null): Set<string> => {
    let set = occupiedByDir.get(dirKey);
    if (!set) {
      set = new Set<string>();
      if (existingMap) {
        for (const k of existingMap.keys()) set.add(k);
      }
      occupiedByDir.set(dirKey, set);
    }
    return set;
  };

  const listDirCached = async (
    dirPath: string
  ): Promise<Map<string, FileEntry> | null> => {
    const dKey = normKey(dirPath, caseInsensitive);
    if (dirEntriesCache.has(dKey)) {
      return dirEntriesCache.get(dKey) ?? null;
    }
    if (shouldAbort?.()) return null;
    try {
      const resp = await sendFileReqTracked({ op: 'list', path: dirPath }, 20000);
      if (!resp.ok) {
        dirEntriesCache.set(dKey, null);
        return null;
      }
      const map = new Map<string, FileEntry>();
      for (const entry of resp.entries || []) {
        if (!entry?.name) continue;
        map.set(normKey(entry.name, caseInsensitive), entry);
      }
      dirEntriesCache.set(dKey, map);
      return map;
    } catch {
      // On transient list error, treat as unknown (empty) rather than blocking upload completely
      dirEntriesCache.set(dKey, null);
      return null;
    }
  };

  // Pruned parent-chain check: if targetDir doesn't contain top-level folder "A",
  // skip listing "A", "A/B", "A/B/C" with zero extra RPCs!
  const getExistingEntriesForRelativeParent = async (
    parentParts: string[]
  ): Promise<Map<string, FileEntry> | null> => {
    let curMap = await listDirCached(targetDir);
    if (!curMap || parentParts.length === 0) return curMap;

    const walked: string[] = [];
    for (const seg of parentParts) {
      if (shouldAbort?.()) return null;
      const safeSeg = sanitizeRemoteFileName(seg, isWindows);
      const match = curMap.get(normKey(safeSeg, caseInsensitive));
      if (!match || !match.is_dir) {
        return null;
      }
      walked.push(seg);
      const nextDirPath = joinRemoteRelativePath(targetDir, walked, isWindows);
      curMap = await listDirCached(nextDirPath);
      if (!curMap) return null;
    }
    return curMap;
  };

  interface PendingConflict {
    fileIdx: number;
    item: UploadFileItem;
    parentParts: string[];
    parentDir: string;
    parentDirKey: string;
    safeFileName: string;
    remotePath: string;
    existing: FileEntry;
    existingMap: Map<string, FileEntry>;
  }

  const conflicts: PendingConflict[] = [];
  const conflictMap = new Map<number, PendingConflict>();

  // Step A: Pre-scan all target files to find every conflict upfront
  for (let i = 0; i < batch.files.length; i++) {
    if (shouldAbort?.()) {
      return {
        cancelled: true,
        files: [],
        mkdirDirs: [],
        totalBytes: 0,
        overwrittenCount: 0,
        renamedCount: 0,
        skippedCount: 0,
      };
    }
    const item = batch.files[i];
    const parentParts = item.relativeParts.slice(0, -1);
    const rawFileName = item.relativeParts[item.relativeParts.length - 1] || item.file.name;
    const safeFileName = sanitizeRemoteFileName(rawFileName, isWindows);
    const parentDir =
      parentParts.length > 0 ? joinRemoteRelativePath(targetDir, parentParts, isWindows) : targetDir;
    const parentDirKey = normKey(parentDir, caseInsensitive);

    const existingMap = await getExistingEntriesForRelativeParent(parentParts);
    const occupied = getOccupiedSet(parentDirKey, existingMap);

    if (existingMap) {
      const hit = existingMap.get(normKey(safeFileName, caseInsensitive));
      if (hit) {
        const c: PendingConflict = {
          fileIdx: i,
          item,
          parentParts,
          parentDir,
          parentDirKey,
          safeFileName,
          remotePath: joinRemoteRelativePath(targetDir, item.relativeParts, isWindows),
          existing: hit,
          existingMap,
        };
        conflicts.push(c);
        conflictMap.set(i, c);
        continue;
      }
    }
    // Reserve name of non-conflicting incoming file so subsequent renames won't collide with it
    occupied.add(normKey(safeFileName, caseInsensitive));
  }

  // Fast path: zero conflicts!
  if (conflicts.length === 0) {
    const resolvedFiles: ResolvedUploadFile[] = batch.files.map((item) => {
      const rawName = item.relativeParts[item.relativeParts.length - 1] || item.file.name;
      return {
        item,
        remotePath: joinRemoteRelativePath(targetDir, item.relativeParts, isWindows),
        finalFileName: sanitizeRemoteFileName(rawName, isWindows),
        finalDisplayPath: item.displayPath,
        resolution: 'new',
      };
    });
    return {
      cancelled: false,
      files: resolvedFiles,
      mkdirDirs: batch.mkdirDirs,
      totalBytes: batch.totalBytes,
      overwrittenCount: 0,
      renamedCount: 0,
      skippedCount: 0,
    };
  }

  // Step B: Resolve each conflict interactively (or via Apply-to-All)
  const decisionByFileIdx = new Map<number, { action: 'overwrite' | 'rename' | 'skip'; renameTo?: string }>();
  let applyAllAction: 'overwrite' | 'rename' | 'skip' | null = null;

  for (let ci = 0; ci < conflicts.length; ci++) {
    if (shouldAbort?.()) {
      return {
        cancelled: true,
        files: [],
        mkdirDirs: [],
        totalBytes: 0,
        overwrittenCount: 0,
        renamedCount: 0,
        skippedCount: 0,
      };
    }
    const c = conflicts[ci];
    const occupied = getOccupiedSet(c.parentDirKey, c.existingMap);
    const suggestedRename = pickUniqueRemoteFileName(c.safeFileName, occupied, isWindows, caseInsensitive);

    let chosen: FileConflictAction;
    if (applyAllAction) {
      // Cannot overwrite a directory with a file even if applyAllAction was 'overwrite'
      if (applyAllAction === 'overwrite' && c.existing.is_dir) {
        const res = await promptConflict({
          fileName: c.safeFileName,
          displayPath: c.item.displayPath,
          remotePath: c.remotePath,
          hostLabel,
          sourceSize: c.item.file.size,
          sourceModTimeMs: c.item.file.lastModified || 0,
          existingEntry: c.existing,
          suggestedRenameName: suggestedRename,
          conflictIndex: ci,
          conflictTotal: conflicts.length,
        });
        chosen = res.action;
      } else {
        chosen = applyAllAction;
      }
    } else {
      const res = await promptConflict({
        fileName: c.safeFileName,
        displayPath: c.item.displayPath,
        remotePath: c.remotePath,
        hostLabel,
        sourceSize: c.item.file.size,
        sourceModTimeMs: c.item.file.lastModified || 0,
        existingEntry: c.existing,
        suggestedRenameName: suggestedRename,
        conflictIndex: ci,
        conflictTotal: conflicts.length,
      });
      chosen = res.action;
      if (res.applyToAll && chosen !== 'cancel') {
        applyAllAction = chosen;
      }
    }

    if (chosen === 'cancel') {
      return {
        cancelled: true,
        files: [],
        mkdirDirs: [],
        totalBytes: 0,
        overwrittenCount: 0,
        renamedCount: 0,
        skippedCount: 0,
      };
    }

    if (chosen === 'rename') {
      occupied.add(normKey(suggestedRename, caseInsensitive));
      decisionByFileIdx.set(c.fileIdx, { action: 'rename', renameTo: suggestedRename });
    } else {
      decisionByFileIdx.set(c.fileIdx, { action: chosen });
    }
  }

  // Step C: Assemble final resolved upload plan
  const resolvedFiles: ResolvedUploadFile[] = [];
  let totalBytes = 0;
  let overwrittenCount = 0;
  let renamedCount = 0;
  let skippedCount = 0;

  for (let i = 0; i < batch.files.length; i++) {
    const item = batch.files[i];
    const conflict = conflictMap.get(i);
    if (!conflict) {
      const rawName = item.relativeParts[item.relativeParts.length - 1] || item.file.name;
      resolvedFiles.push({
        item,
        remotePath: joinRemoteRelativePath(targetDir, item.relativeParts, isWindows),
        finalFileName: sanitizeRemoteFileName(rawName, isWindows),
        finalDisplayPath: item.displayPath,
        resolution: 'new',
      });
      totalBytes += item.file.size;
      continue;
    }

    const dec = decisionByFileIdx.get(i);
    if (!dec || dec.action === 'skip') {
      skippedCount += 1;
      continue;
    }

    if (dec.action === 'rename' && dec.renameTo) {
      const renamedParts = [...conflict.parentParts, dec.renameTo];
      const renamedDisplay =
        conflict.parentParts.length > 0 ? `${conflict.parentParts.join('/')}/${dec.renameTo}` : dec.renameTo;
      resolvedFiles.push({
        item,
        remotePath: joinRemoteRelativePath(targetDir, renamedParts, isWindows),
        finalFileName: dec.renameTo,
        finalDisplayPath: renamedDisplay,
        resolution: 'rename',
      });
      totalBytes += item.file.size;
      renamedCount += 1;
    } else {
      resolvedFiles.push({
        item,
        remotePath: conflict.remotePath,
        finalFileName: conflict.safeFileName,
        finalDisplayPath: item.displayPath,
        resolution: 'overwrite',
      });
      totalBytes += item.file.size;
      overwrittenCount += 1;
    }
  }

  // Only keep mkdirDirs that do not already exist remotely (avoids no-op mkdir when all files were skipped)
  const pendingMkdirDirs = batch.mkdirDirs.filter((parts) => {
    const dPath = joinRemoteRelativePath(targetDir, parts, isWindows);
    const cached = dirEntriesCache.get(normKey(dPath, caseInsensitive));
    if (cached) return false;
    if (parts.length > 0) {
      const parentParts = parts.slice(0, -1);
      const pPath = parentParts.length > 0 ? joinRemoteRelativePath(targetDir, parentParts, isWindows) : targetDir;
      const pMap = dirEntriesCache.get(normKey(pPath, caseInsensitive));
      const leafSafe = sanitizeRemoteFileName(parts[parts.length - 1], isWindows);
      if (pMap?.get(normKey(leafSafe, caseInsensitive))?.is_dir) {
        return false;
      }
    }
    return true;
  });

  return {
    cancelled: false,
    files: resolvedFiles,
    mkdirDirs: pendingMkdirDirs,
    totalBytes,
    overwrittenCount,
    renamedCount,
    skippedCount,
  };
}

export function formatConflictResolutionSummary(plan: ResolvedUploadPlan): string {
  const parts: string[] = [];
  if (plan.overwrittenCount > 0) parts.push(`覆盖 ${plan.overwrittenCount} 个`);
  if (plan.renamedCount > 0) parts.push(`重命名保留 ${plan.renamedCount} 个`);
  if (plan.skippedCount > 0) parts.push(`跳过 ${plan.skippedCount} 个`);
  return parts.length > 0 ? `（${parts.join('，')}）` : '';
}
