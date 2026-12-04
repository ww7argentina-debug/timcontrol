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
import { base64ToBytes, bytesToBase64, FileEntry, FileResp } from '../lib/protocol';

interface FileManagerProps {
  session: TimControlSession | null;
  connected: boolean;
  active: boolean;
  remoteOS: string;
  registerFileListener: (fn: (resp: FileResp) => void) => () => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const FileManager: React.FC<FileManagerProps> = ({
  session,
  connected,
  active,
  remoteOS,
  registerFileListener,
}) => {
  const [roots, setRoots] = useState<FileEntry[]>([]);
  const [currentPath, setCurrentPath] = useState(remoteOS === 'windows' ? 'C:\\' : '/');
  const [pathInput, setPathInput] = useState(remoteOS === 'windows' ? 'C:\\' : '/');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [creatingDir, setCreatingDir] = useState(false);
  const [newDirName, setNewDirName] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const downloadsRef = useRef<Map<string, { name: string; chunks: Uint8Array[] }>>(new Map());
  const pendingUploadAckRef = useRef<Map<string, () => void>>(new Map());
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
        case 'upload_start':
        case 'upload_chunk':
        case 'upload_end': {
          const cb = pendingUploadAckRef.current.get(resp.req_id);
          if (cb) {
            pendingUploadAckRef.current.delete(resp.req_id);
            cb();
          }
          break;
        }
        case 'download': {
          const tid = resp.transfer_id || '';
          const dl = downloadsRef.current.get(tid);
          if (!dl) return;
          if (resp.data) {
            dl.chunks.push(base64ToBytes(resp.data));
          }
          if (resp.total_size && resp.offset !== undefined) {
            const pct = Math.min(100, Math.round(((resp.offset + (resp.data ? 262144 : 0)) / Math.max(1, resp.total_size)) * 100));
            setStatusMsg(`正在下载 ${dl.name} (${pct}%)...`);
          }
          if (resp.eof) {
            downloadsRef.current.delete(tid);
            const blob = new Blob(dl.chunks as BlobPart[]);
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = dl.name;
            a.click();
            URL.revokeObjectURL(url);
            setStatusMsg(`下载完成: ${dl.name}`);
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
    downloadsRef.current.set(tid, { name: entry.name, chunks: [] });
    setStatusMsg(`开始下载 ${entry.name}...`);
    session.sendFileReq({ req_id: nextReqId(), op: 'download', path: entry.path, transfer_id: tid });
  };

  const sendUploadReqAndWait = (req: Record<string, unknown>): Promise<void> => {
    return new Promise((resolve) => {
      const reqId = nextReqId();
      pendingUploadAckRef.current.set(reqId, resolve);
      session?.sendFileReq({ ...req, req_id: reqId });
    });
  };

  const uploadFiles = async (fileList: FileList | File[]) => {
    if (!session || !currentPath) return;
    const files = Array.from(fileList);
    for (const file of files) {
      const tid = `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const remotePath = joinPath(currentPath, file.name);
      setStatusMsg(`正在上传 ${file.name} (0%)...`);
      await sendUploadReqAndWait({ op: 'upload_start', path: remotePath, transfer_id: tid });

      const chunkSize = 256 * 1024;
      let offset = 0;
      while (offset < file.size) {
        const slice = file.slice(offset, offset + chunkSize);
        const buf = new Uint8Array(await slice.arrayBuffer());
        await sendUploadReqAndWait({
          op: 'upload_chunk',
          transfer_id: tid,
          offset,
          data: bytesToBase64(buf),
        });
        offset += buf.length;
        const pct = Math.round((offset / Math.max(1, file.size)) * 100);
        setStatusMsg(`正在上传 ${file.name} (${pct}%)...`);
      }
      await sendUploadReqAndWait({ op: 'upload_end', transfer_id: tid });
      setStatusMsg(`上传完成: ${file.name}`);
    }
    listDir(currentPath);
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
