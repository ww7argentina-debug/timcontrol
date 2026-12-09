import React, { useEffect, useState } from 'react';
import { AlertTriangle, CopyPlus, File as FileIcon, Folder, RefreshCw, SkipForward, X } from 'lucide-react';
import { FileConflictAction, FileConflictDecision, FileConflictPromptData } from '../lib/fileUpload';

export interface FileConflictModalProps {
  prompt: FileConflictPromptData | null;
  onResolve: (decision: FileConflictDecision) => void;
}

function formatExactSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTimestamp(ms: number): string {
  if (!ms || ms <= 0) return '未知时间';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}`;
}

// Same-name upload conflict confirmation modal.
// Strictly forbids backdrop click-to-close and Escape dismissal; only explicit X / Cancel / action buttons resolve.
export const FileConflictModal: React.FC<FileConflictModalProps> = ({ prompt, onResolve }) => {
  const [applyToAll, setApplyToAll] = useState(false);

  useEffect(() => {
    setApplyToAll(false);
  }, [prompt?.conflictIndex, prompt?.remotePath]);

  if (!prompt) return null;

  const isDirConflict = Boolean(prompt.existingEntry.is_dir);
  const remainingAfter = Math.max(0, prompt.conflictTotal - prompt.conflictIndex - 1);
  const remoteModMs = prompt.existingEntry.mod_time ? prompt.existingEntry.mod_time * 1000 : 0;
  const timeDiffMs = prompt.sourceModTimeMs && remoteModMs ? prompt.sourceModTimeMs - remoteModMs : 0;
  const sourceNewer = timeDiffMs > 2000;
  const remoteNewer = timeDiffMs < -2000;
  const sameSize = !isDirConflict && prompt.sourceSize === prompt.existingEntry.size;

  const choose = (action: FileConflictAction) => {
    onResolve({
      action,
      applyToAll: action === 'cancel' ? false : applyToAll,
    });
  };

  return (
    <div className="modal-backdrop" style={{ zIndex: 1200 }}>
      <div className="modal-card conflict-modal">
        <div className="modal-title" style={{ marginBottom: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <span className="settings-nav-icon amber">
              <AlertTriangle size={14} />
            </span>
            <span className="conflict-modal-heading">
              {isDirConflict ? '目标位置存在同名文件夹' : '目标位置已有同名文件'}
            </span>
            {prompt.conflictTotal > 1 && (
              <span className="badge badge-amber conflict-count-pill">
                第 {prompt.conflictIndex + 1} / {prompt.conflictTotal} 个
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn btn-icon"
            onClick={() => choose('cancel')}
            title="取消传输"
            aria-label="取消传输"
          >
            <X size={14} />
          </button>
        </div>

        <div className="conflict-path-box" title={prompt.remotePath}>
          <div className="conflict-file-name" title={prompt.fileName}>
            <FileIcon size={13} color="#60a5fa" style={{ flexShrink: 0 }} />
            <span>{prompt.fileName}</span>
          </div>
          <div className="conflict-remote-path">{prompt.remotePath}</div>
        </div>

        <div className="conflict-compare-grid">
          <div className="conflict-side-card">
            <div className="conflict-side-head">
              <span className="conflict-side-label">本机源文件（即将复制）</span>
              {!isDirConflict && sourceNewer && <span className="badge badge-green">较新</span>}
              {!isDirConflict && sameSize && !sourceNewer && !remoteNewer && (
                <span className="badge badge-muted">体积相同</span>
              )}
            </div>
            <div className="conflict-side-size">{formatExactSize(prompt.sourceSize)}</div>
            <div className="conflict-side-time">修改时间：{formatTimestamp(prompt.sourceModTimeMs)}</div>
          </div>

          <div className="conflict-side-card remote">
            <div className="conflict-side-head">
              <span className="conflict-side-label" title={`远程已有（${prompt.hostLabel}）`}>
                远程已有（{prompt.hostLabel}）
              </span>
              {isDirConflict ? (
                <span className="badge badge-red">文件夹</span>
              ) : (
                remoteNewer && <span className="badge badge-amber">较新</span>
              )}
            </div>
            <div className="conflict-side-size">
              {isDirConflict ? (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: '#fbbf24' }}>
                  <Folder size={14} />
                  同名文件夹
                </span>
              ) : (
                formatExactSize(prompt.existingEntry.size)
              )}
            </div>
            <div className="conflict-side-time">修改时间：{formatTimestamp(remoteModMs)}</div>
          </div>
        </div>

        <div
          className="conflict-rename-hint"
          style={isDirConflict ? { whiteSpace: 'normal', wordBreak: 'break-all' } : undefined}
          title={prompt.suggestedRenameName}
        >
          {isDirConflict ? (
            <>目标位置存在同名文件夹，无法直接覆盖；可选择「保留两者」保存为 <code>{prompt.suggestedRenameName}</code>，或跳过。</>
          ) : (
            <>
              选择「保留两者」将自动重命名为：<code>{prompt.suggestedRenameName}</code>
            </>
          )}
        </div>

        {remainingAfter > 0 && (
          <label className="conflict-apply-all">
            <input
              type="checkbox"
              checked={applyToAll}
              onChange={(e) => setApplyToAll(e.target.checked)}
            />
            <span>对剩余全部 {remainingAfter} 个同名冲突应用相同操作</span>
          </label>
        )}

        <div className="conflict-footer">
          <button
            type="button"
            className="btn conflict-btn-cancel"
            onClick={() => choose('cancel')}
          >
            取消全部
          </button>
          <div className="conflict-footer-right">
            <button
              type="button"
              className="btn conflict-btn-skip"
              onClick={() => choose('skip')}
            >
              <SkipForward size={13} />
              跳过
            </button>
            <button
              type="button"
              className="btn conflict-btn-rename"
              onClick={() => choose('rename')}
              title={`重命名为 ${prompt.suggestedRenameName}`}
            >
              <CopyPlus size={13} />
              保留两者
            </button>
            <button
              type="button"
              className="btn btn-primary conflict-btn-overwrite"
              disabled={isDirConflict}
              title={isDirConflict ? '无法用文件覆盖同名文件夹' : '覆盖替换远程已有文件'}
              onClick={() => choose('overwrite')}
            >
              <RefreshCw size={12} />
              覆盖替换
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
