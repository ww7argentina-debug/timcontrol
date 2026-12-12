// Binary & JSON protocol definitions matching Go pkg/protocol/messages.go exactly.

export const MsgType = {
  Frame: 0x01,
  FrameAck: 0x02,
  Input: 0x03,
  SessionConfig: 0x04,
  HostInfo: 0x05,
  Clipboard: 0x06,
  H264Frame: 0x07,
  AudioFrame: 0x08,

  TermOpen: 0x10,
  TermData: 0x11,
  TermResize: 0x12,
  TermClose: 0x13,

  FileReq: 0x20,
  FileResp: 0x21,
  FileChunkBin: 0x22,
  FileChunkAck: 0x23,
  FileDownloadBin: 0x24,

  Ping: 0x30,
  Pong: 0x31,

  ControlReq: 0x40,
  ControlResp: 0x41,

  TunnelOpen: 0x50,
  TunnelReady: 0x51,
  TunnelData: 0x52,
  TunnelClose: 0x53,
} as const;

export interface DisplayInfo {
  index: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  refresh_rate?: number;
  primary: boolean;
}

export interface RelayEndpointRef {
  url: string;
  secret: string;
  name?: string;
}

export interface ProbeTargetSpec {
  key: string; // "CT" | "CU" | "CM"
  label: string; // "电信" | "联通" | "移动"
  target: string; // "host:port"
}

export interface ProbeLine {
  key: string;
  label?: string;
  target?: string;
  last_ms: number;
  avg_ms: number;
  loss_pct: number;
  history?: number[];
}

export interface DeviceTelemetry {
  os_pretty?: string;
  cpu_cores?: number;
  cpu_pct: number;
  load1?: number;
  load5?: number;
  load15?: number;
  mem_total?: number;
  mem_used?: number;
  mem_pct: number;
  disk_total?: number;
  disk_used?: number;
  disk_pct: number;
  net_tx_rate: number;
  net_rx_rate: number;
  net_medium?: 'ethernet' | 'wifi' | '';
  net_link_mbps?: number;
  boot_tx_bytes?: number;
  boot_rx_bytes?: number;
  cycle_tx_bytes?: number;
  cycle_rx_bytes?: number;
  cycle_billed?: number;
  cycle_quota?: number;
  cycle_used_pct?: number;
  year_tx_bytes?: number;
  year_rx_bytes?: number;
  uptime_sec?: number;
  geo_cc?: string;
  geo_country?: string;
  geo_city?: string;
  geo_lat?: number;
  geo_lon?: number;
  probes?: ProbeLine[];
  sampled_at?: number;
}

export interface DeviceInfo {
  id: string;
  name: string;
  group: string;
  os: string;
  arch: string;
  version: string;
  lan_ips: string[];
  ipv6s?: string[];
  lan_port: number;
  privileged: boolean;
  privilege_label: string;
  displays?: DisplayInfo[];
  cpu_percent?: number;
  mem_percent?: number;
  online: boolean;
  last_seen: number;
  public_ip?: string;
  is_relay_host?: boolean;
  telemetry?: DeviceTelemetry;
  // Local UI metadata
  source?: 'relay' | 'lan' | 'manual';
  access_secret?: string;
  relay_endpoints?: RelayEndpointRef[];
  self_relay_url?: string;
}

export interface ClipboardFileRef {
  path: string;
  name: string;
  size: number;
  is_dir: boolean;
  file_count?: number;
}

export interface ClipboardPayload {
  text?: string;
  image_base64?: string;
  image_mime?: string;
  files?: ClipboardFileRef[];
  total_bytes?: number;
  total_files?: number;
  truncated?: boolean;
}

export interface HostInfo {
  device_id: string;
  hostname: string;
  os: string;
  arch: string;
  privileged: boolean;
  privilege_label: string;
  displays: DisplayInfo[];
  agent_version: string;
  desktop_status?: string;
  h264_available?: boolean;
  h264_encoder?: string;
  hevc_available?: boolean;
  hevc_encoder?: string;
  zero_copy_capture?: boolean;
  display_scale?: number;
  recommended_scale?: number;
  available_scales?: number[];
  audio_available?: boolean;
  audio_backend?: string;
  audio_aac?: boolean;
  audio_mute_remote?: boolean;
  ctrl_token?: string;
}

export interface SessionConfig {
  display_index: number;
  quality: number;
  max_fps: number;
  scale: number;
  pause_video: boolean;
  request_keyframe?: boolean;
  prefer_h264?: boolean;
  prefer_hevc?: boolean;
  bitrate_kbps?: number;
  audio_enabled?: boolean;
  prefer_audio_aac?: boolean;
  mute_remote_audio?: boolean;
}

export const AudioCodec = {
  PCM16: 0,
  AAC: 1,
  ADPCM: 2,
} as const;

export interface AudioFramePacket {
  codec: number;
  channels: number;
  sampleRate: number;
  seq: number;
  timestampMs: number;
  data: Uint8Array;
}

export interface InputEvent {
  kind: 'mouse_move' | 'mouse_down' | 'mouse_up' | 'mouse_wheel' | 'key_down' | 'key_up' | 'text_commit' | 'action';
  x?: number;
  y?: number;
  button?: number;
  dx?: number;
  dy?: number;
  code?: string;
  key?: string;
  text?: string;
  modifiers?: {
    ctrl: boolean;
    alt: boolean;
    shift: boolean;
    meta: boolean;
  };
  action?: 'ctrl_alt_del' | 'lock_screen' | 'task_manager' | 'release_all';
}

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  mod_time: number;
  mode?: string;
}

export interface FileTreeEntry {
  rel_path: string;
  path: string;
  size: number;
  is_dir: boolean;
}

export interface FileResp {
  req_id: string;
  op: string;
  ok: boolean;
  error?: string;
  path?: string;
  target_kind?: 'folder' | 'desktop';
  entries?: FileEntry[];
  tree_entries?: FileTreeEntry[];
  transfer_id?: string;
  data?: string;
  offset?: number;
  total_size?: number;
  total_files?: number;
  eof?: boolean;
}

export interface SysNetInterface {
  name: string;
  rx_bytes: number;
  tx_bytes: number;
  rx_bytes_rate: number;
  tx_bytes_rate: number;
  ips?: string[];
}

export interface SysDiskMount {
  mount: string;
  device?: string;
  fs_type?: string;
  total_bytes: number;
  used_bytes: number;
  avail_bytes: number;
  used_pct: number;
}

export interface SysProcess {
  pid: number;
  name: string;
  cmd: string;
  cpu_pct: number;
  mem_bytes: number;
  mem_pct: number;
}

export type TrafficBillingMode = 'both' | 'tx' | 'rx' | 'max';

export interface SysTrafficConfig {
  reset_day: number; // 1..31, default 1 (natural calendar month)
  quota_bytes?: number; // 0 = unlimited
  billing_mode?: TrafficBillingMode;
  interface?: string;
}

export interface SysTrafficPeriod {
  rx_bytes: number;
  tx_bytes: number;
}

export interface SysTrafficDay {
  date: string; // "YYYY-MM-DD"
  rx_bytes: number;
  tx_bytes: number;
}

export interface SysTrafficHour {
  hour: string; // "YYYY-MM-DDTHH"
  label: string; // "HH:00"
  rx_bytes: number;
  tx_bytes: number;
}

export interface SysTrafficMonth {
  month: string; // "YYYY-MM"
  month_num: number; // 1..12
  rx_bytes: number;
  tx_bytes: number;
  billed_bytes: number;
}

export interface SysTrafficStats {
  config: SysTrafficConfig;
  interface: string;
  cycle_start: string;
  cycle_end: string;
  days_left: number;
  days_elapsed?: number;
  cycle_total_days?: number;
  today: SysTrafficPeriod;
  cycle: SysTrafficPeriod;
  prev_cycle: SysTrafficPeriod;
  year_label?: string;
  year?: SysTrafficPeriod;
  year_billed_bytes?: number;
  prev_year?: SysTrafficPeriod;
  billed_bytes: number;
  daily_avg_bytes?: number;
  projected_bytes?: number;
  used_pct: number;
  recent_days?: SysTrafficDay[];
  per_nic_cycle?: Record<string, SysTrafficPeriod>;
  tracked_at: number;
}

export interface SysTrafficReport {
  summary: SysTrafficStats;
  selected_year: number;
  available_years: number[];
  hourly_24: SysTrafficHour[];
  daily_30: SysTrafficDay[];
  cycle_days: SysTrafficDay[];
  monthly_12: SysTrafficMonth[];
  year_rx_bytes: number;
  year_tx_bytes: number;
  year_billed: number;
  month_avg_bytes: number;
  interfaces: string[];
}

export interface TrafficConfigUpdate {
  reset_day: number;
  quota_bytes: number;
  billing_mode: TrafficBillingMode;
  interface?: string;
  calibrate?: boolean;
  calib_tx_bytes?: number;
  calib_rx_bytes?: number;
}

export interface SysStats {
  hostname: string;
  os_pretty: string;
  kernel: string;
  arch: string;
  cpu_model: string;
  cpu_cores: number;
  cpu_pct: number;
  load1: number;
  load5: number;
  load15: number;
  uptime_sec: number;
  mem_total: number;
  mem_used: number;
  mem_avail: number;
  mem_pct: number;
  swap_total: number;
  swap_used: number;
  swap_pct: number;
  public_ip?: string;
  primary_ips?: string[];
  net_interfaces?: SysNetInterface[];
  disks?: SysDiskMount[];
  processes?: SysProcess[];
  traffic?: SysTrafficStats;
  sampled_at: number;
}

export interface DetectedCert {
  domain: string;
  cert_path: string;
  key_path: string;
  source: string;
  is_wildcard?: boolean;
  days_left: number;
  expired?: boolean;
}

export interface RelayEnvInfo {
  port_443_busy: boolean;
  port_443_process?: string;
  recommended_tls_port: number;
  certs?: DetectedCert[];
}

export interface ControlResp {
  req_id: string;
  op: string;
  ok: boolean;
  updated?: boolean;
  version?: string;
  message?: string;
  error?: string;
  restarting?: boolean;
  device_name?: string;
  relay_count?: number;
  relay_url?: string;
  relay_secret?: string;
  is_relay_host?: boolean;
  tls_enabled?: boolean;
  relay_env?: RelayEnvInfo;
  display_index?: number;
  scale_percent?: number;
  recommended_scale?: number;
  available_scales?: number[];
  sys_stats?: SysStats;
  traffic_report?: SysTrafficReport;
  lan_network?: LanNetworkInfo;
  bitrate_kbps?: number;
  target_bitrate_kbps?: number;
}

export interface LanDiscoveredService {
  id: string;
  name: string;
  kind: 'router' | 'modem' | 'hypervisor' | 'nas' | string;
  vendor?: string;
  host: string;
  port: number;
  proto: 'http' | 'https';
  is_gateway?: boolean;
}

export interface LanNetworkInfo {
  lan_ips?: string[];
  gateway_ip?: string;
  unraid_version?: string;
  unraid_http_port?: number;
  unraid_https_port?: number;
  unraid_use_ssl?: string;
  discovered_services?: LanDiscoveredService[];
}

export interface TunnelReadyMsg {
  id: number;
  ok: boolean;
  error?: string;
}

export interface TunnelCloseMsg {
  id: number;
  reason?: string;
}

export interface FrameRect {
  x: number;
  y: number;
  w: number;
  h: number;
  codec: number;
  data: Uint8Array;
}

export interface FramePacket {
  seq: number;
  width: number;
  height: number;
  displayIdx: number;
  flags: number;
  rects: FrameRect[];
}

export function decodeFramePacket(payload: Uint8Array): FramePacket | null {
  if (payload.byteLength < 12) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const seq = view.getUint32(0, false);
  const width = view.getUint16(4, false);
  const height = view.getUint16(6, false);
  const displayIdx = payload[8];
  const flags = payload[9];
  const rectCount = view.getUint16(10, false);

  let off = 12;
  const rects: FrameRect[] = [];
  for (let i = 0; i < rectCount; i++) {
    if (off + 13 > payload.byteLength) break;
    const x = view.getUint16(off, false);
    const y = view.getUint16(off + 2, false);
    const w = view.getUint16(off + 4, false);
    const h = view.getUint16(off + 6, false);
    const codec = payload[off + 8];
    const dlen = view.getUint32(off + 9, false);
    off += 13;
    if (off + dlen > payload.byteLength) break;
    rects.push({
      x,
      y,
      w,
      h,
      codec,
      data: payload.subarray(off, off + dlen),
    });
    off += dlen;
  }
  return { seq, width, height, displayIdx, flags, rects };
}

export interface H264FramePacket {
  seq: number;
  width: number;
  height: number;
  displayIdx: number;
  keyframe: boolean;
  hevc: boolean;
  data: Uint8Array;
}

export function decodeH264FramePacket(payload: Uint8Array): H264FramePacket | null {
  if (payload.byteLength < 14) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const seq = view.getUint32(0, false);
  const width = view.getUint16(4, false);
  const height = view.getUint16(6, false);
  const displayIdx = payload[8];
  const flags = payload[9];
  const dataLen = view.getUint32(10, false);
  if (14 + dataLen > payload.byteLength) return null;
  return {
    seq,
    width,
    height,
    displayIdx,
    keyframe: (flags & 1) !== 0,
    hevc: (flags & 2) !== 0,
    data: payload.subarray(14, 14 + dataLen),
  };
}

export function encodeFrameAck(seq: number): Uint8Array {
  const buf = new Uint8Array(5);
  buf[0] = MsgType.FrameAck;
  new DataView(buf.buffer).setUint32(1, seq, false);
  return buf;
}

export function decodeAudioFrame(payload: Uint8Array): AudioFramePacket | null {
  if (payload.byteLength < 12) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const codec = payload[0];
  const channels = payload[1] || 2;
  const sampleRate = view.getUint16(2, false) * 100 || 48000;
  const seq = view.getUint32(4, false);
  const timestampMs = view.getUint32(8, false);
  return {
    codec,
    channels,
    sampleRate,
    seq,
    timestampMs,
    data: payload.subarray(12),
  };
}

export function encodeTunnelData(id: number, data: Uint8Array): Uint8Array {
  const buf = new Uint8Array(5 + data.byteLength);
  buf[0] = MsgType.TunnelData;
  new DataView(buf.buffer).setUint32(1, id, false);
  buf.set(data, 5);
  return buf;
}

export function decodeTunnelData(payload: Uint8Array): { id: number; data: Uint8Array } | null {
  if (payload.byteLength < 4) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const id = view.getUint32(0, false);
  return { id, data: payload.subarray(4) };
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeJSONMessage(msgType: number, obj: unknown): Uint8Array {
  const jsonBytes = textEncoder.encode(JSON.stringify(obj));
  const out = new Uint8Array(1 + jsonBytes.length);
  out[0] = msgType;
  out.set(jsonBytes, 1);
  return out;
}

export function decodeJSONPayload<T>(payload: Uint8Array): T {
  return JSON.parse(textDecoder.decode(payload)) as T;
}

export interface FileChunkAck {
  seq: number;
  ok: boolean;
  transfer_id: string;
  error?: string;
}

export interface FileDownloadBin {
  seq: number;
  transfer_id: string;
  data: Uint8Array;
}

export function encodeFileChunkBin(seq: number, transferId: string, chunk: Uint8Array): Uint8Array {
  const tidBytes = textEncoder.encode(transferId);
  const out = new Uint8Array(1 + 4 + 1 + tidBytes.length + chunk.byteLength);
  out[0] = MsgType.FileChunkBin;
  new DataView(out.buffer).setUint32(1, seq, false);
  out[5] = tidBytes.length;
  out.set(tidBytes, 6);
  out.set(chunk, 6 + tidBytes.length);
  return out;
}

export function encodeFileChunkAck(seq: number, ok: boolean, transferId: string, errMsg = ''): Uint8Array {
  const tidBytes = textEncoder.encode(transferId.slice(0, 255));
  const errBytes = errMsg ? textEncoder.encode(errMsg) : new Uint8Array(0);
  const out = new Uint8Array(1 + 4 + 1 + 1 + tidBytes.length + errBytes.length);
  out[0] = MsgType.FileChunkAck;
  new DataView(out.buffer).setUint32(1, seq, false);
  out[5] = ok ? 1 : 0;
  out[6] = tidBytes.length;
  out.set(tidBytes, 7);
  if (errBytes.length > 0) out.set(errBytes, 7 + tidBytes.length);
  return out;
}

export function decodeFileDownloadBin(payload: Uint8Array): FileDownloadBin | null {
  if (payload.byteLength < 5) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const seq = view.getUint32(0, false);
  const tidLen = payload[4];
  if (5 + tidLen > payload.byteLength) return null;
  const tid = textDecoder.decode(payload.subarray(5, 5 + tidLen));
  return {
    seq,
    transfer_id: tid,
    data: payload.subarray(5 + tidLen),
  };
}

export function decodeFileChunkAck(payload: Uint8Array): FileChunkAck | null {
  if (payload.byteLength < 6) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const seq = view.getUint32(0, false);
  const ok = payload[4] === 1;
  const tidLen = payload[5];
  if (6 + tidLen > payload.byteLength) return null;
  const tid = textDecoder.decode(payload.subarray(6, 6 + tidLen));
  const errBytes = payload.subarray(6 + tidLen);
  const error = errBytes.byteLength > 0 ? textDecoder.decode(errBytes) : undefined;
  return { seq, ok, transfer_id: tid, error };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
