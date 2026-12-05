import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Download,
  File,
  Folder,
  FolderPlus,
  HardDrive,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import { TimControlSession } from '../lib/connection';
import { sanitizeRemoteFileName, streamUploadFile, supportsBinaryUpload } from '../lib/fileUpload';
import { base64ToBytes, FileChunkAck, FileEntry, FileResp } from '../lib/protocol';

interface FileManagerProps {
  session: TimControlSession | null;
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
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '计算中...';
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

interface TransferProgressState {
  kind: 'uploading' | 'downloading' | 'done';
  title: string;
  meta: string;
  detail: string;
  pct: number;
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
          listDir(currentPath);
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
          setTransfer({
            kind: resp.eof ? 'done' : 'downloading',
            title: resp.eof ? `下载完成：${dl.name}` : `正在下载文件`,
            meta: `${formatSize(dl.bytes)} / ${formatSize(resp.total_size || dl.bytes)} · ${formatSpeed(dl.bytes / elapsed)}`,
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
  }, [registerFileListener, listDir, currentPath]);

  useEffect(() => {
    if (active && connected && session && roots.length === 0) {
      session.sendFileReq({ req_id: nextReqId(), op: 'roots' });
    }
  }, [active, connected, session, roots.length]);

  const goParent = () => {
    if (!currentPath) return;
    const isWin = remoteOS === 'windows' || currentPath.includes('\\');
    const sep = isWin ? '\\' : '/';
    const trimmed = currentPath.endsWith(sep) && currentPath.length > (isWin ? 3 : 1)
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
      meta: `0 B / ${formatSize(entry.size)}`,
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

    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const startedAt = performance.now();
    const isWin = remoteOS === 'windows' || currentPath.includes('\\');
    const useBin = supportsBinaryUpload(agentVersion);
    let completedBytes = 0;
    let lastPaintAt = 0;
    setStatusMsg('');

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const tid = `u${Date.now().toString(36)}-${i}`;
        const safeName = sanitizeRemoteFileName(file.name, isWin);
        const remotePath = joinPath(currentPath, safeName);
        const startPct =
          totalBytes > 0
            ? Math.min(99, Math.round((completedBytes / totalBytes) * 100))
            : Math.round((i / files.length) * 100);
        setTransfer({
          kind: 'uploading',
          title: `正在上传到 ${currentPath}`,
          meta: `${formatSize(completedBytes)} / ${formatSize(totalBytes)}${files.length > 1 ? ` · 第 ${i + 1}/${files.length} 个` : ''}`,
          detail: file.name,
          pct: startPct,
        });

        await streamUploadFile({
          session,
          file,
          remotePath,
          transferId: tid,
          useBinary: useBin,
          shouldAbort: () => false,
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
            const filePct = file.size > 0 ? Math.min(100, Math.round((fileDone / file.size) * 100)) : 100;
            const elapsed = Math.max(0.05, (now - startedAt) / 1000);
            setTransfer({
              kind: 'uploading',
              title: `正在上传到 ${currentPath}`,
              meta: `${formatSize(overallDone)} / ${formatSize(totalBytes)} · ${formatSpeed(overallDone / elapsed)}${files.length > 1 ? ` · 第 ${i + 1}/${files.length} 个` : ''}`,
              detail: files.length > 1 ? `当前：${file.name} (${filePct}%)` : file.name,
              pct: totalPct,
            });
          },
        });
        completedBytes += file.size;
      }

      const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
      setTransfer({
        kind: 'done',
        title: files.length === 1 ? `上传完成：${files[0].name}` : `全部 ${files.length} 个文件上传完成`,
        meta: `${formatSize(totalBytes)} · 均速 ${formatSpeed(totalBytes / elapsed)}`,
        detail: currentPath,
        pct: 100,
      });
      window.setTimeout(() => setTransfer((cur) => (cur?.kind === 'done' ? null : cur)), 4000);
      listDir(currentPath);
    } catch (err) {
      setTransfer(null);
      setStatusMsg(`上传失败: ${err instanceof Error ? err.message : String(err)}`);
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
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '6px 8px', background: 'var(--bg-panel)', border: '1px solid var(--border-strong)', borderRadius: 8 }}>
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
          <button className="btn btn-sm btn-primary" onClick={confirmMkdir}>创建</button>
          <button className="btn btn-sm" onClick={() => setCreatingDir(false)}>取消</button>
        </div>
      )}

      {transfer && (
        <div className={`file-progress-card ${transfer.kind === 'done' ? 'done' : ''}`}>
          <div className="drop-toast-head">
            <span className="drop-toast-title">{transfer.title}</span>
            <span className={`badge ${transfer.kind === 'done' ? 'badge-green' : 'badge-blue'}`}>
              总进度 {transfer.pct}%
            </span>
          </div>
          <div className="drop-toast-meta">
            {transfer.meta}
            {transfer.detail ? ` · ${transfer.detail}` : ''}
          </div>
          <div className="drop-toast-bar">
            <div
              className={`drop-toast-bar-fill ${transfer.kind === 'done' ? 'done' : ''}`}
              style={{ width: `${transfer.pct}%` }}
            />
          </div>
        </div>
      )}

      {statusMsg && (
        <div style={{ fontSize: 12, color: '#60a5fa', padding: '4px 8px', background: 'var(--accent-soft)', borderRadius: 6 }}>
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
              <th style={{ width: 110 }}>大小</th>
              <th style={{ width: 160 }}>修改时间</th>
              <th style={{ width: 130, textAlign: 'right' }}>操作</th>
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
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      {item.is_dir ? (
                        <Folder size={15} color="#fbbf24" />
                      ) : (
                        <File size={15} color="#94a3b8" />
                      )}
                      <span>{item.name}</span>
                    </div>
                  </td>
                  <td style={{ color: 'var(--text-secondary)' }}>
                    {item.is_dir ? '文件夹' : formatSize(item.size)}
                  </td>
                  <td style={{ color: 'var(--text-muted)' }}>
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
