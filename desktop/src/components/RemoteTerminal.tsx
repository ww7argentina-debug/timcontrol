import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  CheckSquare,
  ClipboardPaste,
  Copy,
  Eraser,
  Plus,
  RotateCw,
  Scissors,
  Terminal as TerminalIcon,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { WangControlSession } from '../lib/connection';
import { base64ToBytes, bytesToBase64 } from '../lib/protocol';

interface RemoteTerminalProps {
  session: WangControlSession | null;
  connected: boolean;
  active: boolean;
  termId: string;
  remoteOS?: string;
  registerListener: (fn: (id: string, dataB64: string) => void) => () => void;
  registerCloseListener: (fn: (id: string, reason: string) => void) => () => void;
}

type PaneStatus = 'idle' | 'running' | 'exited' | 'disconnected';

interface TermPane {
  key: string;
  backendId: string;
  title: string;
  shell: string;
  status: PaneStatus;
  exitReason?: string;
  restartCount: number;
}

interface ContextMenuState {
  x: number;
  y: number;
  hasSelection: boolean;
}

async function readClipboardText(): Promise<string> {
  try {
    if (window.wangcontrol?.readClipboard) {
      return (await window.wangcontrol.readClipboard()) || '';
    }
  } catch {
    // fallback below
  }
  try {
    if (navigator.clipboard?.readText) {
      return (await navigator.clipboard.readText()) || '';
    }
  } catch {
    // ignore
  }
  return '';
}

async function writeClipboardText(text: string): Promise<void> {
  if (!text) return;
  try {
    if (window.wangcontrol?.writeClipboard) {
      await window.wangcontrol.writeClipboard(text);
      return;
    }
  } catch {
    // fallback below
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    }
  } catch {
    // ignore
  }
}

interface TerminalInstanceProps {
  pane: TermPane;
  visible: boolean;
  connected: boolean;
  session: WangControlSession | null;
  isMac: boolean;
  isWinRemote: boolean;
  registerListener: (fn: (id: string, dataB64: string) => void) => () => void;
  onRequestRestart: (paneKey: string) => void;
  onRequestClose: (paneKey: string) => void;
  onOpenContextMenu: (e: React.MouseEvent<HTMLDivElement>, term: Terminal | null) => void;
  onRegisterTermHandle: (paneKey: string, term: Terminal | null) => void;
  onMarkRunning: (paneKey: string, backendId: string) => void;
}

const TerminalInstance: React.FC<TerminalInstanceProps> = ({
  pane,
  visible,
  connected,
  session,
  isMac,
  isWinRemote,
  registerListener,
  onRequestRestart,
  onRequestClose,
  onOpenContextMenu,
  onRegisterTermHandle,
  onMarkRunning,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const openedBackendIdRef = useRef<string>('');
  const encoderRef = useRef(new TextEncoder());
  const decoderRef = useRef(new TextDecoder());

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const paneRef = useRef(pane);
  paneRef.current = pane;

  // Mount xterm once per terminal tab so switching tabs preserves scrollback & live output
  useEffect(() => {
    if (!containerRef.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"JetBrains Mono", Menlo, Monaco, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.25,
      theme: {
        background: '#090d16',
        foreground: '#e2e8f0',
        cursor: '#60a5fa',
        selectionBackground: 'rgba(59,130,246,0.35)',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    try {
      fit.fit();
    } catch {
      // ignore initial hidden fit
    }

    termRef.current = term;
    fitRef.current = fit;
    onRegisterTermHandle(pane.key, term);

    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.type !== 'keydown') return true;
      const key = ev.key.toLowerCase();
      if (isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        if (key === 'c' && term.hasSelection()) {
          const sel = term.getSelection();
          if (sel) {
            void writeClipboardText(sel);
            term.clearSelection();
          }
          return false;
        }
        if (key === 'x' && term.hasSelection()) {
          const sel = term.getSelection();
          if (sel) {
            void writeClipboardText(sel);
            term.clearSelection();
            const s = sessionRef.current;
            if (s && paneRef.current.status === 'running') {
              s.sendTermData(paneRef.current.backendId, bytesToBase64(encoderRef.current.encode('\x15')));
            }
          }
          return false;
        }
        if (key === 'v') {
          void readClipboardText().then((txt) => {
            if (txt) term.paste(txt);
          });
          return false;
        }
        if (key === 'a') {
          term.selectAll();
          return false;
        }
        if (key === 'k') {
          term.clear();
          const cur = paneRef.current;
          const s = sessionRef.current;
          if (s && cur.status === 'running' && isWinRemote && cur.shell.toLowerCase() !== 'cmd') {
            s.sendTermData(cur.backendId, bytesToBase64(encoderRef.current.encode('\x0c')));
          }
          return false;
        }
      }
      if (!isMac && ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey) {
        if (key === 'c' && term.hasSelection()) {
          const sel = term.getSelection();
          if (sel) {
            void writeClipboardText(sel);
            term.clearSelection();
          }
          return false;
        }
        if (key === 'x' && term.hasSelection()) {
          const sel = term.getSelection();
          if (sel) {
            void writeClipboardText(sel);
            term.clearSelection();
            const s = sessionRef.current;
            if (s && paneRef.current.status === 'running') {
              s.sendTermData(paneRef.current.backendId, bytesToBase64(encoderRef.current.encode('\x15')));
            }
          }
          return false;
        }
        if (key === 'v') {
          void readClipboardText().then((txt) => {
            if (txt) term.paste(txt);
          });
          return false;
        }
      }
      return true;
    });

    const disposable = term.onData((data) => {
      const cur = paneRef.current;
      // Pressing Enter in an exited shell cleanly restarts it
      if (cur.status === 'exited' && (data === '\r' || data === '\n')) {
        onRequestRestart(cur.key);
        return;
      }
      const s = sessionRef.current;
      if (s && cur.status === 'running') {
        s.sendTermData(cur.backendId, bytesToBase64(encoderRef.current.encode(data)));
      }
    });

    const refit = () => {
      try {
        fit.fit();
        const cur = paneRef.current;
        const s = sessionRef.current;
        if (s && openedBackendIdRef.current === cur.backendId && cur.status === 'running') {
          s.resizeTerminal(cur.backendId, term.cols, term.rows);
        }
      } catch {
        // ignore
      }
    };
    window.addEventListener('resize', refit);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => refit());
      ro.observe(containerRef.current);
    }

    return () => {
      window.removeEventListener('resize', refit);
      ro?.disconnect();
      disposable.dispose();
      onRegisterTermHandle(pane.key, null);
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      openedBackendIdRef.current = '';
    };
  }, [pane.key, isMac, isWinRemote, onRegisterTermHandle, onRequestRestart]);

  // Pipe matching backend stream data into this xterm instance
  useEffect(() => {
    const unsubData = registerListener((id, b64) => {
      if (id !== paneRef.current.backendId || !termRef.current) return;
      try {
        const bytes = base64ToBytes(b64);
        termRef.current.write(decoderRef.current.decode(bytes, { stream: true }));
      } catch {
        // ignore
      }
    });
    return () => unsubData();
  }, [registerListener]);

  // Write friendly notice when this pane exits naturally
  const prevStatusRef = useRef<PaneStatus>(pane.status);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = pane.status;
    if (pane.status === 'exited' && prev !== 'exited' && termRef.current) {
      termRef.current.writeln(
        `\r\n\x1b[33m[终端会话已结束${pane.exitReason ? `: ${pane.exitReason}` : ''}] — 按 Enter 或点击上方「重启」可重新开启\x1b[0m`
      );
    } else if (pane.status === 'disconnected' && prev === 'running' && termRef.current) {
      openedBackendIdRef.current = '';
      termRef.current.writeln('\r\n\x1b[33m[主机连接已断开，等待自动重连后恢复终端...]\x1b[0m');
    }
  }, [pane.status, pane.exitReason]);

  // Open or restart remote shell whenever connected + visible + backendId hasn't been opened yet
  useEffect(() => {
    if (!connected || !session || !termRef.current || !fitRef.current) return;
    if (pane.status === 'exited') return;
    if (!visible && pane.status === 'idle') return;

    const timer = window.setTimeout(() => {
      const term = termRef.current;
      const fit = fitRef.current;
      if (!term || !fit) return;
      try {
        fit.fit();
      } catch {
        // ignore
      }
      if (openedBackendIdRef.current !== pane.backendId) {
        openedBackendIdRef.current = pane.backendId;
        if (pane.restartCount > 0) {
          term.reset();
          term.writeln('\x1b[36m[WANG Control] 正在重启远程管理员终端 (E2EE)...\x1b[0m\r\n');
        } else if (pane.status === 'disconnected') {
          term.writeln('\x1b[36m[WANG Control] 连接已恢复，正在重新打开远程终端...\x1b[0m\r\n');
        } else {
          term.reset();
          term.writeln('\x1b[36m[WANG Control] 正在打开远程管理员终端 (E2EE)...\x1b[0m\r\n');
        }
        session.openTerminal(pane.backendId, term.cols || 100, term.rows || 30, pane.shell);
        onMarkRunning(pane.key, pane.backendId);
      } else if (visible) {
        session.resizeTerminal(pane.backendId, term.cols, term.rows);
      }
      if (visible) {
        term.focus();
      }
    }, 55);
    return () => clearTimeout(timer);
  }, [visible, connected, session, pane.key, pane.backendId, pane.shell, pane.status, pane.restartCount, onMarkRunning]);

  return (
    <div className="terminal-pane" style={{ display: visible ? 'flex' : 'none' }}>
      {pane.status === 'exited' && (
        <div className="terminal-status-banner is-exited">
          <span className="terminal-status-text">
            当前终端进程已退出{pane.exitReason ? `（${pane.exitReason}）` : ''}
          </span>
          <div className="terminal-status-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary terminal-banner-btn"
              onClick={() => onRequestRestart(pane.key)}
            >
              <RotateCw size={12} />
              重新启动
            </button>
            <button
              type="button"
              className="btn btn-sm terminal-banner-btn"
              onClick={() => onRequestClose(pane.key)}
            >
              <X size={12} />
              关闭标签
            </button>
          </div>
        </div>
      )}
      <div
        ref={containerRef}
        className="terminal-canvas-host"
        onContextMenu={(e) => onOpenContextMenu(e, termRef.current)}
      />
    </div>
  );
};

export const RemoteTerminal: React.FC<RemoteTerminalProps> = ({
  session,
  connected,
  active,
  termId,
  remoteOS = 'windows',
  registerListener,
  registerCloseListener,
}) => {
  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);
  const isWinRemote = remoteOS === 'windows';

  const paneSeqRef = useRef(1);
  const backendSeqRef = useRef(1);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const termHandlesRef = useRef<Map<string, Terminal>>(new Map());
  const menuRef = useRef<HTMLDivElement | null>(null);
  const encoderRef = useRef(new TextEncoder());

  const makeBackendId = useCallback(() => {
    const n = backendSeqRef.current++;
    return `${termId}-s${n}`;
  }, [termId]);

  const defaultShellTitle = useCallback(
    (shell: string, num: number) => {
      const sh = shell.toLowerCase();
      if (sh === 'cmd') return `CMD ${num}`;
      if (isWinRemote) return `PowerShell ${num}`;
      if (sh === 'sh') return `sh ${num}`;
      return `Bash ${num}`;
    },
    [isWinRemote]
  );

  const [panes, setPanes] = useState<TermPane[]>(() => [
    {
      key: 'pane-1',
      backendId: `${termId}-s0`,
      title: isWinRemote ? 'PowerShell 1' : 'Bash 1',
      shell: '',
      status: 'idle',
      restartCount: 0,
    },
  ]);
  const [activePaneKey, setActivePaneKey] = useState<string>('pane-1');
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  const panesRef = useRef(panes);
  panesRef.current = panes;
  const activePaneKeyRef = useRef(activePaneKey);
  activePaneKeyRef.current = activePaneKey;

  // Update initial default tab title once hostInfo arrives (e.g. windows -> linux)
  useEffect(() => {
    setPanes((prev) =>
      prev.map((p) => {
        if (p.key === 'pane-1' && p.shell === '' && (p.title === 'PowerShell 1' || p.title === 'Bash 1')) {
          const want = isWinRemote ? 'PowerShell 1' : 'Bash 1';
          return p.title === want ? p : { ...p, title: want };
        }
        return p;
      })
    );
  }, [isWinRemote]);

  // Close all open remote shells cleanly when this workspace unmounts
  useEffect(() => {
    return () => {
      const s = sessionRef.current;
      if (!s) return;
      for (const p of panesRef.current) {
        if (p.status === 'running') {
          s.closeTerminal(p.backendId);
        }
      }
    };
  }, []);

  // Listen for natural shell exits from remote host
  useEffect(() => {
    const unsubClose = registerCloseListener((id, reason) => {
      setPanes((prev) =>
        prev.map((p) =>
          p.backendId === id
            ? { ...p, status: 'exited', exitReason: reason || 'shell exited' }
            : p
        )
      );
    });
    return () => unsubClose();
  }, [registerCloseListener]);

  // Handle host disconnect & automatic reconnect recovery cleanly
  const prevConnectedRef = useRef(connected);
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = connected;
    if (wasConnected && !connected) {
      setPanes((prev) =>
        prev.map((p) => (p.status === 'running' ? { ...p, status: 'disconnected' } : p))
      );
    } else if (!wasConnected && connected) {
      setPanes((prev) =>
        prev.map((p) =>
          p.status === 'disconnected'
            ? { ...p, backendId: makeBackendId(), exitReason: undefined }
            : p
        )
      );
    }
  }, [connected, makeBackendId]);

  const registerTermHandle = useCallback((paneKey: string, term: Terminal | null) => {
    if (term) {
      termHandlesRef.current.set(paneKey, term);
    } else {
      termHandlesRef.current.delete(paneKey);
    }
  }, []);

  const markPaneRunning = useCallback((paneKey: string, backendId: string) => {
    setPanes((prev) =>
      prev.map((p) =>
        p.key === paneKey && p.backendId === backendId
          ? { ...p, status: 'running', exitReason: undefined }
          : p
      )
    );
  }, []);

  const createNewPane = useCallback(
    (shell = '') => {
      const num = ++paneSeqRef.current;
      const key = `pane-${num}`;
      const newPane: TermPane = {
        key,
        backendId: makeBackendId(),
        title: defaultShellTitle(shell, num),
        shell,
        status: 'idle',
        restartCount: 0,
      };
      setPanes((prev) => [...prev, newPane]);
      setActivePaneKey(key);
      setCtxMenu(null);
    },
    [makeBackendId, defaultShellTitle]
  );

  const restartPane = useCallback(
    (paneKey: string) => {
      const target = panesRef.current.find((p) => p.key === paneKey);
      if (!target) return;
      const oldBackendId = target.backendId;
      const nextBackendId = makeBackendId();
      if (sessionRef.current && target.status === 'running') {
        sessionRef.current.closeTerminal(oldBackendId);
      }
      setPanes((prev) =>
        prev.map((p) =>
          p.key === paneKey
            ? {
                ...p,
                backendId: nextBackendId,
                status: 'idle',
                exitReason: undefined,
                restartCount: p.restartCount + 1,
              }
            : p
        )
      );
      setCtxMenu(null);
    },
    [makeBackendId]
  );

  const closePane = useCallback((paneKey: string) => {
    const target = panesRef.current.find((p) => p.key === paneKey);
    if (target && sessionRef.current && target.status === 'running') {
      sessionRef.current.closeTerminal(target.backendId);
    }
    setPanes((prev) => {
      const idx = prev.findIndex((p) => p.key === paneKey);
      if (idx < 0) return prev;
      const next = prev.filter((p) => p.key !== paneKey);
      if (activePaneKeyRef.current === paneKey) {
        const fallback = next[Math.min(idx, next.length - 1)] || null;
        setActivePaneKey(fallback ? fallback.key : '');
      }
      return next;
    });
    setCtxMenu(null);
  }, []);

  const activePane = panes.find((p) => p.key === activePaneKey) || null;

  const getActiveTerm = () => (activePaneKey ? termHandlesRef.current.get(activePaneKey) || null : null);

  const sendRawToActive = (raw: string) => {
    const cur = panesRef.current.find((p) => p.key === activePaneKeyRef.current);
    const s = sessionRef.current;
    if (!cur || !s || cur.status !== 'running' || !raw) return;
    s.sendTermData(cur.backendId, bytesToBase64(encoderRef.current.encode(raw)));
  };

  const handleCopy = async () => {
    const term = getActiveTerm();
    setCtxMenu(null);
    if (!term) return;
    const sel = term.getSelection();
    if (sel) {
      await writeClipboardText(sel);
      term.clearSelection();
    }
    term.focus();
  };

  const handleCut = async () => {
    const term = getActiveTerm();
    setCtxMenu(null);
    if (!term) return;
    const sel = term.getSelection();
    if (sel) {
      await writeClipboardText(sel);
      term.clearSelection();
      sendRawToActive('\x15');
    }
    term.focus();
  };

  const handlePaste = async () => {
    const term = getActiveTerm();
    setCtxMenu(null);
    if (!term) return;
    const text = await readClipboardText();
    if (text) {
      term.paste(text);
    }
    term.focus();
  };

  const handleSelectAll = () => {
    const term = getActiveTerm();
    setCtxMenu(null);
    if (!term) return;
    term.selectAll();
    term.focus();
  };

  const handleInterrupt = () => {
    setCtxMenu(null);
    sendRawToActive('\x03');
    getActiveTerm()?.focus();
  };

  const handleClear = () => {
    const term = getActiveTerm();
    setCtxMenu(null);
    if (!term) return;
    term.clear();
    if (isWinRemote && activePane && activePane.status === 'running' && activePane.shell.toLowerCase() !== 'cmd') {
      // Also tell Windows PowerShell (ConPTY/PSReadLine) to reset cursor to row 0
      sendRawToActive('\x0c');
    }
    term.focus();
  };

  const handleOpenContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>, term: Terminal | null) => {
    e.preventDefault();
    e.stopPropagation();
    const menuW = 216;
    const menuH = 350;
    const x = Math.max(8, Math.min(window.innerWidth - menuW - 8, e.clientX));
    const y = Math.max(8, Math.min(window.innerHeight - menuH - 8, e.clientY));
    setCtxMenu({ x, y, hasSelection: Boolean(term?.hasSelection()) });
  }, []);

  useEffect(() => {
    if (!active) setCtxMenu(null);
  }, [active]);

  useEffect(() => {
    if (!ctxMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      setCtxMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCtxMenu(null);
        getActiveTerm()?.focus();
      }
    };
    const onDismiss = () => setCtxMenu(null);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onDismiss);
    window.addEventListener('resize', onDismiss);
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('resize', onDismiss);
    };
  }, [ctxMenu]);

  return (
    <div className="terminal-wrap" style={{ display: active ? 'flex' : 'none' }}>
      <div className="terminal-bar">
        <div className="terminal-tabs-scroll">
          {panes.map((p) => {
            const isSel = p.key === activePaneKey;
            return (
              <div
                key={p.key}
                className={`terminal-tab ${isSel ? 'active' : ''}`}
                title={`${p.title}（${p.status === 'running' ? '运行中' : p.status === 'exited' ? '已退出' : p.status === 'disconnected' ? '已断开' : '准备中'}）`}
                onClick={() => setActivePaneKey(p.key)}
              >
                <span className={`terminal-tab-dot status-${p.status}`} />
                <span className="terminal-tab-label">{p.title}</span>
                <button
                  type="button"
                  className="terminal-tab-close"
                  title={`关闭 ${p.title}`}
                  aria-label={`关闭 ${p.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    closePane(p.key);
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="btn btn-sm terminal-new-btn"
            disabled={!connected}
            title={isWinRemote ? '新建 PowerShell 管理员终端' : '新建 Ubuntu Root Bash 终端'}
            onClick={() => createNewPane('')}
          >
            <Plus size={12} />
            新建
          </button>
          <button
            type="button"
            className="btn btn-sm terminal-clear-btn"
            disabled={!activePane}
            title={isMac ? '清空当前终端屏幕与历史记录 (⌘K)' : '清空当前终端屏幕与历史记录'}
            onClick={handleClear}
          >
            <Eraser size={12} />
            清屏
          </button>
        </div>

        <div className="terminal-bar-actions">
          <button
            type="button"
            className="btn btn-sm terminal-act-btn"
            disabled={!activePane || !connected}
            title="彻底结束并重启当前终端会话"
            onClick={() => activePane && restartPane(activePane.key)}
          >
            <RotateCw size={12} />
            重启
          </button>
          <button
            type="button"
            className="btn btn-sm terminal-act-btn"
            disabled={!activePane}
            title="关闭当前终端会话并释放远程进程"
            onClick={() => activePane && closePane(activePane.key)}
          >
            <X size={12} />
            关闭
          </button>
        </div>
      </div>

      <div className="terminal-stage">
        {panes.length === 0 ? (
          <div className="terminal-empty">
            <TerminalIcon size={28} color="#60a5fa" />
            <div className="terminal-empty-title">当前没有打开的终端会话</div>
            <div className="terminal-empty-sub">
              {isWinRemote
                ? '可同时开启多个 Windows SYSTEM 权限 PowerShell / CMD 终端'
                : '可同时开启多个 Ubuntu Root 权限 Bash 终端'}
            </div>
            <div className="terminal-empty-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={!connected}
                onClick={() => createNewPane('')}
              >
                <Plus size={14} />
                {isWinRemote ? '新建 PowerShell' : '新建 Bash 终端'}
              </button>
              {isWinRemote && (
                <button
                  type="button"
                  className="btn"
                  disabled={!connected}
                  onClick={() => createNewPane('cmd')}
                >
                  <Plus size={14} />
                  新建 CMD
                </button>
              )}
            </div>
          </div>
        ) : (
          panes.map((p) => (
            <TerminalInstance
              key={p.key}
              pane={p}
              visible={active && p.key === activePaneKey}
              connected={connected}
              session={session}
              isMac={isMac}
              isWinRemote={isWinRemote}
              registerListener={registerListener}
              onRequestRestart={restartPane}
              onRequestClose={closePane}
              onOpenContextMenu={handleOpenContextMenu}
              onRegisterTermHandle={registerTermHandle}
              onMarkRunning={markPaneRunning}
            />
          ))
        )}
      </div>

      {ctxMenu && (
        <div
          ref={menuRef}
          className="term-context-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            type="button"
            className="term-context-item"
            disabled={!ctxMenu.hasSelection}
            onClick={() => void handleCopy()}
          >
            <span className="term-context-left">
              <Copy size={13} />
              <span>复制</span>
            </span>
            <span className="term-context-kbd">{isMac ? '⌘C' : 'Ctrl+Shift+C'}</span>
          </button>

          <button
            type="button"
            className="term-context-item"
            disabled={!ctxMenu.hasSelection}
            onClick={() => void handleCut()}
          >
            <span className="term-context-left">
              <Scissors size={13} />
              <span>剪切</span>
            </span>
            <span className="term-context-kbd">{isMac ? '⌘X' : 'Ctrl+Shift+X'}</span>
          </button>

          <button
            type="button"
            className="term-context-item"
            onClick={() => void handlePaste()}
          >
            <span className="term-context-left">
              <ClipboardPaste size={13} />
              <span>粘贴</span>
            </span>
            <span className="term-context-kbd">{isMac ? '⌘V' : 'Ctrl+Shift+V'}</span>
          </button>

          <button
            type="button"
            className="term-context-item"
            onClick={handleSelectAll}
          >
            <span className="term-context-left">
              <CheckSquare size={13} />
              <span>全选</span>
            </span>
            <span className="term-context-kbd">{isMac ? '⌘A' : '全选'}</span>
          </button>

          <div className="term-context-divider" />

          <button
            type="button"
            className="term-context-item"
            onClick={handleInterrupt}
          >
            <span className="term-context-left">
              <XCircle size={13} />
              <span>中断命令</span>
            </span>
            <span className="term-context-kbd">Ctrl+C</span>
          </button>

          <button
            type="button"
            className="term-context-item"
            onClick={handleClear}
          >
            <span className="term-context-left">
              <Trash2 size={13} />
              <span>清空屏幕</span>
            </span>
            <span className="term-context-kbd">{isMac ? '⌘K' : 'Clear'}</span>
          </button>

          <div className="term-context-divider" />

          <button
            type="button"
            className="term-context-item"
            disabled={!connected}
            onClick={() => createNewPane('')}
          >
            <span className="term-context-left">
              <Plus size={13} />
              <span>{isWinRemote ? '新建 PowerShell' : '新建 Bash 终端'}</span>
            </span>
            <span className="term-context-kbd">新建</span>
          </button>

          {isWinRemote && (
            <button
              type="button"
              className="term-context-item"
              disabled={!connected}
              onClick={() => createNewPane('cmd')}
            >
              <span className="term-context-left">
                <Plus size={13} />
                <span>新建 CMD 终端</span>
              </span>
              <span className="term-context-kbd">CMD</span>
            </button>
          )}

          <button
            type="button"
            className="term-context-item"
            disabled={!activePane || !connected}
            onClick={() => activePane && restartPane(activePane.key)}
          >
            <span className="term-context-left">
              <RotateCw size={13} />
              <span>重启当前终端</span>
            </span>
            <span className="term-context-kbd">重启</span>
          </button>

          <button
            type="button"
            className="term-context-item is-danger"
            disabled={!activePane}
            onClick={() => activePane && closePane(activePane.key)}
          >
            <span className="term-context-left">
              <X size={13} />
              <span>关闭当前终端</span>
            </span>
            <span className="term-context-kbd">关闭</span>
          </button>
        </div>
      )}
    </div>
  );
};
