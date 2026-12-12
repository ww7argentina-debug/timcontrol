package protocol

import (
	"encoding/binary"
	"errors"
)

// Tunnel message types (inside E2EE encrypted envelope).
const (
	MsgFrame         byte = 0x01 // Agent -> Client: binary screen frame (dirty rects)
	MsgFrameAck      byte = 0x02 // Client -> Agent: 4-byte uint32 frame sequence ack
	MsgInput         byte = 0x03 // Client -> Agent: JSON mouse/keyboard/system action
	MsgSessionConfig byte = 0x04 // Client -> Agent: JSON stream settings (quality, fps, display, scale)
	MsgHostInfo      byte = 0x05 // Agent -> Client: JSON host metadata & monitor list
	MsgClipboard     byte = 0x06 // Bidirectional: JSON clipboard text sync
	MsgH264Frame     byte = 0x07 // Agent -> Client: binary H.264 Annex-B video frame (WebCodecs GPU decode!)
	MsgAudioFrame    byte = 0x08 // Agent -> Client: binary low-latency system audio frame (AAC-LC / ADPCM / PCM16)

	MsgTermOpen   byte = 0x10 // Client -> Agent: open admin PTY terminal
	MsgTermData   byte = 0x11 // Bidirectional: base64 terminal I/O
	MsgTermResize byte = 0x12 // Client -> Agent: resize PTY cols/rows
	MsgTermClose  byte = 0x13 // Bidirectional: close PTY

	MsgFileReq         byte = 0x20 // Client -> Agent: filesystem operations
	MsgFileResp        byte = 0x21 // Agent -> Client: filesystem response / chunks
	MsgFileChunkBin    byte = 0x22 // Client -> Agent: raw binary upload chunk (zero base64/JSON for Gigabit LAN)
	MsgFileChunkAck    byte = 0x23 // Bidirectional: compact binary upload/download chunk ack
	MsgFileDownloadBin byte = 0x24 // Agent -> Client: raw binary download chunk (zero base64/JSON, flow-controlled)

	MsgPing byte = 0x30 // Bidirectional: RTT ping
	MsgPong byte = 0x31 // Bidirectional: RTT pong

	MsgControlReq  byte = 0x40 // Client -> Agent: privileged lifecycle op (remote upgrade, restart)
	MsgControlResp byte = 0x41 // Agent -> Client: lifecycle op response

	MsgTunnelOpen  byte = 0x50 // Client -> Agent: open TCP port-forwarding stream to target host:port
	MsgTunnelReady byte = 0x51 // Agent -> Client: TCP stream dial result
	MsgTunnelData  byte = 0x52 // Bidirectional: compact binary [4B id BE][raw TCP bytes...]
	MsgTunnelClose byte = 0x53 // Bidirectional: close TCP stream
)

const (
	CodecJPEG uint8 = 0
	CodecPNG  uint8 = 1
)

const (
	FrameFlagKeyframe uint8 = 1 << 0
	FrameFlagHEVC     uint8 = 1 << 1
)

const (
	AudioCodecPCM16 uint8 = 0 // 48kHz stereo signed 16-bit little-endian PCM
	AudioCodecAAC   uint8 = 1 // 48kHz stereo raw AAC-LC frame (1024 samples/frame, AudioSpecificConfig 0x11 0x90)
	AudioCodecADPCM uint8 = 2 // 48kHz stereo IMA-ADPCM 4:1 block (zero-dependency fallback)
)

// DisplayInfo describes a single monitor on the remote host.
type DisplayInfo struct {
	Index       int    `json:"index"`
	Name        string `json:"name"`
	X           int    `json:"x"`
	Y           int    `json:"y"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	RefreshRate int    `json:"refresh_rate,omitempty"` // Monitor hardware Hz (e.g. 60, 120, 144)
	Primary     bool   `json:"primary"`
}

// ProbeTargetSpec defines a customizable TCPing carrier probe target (e.g. CT / CU / CM).
type ProbeTargetSpec struct {
	Key    string `json:"key"`    // "CT" | "CU" | "CM"
	Label  string `json:"label"`  // "电信" | "联通" | "移动"
	Target string `json:"target"` // "host:port"
}

// ProbeLine holds live latency & recent 20-sample TCPing history for one carrier line.
type ProbeLine struct {
	Key     string `json:"key"`
	Label   string `json:"label,omitempty"`
	Target  string `json:"target,omitempty"`
	LastMS  int    `json:"last_ms"`           // -1 if last probe timed out / failed
	AvgMS   int    `json:"avg_ms"`            // average ms of successful samples in ring
	LossPct int    `json:"loss_pct"`          // 0..100 integer packet-loss percentage
	History []int  `json:"history,omitempty"` // up to 20 most recent samples (-1 = timeout/loss)
}

// DeviceTelemetry is a compact, non-sensitive live host summary piggybacked on heartbeats
// and /health so the Global Fleet Dashboard displays all nodes live without opening sessions.
type DeviceTelemetry struct {
	OSPretty       string      `json:"os_pretty,omitempty"`
	CPUCores       int         `json:"cpu_cores,omitempty"`
	CPUPct         float64     `json:"cpu_pct"`
	Load1          float64     `json:"load1,omitempty"`
	Load5          float64     `json:"load5,omitempty"`
	Load15         float64     `json:"load15,omitempty"`
	MemTotal       uint64      `json:"mem_total,omitempty"`
	MemUsed        uint64      `json:"mem_used,omitempty"`
	MemPct         float64     `json:"mem_pct"`
	DiskTotal      uint64      `json:"disk_total,omitempty"`
	DiskUsed       uint64      `json:"disk_used,omitempty"`
	DiskPct        float64     `json:"disk_pct"`
	NetTxRate      float64     `json:"net_tx_rate"`
	NetRxRate      float64     `json:"net_rx_rate"`
	NetMedium      string      `json:"net_medium,omitempty"`    // "ethernet" | "wifi"
	NetLinkMbps    int         `json:"net_link_mbps,omitempty"` // link speed in Mbps if known (e.g. 1000, 2500)
	BootTxBytes    uint64      `json:"boot_tx_bytes,omitempty"`
	BootRxBytes    uint64      `json:"boot_rx_bytes,omitempty"`
	CycleTxBytes   uint64      `json:"cycle_tx_bytes,omitempty"`
	CycleRxBytes   uint64      `json:"cycle_rx_bytes,omitempty"`
	CycleBilled    uint64      `json:"cycle_billed,omitempty"`
	CycleQuota     uint64      `json:"cycle_quota,omitempty"`
	CycleUsedPct   float64     `json:"cycle_used_pct,omitempty"`
	YearTxBytes    uint64      `json:"year_tx_bytes,omitempty"`
	YearRxBytes    uint64      `json:"year_rx_bytes,omitempty"`
	UptimeSec      uint64      `json:"uptime_sec,omitempty"`
	GeoCountryCode string      `json:"geo_cc,omitempty"`
	GeoCountry     string      `json:"geo_country,omitempty"`
	GeoCity        string      `json:"geo_city,omitempty"`
	GeoLat         float64     `json:"geo_lat,omitempty"`
	GeoLon         float64     `json:"geo_lon,omitempty"`
	Probes         []ProbeLine `json:"probes,omitempty"`
	SampledAt      int64       `json:"sampled_at,omitempty"`
}

// DeviceInfo describes an online or registered managed device.
type DeviceInfo struct {
	ID             string           `json:"id"`
	Name           string           `json:"name"`
	Group          string           `json:"group"`
	OS             string           `json:"os"`
	Arch           string           `json:"arch"`
	Version        string           `json:"version"`
	LANIPs         []string         `json:"lan_ips"`
	IPv6s          []string         `json:"ipv6s,omitempty"`
	LANPort        int              `json:"lan_port"`
	Privileged     bool             `json:"privileged"`
	PrivilegeLabel string           `json:"privilege_label"`
	Displays       []DisplayInfo    `json:"displays,omitempty"`
	CPUPercent     float64          `json:"cpu_percent"`
	MemPercent     float64          `json:"mem_percent"`
	Online         bool             `json:"online"`
	LastSeen       int64            `json:"last_seen"`
	PublicIP       string           `json:"public_ip,omitempty"`
	IsRelayHost    bool             `json:"is_relay_host,omitempty"`
	Telemetry      *DeviceTelemetry `json:"telemetry,omitempty"`
}

// RelayEnvelope is used on the control WebSockets between Agent/Client and Relay.
// VaultNotice carries non-sensitive metadata when an E2EE synced vault changes on a relay.
type VaultNotice struct {
	Rev       int64  `json:"rev"`
	UpdatedAt int64  `json:"updated_at"`
	UpdatedBy string `json:"updated_by,omitempty"`
	DeviceID  string `json:"device_id,omitempty"`
}

type RelayEnvelope struct {
	Type        string       `json:"type"`
	RelaySecret string       `json:"relay_secret,omitempty"`
	Device      *DeviceInfo  `json:"device,omitempty"`
	Devices     []DeviceInfo `json:"devices,omitempty"`
	DeviceID    string       `json:"device_id,omitempty"`
	SessionID   string       `json:"session_id,omitempty"`
	SDP         string       `json:"sdp,omitempty"`
	Error       string       `json:"error,omitempty"`
	Timestamp   int64        `json:"timestamp,omitempty"`
	VaultMeta   *VaultNotice `json:"vault_meta,omitempty"`
}

// AuthInit is sent in plaintext as the first tunnel message (Client -> Agent) to establish E2EE.
type AuthInit struct {
	Type      string `json:"type"`      // "auth_init"
	ClientPub string `json:"client_pub"` // base64 uncompressed P-256 public key (65 bytes)
	Nonce     string `json:"nonce"`      // base64 16-byte client random nonce
	Timestamp int64  `json:"timestamp"`  // unix seconds
	MAC       string `json:"mac"`        // base64 HMAC-SHA256
}

// AuthResp is sent by Agent -> Client to complete Mutual-Auth E2EE handshake.
type AuthResp struct {
	Type     string `json:"type"`                // "auth_resp" or "auth_err"
	AgentPub string `json:"agent_pub,omitempty"` // base64 uncompressed P-256 public key (65 bytes)
	Nonce    string `json:"nonce,omitempty"`     // base64 16-byte agent random nonce
	MAC      string `json:"mac,omitempty"`       // base64 HMAC-SHA256
	Error    string `json:"error,omitempty"`
}

// HostInfo is sent immediately over the encrypted channel after handshake.
type HostInfo struct {
	DeviceID       string        `json:"device_id"`
	Hostname       string        `json:"hostname"`
	OS             string        `json:"os"`
	Arch           string        `json:"arch"`
	Privileged     bool          `json:"privileged"`
	PrivilegeLabel string        `json:"privilege_label"`
	Displays       []DisplayInfo `json:"displays"`
	AgentVersion   string        `json:"agent_version"`
	DesktopStatus  string        `json:"desktop_status,omitempty"`
	H264Available    bool          `json:"h264_available"`
	H264Encoder      string        `json:"h264_encoder,omitempty"`
	HEVCAvailable    bool          `json:"hevc_available,omitempty"`
	HEVCEncoder      string        `json:"hevc_encoder,omitempty"`
	ZeroCopyCapture  bool          `json:"zero_copy_capture,omitempty"`
	DisplayScale     int           `json:"display_scale,omitempty"`     // Live OS DPI scale % (e.g. 200)
	RecommendedScale int           `json:"recommended_scale,omitempty"` // OS recommended DPI scale % (e.g. 150)
	AvailableScales  []int         `json:"available_scales,omitempty"`  // Supported OS DPI scale list
	AudioAvailable   bool          `json:"audio_available,omitempty"`   // Remote system audio loopback capture available
	AudioBackend     string        `json:"audio_backend,omitempty"`     // e.g. "wasapi-aac", "screencapturekit-aac", "pulse-aac"
	AudioAAC         bool          `json:"audio_aac,omitempty"`         // Native AAC-LC encoder available
	AudioMuteRemote  bool          `json:"audio_mute_remote,omitempty"` // Remote speaker mute without muting loopback supported
	CtrlToken        string        `json:"ctrl_token,omitempty"`        // Single-use token to attach an independent priority TCP control/input lane
}

// SessionConfig lets the client adjust streaming parameters dynamically.
type SessionConfig struct {
	DisplayIndex    int     `json:"display_index"`
	Quality         int     `json:"quality"` // 25..95
	MaxFPS          int     `json:"max_fps"` // 1..144
	Scale           float64 `json:"scale"`   // 0.25..1.0
	PauseVideo      bool    `json:"pause_video"`
	RequestKeyframe bool    `json:"request_keyframe"`
	PreferH264      bool    `json:"prefer_h264"`
	PreferHEVC      bool    `json:"prefer_hevc,omitempty"`
	BitrateKbps     int     `json:"bitrate_kbps,omitempty"`
	AudioEnabled    bool    `json:"audio_enabled,omitempty"`
	PreferAudioAAC  bool    `json:"prefer_audio_aac,omitempty"`
	MuteRemoteAudio bool    `json:"mute_remote_audio,omitempty"`
}

// InputEvent represents mouse, keyboard, local IME text commit, or privileged OS action.
type InputEvent struct {
	Kind      string        `json:"kind"` // mouse_move, mouse_down, mouse_up, mouse_wheel, key_down, key_up, text_commit, action
	X         float64       `json:"x,omitempty"`
	Y         float64       `json:"y,omitempty"`
	Button    int           `json:"button,omitempty"` // 0=left, 1=middle, 2=right
	DX        float64       `json:"dx,omitempty"`
	DY        float64       `json:"dy,omitempty"`
	Code      string        `json:"code,omitempty"` // DOM KeyboardEvent.code (e.g. "KeyA", "ControlLeft")
	Key       string        `json:"key,omitempty"`
	Text      string        `json:"text,omitempty"` // UTF-8 composed text from Mac local IME
	Modifiers InputModState `json:"modifiers,omitempty"`
	Action    string        `json:"action,omitempty"` // ctrl_alt_del, lock_screen, task_manager, release_all
}

type InputModState struct {
	Ctrl  bool `json:"ctrl"`
	Alt   bool `json:"alt"`
	Shift bool `json:"shift"`
	Meta  bool `json:"meta"`
}

type ClipboardFileRef struct {
	Path      string `json:"path"`
	Name      string `json:"name"`
	Size      int64  `json:"size"`
	IsDir     bool   `json:"is_dir"`
	FileCount int    `json:"file_count,omitempty"`
}

type ClipboardMsg struct {
	Text        string             `json:"text,omitempty"`
	ImageBase64 string             `json:"image_base64,omitempty"` // PNG bytes encoded as base64
	ImageMime   string             `json:"image_mime,omitempty"`   // e.g. "image/png"
	Files       []ClipboardFileRef `json:"files,omitempty"`        // Copied file/folder metadata (content pulled on demand)
	TotalBytes  int64              `json:"total_bytes,omitempty"`
	TotalFiles  int                `json:"total_files,omitempty"`
	Truncated   bool               `json:"truncated,omitempty"`
}

type TermOpenMsg struct {
	ID    string `json:"id"`
	Cols  int    `json:"cols"`
	Rows  int    `json:"rows"`
	Shell string `json:"shell,omitempty"`
}

type TermDataMsg struct {
	ID   string `json:"id"`
	Data string `json:"data"` // base64
}

type TermResizeMsg struct {
	ID   string `json:"id"`
	Cols int    `json:"cols"`
	Rows int    `json:"rows"`
}

type TermCloseMsg struct {
	ID     string `json:"id"`
	Reason string `json:"reason,omitempty"`
}

type FileEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	IsDir   bool   `json:"is_dir"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"mod_time"`
	Mode    string `json:"mode,omitempty"`
}

type FileTreeEntry struct {
	RelPath string `json:"rel_path"` // POSIX-style relative path (e.g. "Folder/sub/file.txt")
	Path    string `json:"path"`     // Full remote OS path
	Size    int64  `json:"size"`
	IsDir   bool   `json:"is_dir"`
}

type FileReq struct {
	ReqID        string   `json:"req_id"`
	Op           string   `json:"op"` // desktop_dir, drop_target, roots, list, mkdir, delete, rename, download, download_tree, download_cancel, upload_start, upload_chunk, upload_end
	Path         string   `json:"path,omitempty"`
	Paths        []string `json:"paths,omitempty"` // multiple source paths for download_tree
	NewPath      string   `json:"new_path,omitempty"`
	TransferID   string   `json:"transfer_id,omitempty"`
	Data         string   `json:"data,omitempty"` // base64 chunk
	Offset       int64    `json:"offset,omitempty"`
	Binary       bool     `json:"binary,omitempty"`        // true -> stream raw binary chunks over MsgFileDownloadBin with flow-control ACKs
	X            float64  `json:"x,omitempty"`             // normalized 0..1 drop X for drop_target
	Y            float64  `json:"y,omitempty"`             // normalized 0..1 drop Y for drop_target
	DisplayIndex int      `json:"display_index,omitempty"` // target display index for drop_target
}

type FileResp struct {
	ReqID       string          `json:"req_id"`
	Op          string          `json:"op"`
	OK          bool            `json:"ok"`
	Error       string          `json:"error,omitempty"`
	Path        string          `json:"path,omitempty"`
	TargetKind  string          `json:"target_kind,omitempty"` // "folder" or "desktop" for drop_target
	Entries     []FileEntry     `json:"entries,omitempty"`
	TreeEntries []FileTreeEntry `json:"tree_entries,omitempty"`
	TransferID  string          `json:"transfer_id,omitempty"`
	Data        string          `json:"data,omitempty"` // base64 chunk
	Offset      int64           `json:"offset,omitempty"`
	TotalSize   int64           `json:"total_size,omitempty"`
	TotalFiles  int             `json:"total_files,omitempty"`
	EOF         bool            `json:"eof,omitempty"`
}

type PingPongMsg struct {
	TS int64 `json:"ts"`
}

type RelaySyncItem struct {
	URL    string `json:"url"`
	Secret string `json:"secret,omitempty"`
}

type SysNetInterface struct {
	Name        string   `json:"name"`
	RxBytes     uint64   `json:"rx_bytes"`
	TxBytes     uint64   `json:"tx_bytes"`
	RxBytesRate float64  `json:"rx_bytes_rate"`
	TxBytesRate float64  `json:"tx_bytes_rate"`
	IPs         []string `json:"ips,omitempty"`
	Medium      string   `json:"medium,omitempty"`    // "ethernet" | "wifi"
	LinkMbps    int      `json:"link_mbps,omitempty"` // link speed in Mbps if known
}

type SysDiskMount struct {
	Mount      string  `json:"mount"`
	Device     string  `json:"device,omitempty"`
	FSType     string  `json:"fs_type,omitempty"`
	TotalBytes uint64  `json:"total_bytes"`
	UsedBytes  uint64  `json:"used_bytes"`
	AvailBytes uint64  `json:"avail_bytes"`
	UsedPct    float64 `json:"used_pct"`
}

type SysProcess struct {
	PID      int     `json:"pid"`
	Name     string  `json:"name"`
	Cmd      string  `json:"cmd"`
	CPUPct   float64 `json:"cpu_pct"`
	MemBytes uint64  `json:"mem_bytes"`
	MemPct   float64 `json:"mem_pct"`
}

type SysTrafficConfig struct {
	ResetDay    int    `json:"reset_day"`              // 1..31, default 1 (natural calendar month)
	QuotaBytes  uint64 `json:"quota_bytes,omitempty"`  // 0 = unlimited
	BillingMode string `json:"billing_mode,omitempty"` // "both" | "tx" | "rx" | "max"
	Interface   string `json:"interface,omitempty"`    // "" = auto primary NIC
}

type SysTrafficPeriod struct {
	RxBytes uint64 `json:"rx_bytes"`
	TxBytes uint64 `json:"tx_bytes"`
}

type SysTrafficDay struct {
	Date    string `json:"date"` // "YYYY-MM-DD"
	RxBytes uint64 `json:"rx_bytes"`
	TxBytes uint64 `json:"tx_bytes"`
}

type SysTrafficHour struct {
	Hour    string `json:"hour"`  // "YYYY-MM-DDTHH"
	Label   string `json:"label"` // "HH:00"
	RxBytes uint64 `json:"rx_bytes"`
	TxBytes uint64 `json:"tx_bytes"`
}

type SysTrafficMonth struct {
	Month       string `json:"month"`     // "YYYY-MM"
	MonthNum    int    `json:"month_num"` // 1..12
	RxBytes     uint64 `json:"rx_bytes"`
	TxBytes     uint64 `json:"tx_bytes"`
	BilledBytes uint64 `json:"billed_bytes"`
}

type SysTrafficStats struct {
	Config          SysTrafficConfig            `json:"config"`
	Interface       string                      `json:"interface"`
	CycleStart      string                      `json:"cycle_start"` // inclusive "YYYY-MM-DD"
	CycleEnd        string                      `json:"cycle_end"`   // exclusive "YYYY-MM-DD" (next reset date)
	DaysLeft        int                         `json:"days_left"`
	DaysElapsed     int                         `json:"days_elapsed"`
	CycleTotalDays  int                         `json:"cycle_total_days"`
	Today           SysTrafficPeriod            `json:"today"`
	Cycle           SysTrafficPeriod            `json:"cycle"`
	PrevCycle       SysTrafficPeriod            `json:"prev_cycle"`
	YearLabel       string                      `json:"year_label,omitempty"`
	Year            SysTrafficPeriod            `json:"year"`
	YearBilledBytes uint64                      `json:"year_billed_bytes"`
	PrevYear        SysTrafficPeriod            `json:"prev_year"`
	BilledBytes     uint64                      `json:"billed_bytes"`
	DailyAvgBytes   uint64                      `json:"daily_avg_bytes"`
	ProjectedBytes  uint64                      `json:"projected_bytes"`
	UsedPct         float64                     `json:"used_pct"`
	RecentDays      []SysTrafficDay             `json:"recent_days,omitempty"`
	PerNicCycle     map[string]SysTrafficPeriod `json:"per_nic_cycle,omitempty"`
	TrackedAt       int64                       `json:"tracked_at"`
}

type SysTrafficReport struct {
	Summary        SysTrafficStats   `json:"summary"`
	SelectedYear   int               `json:"selected_year"`
	AvailableYears []int             `json:"available_years"`
	Hourly24       []SysTrafficHour  `json:"hourly_24"`
	Daily30        []SysTrafficDay   `json:"daily_30"`
	CycleDays      []SysTrafficDay   `json:"cycle_days"`
	Monthly12      []SysTrafficMonth `json:"monthly_12"`
	YearRxBytes    uint64            `json:"year_rx_bytes"`
	YearTxBytes    uint64            `json:"year_tx_bytes"`
	YearBilled     uint64            `json:"year_billed"`
	MonthAvgBytes  uint64            `json:"month_avg_bytes"`
	Interfaces     []string          `json:"interfaces"`
}

type TrafficConfigUpdate struct {
	ResetDay     int    `json:"reset_day"`
	QuotaBytes   uint64 `json:"quota_bytes"`
	BillingMode  string `json:"billing_mode"`
	Interface    string `json:"interface,omitempty"`
	Calibrate    bool   `json:"calibrate,omitempty"`
	CalibTxBytes uint64 `json:"calib_tx_bytes,omitempty"`
	CalibRxBytes uint64 `json:"calib_rx_bytes,omitempty"`
}

type SysStats struct {
	Hostname      string            `json:"hostname"`
	OSPretty      string            `json:"os_pretty"`
	Kernel        string            `json:"kernel"`
	Arch          string            `json:"arch"`
	CPUModel      string            `json:"cpu_model"`
	CPUCores      int               `json:"cpu_cores"`
	CPUPct        float64           `json:"cpu_pct"`
	Load1         float64           `json:"load1"`
	Load5         float64           `json:"load5"`
	Load15        float64           `json:"load15"`
	UptimeSec     uint64            `json:"uptime_sec"`
	MemTotal      uint64            `json:"mem_total"`
	MemUsed       uint64            `json:"mem_used"`
	MemAvail      uint64            `json:"mem_avail"`
	MemPct        float64           `json:"mem_pct"`
	SwapTotal     uint64            `json:"swap_total"`
	SwapUsed      uint64            `json:"swap_used"`
	SwapPct       float64           `json:"swap_pct"`
	PublicIP      string            `json:"public_ip,omitempty"`
	PrimaryIPs    []string          `json:"primary_ips,omitempty"`
	NetInterfaces []SysNetInterface `json:"net_interfaces,omitempty"`
	Disks         []SysDiskMount    `json:"disks,omitempty"`
	Processes     []SysProcess      `json:"processes,omitempty"`
	Traffic       *SysTrafficStats  `json:"traffic,omitempty"`
	SampledAt     int64             `json:"sampled_at"`
}

type DetectedCert struct {
	Domain     string `json:"domain"`
	CertPath   string `json:"cert_path"`
	KeyPath    string `json:"key_path"`
	Source     string `json:"source"`
	IsWildcard bool   `json:"is_wildcard,omitempty"`
	DaysLeft   int    `json:"days_left"`
	Expired    bool   `json:"expired,omitempty"`
}

type RelayEnvInfo struct {
	Port443Busy    bool           `json:"port_443_busy"`
	Port443Process string         `json:"port_443_process,omitempty"`
	RecommendedTLS int            `json:"recommended_tls_port"`
	Certs          []DetectedCert `json:"certs,omitempty"`
}

type ControlReq struct {
	ReqID            string               `json:"req_id"`
	Op               string               `json:"op"` // "upgrade", "rotate_secret", "rename_device", "sync_relays", "inspect_relay_env", "promote_relay", "demote_relay", "get_display_scale", "set_display_scale", "sys_stats", "set_traffic_config", "traffic_report", "set_probe_targets"
	GitHubRepo       string               `json:"github_repo,omitempty"`
	GitHubToken      string               `json:"github_token,omitempty"`
	Force            bool                 `json:"force,omitempty"`
	NewSecret        string               `json:"new_secret,omitempty"`
	NewName          string               `json:"new_name,omitempty"`
	Relays           []RelaySyncItem      `json:"relays,omitempty"`
	KeepLoopback     *bool                `json:"keep_loopback,omitempty"`
	RelayDomain      string               `json:"relay_domain,omitempty"`
	RelayPort        int                  `json:"relay_port,omitempty"`
	TLSPort          int                  `json:"tls_port,omitempty"`
	RelaySecret      string               `json:"relay_secret,omitempty"`
	TLSCertPath      string               `json:"tls_cert_path,omitempty"`
	TLSKeyPath       string               `json:"tls_key_path,omitempty"`
	DisplayIndex     int                  `json:"display_index,omitempty"`
	ScalePercent     int                  `json:"scale_percent,omitempty"`
	TrafficConfig    *TrafficConfigUpdate `json:"traffic_config,omitempty"`
	TrafficYear      int                  `json:"traffic_year,omitempty"`
	TrafficInterface string               `json:"traffic_interface,omitempty"`
	ProbeTargets     []ProbeTargetSpec    `json:"probe_targets,omitempty"`
}

type ControlResp struct {
	ReqID            string            `json:"req_id"`
	Op               string            `json:"op"`
	OK               bool              `json:"ok"`
	Updated          bool              `json:"updated,omitempty"`
	Version          string            `json:"version,omitempty"`
	Message          string            `json:"message,omitempty"`
	Error            string            `json:"error,omitempty"`
	Restarting       bool              `json:"restarting,omitempty"`
	DeviceName       string            `json:"device_name,omitempty"`
	RelayCount       int               `json:"relay_count,omitempty"`
	RelayURL         string            `json:"relay_url,omitempty"`
	RelaySecret      string            `json:"relay_secret,omitempty"`
	IsRelayHost      *bool             `json:"is_relay_host,omitempty"`
	TLSEnabled       bool              `json:"tls_enabled,omitempty"`
	RelayEnv         *RelayEnvInfo     `json:"relay_env,omitempty"`
	DisplayIndex     int               `json:"display_index,omitempty"`
	ScalePercent     int               `json:"scale_percent,omitempty"`
	RecommendedScale int               `json:"recommended_scale,omitempty"`
	AvailableScales  []int             `json:"available_scales,omitempty"`
	SysStats          *SysStats         `json:"sys_stats,omitempty"`
	TrafficReport     *SysTrafficReport `json:"traffic_report,omitempty"`
	LanNetwork        *LanNetworkInfo   `json:"lan_network,omitempty"`
	BitrateKbps       int               `json:"bitrate_kbps,omitempty"`
	TargetBitrateKbps int               `json:"target_bitrate_kbps,omitempty"`
}

// LanDiscoveredService represents a real reachable router, modem, NAS, or hypervisor WebUI
// discovered on the remote host's local LAN subnet (deduplicated 1 primary entry per host).
type LanDiscoveredService struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Kind      string `json:"kind"` // "router" | "modem" | "hypervisor" | "nas"
	Vendor    string `json:"vendor,omitempty"`
	Host      string `json:"host"`
	Port      int    `json:"port"`
	Proto     string `json:"proto"` // "http" | "https"
	IsGateway bool   `json:"is_gateway,omitempty"`
}

// LanNetworkInfo describes the remote host's local LAN environment (default router gateway,
// LAN IPs, discovered routers/WebUIs, and Unraid WebUI ports) to power one-click LAN web UI tunneling.
type LanNetworkInfo struct {
	LANIPs             []string               `json:"lan_ips,omitempty"`
	GatewayIP          string                 `json:"gateway_ip,omitempty"`
	UnraidVersion      string                 `json:"unraid_version,omitempty"`
	UnraidHTTPPort     int                    `json:"unraid_http_port,omitempty"`
	UnraidHTTPSPort    int                    `json:"unraid_https_port,omitempty"`
	UnraidUseSSL       string                 `json:"unraid_use_ssl,omitempty"`
	DiscoveredServices []LanDiscoveredService `json:"discovered_services,omitempty"`
}

type TunnelOpenMsg struct {
	ID     uint32 `json:"id"`
	Target string `json:"target"` // "host:port", e.g. "192.168.1.1:80" or "127.0.0.1:80"
}

type TunnelReadyMsg struct {
	ID    uint32 `json:"id"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

type TunnelCloseMsg struct {
	ID     uint32 `json:"id"`
	Reason string `json:"reason,omitempty"`
}

// FrameRect is one dirty tile/region encoded as JPEG or PNG.
type FrameRect struct {
	X     uint16
	Y     uint16
	W     uint16
	H     uint16
	Codec uint8
	Data  []byte
}

// FramePacket is a single screen update composed of 1..N dirty rects.
type FramePacket struct {
	Seq        uint32
	Width      uint16
	Height     uint16
	DisplayIdx uint8
	Flags      uint8
	Rects      []FrameRect
}

// DecodeFileChunkBin parses a MsgFileChunkBin payload (after the leading MsgType byte).
// Format: [4B seqBE][1B tidLen][tid bytes][raw data...]
func DecodeFileChunkBin(payload []byte) (seq uint32, tid string, data []byte, ok bool) {
	if len(payload) < 5 {
		return 0, "", nil, false
	}
	seq = binary.BigEndian.Uint32(payload[0:4])
	tidLen := int(payload[4])
	if 5+tidLen > len(payload) {
		return 0, "", nil, false
	}
	tid = string(payload[5 : 5+tidLen])
	data = payload[5+tidLen:]
	return seq, tid, data, true
}

// EncodeFileChunkAck builds a full MsgFileChunkAck message (including leading MsgType byte).
// Format: [1B 0x23][4B seqBE][1B okFlag][1B tidLen][tid bytes][err UTF-8 bytes]
func EncodeFileChunkAck(seq uint32, okFlag bool, tid string, errMsg string) []byte {
	if len(tid) > 255 {
		tid = tid[:255]
	}
	errBytes := []byte(errMsg)
	buf := make([]byte, 1+4+1+1+len(tid)+len(errBytes))
	buf[0] = MsgFileChunkAck
	binary.BigEndian.PutUint32(buf[1:5], seq)
	if okFlag {
		buf[5] = 1
	}
	buf[6] = byte(len(tid))
	copy(buf[7:7+len(tid)], tid)
	copy(buf[7+len(tid):], errBytes)
	return buf
}

// DecodeFileChunkAck parses a MsgFileChunkAck payload (after the leading MsgType byte).
func DecodeFileChunkAck(payload []byte) (seq uint32, okFlag bool, tid string, errMsg string, ok bool) {
	if len(payload) < 6 {
		return 0, false, "", "", false
	}
	seq = binary.BigEndian.Uint32(payload[0:4])
	okFlag = payload[4] == 1
	tidLen := int(payload[5])
	if 6+tidLen > len(payload) {
		return 0, false, "", "", false
	}
	tid = string(payload[6 : 6+tidLen])
	if 6+tidLen < len(payload) {
		errMsg = string(payload[6+tidLen:])
	}
	return seq, okFlag, tid, errMsg, true
}

// EncodeFileDownloadBin builds a full MsgFileDownloadBin packet (including leading MsgType byte).
// Format: [1B 0x24][4B seqBE][1B tidLen][tid bytes][raw data...]
func EncodeFileDownloadBin(seq uint32, tid string, data []byte) []byte {
	if len(tid) > 255 {
		tid = tid[:255]
	}
	buf := make([]byte, 1+4+1+len(tid)+len(data))
	buf[0] = MsgFileDownloadBin
	binary.BigEndian.PutUint32(buf[1:5], seq)
	buf[5] = byte(len(tid))
	copy(buf[6:6+len(tid)], tid)
	copy(buf[6+len(tid):], data)
	return buf
}

// EncodeFrame serializes FramePacket including the leading MsgFrame byte.
func EncodeFrame(f *FramePacket) []byte {
	total := 1 + 4 + 2 + 2 + 1 + 1 + 2
	for _, r := range f.Rects {
		total += 2 + 2 + 2 + 2 + 1 + 4 + len(r.Data)
	}
	buf := make([]byte, total)
	off := 0
	buf[off] = MsgFrame
	off++
	binary.BigEndian.PutUint32(buf[off:], f.Seq)
	off += 4
	binary.BigEndian.PutUint16(buf[off:], f.Width)
	off += 2
	binary.BigEndian.PutUint16(buf[off:], f.Height)
	off += 2
	buf[off] = f.DisplayIdx
	off++
	buf[off] = f.Flags
	off++
	binary.BigEndian.PutUint16(buf[off:], uint16(len(f.Rects)))
	off += 2

	for _, r := range f.Rects {
		binary.BigEndian.PutUint16(buf[off:], r.X)
		off += 2
		binary.BigEndian.PutUint16(buf[off:], r.Y)
		off += 2
		binary.BigEndian.PutUint16(buf[off:], r.W)
		off += 2
		binary.BigEndian.PutUint16(buf[off:], r.H)
		off += 2
		buf[off] = r.Codec
		off++
		binary.BigEndian.PutUint32(buf[off:], uint32(len(r.Data)))
		off += 4
		copy(buf[off:], r.Data)
		off += len(r.Data)
	}
	return buf
}

// DecodeFrame deserializes a FramePacket payload (excluding the leading MsgFrame byte).
func DecodeFrame(payload []byte) (*FramePacket, error) {
	if len(payload) < 12 {
		return nil, errors.New("frame packet too short")
	}
	off := 0
	f := &FramePacket{
		Seq:        binary.BigEndian.Uint32(payload[off:]),
		Width:      binary.BigEndian.Uint16(payload[off+4:]),
		Height:     binary.BigEndian.Uint16(payload[off+6:]),
		DisplayIdx: payload[off+8],
		Flags:      payload[off+9],
	}
	count := int(binary.BigEndian.Uint16(payload[off+10:]))
	off += 12
	f.Rects = make([]FrameRect, 0, count)
	for i := 0; i < count; i++ {
		if off+13 > len(payload) {
			return nil, errors.New("truncated rect header")
		}
		r := FrameRect{
			X:     binary.BigEndian.Uint16(payload[off:]),
			Y:     binary.BigEndian.Uint16(payload[off+2:]),
			W:     binary.BigEndian.Uint16(payload[off+4:]),
			H:     binary.BigEndian.Uint16(payload[off+6:]),
			Codec: payload[off+8],
		}
		dlen := int(binary.BigEndian.Uint32(payload[off+9:]))
		off += 13
		if off+dlen > len(payload) {
			return nil, errors.New("truncated rect data")
		}
		r.Data = make([]byte, dlen)
		copy(r.Data, payload[off:off+dlen])
		off += dlen
		f.Rects = append(f.Rects, r)
	}
	return f, nil
}

// EncodeH264Frame builds a binary MsgH264Frame packet (H.264 Annex-B).
// [1B MsgH264Frame][4B seq][2B width][2B height][1B displayIdx][1B flags (bit0=keyframe, bit1=hevc)][4B dataLen][Annex-B NAL bytes...]
func EncodeH264Frame(seq uint32, width, height uint16, displayIdx uint8, keyframe bool, nalData []byte) []byte {
	return EncodeVideoFrame(seq, width, height, displayIdx, keyframe, false, nalData)
}

// EncodeVideoFrame builds a binary MsgH264Frame packet carrying either H.264 or HEVC (H.265) Annex-B NAL units.
func EncodeVideoFrame(seq uint32, width, height uint16, displayIdx uint8, keyframe, hevc bool, nalData []byte) []byte {
	buf := make([]byte, 1+4+2+2+1+1+4+len(nalData))
	buf[0] = MsgH264Frame
	binary.BigEndian.PutUint32(buf[1:5], seq)
	binary.BigEndian.PutUint16(buf[5:7], width)
	binary.BigEndian.PutUint16(buf[7:9], height)
	buf[9] = displayIdx
	var flags uint8
	if keyframe {
		flags |= FrameFlagKeyframe
	}
	if hevc {
		flags |= FrameFlagHEVC
	}
	buf[10] = flags
	binary.BigEndian.PutUint32(buf[11:15], uint32(len(nalData)))
	copy(buf[15:], nalData)
	return buf
}

// AudioPacket carries one encoded system audio frame (AAC-LC / IMA-ADPCM / PCM16).
type AudioPacket struct {
	Codec       uint8
	Channels    uint8
	SampleRate  uint32 // e.g. 48000
	Seq         uint32
	TimestampMs uint32
	Data        []byte
}

// EncodeAudioFrame builds a binary MsgAudioFrame packet:
// [1B MsgAudioFrame][1B codec][1B channels][2B sampleRate/100 BE][4B seq BE][4B timestampMs BE][payload...]
func EncodeAudioFrame(pkt *AudioPacket) []byte {
	buf := make([]byte, 1+12+len(pkt.Data))
	buf[0] = MsgAudioFrame
	buf[1] = pkt.Codec
	buf[2] = pkt.Channels
	srDiv := uint16(pkt.SampleRate / 100)
	if srDiv == 0 {
		srDiv = 480
	}
	binary.BigEndian.PutUint16(buf[3:5], srDiv)
	binary.BigEndian.PutUint32(buf[5:9], pkt.Seq)
	binary.BigEndian.PutUint32(buf[9:13], pkt.TimestampMs)
	copy(buf[13:], pkt.Data)
	return buf
}

// DecodeAudioFrame parses a MsgAudioFrame payload (excluding the leading MsgAudioFrame byte).
func DecodeAudioFrame(payload []byte) (*AudioPacket, error) {
	if len(payload) < 12 {
		return nil, errors.New("audio packet too short")
	}
	data := make([]byte, len(payload)-12)
	copy(data, payload[12:])
	return &AudioPacket{
		Codec:       payload[0],
		Channels:    payload[1],
		SampleRate:  uint32(binary.BigEndian.Uint16(payload[2:4])) * 100,
		Seq:         binary.BigEndian.Uint32(payload[4:8]),
		TimestampMs: binary.BigEndian.Uint32(payload[8:12]),
		Data:        data,
	}, nil
}

// EncodeTunnelData builds a full binary MsgTunnelData packet: [1B 0x52][4B id BE][raw bytes...].
func EncodeTunnelData(id uint32, data []byte) []byte {
	buf := make([]byte, 5+len(data))
	buf[0] = MsgTunnelData
	binary.BigEndian.PutUint32(buf[1:5], id)
	copy(buf[5:], data)
	return buf
}

// DecodeTunnelData parses a MsgTunnelData payload (excluding the leading MsgTunnelData byte).
func DecodeTunnelData(payload []byte) (id uint32, data []byte, ok bool) {
	if len(payload) < 4 {
		return 0, nil, false
	}
	return binary.BigEndian.Uint32(payload[0:4]), payload[4:], true
}
