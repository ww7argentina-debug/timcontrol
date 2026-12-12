import { WangControlSession } from './connection';
import {
  FileConflictDecision,
  FileConflictPromptData,
  sanitizeRemoteFileName,
} from './fileUpload';
import { base64ToBytes, FileDownloadBin, FileResp, FileTreeEntry } from './protocol';

export function supportsBinaryDownload(agentVersion?: string): boolean {
  if (!agentVersion) return false;
  const parts = agentVersion
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const maj = parts[0] || 0;
  const min = parts[1] || 0;
  const pat = parts[2] || 0;
  if (maj !== 1) return maj > 1;
  if (min !== 6) return min > 6;
  return pat >= 4;
}

export function isLocalWindows(): boolean {
  return window.wangcontrol?.platform === 'win32';
}

export function joinLocalPath(baseDir: string, relParts: string[]): string {
  const isWin = isLocalWindows();
  const sep = isWin ? '\\' : '/';
  const safeParts = relParts
    .filter((s) => s && s !== '.' && s !== '..')
    .map((s) => sanitizeRemoteFileName(s, isWin));
  if (safeParts.length === 0) return baseDir;
  const trimmed =
    baseDir.endsWith(sep) && baseDir.length > (isWin ? 3 : 1) ? baseDir.slice(0, -1) : baseDir;
  const prefix = trimmed.endsWith(sep) ? trimmed : trimmed + sep;
  return prefix + safeParts.join(sep);
}

function splitNameExt(fileName: string): { stem: string; ext: string } {
  const idx = fileName.lastIndexOf('.');
  if (idx <= 0 || idx === fileName.length - 1) {
    return { stem: fileName, ext: '' };
  }
  return { stem: fileName.slice(0, idx), ext: fileName.slice(idx) };
}

function pickLocalRename(baseName: string, occupied: Set<string>, caseInsensitive: boolean): string {
  const norm = (s: string) => (caseInsensitive ? s.toLowerCase() : s);
  const { stem, ext } = splitNameExt(baseName);
  for (let i = 1; i <= 999; i++) {
    const cand = i === 1 ? `${stem} (副本)${ext}` : `${stem} (副本 ${i})${ext}`;
    if (!occupied.has(norm(cand))) return cand;
  }
  return `${stem}_${Date.now()}${ext}`;
}

export interface StreamDownloadFileOptions {
  session: WangControlSession;
  remotePath: string;
  localPath: string;
  transferId: string;
  useBinary: boolean;
  shouldAbort: () => boolean;
  registerFileResp: (fn: (resp: FileResp) => void) => () => void;
  registerFileDownloadBin: (fn: (pkt: FileDownloadBin) => void) => () => void;
  onBytesWritten: (writtenBytes: number, totalBytes: number) => void;
}

/**
 * Streams a single remote file straight to local disk via Electron main-process file handles
 * (zero renderer RAM accumulation). Uses raw binary MsgFileDownloadBin + flow-control ACKs
 * on agents >= v1.6.4 and seamlessly falls back to legacy base64 chunks on older agents.
 */
export async function streamDownloadSingleFile(opts: StreamDownloadFileOptions): Promise<number> {
  const {
    session,
    remotePath,
    localPath,
    transferId,
    useBinary,
    shouldAbort,
    registerFileResp,
    registerFileDownloadBin,
    onBytesWritten,
  } = opts;

  const openRes = await window.wangcontrol?.dlOpen?.(localPath);
  if (!openRes?.ok || typeof openRes.id !== 'number') {
    throw new Error(openRes?.error || `无法创建本地文件: ${localPath}`);
  }
  const handleId = openRes.id;

  let writtenBytes = 0;
  let totalBytes = 0;
  let aborted = false;
  let writeChain: Promise<void> = Promise.resolve();
  let writeError: Error | null = null;
  let settled = false;

  return new Promise<number>((resolve, reject) => {
    let cancelPoll: number | null = null;
    let idleTimer: number | null = null;
    let lastRxAt = performance.now();

    const finish = async (err?: Error) => {
      if (settled) return;
      settled = true;
      if (cancelPoll !== null) clearInterval(cancelPoll);
      if (idleTimer !== null) clearInterval(idleTimer);
      unsubResp();
      unsubBin();
      try {
        await writeChain;
      } catch {
        // captured in writeError
      }
      const finalErr = err || writeError || (aborted ? new Error('cancelled') : undefined);
      await window.wangcontrol?.dlClose?.(handleId, Boolean(finalErr));
      if (finalErr) {
        reject(finalErr);
      } else {
        resolve(writtenBytes);
      }
    };

    const unsubBin = registerFileDownloadBin((pkt) => {
      if (pkt.transfer_id !== transferId || settled) return;
      lastRxAt = performance.now();
      // Copy slice before async IPC because packet subarray may share underlying buffer
      const copy = new Uint8Array(pkt.data.byteLength);
      copy.set(pkt.data);
      writeChain = writeChain.then(async () => {
        if (settled || writeError) return;
        if (shouldAbort()) {
          aborted = true;
          session.sendFileChunkAck(pkt.seq, false, transferId, 'cancelled');
          void finish(new Error('cancelled'));
          return;
        }
        const wr = await window.wangcontrol?.dlWrite?.(handleId, copy);
        if (!wr?.ok) {
          writeError = new Error(wr?.error || '本地磁盘写入失败');
          session.sendFileChunkAck(pkt.seq, false, transferId, writeError.message);
          void finish(writeError);
          return;
        }
        writtenBytes += copy.byteLength;
        onBytesWritten(writtenBytes, Math.max(totalBytes, writtenBytes));
        session.sendFileChunkAck(pkt.seq, true, transferId);
      });
    });

    const unsubResp = registerFileResp((resp) => {
      if (resp.transfer_id !== transferId || resp.op !== 'download' || settled) return;
      lastRxAt = performance.now();
      if (!resp.ok) {
        void finish(new Error(resp.error || '远程读取文件失败'));
        return;
      }
      if (typeof resp.total_size === 'number' && resp.total_size >= 0) {
        totalBytes = resp.total_size;
      }
      if (resp.data) {
        const bytes = base64ToBytes(resp.data);
        writeChain = writeChain.then(async () => {
          if (settled || writeError) return;
          const wr = await window.wangcontrol?.dlWrite?.(handleId, bytes);
          if (!wr?.ok) {
            writeError = new Error(wr?.error || '本地磁盘写入失败');
            void finish(writeError);
            return;
          }
          writtenBytes += bytes.byteLength;
          onBytesWritten(writtenBytes, Math.max(totalBytes, writtenBytes));
        });
      }
      if (resp.eof) {
        void finish();
      }
    });

    cancelPoll = window.setInterval(() => {
      if (!settled && shouldAbort()) {
        aborted = true;
        session.sendFileReq({
          req_id: `dlc-${Date.now()}`,
          op: 'download_cancel',
          transfer_id: transferId,
        });
        void finish(new Error('cancelled'));
      }
    }, 150);

    idleTimer = window.setInterval(() => {
      if (!settled && performance.now() - lastRxAt > 60000) {
        session.sendFileReq({
          req_id: `dlc-${Date.now()}`,
          op: 'download_cancel',
          transfer_id: transferId,
        });
        void finish(new Error('下载超时（超过 60 秒未收到远程数据）'));
      }
    }, 2000);

    session.sendFileReq({
      req_id: `dlr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      op: 'download',
      path: remotePath,
      transfer_id: transferId,
      binary: useBinary,
    });
  });
}

export interface DownloadTreeOptions {
  session: WangControlSession;
  remotePaths: string[];
  targetDir: string;
  agentVersion?: string;
  checkConflicts: boolean;
  shouldAbort: () => boolean;
  sendFileReqTracked: (req: Record<string, unknown>, timeoutMs?: number) => Promise<FileResp>;
  registerFileResp: (fn: (resp: FileResp) => void) => () => void;
  registerFileDownloadBin: (fn: (pkt: FileDownloadBin) => void) => () => void;
  promptConflict?: (data: FileConflictPromptData) => Promise<FileConflictDecision>;
  onProgress?: (info: {
    fileIndex: number;
    fileCount: number;
    currentName: string;
    doneBytes: number;
    totalBytes: number;
    speedBps: number;
  }) => void;
}

export interface DownloadTreeResult {
  cancelled: boolean;
  downloadedFiles: number;
  skippedCount: number;
  overwrittenCount: number;
  renamedCount: number;
  totalBytes: number;
  topLocalPaths: string[];
  topNames: string[];
}

export async function downloadRemoteTreeToDir(opts: DownloadTreeOptions): Promise<DownloadTreeResult> {
  const {
    session,
    remotePaths,
    targetDir,
    agentVersion,
    checkConflicts,
    shouldAbort,
    sendFileReqTracked,
    registerFileResp,
    registerFileDownloadBin,
    promptConflict,
    onProgress,
  } = opts;

  const treeResp = await sendFileReqTracked(
    { op: 'download_tree', paths: remotePaths },
    45000
  );
  if (!treeResp.ok) {
    throw new Error(treeResp.error || '无法读取远程文件清单');
  }
  const tree: FileTreeEntry[] = treeResp.tree_entries || [];
  const dirs = tree.filter((e) => e.is_dir);
  const files = tree.filter((e) => !e.is_dir);

  const isWin = isLocalWindows();
  const caseInsensitive = isWin || window.wangcontrol?.platform === 'darwin';
  const norm = (s: string) => (caseInsensitive ? s.toLowerCase() : s);

  // Optional local conflict resolution (used when saving into user-chosen folders; skipped for fresh staging dir)
  const resolvedFiles: Array<{ entry: FileTreeEntry; relParts: string[]; localPath: string }> = [];
  let overwrittenCount = 0;
  let renamedCount = 0;
  let skippedCount = 0;

  if (checkConflicts && files.length > 0 && window.wangcontrol?.dlCheckConflicts && promptConflict) {
    const conflicts = await window.wangcontrol.dlCheckConflicts(
      targetDir,
      files.map((f) => f.rel_path)
    );
    const conflictByRel = new Map(conflicts.map((c) => [c.relPath, c]));
    const occupiedPerDir = new Map<string, Set<string>>();
    const getOccupied = (dirKey: string): Set<string> => {
      let s = occupiedPerDir.get(dirKey);
      if (!s) {
        s = new Set<string>();
        occupiedPerDir.set(dirKey, s);
      }
      return s;
    };
    for (const c of conflicts) {
      const segs = c.relPath.split('/').filter(Boolean);
      const fname = segs[segs.length - 1] || '';
      const dirKey = norm(segs.slice(0, -1).join('/'));
      getOccupied(dirKey).add(norm(fname));
    }

    let applyAll: 'overwrite' | 'rename' | 'skip' | null = null;
    const conflictFiles = files.filter((f) => conflictByRel.has(f.rel_path));
    let conflictIdx = 0;

    for (const f of files) {
      if (shouldAbort()) {
        return {
          cancelled: true,
          downloadedFiles: 0,
          skippedCount: 0,
          overwrittenCount: 0,
          renamedCount: 0,
          totalBytes: 0,
          topLocalPaths: [],
          topNames: [],
        };
      }
      const rawParts = f.rel_path.split('/').filter((s) => s && s !== '.' && s !== '..');
      const hit = conflictByRel.get(f.rel_path);
      if (!hit) {
        resolvedFiles.push({ entry: f, relParts: rawParts, localPath: joinLocalPath(targetDir, rawParts) });
        continue;
      }
      const parentParts = rawParts.slice(0, -1);
      const origName = rawParts[rawParts.length - 1] || 'file';
      const dirKey = norm(parentParts.join('/'));
      const occupied = getOccupied(dirKey);
      const suggested = pickLocalRename(origName, occupied, caseInsensitive);

      let chosen: 'overwrite' | 'rename' | 'skip' | 'cancel';
      if (applyAll && !(applyAll === 'overwrite' && hit.isDir)) {
        chosen = applyAll;
      } else {
        const res = await promptConflict({
          fileName: origName,
          displayPath: f.rel_path,
          remotePath: hit.existingPath,
          hostLabel: '本机',
          sourceSize: f.size,
          sourceModTimeMs: 0,
          existingEntry: {
            name: origName,
            path: hit.existingPath,
            is_dir: hit.isDir,
            size: hit.size,
            mod_time: hit.modTime,
          },
          suggestedRenameName: suggested,
          conflictIndex: conflictIdx,
          conflictTotal: conflictFiles.length,
        });
        chosen = res.action;
        if (res.applyToAll && chosen !== 'cancel') {
          applyAll = chosen;
        }
      }
      conflictIdx += 1;

      if (chosen === 'cancel') {
        return {
          cancelled: true,
          downloadedFiles: 0,
          skippedCount: 0,
          overwrittenCount: 0,
          renamedCount: 0,
          totalBytes: 0,
          topLocalPaths: [],
          topNames: [],
        };
      }
      if (chosen === 'skip') {
        skippedCount += 1;
        continue;
      }
      if (chosen === 'rename') {
        occupied.add(norm(suggested));
        const nextParts = [...parentParts, suggested];
        resolvedFiles.push({ entry: f, relParts: nextParts, localPath: joinLocalPath(targetDir, nextParts) });
        renamedCount += 1;
      } else {
        resolvedFiles.push({ entry: f, relParts: rawParts, localPath: joinLocalPath(targetDir, rawParts) });
        overwrittenCount += 1;
      }
    }
  } else {
    for (const f of files) {
      const parts = f.rel_path.split('/').filter((s) => s && s !== '.' && s !== '..');
      resolvedFiles.push({ entry: f, relParts: parts, localPath: joinLocalPath(targetDir, parts) });
    }
  }

  // Create directories (including empty directories)
  for (const d of dirs) {
    if (shouldAbort()) break;
    const parts = d.rel_path.split('/').filter((s) => s && s !== '.' && s !== '..');
    if (parts.length > 0) {
      await window.wangcontrol?.dlMkdir?.(joinLocalPath(targetDir, parts));
    }
  }

  const totalBytes = resolvedFiles.reduce((acc, f) => acc + f.entry.size, 0);
  const useBinary = supportsBinaryDownload(agentVersion);
  const startedAt = performance.now();
  let completedBytes = 0;
  let downloadedFiles = 0;
  let lastReportAt = 0;

  for (let i = 0; i < resolvedFiles.length; i++) {
    if (shouldAbort()) {
      return {
        cancelled: true,
        downloadedFiles,
        skippedCount,
        overwrittenCount,
        renamedCount,
        totalBytes,
        topLocalPaths: [],
        topNames: [],
      };
    }
    const item = resolvedFiles[i];
    const tid = `clipdl-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`;
    const report = (fileWritten: number, force = false) => {
      const now = performance.now();
      if (!force && now - lastReportAt < 90) return;
      lastReportAt = now;
      const done = Math.min(totalBytes, completedBytes + fileWritten);
      const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
      onProgress?.({
        fileIndex: i + 1,
        fileCount: resolvedFiles.length,
        currentName: item.relParts.join('/'),
        doneBytes: done,
        totalBytes,
        speedBps: done / elapsedSec,
      });
    };
    report(0, true);
    try {
      await streamDownloadSingleFile({
        session,
        remotePath: item.entry.path,
        localPath: item.localPath,
        transferId: tid,
        useBinary,
        shouldAbort,
        registerFileResp,
        registerFileDownloadBin,
        onBytesWritten: (written) => report(written),
      });
    } catch (err) {
      if (shouldAbort() || (err instanceof Error && err.message === 'cancelled')) {
        return {
          cancelled: true,
          downloadedFiles,
          skippedCount,
          overwrittenCount,
          renamedCount,
          totalBytes,
          topLocalPaths: [],
          topNames: [],
        };
      }
      throw err;
    }
    completedBytes += item.entry.size;
    downloadedFiles += 1;
    report(0, true);
  }

  // Collect unique top-level local paths in order (for OS file clipboard & reveal)
  const seenTop = new Set<string>();
  const topLocalPaths: string[] = [];
  const topNames: string[] = [];
  for (const d of dirs) {
    const top = d.rel_path.split('/')[0];
    if (top && !seenTop.has(norm(top))) {
      seenTop.add(norm(top));
      topNames.push(top);
      topLocalPaths.push(joinLocalPath(targetDir, [top]));
    }
  }
  for (const item of resolvedFiles) {
    const top = item.relParts[0];
    if (top && !seenTop.has(norm(top))) {
      seenTop.add(norm(top));
      topNames.push(top);
      topLocalPaths.push(joinLocalPath(targetDir, [top]));
    }
  }

  return {
    cancelled: false,
    downloadedFiles,
    skippedCount,
    overwrittenCount,
    renamedCount,
    totalBytes,
    topLocalPaths,
    topNames,
  };
}
