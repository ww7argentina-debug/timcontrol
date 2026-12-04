import React, { useState } from 'react';
import { ArrowUpCircle, Check, Copy, Eye, EyeOff, RefreshCw, ShieldCheck, Sparkles, X } from 'lucide-react';
import { AppSettings, ManualDevice, UpdateCheckResult } from '../types';

function generateRandomSecret(bytesLen = 8): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

interface SettingsModalProps {
  settings: AppSettings;
  onSave: (next: AppSettings) => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({ settings, onSave, onClose }) => {
  const [form, setForm] = useState<AppSettings>({ ...settings });
  const [updateMsg, setUpdateMsg] = useState('');
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);

  const handleCheckUpdate = async () => {
    if (!window.timcontrol) {
      setUpdateMsg('仅桌面客户端支持自动升级检查');
      return;
    }
    setChecking(true);
    setUpdateMsg('正在向 GitHub Releases 检查最新版本...');
    try {
      const res = await window.timcontrol.checkUpdate({
        repo: form.githubRepo,
        token: form.githubToken,
      });
      setUpdateInfo(res);
      if (res.hasUpdate) {
        setUpdateMsg(`发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}）`);
      } else {
        setUpdateMsg(`当前已是最新版本 v${res.currentVersion}`);
      }
    } catch (e) {
      setUpdateMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };

  const handleInstallUpdate = async () => {
    if (!window.timcontrol || !updateInfo) return;
    setInstalling(true);
    setUpdateMsg(`正在下载并安装 ${updateInfo.assetName || '最新版本'}...`);
    try {
      const res = await window.timcontrol.installUpdate({
        assetUrl: updateInfo.assetUrl,
        browserUrl: updateInfo.browserUrl,
        assetName: updateInfo.assetName,
        token: form.githubToken,
      });
      setUpdateMsg(res.message);
    } catch (e) {
      setUpdateMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">
          <span>VPS 中继与安全设置</span>
          <button className="btn btn-icon" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="field">
          <label>海外 VPS 中继服务器地址 (Relay URL)</label>
          <input
            placeholder="例如 wss://relay.yourdomain.com 或 ws://1.2.3.4:17880"
            value={form.relayUrl}
            onChange={(e) => setForm({ ...form, relayUrl: e.target.value })}
          />
          <div className="field-hint">
            配置后：家里所有机器在线状态自动同步，外出时无缝穿透中继；在家仍优先局域网直连。
          </div>
        </div>

        <div className="field">
          <label>中继服务器密钥 (Relay Secret)</label>
          <input
            type="password"
            placeholder="与 VPS timcontrol-relay.json 中的 relay_secret 一致"
            value={form.relaySecret}
            onChange={(e) => setForm({ ...form, relaySecret: e.target.value })}
          />
        </div>

        <div className="field">
          <label>默认端到端访问密钥 (E2EE Access Secret)</label>
          <input
            type="password"
            placeholder="与被控机 agent.json 中的 access_secret 一致"
            value={form.defaultAccessSecret}
            onChange={(e) => setForm({ ...form, defaultAccessSecret: e.target.value })}
          />
          <div className="field-hint">
            此密钥仅在你的 Mac 与被控机之间做 ECDH + AES-256-GCM 双向验证，中继服务器无法解密任何画面或按键。
          </div>
        </div>

        <div className="field">
          <label>Mac 默认键位映射模式</label>
          <select
            value={form.macKeymapMode}
            onChange={(e) => setForm({ ...form, macKeymapMode: e.target.value as 'cmd-to-ctrl' | 'raw' })}
          >
            <option value="cmd-to-ctrl">Command (⌘) → Ctrl（推荐：⌘C/⌘V 复制粘贴更顺手）</option>
            <option value="raw">Command (⌘) → Win / Super（原样映射）</option>
          </select>
        </div>

        <div style={{ borderTop: '1px solid var(--border)', margin: '14px 0', paddingTop: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8, color: 'var(--text-primary)' }}>
            一键升级配置（客户端 & 远程一键升级被控机）
          </div>
          <div className="field">
            <label>GitHub 仓库 (owner/repo)</label>
            <input
              placeholder="ww7argentina-debug/timcontrol"
              value={form.githubRepo}
              onChange={(e) => setForm({ ...form, githubRepo: e.target.value })}
            />
          </div>
          <div className="field">
            <label>GitHub Token（私有仓库一键升级必填，公开仓库可留空）</label>
            <input
              type="password"
              placeholder="ghp_...（具备 repo 只读权限即可）"
              value={form.githubToken}
              onChange={(e) => setForm({ ...form, githubToken: e.target.value })}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-sm" onClick={() => void handleCheckUpdate()} disabled={checking || installing}>
              <ArrowUpCircle size={13} />
              {checking ? '检查中...' : '检查客户端更新'}
            </button>
            {updateInfo?.hasUpdate && (
              <button className="btn btn-sm btn-primary" onClick={() => void handleInstallUpdate()} disabled={installing}>
                {installing ? '正在一键升级...' : `一键升级到 v${updateInfo.latestVersion}`}
              </button>
            )}
          </div>
          {updateMsg && (
            <div style={{ fontSize: 11, color: '#60a5fa', marginTop: 6 }}>{updateMsg}</div>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn" onClick={onClose}>取消</button>
          <button
            className="btn btn-primary"
            onClick={() => {
              onSave(form);
              onClose();
            }}
          >
            保存配置
          </button>
        </div>
      </div>
    </div>
  );
};

interface AddManualModalProps {
  onAdd: (dev: ManualDevice) => void;
  onClose: () => void;
}

export const AddManualModal: React.FC<AddManualModalProps> = ({ onAdd, onClose }) => {
  const [name, setName] = useState('本机测试 Win');
  const [group, setGroup] = useState('Home LAN');
  const [host, setHost] = useState('127.0.0.1');
  const [port, setPort] = useState(17890);
  const [os, setOs] = useState('windows');
  const [accessSecret, setAccessSecret] = useState('');

  const submit = () => {
    if (!host.trim()) return;
    onAdd({
      id: `manual-${Date.now()}`,
      name: name.trim() || host.trim(),
      group: group.trim() || 'Home LAN',
      host: host.trim(),
      port: port || 17890,
      os,
      accessSecret: accessSecret.trim() || undefined,
    });
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">
          <span>手动添加直连主机</span>
          <button className="btn btn-icon" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="field">
          <label>设备备注名称</label>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="如 Unraid-Win11-VM / 海外VPS" />
        </div>

        <div className="field">
          <label>分组</label>
          <input value={group} onChange={(e) => setGroup(e.target.value)} placeholder="Unraid VM / Home LAN / Overseas VPS" />
        </div>

        <div style={{ display: 'flex', gap: 10 }}>
          <div className="field" style={{ flex: 2 }}>
            <label>IP 地址或域名</label>
            <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="192.168.1.50 或 VPS 公网 IP" />
          </div>
          <div className="field" style={{ flex: 1 }}>
            <label>端口</label>
            <input type="number" value={port} onChange={(e) => setPort(Number(e.target.value))} />
          </div>
        </div>

        <div className="field">
          <label>目标系统</label>
          <select value={os} onChange={(e) => setOs(e.target.value)}>
            <option value="windows">Windows</option>
            <option value="linux">Ubuntu / Linux</option>
          </select>
        </div>

        <div className="field">
          <label>独立访问密钥（留空则使用全局默认 E2EE 密钥）</label>
          <input
            type="password"
            value={accessSecret}
            onChange={(e) => setAccessSecret(e.target.value)}
            placeholder="可选：若该主机使用了不同的 access_secret"
          />
        </div>

        <div className="modal-footer">
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={submit}>添加并保存</button>
        </div>
      </div>
    </div>
  );
};

interface PasswordPromptModalProps {
  deviceName: string;
  initialSecret?: string;
  secretSource?: 'device' | 'default' | 'none';
  editOnly?: boolean;
  canRotateRemote?: boolean;
  onRotateRemoteSecret?: (newSecret: string) => Promise<{ ok: boolean; message?: string; error?: string }>;
  onConfirm: (secret: string, rememberDevice: boolean) => void;
  onClose: () => void;
}

export const PasswordPromptModal: React.FC<PasswordPromptModalProps> = ({
  deviceName,
  initialSecret = '',
  secretSource = 'none',
  editOnly = false,
  canRotateRemote = false,
  onRotateRemoteSecret,
  onConfirm,
  onClose,
}) => {
  const [secret, setSecret] = useState(initialSecret);
  const [remember, setRemember] = useState(true);
  const [showPlain, setShowPlain] = useState(false);
  const [copied, setCopied] = useState(false);
  const [syncToRemote, setSyncToRemote] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);

  const handleGenerate = () => {
    const fresh = generateRandomSecret(8);
    setSecret(fresh);
    setShowPlain(true);
    setFeedback(null);
    if (canRotateRemote) {
      setSyncToRemote(true);
    }
  };

  const handleCopy = async () => {
    const val = secret.trim();
    if (!val) return;
    try {
      if (window.timcontrol?.writeClipboard) {
        await window.timcontrol.writeClipboard(val);
      } else {
        await navigator.clipboard.writeText(val);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const submit = async () => {
    if (rotating) return;
    const trimmed = secret.trim();
    if (!editOnly && !trimmed) return;

    if (editOnly && syncToRemote && canRotateRemote && onRotateRemoteSecret) {
      if (trimmed.length < 6) {
        setFeedback({ kind: 'err', text: '同步修改远程密钥时，新密钥长度不能少于 6 位' });
        return;
      }
      setRotating(true);
      setFeedback({ kind: 'info', text: '正在通过 E2EE 加密通道同步更新远程主机密钥...' });
      try {
        const res = await onRotateRemoteSecret(trimmed);
        if (!res.ok) {
          const rawErr = res.error || '远程主机拒绝更新';
          const friendly = rawErr.includes('unsupported control op')
            ? '远程被控端版本较旧，不支持在线改密。请先点工具栏「升级被控端」升级到 v0.4.0，或取消下方勾选仅保存本机密钥。'
            : rawErr;
          setFeedback({ kind: 'err', text: friendly });
          setRotating(false);
          return;
        }
        setFeedback({ kind: 'ok', text: res.message || '远程主机与本机 Mac 密钥均已同步更新 ✓' });
        setRotating(false);
        window.setTimeout(() => {
          onConfirm(trimmed, true);
        }, 700);
      } catch (e) {
        setFeedback({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
        setRotating(false);
      }
      return;
    }

    onConfirm(trimmed, remember);
  };

  return (
    <div className="modal-backdrop" onClick={() => !rotating && onClose()}>
      <div className="modal-card" style={{ width: 460 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {editOnly ? `设备密钥管理 — ${deviceName}` : `密钥连接 — ${deviceName}`}
            </span>
          </div>
          <button className="btn btn-icon" onClick={onClose} disabled={rotating}>
            <X size={14} />
          </button>
        </div>

        {editOnly && (
          <div className="secret-status-row">
            {secretSource === 'device' ? (
              <span className="badge badge-green">
                <ShieldCheck size={11} />
                当前使用：设备独立密钥
              </span>
            ) : secretSource === 'default' ? (
              <span className="badge badge-blue">
                <ShieldCheck size={11} />
                当前使用：全局默认密钥
              </span>
            ) : (
              <span className="badge badge-muted">尚未设置密钥</span>
            )}
            {canRotateRemote && (
              <span className="badge badge-purple">已在线 · 支持远程同步改密</span>
            )}
          </div>
        )}

        <div className="field">
          <label>端到端访问密钥（与被控机上的 Access Secret 一致）</label>
          <div className="secret-input-row">
            <input
              style={{ flex: 1, fontFamily: showPlain ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : undefined }}
              type={showPlain ? 'text' : 'password'}
              autoFocus
              disabled={rotating}
              placeholder={editOnly ? '留空保存则清除此设备的独立密钥' : '请输入连接密钥'}
              value={secret}
              onChange={(e) => {
                setSecret(e.target.value);
                setFeedback(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submit();
              }}
            />
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setShowPlain((v) => !v)}
              title={showPlain ? '隐藏密钥' : '明文显示密钥'}
              disabled={rotating}
            >
              {showPlain ? <EyeOff size={13} /> : <Eye size={13} />}
              {showPlain ? '隐藏' : '显示'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleCopy()}
              title="复制当前密钥"
              disabled={!secret.trim() || rotating}
            >
              {copied ? <Check size={13} color="#34d399" /> : <Copy size={13} />}
              {copied ? '已复制' : '复制'}
            </button>
          </div>

          {editOnly && (
            <div className="secret-quick-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleGenerate}
                disabled={rotating}
                title="生成 16 位随机高强度加密密钥"
              >
                <Sparkles size={12} color="#60a5fa" />
                随机生成新密钥
              </button>
              <span className="field-hint" style={{ margin: 0 }}>
                {canRotateRemote
                  ? '生成后可直接一键同步到远程电脑，无需去被控机手动改密'
                  : '未连接时生成的密钥可点「复制」粘贴到被控机上'}
              </span>
            </div>
          )}

          {!editOnly && (
            <div className="field-hint">
              此密钥将与被控机做端到端加密校验；以后想查看或改密可点设备卡片「⋯」或右键卡片。
            </div>
          )}
        </div>

        {editOnly && canRotateRemote && (
          <label className="sync-remote-toggle">
            <input
              type="checkbox"
              checked={syncToRemote}
              disabled={rotating || !secret.trim()}
              onChange={(e) => {
                setSyncToRemote(e.target.checked);
                setFeedback(null);
              }}
            />
            <div>
              <div style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
                同时同步修改远程主机密码
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                通过当前 E2EE 加密连接下发新密钥并写入远程配置，立即生效且不断开当前画面
              </div>
            </div>
          </label>
        )}

        {editOnly && !canRotateRemote && (
          <div className="field-hint" style={{ marginTop: 4 }}>
            提示：当前未连接该设备，保存后仅更新本机 Mac 记住的密钥；如需一键远程同步改密，请先连接设备后再点「修改设备密钥」。
          </div>
        )}

        {feedback && (
          <div
            className={`modal-feedback ${feedback.kind}`}
          >
            {feedback.text}
          </div>
        )}

        {!editOnly && (
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 12,
              color: 'var(--text-secondary)',
              cursor: 'pointer',
              marginTop: 8,
            }}
          >
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            记住此设备的连接密钥（下次点击直接连接）
          </label>
        )}

        <div className="modal-footer">
          <button className="btn" onClick={onClose} disabled={rotating}>取消</button>
          <button
            className="btn btn-primary"
            disabled={rotating || (!editOnly && !secret.trim()) || (editOnly && syncToRemote && !secret.trim())}
            onClick={() => void submit()}
          >
            {rotating ? (
              <>
                <RefreshCw size={12} className="spin" />
                正在同步...
              </>
            ) : editOnly ? (
              syncToRemote && canRotateRemote ? '保存并同步到远程' : '保存本机密钥'
            ) : (
              '立即连接'
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
