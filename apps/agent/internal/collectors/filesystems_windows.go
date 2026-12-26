//go:build windows

package collectors

import (
	"context"
	"errors"
	"sort"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"golang.org/x/sys/windows"
)

var findVolumeCloseProc = windows.NewLazySystemDLL("kernel32.dll").NewProc("FindVolumeClose")

func findVolumeClose(handle windows.Handle) {
	if findVolumeCloseProc.Find() == nil {
		_, _, _ = findVolumeCloseProc.Call(uintptr(handle))
	}
}

// Filesystems enumerates Windows volumes natively. Fixed, removable and ready
// optical volumes are probed with a bounded timeout; network drives, RAM
// disks, pseudo volumes, empty optical media, locked BitLocker volumes and
// inaccessible volumes are skipped without blocking the collector.
func (set *Set) Filesystems(ctx context.Context) ([]protocol.FilesystemSample, error) {
	return collectFilesystemsFromVolumes(ctx, nativeVolumeProvider{}, defaultVolumeProbeTimeout)
}

type nativeVolumeProvider struct{}

func (nativeVolumeProvider) ListVolumes() ([]volumeDescriptor, error) {
	descriptors := make([]volumeDescriptor, 0, 16)
	byVolume := make(map[string]int, 16)
	seenMounts := make(map[string]struct{}, 16)
	add := func(volumeID string, mounts []string, driveType uint32) {
		key := strings.ToLower(strings.TrimSpace(volumeID))
		if key == "" {
			return
		}
		index, exists := byVolume[key]
		if !exists {
			descriptors = append(descriptors, volumeDescriptor{VolumeID: volumeID, DriveType: driveType})
			index = len(descriptors) - 1
			byVolume[key] = index
		}
		descriptor := &descriptors[index]
		if descriptor.DriveType == driveUnknown || descriptor.DriveType == driveNoRootDir {
			descriptor.DriveType = driveType
		}
		for _, mount := range mounts {
			normalized := normalizeVolumeMount(mount)
			if normalized == "" {
				continue
			}
			lower := strings.ToLower(normalized)
			if _, seen := seenMounts[lower]; seen {
				continue
			}
			seenMounts[lower] = struct{}{}
			descriptor.Mounts = append(descriptor.Mounts, normalized)
		}
	}

	var firstVolumeErr error
	volumeNameBuffer := make([]uint16, 1024)
	handle, err := windows.FindFirstVolume(&volumeNameBuffer[0], uint32(len(volumeNameBuffer)))
	if err != nil {
		firstVolumeErr = err
	} else {
		defer findVolumeClose(handle)
		for {
			volumeName := windows.UTF16ToString(volumeNameBuffer)
			if volumeName != "" {
				mounts := volumePathNames(volumeName)
				rootForType := volumeName
				if len(mounts) > 0 {
					rootForType = mounts[0]
				}
				driveType := windows.GetDriveType(windows.StringToUTF16Ptr(rootForType))
				add(volumeName, mounts, driveType)
			}
			if nextErr := windows.FindNextVolume(handle, &volumeNameBuffer[0], uint32(len(volumeNameBuffer))); nextErr != nil {
				break
			}
		}
	}

	// Union with logical drive strings so mapped network drives and volumes
	// the mount manager did not enumerate are still seen and filtered by type.
	roots, logicalErr := logicalDriveRoots()
	for _, root := range roots {
		normalized := normalizeVolumeMount(root)
		if normalized == "" {
			continue
		}
		if _, seen := seenMounts[strings.ToLower(normalized)]; seen {
			continue
		}
		driveType := windows.GetDriveType(windows.StringToUTF16Ptr(normalized))
		volumeName := normalized
		if driveType == driveFixed || driveType == driveRemovable {
			if resolved := volumeNameForMountPoint(normalized); resolved != "" {
				volumeName = resolved
			}
		}
		add(volumeName, []string{normalized}, driveType)
	}
	if len(descriptors) == 0 {
		if firstVolumeErr != nil {
			return nil, firstVolumeErr
		}
		if logicalErr != nil {
			return nil, logicalErr
		}
	}
	sort.SliceStable(descriptors, func(left, right int) bool {
		leftID := strings.ToLower(descriptors[left].VolumeID)
		rightID := strings.ToLower(descriptors[right].VolumeID)
		if leftID != rightID {
			return leftID < rightID
		}
		return descriptors[left].VolumeID < descriptors[right].VolumeID
	})
	return descriptors, nil
}

func (nativeVolumeProvider) ProbeVolume(volume volumeDescriptor) (volumeInfo, error) {
	mount := chooseVolumeMount(volume)
	if mount == "" {
		return volumeInfo{}, errors.New("volume has no mount path")
	}
	probeRoot := volumeProbeRoot(mount)
	if probeRoot == "" {
		return volumeInfo{}, errors.New("volume has no probe root")
	}
	rootPtr := windows.StringToUTF16Ptr(probeRoot)
	var freeAvailable, totalBytes, totalFreeBytes uint64
	if err := windows.GetDiskFreeSpaceEx(rootPtr, &freeAvailable, &totalBytes, &totalFreeBytes); err != nil {
		return volumeInfo{}, err
	}
	if totalBytes == 0 {
		return volumeInfo{}, errors.New("volume has zero capacity")
	}
	var serialNumber, maxComponentLength, fileSystemFlags uint32
	volumeLabelBuffer := make([]uint16, 261)
	fileSystemBuffer := make([]uint16, 64)
	if err := windows.GetVolumeInformation(rootPtr, &volumeLabelBuffer[0], uint32(len(volumeLabelBuffer)),
		&serialNumber, &maxComponentLength, &fileSystemFlags,
		&fileSystemBuffer[0], uint32(len(fileSystemBuffer))); err != nil {
		return volumeInfo{}, err
	}
	fsType := strings.TrimSpace(windows.UTF16ToString(fileSystemBuffer))
	if fsType == "" {
		return volumeInfo{}, errors.New("volume has no filesystem type")
	}
	total := filesystemClampUint64ToInt64(totalBytes)
	freeTotal := filesystemClampUint64ToInt64(totalFreeBytes)
	if freeTotal > total {
		freeTotal = total
	}
	available := filesystemClampUint64ToInt64(freeAvailable)
	if available > total {
		available = total
	}
	volumeID := strings.TrimSpace(volume.VolumeID)
	if volumeID == "" {
		volumeID = mount
	}
	return volumeInfo{
		VolumeID:       volumeID,
		Mount:          mount,
		FSType:         fsType,
		Label:          strings.TrimSpace(windows.UTF16ToString(volumeLabelBuffer)),
		TotalBytes:     total,
		UsedBytes:      total - freeTotal,
		AvailableBytes: available,
		ReadOnly:       fileSystemFlags&windows.FILE_READ_ONLY_VOLUME != 0,
	}, nil
}

func logicalDriveRoots() ([]string, error) {
	size, err := windows.GetLogicalDriveStrings(0, nil)
	if err != nil {
		return nil, err
	}
	if size == 0 {
		return nil, nil
	}
	buffer := make([]uint16, size+1)
	length, err := windows.GetLogicalDriveStrings(uint32(len(buffer)), &buffer[0])
	if err != nil {
		return nil, err
	}
	if length == 0 {
		return nil, nil
	}
	if int(length) > len(buffer) {
		length = uint32(len(buffer))
	}
	return parseVolumePathNames(buffer[:length]), nil
}

func volumePathNames(volumeName string) []string {
	namePtr := windows.StringToUTF16Ptr(volumeName)
	buffer := make([]uint16, 1024)
	for attempt := 0; attempt < 4; attempt++ {
		var returned uint32
		err := windows.GetVolumePathNamesForVolumeName(namePtr, &buffer[0], uint32(len(buffer)), &returned)
		if err == nil {
			if returned == 0 {
				return nil
			}
			limit := int(returned)
			if limit > len(buffer) {
				limit = len(buffer)
			}
			return parseVolumePathNames(buffer[:limit])
		}
		if err == windows.ERROR_MORE_DATA {
			needed := int(returned)
			if needed <= len(buffer) {
				needed = len(buffer) * 2
			}
			if needed > 65536 {
				return nil
			}
			buffer = make([]uint16, needed+1)
			continue
		}
		return nil
	}
	return nil
}

func volumeNameForMountPoint(mount string) string {
	buffer := make([]uint16, 1024)
	if err := windows.GetVolumeNameForVolumeMountPoint(windows.StringToUTF16Ptr(mount), &buffer[0], uint32(len(buffer))); err != nil {
		return ""
	}
	return windows.UTF16ToString(buffer)
}
