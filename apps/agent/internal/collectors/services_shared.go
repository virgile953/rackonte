package collectors

import (
	"fmt"
	"sort"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// Windows Service Control Manager numeric values. They are kept here as
// platform-neutral constants so the mapping logic can be unit tested on every
// OS without invoking the SCM.
const (
	scmServiceStopped         = 1
	scmServiceStartPending    = 2
	scmServiceStopPending     = 3
	scmServiceRunning         = 4
	scmServiceContinuePending = 5
	scmServicePausePending    = 6
	scmServicePaused          = 7

	scmStartBoot      = 0
	scmStartSystem    = 1
	scmStartAutomatic = 2
	scmStartManual    = 3
	scmStartDisabled  = 4

	scmErrorServiceDisabled      = 1058
	scmErrorServiceNotActive     = 1062
	scmErrorServiceSpecificError = 1066
	scmErrorServiceNeverStarted  = 1077
	maxWindowsServiceInventory   = 512
)

// windowsServiceRecord is the privacy-safe subset of an SCM service entry and
// its read-only configuration. PID/exit codes are included for status display
// and failure mapping; binary paths, accounts and dependencies are not kept.
type windowsServiceRecord struct {
	Name                    string
	DisplayName             string
	Description             string
	State                   uint32
	StartType               uint32
	StartTypeKnown          bool
	PID                     uint32
	Win32ExitCode           uint32
	ServiceSpecificExitCode uint32
}

func mapWindowsServiceState(state uint32) string {
	switch state {
	case scmServiceStopped:
		return "stopped"
	case scmServiceStartPending:
		return "start-pending"
	case scmServiceStopPending:
		return "stop-pending"
	case scmServiceRunning:
		return "running"
	case scmServiceContinuePending:
		return "continue-pending"
	case scmServicePausePending:
		return "pause-pending"
	case scmServicePaused:
		return "paused"
	default:
		return "other"
	}
}

func mapWindowsServiceStartType(startType uint32, known bool) *string {
	if !known {
		return nil
	}
	var value string
	switch startType {
	case scmStartBoot:
		value = "boot"
	case scmStartSystem:
		value = "system"
	case scmStartAutomatic:
		value = "automatic"
	case scmStartManual:
		value = "manual"
	case scmStartDisabled:
		value = "disabled"
	default:
		return nil
	}
	return &value
}

// windowsServiceFailed reports a stopped service with a non-benign failure
// exit code. Clean stops (0), services that were never started
// (ERROR_SERVICE_NOT_ACTIVE or ERROR_SERVICE_NEVER_STARTED) and disabled
// services are not failures. ERROR_SERVICE_SPECIFIC_ERROR is only a failure
// when the service supplied a nonzero service-specific exit code.
func windowsServiceFailed(state, win32ExitCode, serviceSpecificExitCode uint32) bool {
	if state != scmServiceStopped {
		return false
	}
	switch win32ExitCode {
	case 0, scmErrorServiceNotActive, scmErrorServiceDisabled, scmErrorServiceNeverStarted:
		return false
	case scmErrorServiceSpecificError:
		return serviceSpecificExitCode != 0
	default:
		return true
	}
}

func windowsServiceDescription(displayName, description string) *string {
	displayName = strings.TrimSpace(displayName)
	description = strings.TrimSpace(description)
	switch {
	case displayName != "" && description != "" && displayName != description:
		return shared.NilIfEmpty(shared.TruncateBytes(displayName+" - "+description, 512))
	case displayName != "":
		return shared.NilIfEmpty(shared.TruncateBytes(displayName, 512))
	case description != "":
		return shared.NilIfEmpty(shared.TruncateBytes(description, 512))
	default:
		return nil
	}
}

func mapWindowsService(record windowsServiceRecord) protocol.Service {
	activeState := mapWindowsServiceState(record.State)
	failed := windowsServiceFailed(record.State, record.Win32ExitCode, record.ServiceSpecificExitCode)
	subState := activeState
	if record.PID > 0 {
		subState = fmt.Sprintf("pid:%d", record.PID)
	}
	if failed {
		if record.PID > 0 {
			subState = fmt.Sprintf("pid:%d exit:%d:%d", record.PID, record.Win32ExitCode, record.ServiceSpecificExitCode)
		} else {
			subState = fmt.Sprintf("exit:%d:%d", record.Win32ExitCode, record.ServiceSpecificExitCode)
		}
	}
	return protocol.Service{
		Name:          shared.TruncateBytes(record.Name, 256),
		Description:   windowsServiceDescription(record.DisplayName, record.Description),
		LoadState:     "loaded",
		ActiveState:   shared.TruncateBytes(activeState, 64),
		SubState:      shared.TruncateBytes(subState, 64),
		UnitFileState: mapWindowsServiceStartType(record.StartType, record.StartTypeKnown),
		Failed:        failed,
		LastChangedAt: nil,
	}
}

// mapWindowsServices produces a deterministic, bounded inventory sorted by
// case-insensitive service name. Empty names are skipped and duplicate names
// keep the first record. Only the first 512 services are reported.
func mapWindowsServices(records []windowsServiceRecord) []protocol.Service {
	filtered := make([]windowsServiceRecord, 0, len(records))
	seen := make(map[string]struct{}, len(records))
	for _, record := range records {
		name := strings.TrimSpace(record.Name)
		if name == "" {
			continue
		}
		key := strings.ToLower(name)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		record.Name = name
		filtered = append(filtered, record)
	}
	sort.SliceStable(filtered, func(left, right int) bool {
		leftKey := strings.ToLower(filtered[left].Name)
		rightKey := strings.ToLower(filtered[right].Name)
		if leftKey != rightKey {
			return leftKey < rightKey
		}
		return filtered[left].Name < filtered[right].Name
	})
	if len(filtered) > maxWindowsServiceInventory {
		filtered = filtered[:maxWindowsServiceInventory]
	}
	services := make([]protocol.Service, 0, len(filtered))
	for _, record := range filtered {
		services = append(services, mapWindowsService(record))
	}
	return services
}

// sortWindowsServiceRecords orders enumerated records deterministically before
// configuration lookups so only the first 512 services are queried.
func sortWindowsServiceRecords(records []windowsServiceRecord) {
	sort.SliceStable(records, func(left, right int) bool {
		leftKey := strings.ToLower(records[left].Name)
		rightKey := strings.ToLower(records[right].Name)
		if leftKey != rightKey {
			return leftKey < rightKey
		}
		return records[left].Name < records[right].Name
	})
}
