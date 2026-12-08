import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  Globe,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Unlock,
  Upload,
} from 'lucide-react';
import { VaultProbeRemoteInfo, VaultSyncApi } from '../lib/vault';

function generatePassphrase(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function formatSyncTime(ts: number): string {
  if (!ts || ts <= 0) return '尚未同步';
  try {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '刚刚';
  }
}

interface SyncSettingsPaneProps {
  vaultSync: VaultSyncApi;
  enabledRelayCount: number;
}

export const SyncSettingsPane: React.FC<SyncSettingsPaneProps> = ({ vaultSync, enabledRelayCount }) => {
  const { meta, unlocked, busy, relayResults, gdriveStatus } = vaultSync;

  const [passInput, setPassInput] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [pendingRemote, setPendingRemote] = useState<VaultProbeRemoteInfo | null>(null);
  const [changingPass, setChangingPass] = useState(false);
  const [newPassInput, setNewPassInput] = useState('');
  const [showNewPass, setShowNewPass] = useState(false);

  const [labelDraft, setLabelDraft] = useState(meta.clientLabel || '');
  useEffect(() => {
    setLabelDraft(meta.clientLabel || '');
  }, [meta.clientLabel]);

  const [gdClientId, setGdClientId] = useState(meta.gdriveClientId || '');
  const [gdClientSecret, setGdClientSecret] = useState(meta.gdriveClientSecret || '');
  const [showGdSecret, setShowGdSecret] = useState(false);
  const [showGdGuide, setShowGdGuide] = useState(false);

  const [restoreMode, setRestoreMode] = useState<'merge' | 'replace'>('merge');
  const [standalonePass, setStandalonePass] = useState('');
  const [showStandalonePass, setShowStandalonePass] = useState(false);

  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);

  useEffect(() => {
    if (meta.gdriveClientId && !gdClientId) setGdClientId(meta.gdriveClientId);
    if (meta.gdriveClientSecret && !gdClientSecret) setGdClientSecret(meta.gdriveClientSecret);
  }, [meta.gdriveClientId, meta.gdriveClientSecret, gdClientId, gdClientSecret]);

  const showMsg = (kind: 'ok' | 'err' | 'info', text: string) => setFeedback({ kind, text });

  const handleEnableOrUnlock = async (strategy: 'auto' | 'pull' | 'merge' | 'push' = 'auto') => {
    const p = passInput.trim();
    if (p.length < 4) {
      showMsg('err', '请输入至少 4 位同步主密码');
      return;
    }
    setFeedback(null);
    const res = await vaultSync.enableOrUnlock(p, strategy);
    if (!res.ok) {
      showMsg('err', res.error || '解锁或同步失败');
      return;
    }
    if (res.needsChoice && res.remote) {
      setPendingRemote(res.remote);
      showMsg('info', `检测到云端已有加密配置库 rev #${res.remote.rev}，请在下方选择同步策略。`);
      return;
    }
    setPendingRemote(null);
    setPassInput('');
    showMsg('ok', res.message || '已开启端到端加密自动同步');
  };

  const handleChangePass = async () => {
    const p = newPassInput.trim();
    if (p.length < 4) {
      showMsg('err', '新同步主密码至少需要 4 位字符');
      return;
    }
    const res = await vaultSync.changePassphrase(p);
    if (res.ok) {
      setChangingPass(false);
      setNewPassInput('');
      showMsg('ok', res.message || '同步主密码已更新');
    } else {
      showMsg('err', res.error || '修改同步主密码失败');
    }
  };

  const handleSyncNow = async () => {
    setFeedback(null);
    const res = await vaultSync.syncNow();
    if (res.ok) showMsg('ok', res.message || '同步完成');
    else showMsg('err', res.error || '同步失败');
  };

  const handleConnectGDrive = async () => {
    if (!gdClientId.trim()) {
      showMsg('err', '请先填写 Google OAuth 客户端 ID (Client ID)');
      setShowGdGuide(true);
      return;
    }
    showMsg('info', '正在打开浏览器进行 Gmail 授权，请在浏览器中完成确认...');
    const res = await vaultSync.connectGDrive(gdClientId.trim(), gdClientSecret.trim());
    if (res.ok) {
      showMsg('ok', `已成功连接 Google 云盘${res.email ? `（${res.email}）` : ''}`);
    } else {
      showMsg('err', res.error || 'Google 云盘授权失败');
    }
  };

  const effectiveManualPass = () => (unlocked ? '' : standalonePass.trim() || passInput.trim());

  const handleBackupGDrive = async () => {
    const res = await vaultSync.backupToGDriveNow(effectiveManualPass() || undefined);
    if (res.ok) showMsg('ok', res.message || '已备份到 Google 云盘');
    else showMsg('err', res.error || '备份到 Google 云盘失败');
  };

  const handleRestoreGDrive = async () => {
    const pass = standalonePass.trim() || passInput.trim();
    if (!unlocked && !pass) {
      showMsg('err', '请先在下方「解密/加密密码」输入框填写同步主密码，再点恢复');
      return;
    }
    const res = await vaultSync.restoreFromGDrive(pass || (await window.wangcontrol?.vaultSecretGet?.('sync_passphrase')) || '', restoreMode);
    if (res.ok) showMsg('ok', res.message || '已从 Google 云盘恢复配置');
    else showMsg('err', res.error || '从 Google 云盘恢复失败');
  };

  const handleExportFile = async () => {
    const res = await vaultSync.exportVaultFile(effectiveManualPass() || undefined);
    if (res.canceled) return;
    if (res.ok) showMsg('ok', res.message || '已导出加密配置备份');
    else showMsg('err', res.error || '导出失败');
  };

  const handleImportFile = async () => {
    const pass = standalonePass.trim() || passInput.trim() || (unlocked ? (await window.wangcontrol?.vaultSecretGet?.('sync_passphrase')) || '' : '');
    if (!pass) {
      showMsg('err', '请先在下方「解密/加密密码」输入框填写该备份文件的同步主密码');
      return;
    }
    const res = await vaultSync.importVaultFile(pass, restoreMode);
    if (res.canceled) return;
    if (res.ok) showMsg('ok', res.message || '导入成功');
    else showMsg('err', res.error || '导入失败');
  };

  const handleBackupMirror = async () => {
    const res = await vaultSync.backupToMirrorNow(effectiveManualPass() || undefined);
    if (res.ok) showMsg('ok', res.message || '已双写到本地云盘目录');
    else showMsg('err', res.error || '双写失败');
  };

  const handleRestoreMirror = async () => {
    const pass = standalonePass.trim() || passInput.trim() || (unlocked ? (await window.wangcontrol?.vaultSecretGet?.('sync_passphrase')) || '' : '');
    if (!pass) {
      showMsg('err', '请先填写解密主密码，再从本地云盘目录恢复');
      return;
    }
    const res = await vaultSync.restoreFromMirror(pass, restoreMode);
    if (res.ok) showMsg('ok', res.message || '已从本地云盘目录恢复');
    else showMsg('err', res.error || '恢复失败');
  };

  const statusTone = meta.enabled && unlocked ? 'badge-green' : meta.enabled ? 'badge-amber' : 'badge-muted';
  const statusText =
    meta.enabled && unlocked
      ? `自动同步中 · rev #${meta.lastRev || 0}`
      : meta.enabled
      ? '已开启 · 待解锁'
      : '未开启自动同步';

  return (
    <>
      {feedback && (
        <div
          className={`modal-feedback ${feedback.kind === 'err' ? 'err' : feedback.kind === 'ok' ? 'ok' : ''}`}
          style={{ marginTop: 0, marginBottom: 12 }}
        >
          {feedback.text}
        </div>
      )}

      {/* Card 1: E2EE Master Passphrase & Multi-Relay Real-Time Auto-Sync */}
      <div className="settings-group-card">
        <div className="settings-card-header" style={{ marginBottom: 8 }}>
          <div className="settings-group-title" style={{ marginBottom: 0 }}>
            <ShieldCheck size={14} color="#34d399" />
            <span>端到端加密自动同步（Mac ↔ Win 秒级实时互推）</span>
          </div>
          <span className={`badge ${statusTone}`} style={{ fontVariantNumeric: 'tabular-nums' }}>
            {statusText}
          </span>
        </div>

        <div className="field-hint" style={{ marginTop: 0, marginBottom: 10, lineHeight: 1.55 }}>
          本地使用 <b>PBKDF2-SHA256 (310,000 次) + AES-256-GCM</b> 加密全部中转节点、主机密钥、手动主机、分组排序、大屏设置与内网穿透书签；中转 VPS 与 Google 云盘仅存密文，绝不触碰明文。本机解锁状态安全保存在系统钥匙串 / Windows DPAPI 中。
        </div>

        {meta.enabled && unlocked ? (
          <>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr auto',
                gap: 10,
                alignItems: 'center',
                padding: '10px 12px',
                borderRadius: 10,
                background: 'rgba(15, 23, 42, 0.45)',
                border: '1px solid rgba(148, 163, 184, 0.14)',
                marginBottom: 10,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: '#e2e8f0', fontVariantNumeric: 'tabular-nums' }}>
                  当前版本 rev #{meta.lastRev || 0} · 上次同步：{formatSyncTime(meta.lastSyncAt)}
                </div>
                <div
                  style={{
                    fontSize: 11.5,
                    color: 'var(--text-secondary)',
                    marginTop: 2,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  最近变更来源：{meta.lastUpdatedBy || meta.clientLabel}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  style={{ width: 92, justifyContent: 'center' }}
                  disabled={busy}
                  onClick={() => void handleSyncNow()}
                >
                  <RefreshCw size={12} className={busy ? 'spin' : ''} />
                  {busy ? '同步中' : '立即同步'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => setChangingPass((v) => !v)}
                >
                  <KeyRound size={12} />
                  改主密码
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  title="清除本机钥匙串中的主密码并暂停自动同步"
                  onClick={() => {
                    void vaultSync.lockSync(true);
                    showMsg('info', '已暂停自动同步并清除本机记忆的主密码');
                  }}
                >
                  <Lock size={12} />
                  暂停
                </button>
              </div>
            </div>

            {changingPass && (
              <div className="field" style={{ marginBottom: 10 }}>
                <label>输入新的同步主密码（会立即重新加密并推送到所有同步目标）</label>
                <div className="secret-input-row">
                  <input
                    style={{ flex: 1 }}
                    type={showNewPass ? 'text' : 'password'}
                    value={newPassInput}
                    onChange={(e) => setNewPassInput(e.target.value)}
                    placeholder="至少 4 位强密码"
                  />
                  <button type="button" className="btn btn-sm" onClick={() => setShowNewPass((v) => !v)}>
                    {showNewPass ? <EyeOff size={12} /> : <Eye size={12} />}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy || newPassInput.trim().length < 4}
                    onClick={() => void handleChangePass()}
                  >
                    确认修改
                  </button>
                </div>
              </div>
            )}

            <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', marginBottom: 10 }}>
              <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                <label>本机标识名（用于识别是谁更新了云端配置）</label>
                <input
                  value={labelDraft}
                  onChange={(e) => setLabelDraft(e.target.value)}
                  onBlur={() => {
                    const clean = labelDraft.trim();
                    if (clean && clean !== meta.clientLabel) {
                      vaultSync.updateMeta({ clientLabel: clean });
                    }
                  }}
                  placeholder="如 MacBook-Pro (macOS)"
                />
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={meta.autoRelay}
                  onChange={(e) => vaultSync.updateMeta({ autoRelay: e.target.checked })}
                />
                <span>
                  自动镜像到全部已启用中转 VPS（当前 {enabledRelayCount} 台 · 支持 WebSocket 秒级热同步）
                </span>
              </label>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 12.5,
                  cursor: gdriveStatus.connected ? 'pointer' : 'not-allowed',
                  opacity: gdriveStatus.connected ? 1 : 0.6,
                }}
              >
                <input
                  type="checkbox"
                  checked={meta.autoGDrive && gdriveStatus.connected}
                  disabled={!gdriveStatus.connected}
                  onChange={(e) => vaultSync.updateMeta({ autoGDrive: e.target.checked })}
                />
                <span>配置变更时顺手自动备份到 Google 云盘{gdriveStatus.email ? `（${gdriveStatus.email}）` : '（需下方先登录）'}</span>
              </label>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 12.5,
                  cursor: meta.mirrorDir ? 'pointer' : 'not-allowed',
                  opacity: meta.mirrorDir ? 1 : 0.6,
                }}
              >
                <input
                  type="checkbox"
                  checked={meta.autoMirrorDir && Boolean(meta.mirrorDir)}
                  disabled={!meta.mirrorDir}
                  onChange={(e) => vaultSync.updateMeta({ autoMirrorDir: e.target.checked })}
                />
                <span>配置变更时自动双写到本地云盘同步目录{meta.mirrorDir ? '' : '（需下方先选目录）'}</span>
              </label>
            </div>

            {relayResults.length > 0 && (
              <div className="vps-relay-pill-list" style={{ marginTop: 6 }}>
                <span className="vps-relay-pill-label">中转镜像状态：</span>
                {relayResults.map((r) => (
                  <span
                    key={r.relayId}
                    className={`badge ${
                      r.status === 'ok'
                        ? 'badge-green'
                        : r.status === 'unsupported'
                        ? 'badge-amber'
                        : r.status === 'empty'
                        ? 'badge-blue'
                        : 'badge-muted'
                    }`}
                    title={r.error || `rev #${r.rev || 0}`}
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {r.relayName} ·{' '}
                    {r.status === 'ok'
                      ? `rev #${r.rev}`
                      : r.status === 'unsupported'
                      ? '需升级中转'
                      : r.status === 'empty'
                      ? '空仓'
                      : '离线'}
                  </span>
                ))}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="field" style={{ marginBottom: 8 }}>
              <label>设置或输入同步主密码（Mac 与 Windows 填同一密码即可自动互通）</label>
              <div className="secret-input-row">
                <input
                  style={{
                    flex: 1,
                    fontFamily: showPass ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : undefined,
                  }}
                  type={showPass ? 'text' : 'password'}
                  value={passInput}
                  onChange={(e) => setPassInput(e.target.value)}
                  placeholder="至少 4 位强密码（如常用主密码或点右侧随机生成）"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !busy) void handleEnableOrUnlock('auto');
                  }}
                />
                <button type="button" className="btn btn-sm" onClick={() => setShowPass((v) => !v)}>
                  {showPass ? <EyeOff size={12} /> : <Eye size={12} />}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  title="随机生成高强度主密码"
                  onClick={() => {
                    setPassInput(generatePassphrase());
                    setShowPass(true);
                  }}
                >
                  <Sparkles size={12} color="#34d399" />
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  style={{ width: 118, justifyContent: 'center' }}
                  disabled={busy || passInput.trim().length < 4}
                  onClick={() => void handleEnableOrUnlock('auto')}
                >
                  <Unlock size={12} />
                  {busy ? '检测中...' : '开启 / 解锁'}
                </button>
              </div>
            </div>

            {pendingRemote && (
              <div
                style={{
                  marginTop: 10,
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'rgba(37, 99, 235, 0.14)',
                  border: '1px solid rgba(96, 165, 250, 0.35)',
                }}
              >
                <div style={{ fontSize: 12.5, fontWeight: 600, color: '#93c5fd', marginBottom: 4 }}>
                  检测到云端已有加密配置库（rev #{pendingRemote.rev} · 来源：{pendingRemote.updatedBy}）
                </div>
                <div style={{ fontSize: 11.5, color: '#cbd5e1', marginBottom: 8, fontVariantNumeric: 'tabular-nums' }}>
                  更新时间：{formatSyncTime(pendingRemote.updatedAt)}
                  {pendingRemote.summary
                    ? ` · 含 ${pendingRemote.summary.relay_count} 台中转 / ${pendingRemote.summary.secret_count} 条主机密钥 / ${pendingRemote.summary.tunnel_count} 条穿透书签`
                    : ''}
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() => void handleEnableOrUnlock('merge')}
                  >
                    智能合并（推荐，保留双方密钥）
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => void handleEnableOrUnlock('pull')}
                  >
                    以云端完整覆盖本机
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => void handleEnableOrUnlock('push')}
                  >
                    以本机覆盖云端
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Card 2: Google Drive OAuth2 Backup & Restore */}
      <div className="settings-group-card">
        <div className="settings-card-header" style={{ marginBottom: 8 }}>
          <div className="settings-group-title" style={{ marginBottom: 0 }}>
            <Cloud size={14} color="#60a5fa" />
            <span>Google 云盘备份与恢复（Gmail 登录授权）</span>
          </div>
          <span className={`badge ${gdriveStatus.connected ? 'badge-green' : 'badge-muted'}`}>
            {gdriveStatus.connected ? '已连接' : '未连接'}
          </span>
        </div>

        <div className="field-hint" style={{ marginTop: 0, marginBottom: 10, lineHeight: 1.5 }}>
          仅申请 Google <b>drive.file</b> 最小权限（只读写 WANG Control 自己生成的加密文件 <code>wangcontrol-vault.wangvault</code>，无法查看你云盘内任何其他文件）。换全新电脑时可免填中转地址，直接登录 Gmail 输主密码一键恢复！
        </div>

        {gdriveStatus.connected ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              padding: '9px 12px',
              borderRadius: 10,
              background: 'rgba(16, 185, 129, 0.08)',
              border: '1px solid rgba(52, 211, 153, 0.25)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
              <CheckCircle2 size={14} color="#34d399" style={{ flexShrink: 0 }} />
              <span
                style={{
                  fontSize: 12.5,
                  color: '#e2e8f0',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {gdriveStatus.email || '已授权 Google 账号'}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={() => void handleBackupGDrive()}
              >
                <Upload size={12} />
                立即备份
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void handleRestoreGDrive()}
              >
                <Download size={12} />
                从云盘恢复
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => {
                  void vaultSync.disconnectGDrive();
                  showMsg('info', '已断开 Google 云盘授权');
                }}
              >
                断开账号
              </button>
            </div>
          </div>
        ) : (
          <>
            <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
              <div className="field" style={{ flex: 1.35, marginBottom: 0 }}>
                <label>Google OAuth 客户端 ID (Client ID)</label>
                <input
                  value={gdClientId}
                  onChange={(e) => setGdClientId(e.target.value)}
                  placeholder="xxxxxx.apps.googleusercontent.com"
                  style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11.5 }}
                />
              </div>
              <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                <label>客户端密钥 (Client Secret)</label>
                <div className="secret-input-row">
                  <input
                    style={{ flex: 1, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11.5 }}
                    type={showGdSecret ? 'text' : 'password'}
                    value={gdClientSecret}
                    onChange={(e) => setGdClientSecret(e.target.value)}
                    placeholder="GOCSPX-..."
                  />
                  <button type="button" className="btn btn-sm" onClick={() => setShowGdSecret((v) => !v)}>
                    {showGdSecret ? <EyeOff size={12} /> : <Eye size={12} />}
                  </button>
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowGdGuide((v) => !v)}
              >
                {showGdGuide ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                2 分钟免费获取自有 Google OAuth 凭证指引
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || !gdClientId.trim()}
                onClick={() => void handleConnectGDrive()}
              >
                <Globe size={12} />
                {busy ? '等待浏览器授权...' : '使用 Google 账号登录授权'}
              </button>
            </div>

            {showGdGuide && (
              <div
                style={{
                  marginTop: 10,
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'rgba(15, 23, 42, 0.5)',
                  border: '1px solid rgba(148, 163, 184, 0.16)',
                  fontSize: 11.5,
                  color: '#cbd5e1',
                  lineHeight: 1.65,
                }}
              >
                <div>1. 打开 Google Cloud 控制台新建免费项目，并在「API 和服务 → 库」中启用 <b>Google Drive API</b>。</div>
                <div>2. 进入「OAuth 同意屏幕」选 <b>外部</b>，填写应用名后点 <b>发布应用（生产模式）</b>（仅用最小权限，免费免审核，且永久不 7 天过期）。</div>
                <div>3. 进入「凭据 → 创建凭据 → OAuth 客户端 ID」，应用类型选 <b>桌面应用（Desktop app）</b>。</div>
                <div>4. 复制生成的 <b>客户端 ID</b> 和 <b>客户端密钥</b> 填到上方即可（该凭证也会随配置库同步，第二台电脑无需再填）。</div>
                <div style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      void window.wangcontrol?.openExternalUrl?.('https://console.cloud.google.com/apis/credentials')
                    }
                  >
                    <ExternalLink size={12} />
                    打开 Google Cloud 凭据控制台
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Card 3: Local Cloud Folder Auto-Mirror & Offline .wangvault Export/Import */}
      <div className="settings-group-card">
        <div className="settings-group-title" style={{ marginBottom: 6 }}>
          <FolderOpen size={14} color="#fb923c" />
          <span>本地网盘目录自动双写 & 离线加密文件备份（.wangvault）</span>
        </div>
        <div className="field-hint" style={{ marginTop: 0, marginBottom: 10, lineHeight: 1.5 }}>
          免登录、永不过期：可将本机 Google Drive 桌面版 / iCloud Drive / OneDrive 目录设为镜像文件夹，每次配置变动自动写入加密文件；也可随时手动导出/导入 <code>.wangvault</code> 备份文件。
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 }}>
          <div
            style={{
              flex: 1,
              minWidth: 0,
              padding: '6px 10px',
              borderRadius: 8,
              background: 'rgba(15, 23, 42, 0.5)',
              border: '1px solid rgba(148, 163, 184, 0.16)',
              fontSize: 11.5,
              color: meta.mirrorDir ? '#e2e8f0' : 'var(--text-secondary)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
            }}
            title={meta.mirrorDir || '尚未选择本地镜像目录'}
          >
            {meta.mirrorDir || '尚未选择自动双写目录（如 iCloud Drive / Google Drive 文件夹）'}
          </div>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() => {
              void vaultSync.pickMirrorDir().then((r) => {
                if (r.ok && r.dirPath) showMsg('ok', `已设定自动双写目录：${r.dirPath}`);
              });
            }}
          >
            <FolderOpen size={12} />
            选择目录
          </button>
          {meta.mirrorDir && (
            <>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleBackupMirror()}>
                立即双写
              </button>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleRestoreMirror()}>
                从此目录恢复
              </button>
            </>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            flexWrap: 'wrap',
            paddingTop: 8,
            borderTop: '1px solid rgba(148, 163, 184, 0.12)',
          }}
        >
          {!unlocked && (
            <div className="secret-input-row" style={{ flex: 1, minWidth: 180 }}>
              <input
                style={{ flex: 1 }}
                type={showStandalonePass ? 'text' : 'password'}
                value={standalonePass}
                onChange={(e) => setStandalonePass(e.target.value)}
                placeholder="加密 / 解密密码（未解锁同步时填写）"
              />
              <button type="button" className="btn btn-sm" onClick={() => setShowStandalonePass((v) => !v)}>
                {showStandalonePass ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            </div>
          )}
          <select
            className="select-sm"
            value={restoreMode}
            onChange={(e) => setRestoreMode(e.target.value as 'merge' | 'replace')}
            title="恢复或导入时的合并策略"
            style={{ width: 132 }}
          >
            <option value="merge">恢复策略：智能合并</option>
            <option value="replace">恢复策略：完整覆盖</option>
          </select>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleExportFile()}>
            <Upload size={12} />
            导出加密文件
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void handleImportFile()}>
            <Download size={12} />
            导入加密文件
          </button>
        </div>
      </div>
    </>
  );
};
