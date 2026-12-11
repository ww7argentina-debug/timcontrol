import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Globe,
  Home,
  Lock,
  Network,
  RefreshCw,
} from 'lucide-react';
import { DeviceInfo } from '../lib/protocol';
import { ElectronWebviewElement } from '../types';

export interface EmbeddedWebSession {
  ruleId: string;
  label: string;
  target: string;
  localUrl: string;
}

export interface QuickWebTargetItem {
  id: string;
  shortLabel: string;
  title: string;
  running: boolean;
}

interface EmbeddedWebViewProps {
  active: boolean;
  connected: boolean;
  device: DeviceInfo;
  isUnraid: boolean;
  webSession: EmbeddedWebSession | null;
  quickTargets: QuickWebTargetItem[];
  starting: boolean;
  error?: string;
  onSelectQuickTarget: (ruleId: string) => void;
  onRetryStart: () => void;
  onOpenExternal: () => void;
  onGoTunnelSettings: () => void;
}

export const EmbeddedWebView: React.FC<EmbeddedWebViewProps> = ({
  active,
  connected,
  device,
  isUnraid,
  webSession,
  quickTargets,
  starting,
  error,
  onSelectQuickTarget,
  onRetryStart,
  onOpenExternal,
  onGoTunnelSettings,
}) => {
  const wvRef = useRef<ElectronWebviewElement | null>(null);
  const [loading, setLoading] = useState(false);
  const [pageTitle, setPageTitle] = useState('');
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);

  useEffect(() => {
    const wv = wvRef.current;
    if (!wv) return;
    const onStart = () => setLoading(true);
    const onStop = () => {
      setLoading(false);
      try {
        setCanBack(Boolean(wv.canGoBack?.()));
        setCanForward(Boolean(wv.canGoForward?.()));
      } catch {
        // ignore before dom-ready
      }
    };
    const onTitle = (ev: Event) => {
      const t = (ev as Event & { title?: string }).title;
      if (t) setPageTitle(t);
    };
    wv.addEventListener('did-start-loading', onStart);
    wv.addEventListener('did-stop-loading', onStop);
    wv.addEventListener('did-fail-load', onStop);
    wv.addEventListener('page-title-updated', onTitle);
    return () => {
      wv.removeEventListener('did-start-loading', onStart);
      wv.removeEventListener('did-stop-loading', onStop);
      wv.removeEventListener('did-fail-load', onStop);
      wv.removeEventListener('page-title-updated', onTitle);
    };
  }, [webSession?.localUrl]);

  useEffect(() => {
    if (!webSession) {
      setPageTitle('');
      setLoading(false);
      setCanBack(false);
      setCanForward(false);
    }
  }, [webSession]);

  return (
    <div className="embedded-web-shell" style={{ display: active ? 'flex' : 'none' }}>
      <div className="embedded-web-bar">
        <div className="embedded-web-nav">
          <button
            type="button"
            className="btn btn-sm btn-icon"
            disabled={!webSession || !canBack}
            onClick={() => wvRef.current?.goBack?.()}
            title="后退"
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            className="btn btn-sm btn-icon"
            disabled={!webSession || !canForward}
            onClick={() => wvRef.current?.goForward?.()}
            title="前进"
          >
            <ArrowRight size={13} />
          </button>
          <button
            type="button"
            className="btn btn-sm btn-icon"
            disabled={!webSession}
            onClick={() => wvRef.current?.reload?.()}
            title="刷新当前网页"
          >
            <RefreshCw size={12} className={loading ? 'spin' : ''} />
          </button>
          <button
            type="button"
            className="btn btn-sm btn-icon"
            disabled={!webSession}
            onClick={() => {
              if (wvRef.current && webSession) {
                wvRef.current.src = webSession.localUrl;
              }
            }}
            title="回到后台首页"
          >
            <Home size={12} />
          </button>
        </div>

        <div className="embedded-web-addr">
          <Lock size={11} color="#34d399" style={{ flexShrink: 0 }} />
          <span className="embedded-web-addr-title">
            {webSession ? webSession.label : isUnraid ? `${device.name} · UNRAID 管理网页` : `${device.name} · 内网网页`}
          </span>
          {webSession && (
            <span className="embedded-web-addr-target">
              {webSession.target}
              {pageTitle ? ` · ${pageTitle}` : ''}
            </span>
          )}
        </div>

        {quickTargets.length > 0 && (
          <div className="embedded-web-quick">
            {quickTargets.slice(0, 3).map((qt) => {
              const isCur = webSession?.ruleId === qt.id;
              return (
                <button
                  key={qt.id}
                  type="button"
                  className={`embedded-web-quick-pill ${isCur ? 'active' : ''}`}
                  title={qt.title}
                  disabled={!connected}
                  onClick={() => onSelectQuickTarget(qt.id)}
                >
                  {qt.running && <span className="embedded-web-quick-dot" />}
                  <span>{qt.shortLabel}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="embedded-web-actions">
          {webSession && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={onOpenExternal}
              title={`在系统默认浏览器中打开 ${webSession.localUrl}`}
            >
              <ExternalLink size={12} />
              <span>浏览器打开</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={onGoTunnelSettings}
            title="查看或新增更多内网端口转发（路由器 / 光猫 / Docker）"
          >
            <Network size={12} />
            <span>穿透管理</span>
          </button>
        </div>
      </div>

      <div className="embedded-web-stage">
        {webSession ? (
          <webview
            key={webSession.localUrl}
            ref={wvRef as unknown as React.RefObject<HTMLWebViewElement>}
            src={webSession.localUrl}
            partition={`persist:webui-${device.id}`}
            allowpopups={'true' as unknown as boolean}
            className="embedded-webview"
          />
        ) : (
          <div className="embedded-web-placeholder">
            <Globe size={34} color={isUnraid ? '#fb923c' : '#60a5fa'} />
            <div className="embedded-web-placeholder-title">
              {starting
                ? '正在通过端到端加密隧道连接管理网页...'
                : error
                ? '无法打开内网管理网页'
                : isUnraid
                ? `准备打开「${device.name}」的 UNRAID 管理网页`
                : '尚未选择要内置浏览的内网网页'}
            </div>
            <div className="embedded-web-placeholder-sub">
              {error
                ? error
                : '网页流量全程经由 WANG Control 加密隧道直达对方局域网，自动记住每台主机登录态，且不受系统代理影响。'}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!connected || starting}
                onClick={onRetryStart}
              >
                <RefreshCw size={12} className={starting ? 'spin' : ''} />
                <span>{starting ? '正在连接...' : isUnraid ? '立即打开 UNRAID 后台' : '打开默认内网网页'}</span>
              </button>
              <button type="button" className="btn btn-sm" onClick={onGoTunnelSettings}>
                <Network size={12} />
                <span>选择其他内网服务</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
