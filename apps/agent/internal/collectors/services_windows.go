//go:build windows

package collectors

import (
	"context"
	"errors"
	"fmt"
	"syscall"
	"unsafe"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"golang.org/x/sys/windows"
)

var enumerateWindowsServices = enumerateWindowsSCMServices

// Services reads the Windows Service Control Manager inventory through native
// read-only SCM APIs (EnumServicesStatusEx + QueryServiceConfigW). It never
// invokes sc.exe, never starts/stops/configures services, and keeps only the
// fields needed by the protocol. As on Linux, monitoredServices is ignored:
// the full bounded inventory is reported and the server chooses what to
// monitor.
func (set *Set) Services(ctx context.Context, monitoredServices []string) ([]protocol.Service, error) {
	_ = monitoredServices
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	records, err := enumerateWindowsServices(ctx)
	if err != nil {
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return nil, PermissionDenied("Access denied enumerating Windows services", err)
		}
		return nil, fmt.Errorf("enumerate Windows services: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return mapWindowsServices(records), nil
}

func enumerateWindowsSCMServices(ctx context.Context) ([]windowsServiceRecord, error) {
	scm, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT|windows.SC_MANAGER_ENUMERATE_SERVICE)
	if err != nil {
		return nil, err
	}
	defer windows.CloseServiceHandle(scm)
	var buffer []byte
	var bytesNeeded, returned uint32
	for attempt := 0; attempt < 8; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var data *byte
		if len(buffer) > 0 {
			data = &buffer[0]
		}
		err = windows.EnumServicesStatusEx(
			scm,
			windows.SC_ENUM_PROCESS_INFO,
			windows.SERVICE_WIN32,
			windows.SERVICE_STATE_ALL,
			data,
			uint32(len(buffer)),
			&bytesNeeded,
			&returned,
			nil,
			nil,
		)
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.ERROR_MORE_DATA) {
			return nil, err
		}
		if bytesNeeded == 0 || bytesNeeded > 32*1024*1024 {
			return nil, fmt.Errorf("service enumeration buffer size %d is invalid", bytesNeeded)
		}
		if uint64(bytesNeeded) <= uint64(len(buffer)) {
			return nil, err
		}
		buffer = make([]byte, bytesNeeded)
	}
	if err != nil {
		return nil, err
	}
	if returned == 0 {
		return []windowsServiceRecord{}, nil
	}
	entrySize := int(unsafe.Sizeof(windows.ENUM_SERVICE_STATUS_PROCESS{}))
	if entrySize <= 0 || uint64(returned) > uint64(len(buffer)/entrySize) {
		return nil, collectorError("EnumServicesStatusEx returned an invalid service count")
	}
	entries := unsafe.Slice((*windows.ENUM_SERVICE_STATUS_PROCESS)(unsafe.Pointer(&buffer[0])), int(returned))
	records := make([]windowsServiceRecord, 0, len(entries))
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		name := ""
		if entry.ServiceName != nil {
			name = windows.UTF16PtrToString(entry.ServiceName)
		}
		if name == "" {
			continue
		}
		displayName := ""
		if entry.DisplayName != nil {
			displayName = windows.UTF16PtrToString(entry.DisplayName)
		}
		status := entry.ServiceStatusProcess
		records = append(records, windowsServiceRecord{
			Name:                    name,
			DisplayName:             displayName,
			State:                   status.CurrentState,
			PID:                     status.ProcessId,
			Win32ExitCode:           status.Win32ExitCode,
			ServiceSpecificExitCode: status.ServiceSpecificExitCode,
		})
	}
	sortWindowsServiceRecords(records)
	if len(records) > maxWindowsServiceInventory {
		records = records[:maxWindowsServiceInventory]
	}
	for index := range records {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		startType, displayName, description, ok := queryWindowsServiceConfig(scm, records[index].Name)
		if ok {
			records[index].StartType = startType
			records[index].StartTypeKnown = true
		}
		if displayName != "" {
			records[index].DisplayName = displayName
		}
		if description != "" {
			records[index].Description = description
		}
	}
	return records, nil
}

// queryWindowsServiceConfig opens the service with SERVICE_QUERY_CONFIG only
// (read-only), reads its startup type, display name and description, and
// closes the handle. Individual inaccessible or disappearing services are
// tolerated so enumeration still succeeds.
func queryWindowsServiceConfig(scm windows.Handle, name string) (startType uint32, displayName, description string, ok bool) {
	namePointer, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return 0, "", "", false
	}
	service, err := windows.OpenService(scm, namePointer, windows.SERVICE_QUERY_CONFIG)
	if err != nil {
		return 0, "", "", false
	}
	defer windows.CloseServiceHandle(service)
	size := uint32(4096)
	for attempt := 0; attempt < 4; attempt++ {
		buffer := make([]byte, size)
		config := (*windows.QUERY_SERVICE_CONFIG)(unsafe.Pointer(&buffer[0]))
		var needed uint32
		err := windows.QueryServiceConfig(service, config, size, &needed)
		if err == nil {
			startType = config.StartType
			ok = true
			if config.DisplayName != nil {
				displayName = windows.UTF16PtrToString(config.DisplayName)
			}
			break
		}
		if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || needed == 0 || needed > 1024*1024 || needed <= size {
			break
		}
		size = needed
	}
	descSize := uint32(2048)
	for attempt := 0; attempt < 4; attempt++ {
		buffer := make([]byte, descSize)
		var needed uint32
		err := windows.QueryServiceConfig2(service, windows.SERVICE_CONFIG_DESCRIPTION, &buffer[0], descSize, &needed)
		if err == nil {
			desc := (*windows.SERVICE_DESCRIPTION)(unsafe.Pointer(&buffer[0]))
			if desc.Description != nil {
				description = windows.UTF16PtrToString(desc.Description)
			}
			break
		}
		if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || needed == 0 || needed > 1024*1024 || needed <= descSize {
			break
		}
		descSize = needed
	}
	return startType, displayName, description, ok
}
