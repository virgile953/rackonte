package protocol

// Canonical platform identifiers and informational capabilities.
const (
	PlatformLinux   = "linux"
	PlatformWindows = "windows"

	CapabilityPlatformWindows = "platform.windows"
	CapabilityAgentUpdateV1   = "agent_update.v1"
)

// Collector availability reason codes. They are additive optional strings on
// CollectorState and never close or extend the existing collector key set.
const (
	CollectorReasonUnsupportedPlatform    = "unsupported-platform"
	CollectorReasonDisabled               = "disabled"
	CollectorReasonBlockedByRestriction   = "blocked-by-local-restriction"
	CollectorReasonMissingDependency      = "missing-dependency"
	CollectorReasonPermissionDenied       = "permission-denied"
	CollectorReasonTemporarilyUnavailable = "temporarily-unavailable"
	CollectorReasonFailed                 = "failed"
)
