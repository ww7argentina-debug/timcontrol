import { WangControlSession } from './connection';
import { bytesToBase64, FileChunkAck, FileResp } from './protocol';

export function supportsBinaryUpload(agentVersion?: string): boolean {
  if (!agentVersion) return false;
  const parts = agentVersion
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const maj = parts[0] || 0;
  const min = parts[1] || 0;
  return maj > 0 || min >= 5;
}

export function sanitizeRemoteFileName(name: string, isWindows: boolean): string {
  if (!isWindows) return name;
  // Replace Windows-forbidden characters (< > : " / \ | ? *) and strip trailing dots/spaces
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/, '');
  return cleaned || 'untitled_file';
}

export interface PipelinedUploadOptions {
  session: WangControlSession;
  file: File;
  remotePath: string;
  transferId: string;
  useBinary: boolean;
  shouldAbort: () => boolean;
  sendFileReqTracked: (req: Record<string, unknown>, timeoutMs?: number) => Promise<FileResp>;
  registerChunkAck: (fn: (ack: FileChunkAck) => void) => () => void;
  onBytesConfirmed: (confirmedFileBytes: number) => void;
}

/**
 * Streams a single file over the E2EE session.
 * - On agents >= v0.5.0: uses raw binary MsgFileChunkBin (0x22) with a 12-chunk x 512KB (6MB) sliding window
 *   (zero Base64, zero JSON, zero stop-and-wait RTT stalls -> saturates full Gigabit LAN / Wi-Fi bandwidth!).
 * - On older agents (< v0.5.0): seamlessly falls back to legacy JSON upload_chunk.
 */
export async function streamUploadFile(opts: PipelinedUploadOptions): Promise<void> {
  const {
    session,
    file,
    remotePath,
    transferId,
    useBinary,
    shouldAbort,
    sendFileReqTracked,
    registerChunkAck,
    onBytesConfirmed,
  } = opts;

  const startResp = await sendFileReqTracked(
    { op: 'upload_start', path: remotePath, transfer_id: transferId },
    45000
  );
  if (!startResp.ok) {
    throw new Error(startResp.error || `无法创建远程文件 ${file.name}`);
  }

  if (file.size === 0) {
    const endResp = await sendFileReqTracked({ op: 'upload_end', transfer_id: transferId }, 45000);
    if (!endResp.ok) {
      throw new Error(endResp.error || `完成写入失败: ${file.name}`);
    }
    return;
  }

  if (!useBinary) {
    // Legacy compatibility mode for < v0.5.0 agents
    const chunkSize = 512 * 1024;
    for (let off = 0; off < file.size; off += chunkSize) {
      if (shouldAbort()) break;
      const slice = file.slice(off, Math.min(file.size, off + chunkSize));
      const buf = new Uint8Array(await slice.arrayBuffer());
      const chunkResp = await sendFileReqTracked(
        {
          op: 'upload_chunk',
          transfer_id: transferId,
          offset: off,
          data: bytesToBase64(buf),
        },
        90000
      );
      if (!chunkResp.ok) {
        throw new Error(chunkResp.error || `上传分块失败: ${file.name}`);
      }
      onBytesConfirmed(Math.min(file.size, off + buf.byteLength));
    }
    const endResp = await sendFileReqTracked({ op: 'upload_end', transfer_id: transferId }, 45000);
    if (!shouldAbort() && !endResp.ok) {
      throw new Error(endResp.error || `完成写入失败: ${file.name}`);
    }
    return;
  }

  // High-speed Gigabit Pipelined Raw Binary Mode (12 x 512 KB = 6 MB sliding window)
  const chunkSize = 512 * 1024;
  const maxInFlight = 12;
  const inflight = new Map<number, number>(); // seq -> chunkByteLength
  let confirmedBytes = 0;
  let chunkErr: Error | null = null;
  let wakeWaiter: (() => void) | null = null;
  let lastAckAt = performance.now();

  const notify = () => {
    if (wakeWaiter) {
      const fn = wakeWaiter;
      wakeWaiter = null;
      fn();
    }
  };

  const unsubAck = registerChunkAck((ack) => {
    if (ack.transfer_id !== transferId) return;
    lastAckAt = performance.now();
    const byteLen = inflight.get(ack.seq);
    if (byteLen !== undefined) {
      inflight.delete(ack.seq);
      if (!ack.ok) {
        chunkErr = new Error(ack.error || `远程写入失败: ${file.name}`);
      } else {
        confirmedBytes = Math.min(file.size, confirmedBytes + byteLen);
        onBytesConfirmed(confirmedBytes);
      }
      notify();
    }
  });

  const waitForWindowSlot = (targetMax: number): Promise<void> => {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (chunkErr) {
          reject(chunkErr);
          return true;
        }
        if (inflight.size <= targetMax) {
          resolve();
          return true;
        }
        if (performance.now() - lastAckAt > 90000) {
          reject(new Error(`传输超时（远程超过 90 秒未确认）: ${file.name}`));
          return true;
        }
        return false;
      };
      if (check()) return;
      const timer = window.setInterval(() => {
        if (check()) clearInterval(timer);
      }, 250);
      wakeWaiter = () => {
        if (check()) clearInterval(timer);
      };
    });
  };

  try {
    let seq = 0;
    for (let off = 0; off < file.size; off += chunkSize) {
      if (shouldAbort()) break;
      await waitForWindowSlot(maxInFlight - 1);
      if (chunkErr) throw chunkErr;
      if (shouldAbort()) break;

      const end = Math.min(file.size, off + chunkSize);
      const buf = new Uint8Array(await file.slice(off, end).arrayBuffer());
      seq += 1;
      inflight.set(seq, buf.byteLength);
      session.sendFileChunkBin(seq, transferId, buf);
    }

    // Drain all remaining in-flight ACKs before closing remote file
    if (!shouldAbort()) {
      await waitForWindowSlot(0);
      if (chunkErr) throw chunkErr;
    }
  } finally {
    unsubAck();
  }

  const endResp = await sendFileReqTracked({ op: 'upload_end', transfer_id: transferId }, 60000);
  if (!shouldAbort() && !endResp.ok) {
    throw new Error(endResp.error || `完成写入失败: ${file.name}`);
  }
}
