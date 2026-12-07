import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  CheckCircle2,
  Download,
  File,
  Folder,
  FolderPlus,
  HardDrive,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { WangControlSession } from '../lib/connection';
import { sanitizeRemoteFileName, streamUploadFile, supportsBinaryUpload } from '../lib/fileUpload';
import { base64ToBytes, FileChunkAck, FileEntry, FileResp } from '../lib/protocol';

interface FileManagerProps {
  session: WangControlSession | null;
  connected: boolean;
  active: boolean;
  remoteOS: string;
  agentVersion?: string;
  registerFileListener: (fn: (resp: FileResp) => void) => () => void;
  registerFileChunkAck: (fn: (ack: FileChunkAck) => void) => () => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '计算中';
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatETA(remainingBytes: number, bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 1024 || remainingBytes <= 0) return '计算中...';
  const secs = Math.max(1, Math.round(remainingBytes / bytesPerSec));
  if (secs < 60) return `剩余 ${secs}秒`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return `剩余 ${mins}分${String(rem).padStart(2, '0')}秒`;
  const hrs = Math.floor(mins / 60);
  return `剩余 ${hrs}小时${mins % 60}分`;
}

function upsertEntrySorted(list: FileEntry[], nextItem: FileEntry): FileEntry[] {
  const idx = list.findIndex((it) => it.path.toLowerCase() === nextItem.path.toLowerCase());
  const next = idx >= 0 ? list.map((it, i) => (i === idx ? nextItem : it)) : [...list, nextItem];
  next.sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return next;
}

interface TransferProgressState {
  kind: 'uploading' | 'downloading' | 'done' | 'error';
  title: string;
  fileIndex?: number;
  fileCount?: number;
  doneBytes: number;
  totalBytes: number;
  speed: string;
  eta: string;
  detail: string;
  pct: number;
  cancellable?: boolean;
}

export const FileManager: React.FC<FileManagerProps> = ({
  session,
  connected,
  active,
  remoteOS,
  agentVersion,
  registerFileListener,
  registerFileChunkAck,
}) => {
  const [roots, setRoots] = useState<FileEntry[]>([]);
  const [currentPath, setCurrentPath] = useState(remoteOS === 'windows' ? 'C:\\' : '/');
  const [pathInput, setPathInput] = useState(remoteOS === 'windows' ? 'C:\\' : '/');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [transfer, setTransfer] = useState<TransferProgressState | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [creatingDir, setCreatingDir] = useState(false);
  const [newDirName, setNewDirName] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadAbortRef = useRef(false);
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;

  const downloadsRef = useRef<
    Map<string, { name: string; chunks: Uint8Array[]; bytes: number; startedAt: number }>
  >(new Map());
  const pendingUploadAckRef = useRef<Map<string, (resp: FileResp) => void>>(new Map());
  const reqCounterRef = useRef(0);

  const nextReqId = () => `f-${++reqCounterRef.current}`;

  const listDir = useCallback(
    (targetPath: string) => {
      if (!session || !connected) return;
      setLoading(true);
      setStatusMsg('');
      session.sendFileReq({ req_id: nextReqId(), op: 'list', path: targetPath });
    },
    [session, connected]
  );

  useEffect(() => {
    const unsub = registerFileListener((resp) => {
      const pendingUpload = pendingUploadAckRef.current.get(resp.req_id);
      if (pendingUpload) {
        pendingUploadAckRef.current.delete(resp.req_id);
        pendingUpload(resp);
        return;
      }
      if (!resp.ok && resp.error) {
        setLoading(false);
        setStatusMsg(`操作失败: ${resp.error}`);
        return;
      }
      switch (resp.op) {
        case 'roots':
          setRoots(resp.entries || []);
          if (resp.entries && resp.entries.length > 0) {
            listDir(resp.entries[0].path);
          }
          break;
        case 'list':
          setLoading(false);
          setCurrentPath(resp.path || '');
          setPathInput(resp.path || '');
          setEntries(resp.entries || []);
          break;
        case 'mkdir':
        case 'delete':
        case 'rename':
          listDir(currentPathRef.current);
          break;
        case 'download': {
          const tid = resp.transfer_id || '';
          const dl = downloadsRef.current.get(tid);
          if (!dl) return;
          if (resp.data) {
            const bytes = base64ToBytes(resp.data);
            dl.chunks.push(bytes);
            dl.bytes += bytes.byteLength;
          }
          const total = Math.max(1, resp.total_size || dl.bytes);
          const pct = resp.eof ? 100 : Math.min(99, Math.round((dl.bytes / total) * 100));
          const elapsed = Math.max(0.05, (performance.now() - dl.startedAt) / 1000);
          const bps = dl.bytes / elapsed;
          setTransfer({
            kind: resp.eof ? 'done' : 'downloading',
            title: resp.eof ? `下载完成` : `正在下载文件`,
            doneBytes: dl.bytes,
            totalBytes: resp.total_size || dl.bytes,
            speed: resp.eof ? `均速 ${formatSpeed(bps)}` : formatSpeed(bps),
            eta: resp.eof ? `耗时 ${elapsed.toFixed(1)}s` : formatETA(total - dl.bytes, bps),
            detail: dl.name,
            pct,
          });
          if (resp.eof) {
            downloadsRef.current.delete(tid);
            const blob = new Blob(dl.chunks as BlobPart[]);
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = dl.name;
            a.click();
            URL.revokeObjectURL(url);
            window.setTimeout(() => setTransfer((cur) => (cur?.kind === 'done' ? null : cur)), 3500);
          }
          break;
        }
      }
    });
    return unsub;
  }, [registerFileListener, listDir]);

  useEffect(() => {
    if (active && connected && session && roots.length === 0) {
      session.sendFileReq({ req_id: nextReqId(), op: 'roots' });
    }
  }, [active, connected, session, roots.length]);

  const goParent = () => {
    if (!currentPath) return;
    const isWin = remoteOS === 'windows' || currentPath.includes('\\');
    const sep = isWin ? '\\' : '/';
    const trimmed =
      currentPath.endsWith(sep) && currentPath.length > (isWin ? 3 : 1)
        ? currentPath.slice(0, -1)
        : currentPath;
    const idx = trimmed.lastIndexOf(sep);
    if (idx < 0) return;
    let parent = trimmed.slice(0, idx);
    if (isWin && parent.endsWith(':')) parent += '\\';
    if (!isWin && parent === '') parent = '/';
    listDir(parent);
  };

  const joinPath = (dir: string, name: string) => {
    const sep = remoteOS === 'windows' || dir.includes('\\') ? '\\' : '/';
    return dir.endsWith(sep) ? dir + name : dir + sep + name;
  };

  const handleDownload = (entry: FileEntry) => {
    if (!session) return;
    const tid = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    downloadsRef.current.set(tid, { name: entry.name, chunks: [], bytes: 0, startedAt: performance.now() });
    setStatusMsg('');
    setTransfer({
      kind: 'downloading',
      title: '正在下载文件',
      doneBytes: 0,
      totalBytes: entry.size,
      speed: '准备中',
      eta: '计算中...',
      detail: entry.name,
      pct: 0,
    });
    session.sendFileReq({ req_id: nextReqId(), op: 'download', path: entry.path, transfer_id: tid });
  };

  const sendUploadReqAndWait = (req: Record<string, unknown>, timeoutMs = 45000): Promise<FileResp> => {
    return new Promise((resolve) => {
      const reqId = nextReqId();
      const timer = window.setTimeout(() => {
        pendingUploadAckRef.current.delete(reqId);
        resolve({ req_id: reqId, op: String(req.op || ''), ok: false, error: '文件传输超时' });
      }, timeoutMs);
      pendingUploadAckRef.current.set(reqId, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      session?.sendFileReq({ ...req, req_id: reqId });
    });
  };

  const uploadFiles = async (fileList: FileList | File[]) => {
    if (!session || !currentPath) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const targetDir = currentPath;
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const startedAt = performance.now();
    const isWin = remoteOS === 'windows' || targetDir.includes('\\');
    const useBin = supportsBinaryUpload(agentVersion);
    uploadAbortRef.current = false;
    let completedBytes = 0;
    let uploadedCount = 0;
    let lastPaintAt = 0;
    setStatusMsg('');

    try {
      for (let i = 0; i < files.length; i++) {
        if (uploadAbortRef.current) break;
        const file = files[i];
        const tid = `u${Date.now().toString(36)}-${i}`;
        const safeName = sanitizeRemoteFileName(file.name, isWin);
        const remotePath = joinPath(targetDir, safeName);
        const startPct =
          totalBytes > 0
            ? Math.min(99, Math.round((completedBytes / totalBytes) * 100))
            : Math.round((i / files.length) * 100);
        const startElapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const curSpeedNum = completedBytes > 0 ? completedBytes / startElapsed : 0;

        setTransfer({
          kind: 'uploading',
          title: `正在上传到 ${targetDir}`,
          fileIndex: i + 1,
          fileCount: files.length,
          doneBytes: completedBytes,
          totalBytes,
          speed: curSpeedNum > 0 ? formatSpeed(curSpeedNum) : '准备中',
          eta: curSpeedNum > 0 ? formatETA(totalBytes - completedBytes, curSpeedNum) : '计算中...',
          detail: file.name,
          pct: startPct,
          cancellable: true,
        });

        await streamUploadFile({
          session,
          file,
          remotePath,
          transferId: tid,
          useBinary: useBin,
          shouldAbort: () => uploadAbortRef.current,
          sendFileReqTracked: sendUploadReqAndWait,
          registerChunkAck: registerFileChunkAck,
          onBytesConfirmed: (fileDone) => {
            const now = performance.now();
            if (now - lastPaintAt < 80 && fileDone < file.size) return;
            lastPaintAt = now;
            const overallDone = completedBytes + fileDone;
            const totalPct =
              totalBytes > 0
                ? Math.min(100, Math.round((overallDone / totalBytes) * 100))
                : Math.round(((i + 1) / files.length) * 100);
            const elapsed = Math.max(0.05, (now - startedAt) / 1000);
            const bps = overallDone / elapsed;
            setTransfer({
              kind: 'uploading',
              title: `正在上传到 ${targetDir}`,
              fileIndex: i + 1,
              fileCount: files.length,
              doneBytes: overallDone,
              totalBytes,
              speed: formatSpeed(bps),
              eta: formatETA(totalBytes - overallDone, bps),
              detail: file.name,
              pct: totalPct,
              cancellable: true,
            });
          },
        });

        if (uploadAbortRef.current) break;

        completedBytes += file.size;
        uploadedCount += 1;

        // Immediately reveal each finished file in the directory list without waiting for the whole batch!
        if (currentPathRef.current === targetDir) {
          const newEntry: FileEntry = {
            name: safeName,
            path: remotePath,
            is_dir: false,
            size: file.size,
            mod_time: Math.floor(Date.now() / 1000),
          };
          setEntries((prev) => upsertEntrySorted(prev, newEntry));
        }
      }

      if (uploadAbortRef.current) {
        setTransfer({
          kind: 'error',
          title: '已取消文件上传',
          fileIndex: uploadedCount,
          fileCount: files.length,
          doneBytes: completedBytes,
          totalBytes,
          speed: '已停止',
          eta: `已完成 ${uploadedCount}/${files.length} 个`,
          detail: targetDir,
          pct: totalBytes > 0 ? Math.round((completedBytes / totalBytes) * 100) : 0,
        });
        window.setTimeout(() => setTransfer((cur) => (cur?.kind === 'error' ? null : cur)), 3500);
        if (currentPathRef.current === targetDir) listDir(targetDir);
        return;
      }

      const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
      setTransfer({
        kind: 'done',
        title: files.length === 1 ? `上传完成` : `全部 ${files.length} 个文件上传完成`,
        fileIndex: files.length,
        fileCount: files.length,
        doneBytes: totalBytes,
        totalBytes,
        speed: `均速 ${formatSpeed(totalBytes / elapsed)}`,
        eta: `耗时 ${elapsed.toFixed(1)}s`,
        detail: files.length === 1 ? files[0].name : targetDir,
        pct: 100,
      });
      window.setTimeout(() => setTransfer((cur) => (cur?.kind === 'done' ? null : cur)), 4000);
      if (currentPathRef.current === targetDir) {
        listDir(targetDir);
      }
    } catch (err) {
      setTransfer({
        kind: 'error',
        title: '文件上传失败',
        doneBytes: completedBytes,
        totalBytes,
        speed: '出错',
        eta: '',
        detail: err instanceof Error ? err.message : String(err),
        pct: totalBytes > 0 ? Math.round((completedBytes / totalBytes) * 100) : 0,
      });
      window.setTimeout(() => setTransfer((cur) => (cur?.kind === 'error' ? null : cur)), 6000);
    }
  };

  const handleMkdir = () => {
    setNewDirName('');
    setCreatingDir(true);
  };

  const confirmMkdir = () => {
    if (!session || !newDirName.trim()) {
      setCreatingDir(false);
      return;
    }
    session.sendFileReq({ req_id: nextReqId(), op: 'mkdir', path: joinPath(currentPath, newDirName.trim()) });
    setCreatingDir(false);
    setNewDirName('');
  };

  const handleDelete = (entry: FileEntry) => {
    if (!session) return;
    if (!window.confirm(`确定永久删除「${entry.name}」吗？（全权限操作不可恢复）`)) return;
    session.sendFileReq({ req_id: nextReqId(), op: 'delete', path: entry.path });
  };

  return (
    <div className="file-manager" style={{ display: active ? 'flex' : 'none' }}>
      <div className="file-header">
        {roots.map((r) => (
          <button
            key={r.path}
            className={`btn btn-sm ${currentPath.startsWith(r.path) ? 'btn-primary' : ''}`}
            onClick={() => listDir(r.path)}
          >
            <HardDrive size={12} />
            {r.name}
          </button>
        ))}

        <button className="btn btn-sm" onClick={goParent} title="返回上级目录">
          <ArrowUp size={13} />
        </button>
        <input
          className="file-path-input"
          value={pathInput}
          onChange={(e) => setPathInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') listDir(pathInput);
          }}
        />
        <button className="btn btn-sm" onClick={() => listDir(currentPath)} title="刷新">
          <RefreshCw size={13} />
        </button>
        <button className="btn btn-sm" onClick={handleMkdir}>
          <FolderPlus size={13} />
          新建文件夹
        </button>
        <button className="btn btn-sm btn-primary" onClick={() => fileInputRef.current?.click()}>
          <Upload size={13} />
          上传文件
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files?.length) {
              void uploadFiles(e.target.files);
              e.target.value = '';
            }
          }}
        />
      </div>

      {creatingDir && (
        <div
          style={{
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            padding: '6px 8px',
            background: 'var(--bg-panel)',
            border: '1px solid var(--border-strong)',
            borderRadius: 8,
          }}
        >
          <input
            className="file-path-input"
            autoFocus
            placeholder="输入新建文件夹名称后按回车"
            value={newDirName}
            onChange={(e) => setNewDirName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') confirmMkdir();
              if (e.key === 'Escape') setCreatingDir(false);
            }}
          />
          <button className="btn btn-sm btn-primary" onClick={confirmMkdir}>
            创建
          </button>
          <button className="btn btn-sm" onClick={() => setCreatingDir(false)}>
            取消
          </button>
        </div>
      )}

      {transfer && (
        <div className={`file-transfer-card ${transfer.kind}`}>
          <div className="transfer-card-top">
            <div className={`transfer-icon-box ${transfer.kind === 'downloading' ? 'uploading' : transfer.kind}`}>
              {transfer.kind === 'uploading' ? (
                <Upload size={16} />
              ) : transfer.kind === 'downloading' ? (
                <Download size={16} />
              ) : transfer.kind === 'done' ? (
                <CheckCircle2 size={17} />
              ) : (
                <ShieldAlert size={17} />
              )}
            </div>

            <div className="transfer-card-info">
              <div className="transfer-card-title" title={transfer.title}>
                {transfer.title}
              </div>
              <div className="transfer-card-sub">
                {typeof transfer.fileIndex === 'number' &&
                  typeof transfer.fileCount === 'number' &&
                  transfer.fileCount > 1 && (
                    <span className="transfer-count-pill">
                      {transfer.fileIndex} / {transfer.fileCount}
                    </span>
                  )}
                <span className="transfer-filename" title={transfer.detail}>
                  {transfer.detail || '准备中...'}
                </span>
              </div>
            </div>

            <div className="transfer-card-right">
              <span className={`transfer-pct ${transfer.kind}`}>{transfer.pct}%</span>
              {transfer.cancellable && transfer.kind === 'uploading' && (
                <button
                  type="button"
                  className="transfer-cancel-btn"
                  title="取消本次上传"
                  onClick={() => {
                    uploadAbortRef.current = true;
                  }}
                >
                  <X size={13} />
                </button>
              )}
            </div>
          </div>

          <div className="transfer-progress-track">
            <div
              className={`transfer-progress-fill ${transfer.kind === 'downloading' ? 'uploading' : transfer.kind}`}
              style={{ width: `${Math.max(2, transfer.pct)}%` }}
            />
          </div>

          <div className="transfer-card-stats">
            <span className="transfer-stat-bytes">
              {formatSize(transfer.doneBytes)} / {formatSize(transfer.totalBytes)}
            </span>
            <span className="transfer-stat-speed">{transfer.speed}</span>
            <span className="transfer-stat-eta">{transfer.eta}</span>
          </div>
        </div>
      )}

      {statusMsg && (
        <div
          style={{
            fontSize: 12,
            color: '#60a5fa',
            padding: '4px 8px',
            background: 'var(--accent-soft)',
            borderRadius: 6,
          }}
        >
          {statusMsg}
        </div>
      )}

      <div
        className={`file-table-wrap ${dragOver ? 'drag-over' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer.files?.length) {
            void uploadFiles(e.dataTransfer.files);
          }
        }}
      >
        <table className="file-table">
          <thead>
            <tr>
              <th>名称（支持拖拽本地文件到此处直接上传）</th>
              <th style={{ width: 108 }}>大小</th>
              <th style={{ width: 168 }}>修改时间</th>
              <th style={{ width: 100, textAlign: 'right' }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={4} style={{ textAlign: 'center', padding: 32, color: 'var(--text-muted)' }}>
                  正在加载目录...
                </td>
              </tr>
            ) : entries.length === 0 ? (
              <tr>
                <td colSpan={4} style={{ textAlign: 'center', padding: 32, color: 'var(--text-muted)' }}>
                  空目录
                </td>
              </tr>
            ) : (
              entries.map((item) => (
                <tr
                  key={item.path}
                  onDoubleClick={() => {
                    if (item.is_dir) listDir(item.path);
                    else handleDownload(item);
                  }}
                  style={{ cursor: 'pointer' }}
                >
                  <td className="file-name-cell">
                    <div className="file-name-inner" title={item.name}>
                      {item.is_dir ? (
                        <Folder size={15} color="#fbbf24" style={{ flexShrink: 0 }} />
                      ) : (
                        <File size={15} color="#94a3b8" style={{ flexShrink: 0 }} />
                      )}
                      <span className="file-name-text">{item.name}</span>
                    </div>
                  </td>
                  <td className="file-num-cell" style={{ color: 'var(--text-secondary)' }}>
                    {item.is_dir ? '文件夹' : formatSize(item.size)}
                  </td>
                  <td className="file-num-cell" style={{ color: 'var(--text-muted)' }}>
                    {item.mod_time ? new Date(item.mod_time * 1000).toLocaleString() : '-'}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <div style={{ display: 'inline-flex', gap: 6 }}>
                      {!item.is_dir && (
                        <button
                          className="btn btn-sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDownload(item);
                          }}
                          title="下载到本地"
                        >
                          <Download size={12} />
                        </button>
                      )}
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDelete(item);
                        }}
                        title="删除"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
