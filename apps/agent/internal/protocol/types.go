// Package protocol contains the wire types shared with the monitoring server.
//
// The definitions mirror packages/protocol/src in the TypeScript repository.
// Only the agent->server and server->agent messages are represented here; the
// dashboard DTOs are intentionally omitted.
package protocol

import "encoding/json"

const (
	// ProtocolVersion is the only protocol version this agent speaks.
	ProtocolVersion = 1
	// AgentMessageMaxBytes is the server's maximum accepted WebSocket message.
	AgentMessageMaxBytes = 512 * 1024
	// MaxTelemetryBatchItems matches the protocol's telemetry_batch bound.
	MaxTelemetryBatchItems = 120
	// MaxProcessSamples matches the protocol's processes bound.
	MaxProcessSamples = 160
	// MaxLatencyMeasurements matches the latency_report bound.
	MaxLatencyMeasurements = 64
	// MaxLatencyTargets matches the latency_plan bound.
	MaxLatencyTargets = 64
)

// Collector keys are the stable identifiers used in collector status messages.
const (
	CollectorCPU         = "cpu"
	CollectorMemory      = "memory"
	CollectorNetwork     = "network"
	CollectorDiskIO      = "diskio"
	CollectorFilesystem  = "filesystem"
	CollectorDocker      = "docker"
	CollectorSystemd     = "systemd"
	CollectorTemperature = "temperature"
	CollectorHardware    = "hardware"
	CollectorUpdates     = "updates"
	CollectorGPU         = "gpu"
	CollectorTailscale   = "tailscale"
	CollectorProcesses   = "processes"
)

// CollectorKeys is the canonical, ordered list of collector keys.
var CollectorKeys = []string{
	CollectorCPU,
	CollectorMemory,
	CollectorNetwork,
	CollectorDiskIO,
	CollectorFilesystem,
	CollectorDocker,
	CollectorSystemd,
	CollectorTemperature,
	CollectorHardware,
	CollectorUpdates,
	CollectorGPU,
	CollectorTailscale,
	CollectorProcesses,
}

// CpuSample mirrors CpuSampleSchema.
type CpuSample struct {
	UsagePct        float64    `json:"usagePct"`
	UserPct         float64    `json:"userPct"`
	SystemPct       float64    `json:"systemPct"`
	IdlePct         float64    `json:"idlePct"`
	IowaitPct       float64    `json:"iowaitPct"`
	StealPct        float64    `json:"stealPct"`
	PerCorePct      []*float64 `json:"perCorePct"`
	Load1           *float64   `json:"load1"`
	Load5           *float64   `json:"load5"`
	Load15          *float64   `json:"load15"`
	FrequencyMhz    *float64   `json:"frequencyMhz"`
	TemperatureMaxC *float64   `json:"temperatureMaxC"`
	PhysicalCores   *int       `json:"physicalCores"`
	LogicalCores    int        `json:"logicalCores"`
}

// MemorySample mirrors MemorySampleSchema.
type MemorySample struct {
	TotalBytes       int64  `json:"totalBytes"`
	UsedBytes        int64  `json:"usedBytes"`
	AvailableBytes   int64  `json:"availableBytes"`
	CachedBytes      *int64 `json:"cachedBytes"`
	BuffersBytes     *int64 `json:"buffersBytes"`
	SwapTotalBytes   int64  `json:"swapTotalBytes"`
	SwapUsedBytes    int64  `json:"swapUsedBytes"`
	CommitUsedBytes  *int64 `json:"commitUsedBytes,omitempty"`
	CommitLimitBytes *int64 `json:"commitLimitBytes,omitempty"`
	CommitPeakBytes  *int64 `json:"commitPeakBytes,omitempty"`
}

// FilesystemSample mirrors FilesystemSampleSchema.
type FilesystemSample struct {
	Mount          string  `json:"mount"`
	FSType         string  `json:"fsType"`
	Device         string  `json:"device"`
	Label          *string `json:"label,omitempty"`
	TotalBytes     int64   `json:"totalBytes"`
	UsedBytes      int64   `json:"usedBytes"`
	AvailableBytes int64   `json:"availableBytes"`
	ReadOnly       bool    `json:"readOnly,omitempty"`
}

// DiskSample mirrors DiskSampleSchema.
type DiskSample struct {
	Device         string   `json:"device"`
	ReadBytes      int64    `json:"readBytes"`
	WriteBytes     int64    `json:"writeBytes"`
	ReadOps        int64    `json:"readOps"`
	WriteOps       int64    `json:"writeOps"`
	ReadBps        *float64 `json:"readBps"`
	WriteBps       *float64 `json:"writeBps"`
	ReadIops       *float64 `json:"readIops"`
	WriteIops      *float64 `json:"writeIops"`
	ReadLatencyMs  *float64 `json:"readLatencyMs"`
	WriteLatencyMs *float64 `json:"writeLatencyMs"`
	QueueLength    *float64 `json:"queueLength"`
	UtilizationPct *float64 `json:"utilizationPct"`
	LatencyMs      *float64 `json:"latencyMs"`
	Model          *string  `json:"model"`
}

// NetworkInterfaceSample mirrors NetworkInterfaceSampleSchema.
type NetworkInterfaceSample struct {
	Interface      string   `json:"interface"`
	Name           *string  `json:"name,omitempty"`
	Description    *string  `json:"description,omitempty"`
	MAC            *string  `json:"mac,omitempty"`
	MTU            *int     `json:"mtu,omitempty"`
	RxBytes        int64    `json:"rxBytes"`
	TxBytes        int64    `json:"txBytes"`
	RxPackets      int64    `json:"rxPackets"`
	TxPackets      int64    `json:"txPackets"`
	RxErrors       int64    `json:"rxErrors"`
	TxErrors       int64    `json:"txErrors"`
	RxDropped      int64    `json:"rxDropped"`
	TxDropped      int64    `json:"txDropped"`
	RxBps          *float64 `json:"rxBps"`
	TxBps          *float64 `json:"txBps"`
	LinkUp         *bool    `json:"linkUp"`
	SpeedMbps      *float64 `json:"speedMbps"`
	Addresses      []string `json:"addresses"`
	Classification string   `json:"classification"`
}

// TemperatureSample mirrors TemperatureSampleSchema.
type TemperatureSample struct {
	Sensor  string  `json:"sensor"`
	Label   *string `json:"label"`
	Celsius float64 `json:"celsius"`
}

// GpuSample mirrors GpuSampleSchema.
type GpuSample struct {
	Index            int      `json:"index"`
	Name             string   `json:"name"`
	UtilizationPct   *float64 `json:"utilizationPct"`
	MemoryUsedBytes  *float64 `json:"memoryUsedBytes"`
	MemoryTotalBytes *float64 `json:"memoryTotalBytes"`
	TemperatureC     *float64 `json:"temperatureC"`
	PowerWatts       *float64 `json:"powerWatts"`
}

// ProcessSample mirrors ProcessSampleSchema. Command is always an executable
// basename; command-line arguments and environment variables never enter this
// type.
type ProcessSample struct {
	PID         int      `json:"pid"`
	StartedAt   int64    `json:"startedAt"`
	Name        string   `json:"name"`
	Command     string   `json:"command"`
	State       string   `json:"state"`
	Threads     int      `json:"threads"`
	CPUPct      *float64 `json:"cpuPct"`
	CPULazyPct  *float64 `json:"cpuLazyPct"`
	MemoryBytes int64    `json:"memoryBytes"`
	MemoryPct   float64  `json:"memoryPct"`
}

// TelemetrySnapshot mirrors TelemetrySnapshotSchema.
type TelemetrySnapshot struct {
	CPU           CpuSample                `json:"cpu"`
	Memory        MemorySample             `json:"memory"`
	UptimeSeconds int64                    `json:"uptimeSeconds"`
	ProcessCount  *int                     `json:"processCount"`
	Filesystems   []FilesystemSample       `json:"filesystems"`
	Disks         []DiskSample             `json:"disks"`
	Network       []NetworkInterfaceSample `json:"network"`
	Temperatures  []TemperatureSample      `json:"temperatures"`
	GPUs          []GpuSample              `json:"gpus,omitempty"`
}

// HardwareInventory mirrors HardwareInventorySchema.
type HardwareInventory struct {
	CPUModel         *string         `json:"cpuModel"`
	PhysicalCores    *int            `json:"physicalCores"`
	LogicalCores     *int            `json:"logicalCores"`
	TotalMemoryBytes *int64          `json:"totalMemoryBytes"`
	MemoryModules    []MemoryModule  `json:"memoryModules,omitempty"`
	Motherboard      *Motherboard    `json:"motherboard"`
	BIOS             *BIOS           `json:"bios"`
	GPUs             []HardwareGPU   `json:"gpus,omitempty"`
	StorageDevices   []StorageDevice `json:"storageDevices,omitempty"`
	ThermalSensors   []string        `json:"thermalSensors,omitempty"`
	Virtualization   *string         `json:"virtualization"`
}

// MemoryModule is optional hardware inventory data.
type MemoryModule struct {
	SizeBytes *int64  `json:"sizeBytes"`
	Type      *string `json:"type"`
	SpeedMhz  *int64  `json:"speedMhz"`
	Locator   *string `json:"locator"`
}

// Motherboard mirrors the nested motherboard object.
type Motherboard struct {
	Vendor  *string `json:"vendor"`
	Name    *string `json:"name"`
	Version *string `json:"version"`
}

// BIOS mirrors the nested BIOS object.
type BIOS struct {
	Vendor  *string `json:"vendor"`
	Version *string `json:"version"`
	Date    *string `json:"date"`
}

// HardwareGPU mirrors the GPU inventory object.
type HardwareGPU struct {
	Name        string   `json:"name"`
	Vendor      *string  `json:"vendor"`
	MemoryBytes *float64 `json:"memoryBytes"`
	Driver      *string  `json:"driver"`
}

// StorageDevice mirrors the storage inventory object.
type StorageDevice struct {
	Name         string  `json:"name"`
	Model        *string `json:"model"`
	SizeBytes    *int64  `json:"sizeBytes"`
	Rotational   *bool   `json:"rotational"`
	SmartHealthy *bool   `json:"smartHealthy"`
}

// SystemInventory mirrors SystemInventorySchema.
type SystemInventory struct {
	Hostname            string  `json:"hostname"`
	Distribution        string  `json:"distribution"`
	DistributionVersion string  `json:"distributionVersion"`
	Kernel              string  `json:"kernel"`
	Arch                string  `json:"arch"`
	Platform            string  `json:"platform,omitempty"`
	BootTime            *int64  `json:"bootTime"`
	Timezone            *string `json:"timezone"`
	ProcessCount        *int    `json:"processCount"`
}

// Inventory mirrors InventorySchema.
type Inventory struct {
	Hardware    HardwareInventory `json:"hardware"`
	System      SystemInventory   `json:"system"`
	CollectedAt int64             `json:"collectedAt"`
}

// CollectorState mirrors CollectorStateSchema.
type CollectorState struct {
	Key           string  `json:"key"`
	Available     bool    `json:"available"`
	Supported     *bool   `json:"supported,omitempty"`
	Reason        *string `json:"reason,omitempty"`
	Detail        *string `json:"detail"`
	LastSuccessAt *int64  `json:"lastSuccessAt"`
	LastErrorAt   *int64  `json:"lastErrorAt"`
	LastError     *string `json:"lastError"`
}

// Container mirrors ContainerSchema.
type Container struct {
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	Image            string   `json:"image"`
	State            string   `json:"state"`
	Status           *string  `json:"status"`
	Health           *string  `json:"health"`
	RestartCount     *int     `json:"restartCount"`
	CPUPct           *float64 `json:"cpuPct"`
	MemoryBytes      *int64   `json:"memoryBytes"`
	MemoryLimitBytes *int64   `json:"memoryLimitBytes"`
	NetworkRxBytes   *int64   `json:"networkRxBytes"`
	NetworkTxBytes   *int64   `json:"networkTxBytes"`
	BlockReadBytes   *int64   `json:"blockReadBytes"`
	BlockWriteBytes  *int64   `json:"blockWriteBytes"`
	CreatedAt        *int64   `json:"createdAt"`
	StartedAt        *int64   `json:"startedAt"`
}

// Service mirrors ServiceSchema.
type Service struct {
	Name          string  `json:"name"`
	Description   *string `json:"description"`
	LoadState     string  `json:"loadState"`
	ActiveState   string  `json:"activeState"`
	SubState      string  `json:"subState"`
	UnitFileState *string `json:"unitFileState"`
	Failed        bool    `json:"failed"`
	LastChangedAt *int64  `json:"lastChangedAt"`
}

// Updates mirrors UpdatesSchema.
type Updates struct {
	PendingCount   *int    `json:"pendingCount"`
	SecurityCount  *int    `json:"securityCount"`
	RebootRequired *bool   `json:"rebootRequired"`
	CheckedAt      int64   `json:"checkedAt"`
	Detail         *string `json:"detail"`
}

// TailscaleInfo mirrors TailscaleInfoSchema.
type TailscaleInfo struct {
	Installed      bool     `json:"installed"`
	BackendState   *string  `json:"backendState"`
	NodeID         *string  `json:"nodeId"`
	Hostname       *string  `json:"hostname"`
	DNSName        *string  `json:"dnsName"`
	Addresses      []string `json:"addresses"`
	Online         *bool    `json:"online"`
	Relayed        *bool    `json:"relayed"`
	LatencyMs      *float64 `json:"latencyMs"`
	PeersReachable *int     `json:"peersReachable"`
}

// HardwareSummary mirrors the announcement/inventory summary object.
type HardwareSummary struct {
	CPUModel         *string `json:"cpuModel"`
	PhysicalCores    *int    `json:"physicalCores"`
	LogicalCores     *int    `json:"logicalCores"`
	TotalMemoryBytes *int64  `json:"totalMemoryBytes"`
}

// AnnouncementOS mirrors the announcement OS block.
type AnnouncementOS struct {
	Distribution        string `json:"distribution"`
	DistributionVersion string `json:"distributionVersion"`
	Kernel              string `json:"kernel"`
	Arch                string `json:"arch"`
	Platform            string `json:"platform,omitempty"`
}

// AnnouncementInterface mirrors the summarized interface announcement object.
type AnnouncementInterface struct {
	Name           string   `json:"name"`
	Classification string   `json:"classification"`
	Addresses      []string `json:"addresses"`
	SpeedMbps      *float64 `json:"speedMbps"`
	LinkUp         *bool    `json:"linkUp"`
}

// ActiveMonitoringConfig reports the managed configuration overlay currently
// in effect so a server restored from an older database can detect a mismatch
// without discarding the agent's active configuration.
type ActiveMonitoringConfig struct {
	SchemaVersion int    `json:"schemaVersion"`
	Mode          string `json:"mode"`
	Revision      int64  `json:"revision"`
	Generation    string `json:"generation"`
	Digest        string `json:"digest"`
}

// AgentUpdateAnnouncement is the durable helper update state reported after a
// reconnect or restart so the server can reconcile the update job.
type AgentUpdateAnnouncement struct {
	RequestID string `json:"requestId"`
	State     string `json:"state"`
	Version   string `json:"version"`
	Detail    string `json:"detail,omitempty"`
}

// Announcement is the first message on every WebSocket session.
type Announcement struct {
	Type                   string                   `json:"type"`
	Seq                    int64                    `json:"seq"`
	ProtocolVersion        int                      `json:"protocolVersion"`
	AgentVersion           string                   `json:"agentVersion"`
	MachineID              string                   `json:"machineId"`
	BootID                 string                   `json:"bootId"`
	SessionID              string                   `json:"sessionId"`
	Hostname               string                   `json:"hostname"`
	StartedAt              int64                    `json:"startedAt"`
	OS                     AnnouncementOS           `json:"os"`
	HardwareSummary        HardwareSummary          `json:"hardwareSummary"`
	Collectors             []CollectorState         `json:"collectors"`
	Interfaces             []AnnouncementInterface  `json:"interfaces"`
	Tailscale              *TailscaleInfo           `json:"tailscale"`
	Capabilities           []string                 `json:"capabilities"`
	ActiveMonitoringConfig *ActiveMonitoringConfig  `json:"activeMonitoringConfig,omitempty"`
	AgentUpdate            *AgentUpdateAnnouncement `json:"agentUpdate,omitempty"`
}

// HeartbeatMessage mirrors HeartbeatMessageSchema.
type HeartbeatMessage struct {
	Type          string `json:"type"`
	Seq           int64  `json:"seq"`
	BootID        string `json:"bootId"`
	SessionID     string `json:"sessionId"`
	SentAt        int64  `json:"sentAt"`
	UptimeSeconds *int64 `json:"uptimeSeconds"`
}

// TelemetryItem is one sequence-numbered snapshot inside telemetry_batch.
type TelemetryItem struct {
	Seq        int64             `json:"seq"`
	ObservedAt int64             `json:"observedAt"`
	Snapshot   TelemetrySnapshot `json:"snapshot"`
}

// TelemetryMessage is the protocol's single-snapshot message. The agent emits
// telemetry_batch for parity with the Bun implementation; this type is retained
// so the complete agent->server protocol is represented and validated.
type TelemetryMessage struct {
	Type       string            `json:"type"`
	Seq        int64             `json:"seq"`
	BootID     string            `json:"bootId"`
	SessionID  string            `json:"sessionId"`
	ObservedAt int64             `json:"observedAt"`
	Snapshot   TelemetrySnapshot `json:"snapshot"`
}

// TelemetryBatchMessage mirrors TelemetryBatchMessageSchema.
type TelemetryBatchMessage struct {
	Type      string          `json:"type"`
	BootID    string          `json:"bootId"`
	SessionID string          `json:"sessionId"`
	Items     []TelemetryItem `json:"items"`
}

// InventoryMessage mirrors InventoryMessageSchema.
type InventoryMessage struct {
	Type       string         `json:"type"`
	Seq        int64          `json:"seq"`
	BootID     string         `json:"bootId"`
	SessionID  string         `json:"sessionId"`
	ObservedAt int64          `json:"observedAt"`
	Inventory  Inventory      `json:"inventory"`
	Tailscale  *TailscaleInfo `json:"tailscale"`
}

// ContainersMessage mirrors ContainersMessageSchema.
type ContainersMessage struct {
	Type       string      `json:"type"`
	Seq        int64       `json:"seq"`
	BootID     string      `json:"bootId"`
	SessionID  string      `json:"sessionId"`
	ObservedAt int64       `json:"observedAt"`
	Containers []Container `json:"containers"`
}

// ServicesMessage mirrors ServicesMessageSchema.
type ServicesMessage struct {
	Type       string    `json:"type"`
	Seq        int64     `json:"seq"`
	BootID     string    `json:"bootId"`
	SessionID  string    `json:"sessionId"`
	ObservedAt int64     `json:"observedAt"`
	Services   []Service `json:"services"`
}

// UpdatesMessage mirrors UpdatesMessageSchema.
type UpdatesMessage struct {
	Type       string  `json:"type"`
	Seq        int64   `json:"seq"`
	BootID     string  `json:"bootId"`
	SessionID  string  `json:"sessionId"`
	ObservedAt int64   `json:"observedAt"`
	Updates    Updates `json:"updates"`
}

// CollectorStatusMessage mirrors CollectorStatusMessageSchema.
type CollectorStatusMessage struct {
	Type       string           `json:"type"`
	Seq        int64            `json:"seq"`
	BootID     string           `json:"bootId"`
	SessionID  string           `json:"sessionId"`
	ObservedAt int64            `json:"observedAt"`
	Collectors []CollectorState `json:"collectors"`
}

// ProcessesMessage mirrors ProcessesMessageSchema.
type ProcessesMessage struct {
	Type              string          `json:"type"`
	Seq               int64           `json:"seq"`
	BootID            string          `json:"bootId"`
	SessionID         string          `json:"sessionId"`
	ObservedAt        int64           `json:"observedAt"`
	TotalProcessCount int             `json:"totalProcessCount"`
	Processes         []ProcessSample `json:"processes"`
}

// ShutdownMessage mirrors ShutdownMessageSchema.
type ShutdownMessage struct {
	Type      string `json:"type"`
	Seq       int64  `json:"seq"`
	BootID    string `json:"bootId"`
	SessionID string `json:"sessionId"`
	At        int64  `json:"at"`
	Reason    string `json:"reason"`
}

// CommandResultMessage mirrors AgentCommandResultMessageSchema.
type CommandResultMessage struct {
	Type        string         `json:"type"`
	BootID      string         `json:"bootId"`
	SessionID   string         `json:"sessionId"`
	RequestID   string         `json:"requestId"`
	OK          bool           `json:"ok"`
	CompletedAt int64          `json:"completedAt"`
	Error       *string        `json:"error"`
	Result      map[string]any `json:"result"`
}

// LatencyMeasurement mirrors LatencyMeasurementSchema.
type LatencyMeasurement struct {
	TargetMachineID  string   `json:"targetMachineId"`
	Transport        string   `json:"transport"`
	Method           string   `json:"method"`
	Address          string   `json:"address"`
	ObservedAt       int64    `json:"observedAt"`
	MinRTTMs         *float64 `json:"minRttMs"`
	AvgRTTMs         *float64 `json:"avgRttMs"`
	MaxRTTMs         *float64 `json:"maxRttMs"`
	JitterMs         *float64 `json:"jitterMs"`
	PacketLossPct    *float64 `json:"packetLossPct"`
	ProbeCount       int      `json:"probeCount"`
	SuccessCount     int      `json:"successCount"`
	Reachable        bool     `json:"reachable"`
	DirectConnection *bool    `json:"directConnection"`
	Relayed          *bool    `json:"relayed"`
	Error            *string  `json:"error"`
}

// LatencyReportMessage mirrors LatencyReportMessageSchema.
type LatencyReportMessage struct {
	Type         string               `json:"type"`
	BootID       string               `json:"bootId"`
	SessionID    string               `json:"sessionId"`
	BatchID      string               `json:"batchId"`
	ObservedAt   int64                `json:"observedAt"`
	Measurements []LatencyMeasurement `json:"measurements"`
}

// SpeedtestAttempt mirrors SpeedtestAttemptSchema.
type SpeedtestAttempt struct {
	ServerID   string  `json:"serverId"`
	ServerName string  `json:"serverName"`
	Host       string  `json:"host"`
	Port       int     `json:"port"`
	Phase      string  `json:"phase"`
	Reason     string  `json:"reason"`
	Code       *string `json:"code"`
	At         int64   `json:"at"`
	Connected  bool    `json:"connected"`
}

// SpeedtestFallback mirrors SpeedtestServerFallbackSchema.
type SpeedtestFallback struct {
	FromServerID   string `json:"fromServerId"`
	FromServerName string `json:"fromServerName"`
	ToServerID     string `json:"toServerId"`
	ToServerName   string `json:"toServerName"`
	Reason         string `json:"reason"`
	At             int64  `json:"at"`
}

// SpeedtestProgressMessage mirrors SpeedtestProgressMessageSchema.
type SpeedtestProgressMessage struct {
	Type                     string              `json:"type"`
	BootID                   string              `json:"bootId"`
	SessionID                string              `json:"sessionId"`
	TestID                   string              `json:"testId"`
	ObservedAt               int64               `json:"observedAt"`
	Phase                    string              `json:"phase"`
	Progress                 float64             `json:"progress"`
	CurrentMbps              *float64            `json:"currentMbps"`
	LatencyMs                *float64            `json:"latencyMs"`
	JitterMs                 *float64            `json:"jitterMs"`
	DownloadMbps             *float64            `json:"downloadMbps"`
	UploadMbps               *float64            `json:"uploadMbps"`
	Bytes                    int64               `json:"bytes"`
	ElapsedMs                int64               `json:"elapsedMs"`
	Error                    *string             `json:"error"`
	ErrorCode                *string             `json:"errorCode,omitempty"`
	ServerID                 *string             `json:"serverId,omitempty"`
	ServerName               *string             `json:"serverName,omitempty"`
	ServerHost               *string             `json:"serverHost,omitempty"`
	ResolvedIP               *string             `json:"resolvedIp,omitempty"`
	Transport                *string             `json:"transport,omitempty"`
	CurrentPort              *int                `json:"currentPort,omitempty"`
	DownloadPort             *int                `json:"downloadPort,omitempty"`
	UploadPort               *int                `json:"uploadPort,omitempty"`
	EffectiveStreams         *int                `json:"effectiveStreams,omitempty"`
	ActualDownloadDurationMs *int64              `json:"actualDownloadDurationMs,omitempty"`
	ActualUploadDurationMs   *int64              `json:"actualUploadDurationMs,omitempty"`
	Attempt                  *int                `json:"attempt,omitempty"`
	MaxAttempts              *int                `json:"maxAttempts,omitempty"`
	Endpoint                 *string             `json:"endpoint,omitempty"`
	SelectionMs              *int64              `json:"selectionMs,omitempty"`
	Attempts                 []SpeedtestAttempt  `json:"attempts,omitempty"`
	ServerFallbacks          []SpeedtestFallback `json:"serverFallbacks,omitempty"`
}

// AgentCommand is a server command.
type AgentCommand struct {
	Type      string         `json:"type"`
	RequestID string         `json:"requestId"`
	Command   string         `json:"command"`
	Payload   map[string]any `json:"payload"`
	Deadline  int64          `json:"deadline"`
}

// LatencyPlanTarget mirrors LatencyPlanTargetSchema.
type LatencyPlanTarget struct {
	TargetMachineID string `json:"targetMachineId"`
	Transport       string `json:"transport"`
	Method          string `json:"method"`
	Address         string `json:"address"`
	Port            *int   `json:"port"`
	IntervalSeconds int    `json:"intervalSeconds"`
	OffsetSeconds   int    `json:"offsetSeconds"`
}

// LatencyPlan is the server's latency plan message.
type LatencyPlan struct {
	Type     string              `json:"type"`
	Revision string              `json:"revision"`
	Targets  []LatencyPlanTarget `json:"targets"`
}

// CollectorConfig contains the live collector configuration sent by the server.
// Pointer fields distinguish "absent" from an explicit false or empty list.
type CollectorConfig struct {
	Intervals            map[string]int `json:"intervals,omitempty"`
	EnabledCollectors    *[]string      `json:"enabledCollectors,omitempty"`
	MonitoredServices    *[]string      `json:"monitoredServices,omitempty"`
	AccountingInterfaces *[]string      `json:"accountingInterfaces,omitempty"`
	DockerEnabled        *bool          `json:"dockerEnabled,omitempty"`
	UpdatesEnabled       *bool          `json:"updatesEnabled,omitempty"`
}

// ServerHello is the server's response to an announcement.
type ServerHello struct {
	Type             string                    `json:"type"`
	ProtocolVersion  int                       `json:"protocolVersion"`
	ServerTime       int64                     `json:"serverTime"`
	MachineID        string                    `json:"machineId"`
	Config           CollectorConfig           `json:"config"`
	MonitoringConfig *MonitoringConfigSnapshot `json:"monitoringConfig,omitempty"`
}

// ServerAck acknowledges a sequence number.
type ServerAck struct {
	Type       string `json:"type"`
	AckSeq     int64  `json:"ackSeq"`
	ServerTime int64  `json:"serverTime"`
}

// ServerConfig is a live configuration update.
type ServerConfig struct {
	Type             string                    `json:"type"`
	Config           CollectorConfig           `json:"config"`
	MonitoringConfig *MonitoringConfigSnapshot `json:"monitoringConfig,omitempty"`
}

// ServerError reports a server-side protocol error.
type ServerError struct {
	Type    string `json:"type"`
	Code    string `json:"code"`
	Message string `json:"message"`
	Fatal   bool   `json:"fatal"`
}

// ServerRevoked reports credential revocation.
type ServerRevoked struct {
	Type   string `json:"type"`
	Reason string `json:"reason"`
}

// EnrollmentRequest mirrors EnrollmentRequestSchema.
type EnrollmentRequest struct {
	Token           string  `json:"token"`
	Platform        string  `json:"platform,omitempty"`
	MachineID       string  `json:"machineId,omitempty"`
	Hostname        string  `json:"hostname"`
	OS              string  `json:"os"`
	OSVersion       string  `json:"osVersion,omitempty"`
	Kernel          string  `json:"kernel,omitempty"`
	Arch            string  `json:"arch"`
	AgentVersion    string  `json:"agentVersion"`
	ProtocolVersion int     `json:"protocolVersion"`
	HardwareSummary string  `json:"hardwareSummary,omitempty"`
	BootID          *string `json:"bootId"`
}

// EnrollmentResponse mirrors EnrollmentResponseSchema.
type EnrollmentResponse struct {
	MachineID       string          `json:"machineId"`
	Credential      string          `json:"credential"`
	ServerTime      int64           `json:"serverTime"`
	Status          string          `json:"status"`
	ProtocolVersion int             `json:"protocolVersion,omitempty"`
	Config          CollectorConfig `json:"config,omitempty"`
}

// RawServerMessage is used to inspect the discriminator before decoding.
type RawServerMessage struct {
	Type string `json:"type"`
}

// Marshal is a small convenience used by tests and message builders.
func Marshal(value any) ([]byte, error) {
	return json.Marshal(value)
}
