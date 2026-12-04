import React, { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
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

export const RemoteTerminal: React.FC<RemoteTerminalProps> = ({
  session,
  connected,
  active,
  termId,
  registerListener,
  registerCloseListener,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const openedRef = useRef(false);
  const encoderRef = useRef(new TextEncoder());
  const decoderRef = useRef(new TextDecoder());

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

    const disposable = term.onData((data) => {
      if (session) {
        session.sendTermData(termId, bytesToBase64(encoderRef.current.encode(data)));
      }
    });

    const onResize = () => {
      try {
        fit.fit();
        if (session && openedRef.current) {
          session.resizeTerminal(termId, term.cols, term.rows);
        }
      } catch {
        // ignore
      }
    };
    window.addEventListener('resize', onResize);

    return () => {
      window.removeEventListener('resize', onResize);
      disposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      openedRef.current = false;
    };
  }, [session, termId]);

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
    if (!active || !connected || !session || !termRef.current || !fitRef.current) return;
    const timer = window.setTimeout(() => {
      try {
        fitRef.current?.fit();
      } catch {
        // ignore
      }
      if (!openedRef.current && termRef.current) {
        openedRef.current = true;
        termRef.current.clear();
        termRef.current.writeln('\x1b[36m[TimControl] 正在打开远程管理员终端 (E2EE)...\x1b[0m\r\n');
        session.openTerminal(termId, termRef.current.cols || 100, termRef.current.rows || 30);
      } else if (termRef.current) {
        session.resizeTerminal(termId, termRef.current.cols, termRef.current.rows);
      }
      termRef.current?.focus();
    }, 60);
    return () => clearTimeout(timer);
  }, [active, connected, session, termId]);

  return (
    <div className="terminal-wrap" style={{ display: active ? 'flex' : 'none' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, padding: '0 4px' }}>
        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
          交互式特权终端（Windows PowerShell SYSTEM / Ubuntu Root Bash）
        </span>
        <button
          className="btn btn-sm"
          onClick={() => {
            if (!session || !termRef.current) return;
            session.closeTerminal(termId);
            openedRef.current = true;
            termRef.current.clear();
            session.openTerminal(termId, termRef.current.cols || 100, termRef.current.rows || 30);
          }}
        >
          重启终端
        </button>
      </div>
      <div ref={containerRef} style={{ flex: 1, minHeight: 0, width: '100%' }} />
    </div>
  );
};
