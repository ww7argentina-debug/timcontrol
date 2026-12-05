import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  CheckSquare,
  ClipboardPaste,
  Copy,
  RotateCw,
  Scissors,
  Trash2,
  XCircle,
} from 'lucide-react';
import { TimControlSession } from '../lib/connection';
import { base64ToBytes, bytesToBase64 } from '../lib/protocol';

interface RemoteTerminalProps {
  session: TimControlSession | null;
  connected: boolean;
  active: boolean;
  termId: string;
  registerListener: (fn: (id: string, dataB64: string) => void) => () => void;
  registerCloseListener: (fn: (id: string, reason: string) => void) => () => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  hasSelection: boolean;
}

async function readClipboardText(): Promise<string> {
  try {
    if (window.timcontrol?.readClipboard) {
      return (await window.timcontrol.readClipboard()) || '';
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
    if (window.timcontrol?.writeClipboard) {
      await window.timcontrol.writeClipboard(text);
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

export const RemoteTerminal: React.FC<RemoteTerminalProps> = ({
  session,
  connected,
  active,
  termId,
  registerListener,
  registerCloseListener,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const openedRef = useRef(false);
  const encoderRef = useRef(new TextEncoder());
  const decoderRef = useRef(new TextDecoder());
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);

  const sendRawText = useCallback(
    (raw: string) => {
      const s = sessionRef.current;
      if (!s || !raw) return;
      s.sendTermData(termId, bytesToBase64(encoderRef.current.encode(raw)));
    },
    [termId]
  );

  const handleCopy = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    const sel = term.getSelection();
    if (sel) {
      await writeClipboardText(sel);
      term.clearSelection();
    }
    setCtxMenu(null);
    term.focus();
  }, []);

  const handleCut = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    const sel = term.getSelection();
    if (sel) {
      await writeClipboardText(sel);
      term.clearSelection();
      // Send Ctrl+U (\x15) to clear current input line on both Bash & PowerShell PSReadLine (no-op on empty prompt)
      sendRawText('\x15');
    }
    setCtxMenu(null);
    term.focus();
  }, [sendRawText]);

  const handlePaste = useCallback(async () => {
    const term = termRef.current;
    setCtxMenu(null);
    if (!term) return;
    const text = await readClipboardText();
    if (text) {
      term.paste(text);
    }
    term.focus();
  }, []);

  const handleSelectAll = useCallback(() => {
    const term = termRef.current;
    setCtxMenu(null);
    if (!term) return;
    term.selectAll();
    term.focus();
  }, []);

  const handleSendInterrupt = useCallback(() => {
    setCtxMenu(null);
    sendRawText('\x03');
    termRef.current?.focus();
  }, [sendRawText]);

  const handleClear = useCallback(() => {
    const term = termRef.current;
    setCtxMenu(null);
    if (!term) return;
    term.clear();
    term.focus();
  }, []);

  const handleRestart = useCallback(() => {
    const s = sessionRef.current;
    const term = termRef.current;
    setCtxMenu(null);
    if (!s || !term) return;
    s.closeTerminal(termId);
    openedRef.current = true;
    term.clear();
    s.openTerminal(termId, term.cols || 100, term.rows || 30);
    term.focus();
  }, [termId]);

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
    fit.fit();

    termRef.current = term;
    fitRef.current = fit;

    // Support native Mac Cmd+C/V/X/A/K and Windows Ctrl+Shift+C/V inside xterm
    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.type !== 'keydown') return true;
      const key = ev.key.toLowerCase();
      if (isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        if (key === 'c' && term.hasSelection()) {
          void handleCopy();
          return false;
        }
        if (key === 'x' && term.hasSelection()) {
          void handleCut();
          return false;
        }
        if (key === 'v') {
          void handlePaste();
          return false;
        }
        if (key === 'a') {
          term.selectAll();
          return false;
        }
        if (key === 'k') {
          term.clear();
          return false;
        }
      }
      if (!isMac && ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey) {
        if (key === 'c' && term.hasSelection()) {
          void handleCopy();
          return false;
        }
        if (key === 'x' && term.hasSelection()) {
          void handleCut();
          return false;
        }
        if (key === 'v') {
          void handlePaste();
          return false;
        }
      }
      return true;
    });

    const disposable = term.onData((data) => {
      if (session) {
        session.sendTermData(termId, bytesToBase64(encoderRef.current.encode(data)));
      }
    });

    const refit = () => {
      try {
        fit.fit();
        if (session && openedRef.current) {
          session.resizeTerminal(termId, term.cols, term.rows);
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
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      openedRef.current = false;
    };
  }, [session, termId, isMac, handleCopy, handleCut, handlePaste]);

  useEffect(() => {
    const unsubData = registerListener((id, b64) => {
      if (id !== termId || !termRef.current) return;
      try {
        const bytes = base64ToBytes(b64);
        termRef.current.write(decoderRef.current.decode(bytes, { stream: true }));
      } catch {
        // ignore
      }
    });
    const unsubClose = registerCloseListener((id, reason) => {
      if (id !== termId || !termRef.current) return;
      openedRef.current = false;
      termRef.current.writeln(`\r\n\x1b[33m[远程终端已关闭: ${reason}]\x1b[0m`);
    });
    return () => {
      unsubData();
      unsubClose();
    };
  }, [registerListener, registerCloseListener, termId]);

  useEffect(() => {
    if (!active) {
      setCtxMenu(null);
      return;
    }
    if (!connected || !session || !termRef.current || !fitRef.current) return;
    const timer = window.setTimeout(() => {
      try {
        fitRef.current?.fit();
      } catch {
        // ignore
      }
      if (!openedRef.current && termRef.current) {
        openedRef.current = true;
        termRef.current.clear();
        termRef.current.writeln('\x1b[36m[WANG Control] 正在打开远程管理员终端 (E2EE)...\x1b[0m\r\n');
        session.openTerminal(termId, termRef.current.cols || 100, termRef.current.rows || 30);
      } else if (termRef.current) {
        session.resizeTerminal(termId, termRef.current.cols, termRef.current.rows);
      }
      termRef.current?.focus();
    }, 60);
    return () => clearTimeout(timer);
  }, [active, connected, session, termId]);

  // Dismiss terminal context menu on outside click, Escape, blur, or resize
  useEffect(() => {
    if (!ctxMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      setCtxMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCtxMenu(null);
        termRef.current?.focus();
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

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const menuW = 208;
    const menuH = 264;
    const x = Math.max(8, Math.min(window.innerWidth - menuW - 8, e.clientX));
    const y = Math.max(8, Math.min(window.innerHeight - menuH - 8, e.clientY));
    const hasSelection = Boolean(termRef.current?.hasSelection());
    setCtxMenu({ x, y, hasSelection });
  };

  return (
    <div className="terminal-wrap" style={{ display: active ? 'flex' : 'none' }}>
      <div className="terminal-header">
        <span className="terminal-header-title">
          交互式特权终端（Windows PowerShell SYSTEM / Ubuntu Root Bash · 右键支持复制粘贴）
        </span>
        <button className="btn btn-sm terminal-restart-btn" onClick={handleRestart}>
          重启终端
        </button>
      </div>
      <div
        ref={containerRef}
        className="terminal-canvas-host"
        onContextMenu={handleContextMenu}
      />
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
            onClick={handleSendInterrupt}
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

          <button
            type="button"
            className="term-context-item"
            onClick={handleRestart}
          >
            <span className="term-context-left">
              <RotateCw size={13} />
              <span>重启终端</span>
            </span>
            <span className="term-context-kbd">Shell</span>
          </button>
        </div>
      )}
    </div>
  );
};
