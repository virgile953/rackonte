package collectors

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

type fixtureVolumeProvider struct {
	descriptors []volumeDescriptor
	listErr     error
	probes      map[string]func() (volumeInfo, error)
	mu          sync.Mutex
	visited     []string
}

func (provider *fixtureVolumeProvider) ListVolumes() ([]volumeDescriptor, error) {
	if provider.listErr != nil {
		return nil, provider.listErr
	}
	return provider.descriptors, nil
}

func (provider *fixtureVolumeProvider) ProbeVolume(volume volumeDescriptor) (volumeInfo, error) {
	provider.mu.Lock()
	provider.visited = append(provider.visited, volume.VolumeID)
	probe := provider.probes[volume.VolumeID]
	provider.mu.Unlock()
	if probe == nil {
		return volumeInfo{}, errors.New("unexpected probe")
	}
	return probe()
}

func (provider *fixtureVolumeProvider) wasVisited(volumeID string) bool {
	provider.mu.Lock()
	defer provider.mu.Unlock()
	for _, visited := range provider.visited {
		if visited == volumeID {
			return true
		}
	}
	return false
}

func TestCollectWindowsVolumesFiltersAndCapacity(t *testing.T) {
	const threeTiB int64 = 3 * 1024 * 1024 * 1024 * 1024
	provider := &fixtureVolumeProvider{
		descriptors: []volumeDescriptor{
			{VolumeID: `\\?\Volume{c-fixed}\`, Mounts: []string{`C:\`}, DriveType: driveFixed},
			{VolumeID: `\\?\Volume{d-removable}\`, Mounts: []string{`D:\`}, DriveType: driveRemovable},
			{VolumeID: `\\?\Volume{folder}\`, Mounts: []string{`C:\Mounts\Données\`}, DriveType: driveFixed},
			{VolumeID: `\\?\Volume{nopath}\`, Mounts: nil, DriveType: driveFixed},
			{VolumeID: `Z:\`, Mounts: []string{`Z:\`}, DriveType: driveRemote},
			{VolumeID: `\\?\Volume{e-empty-optical}\`, Mounts: []string{`E:\`}, DriveType: driveCDROM},
			{VolumeID: `\\?\Volume{f-ready-optical}\`, Mounts: []string{`F:\`}, DriveType: driveCDROM},
			{VolumeID: `\\?\Volume{g-bitlocker}\`, Mounts: []string{`G:\`}, DriveType: driveFixed},
			{VolumeID: `\\?\Volume{h-noroot}\`, Mounts: []string{`H:\`}, DriveType: driveNoRootDir},
			{VolumeID: `\\?\Volume{u-unknown}\`, Mounts: []string{`U:\`}, DriveType: driveUnknown},
			{VolumeID: `\\?\Volume{r-ram}\`, Mounts: []string{`R:\`}, DriveType: driveRAMDisk},
			{VolumeID: `\\?\Volume{zero}\`, Mounts: []string{`W:\`}, DriveType: driveFixed},
			{VolumeID: `\\?\Volume{c-fixed}\`, Mounts: []string{`C:\`}, DriveType: driveFixed},
		},
		probes: map[string]func() (volumeInfo, error){
			`\\?\Volume{c-fixed}\`: func() (volumeInfo, error) {
				return volumeInfo{
					VolumeID:       `\\?\Volume{c-fixed}\`,
					Mount:          `C:\`,
					FSType:         "NTFS",
					Label:          "System",
					TotalBytes:     threeTiB,
					UsedBytes:      threeTiB / 2,
					AvailableBytes: threeTiB / 3,
				}, nil
			},
			`\\?\Volume{d-removable}\`: func() (volumeInfo, error) {
				return volumeInfo{
					VolumeID:       `\\?\Volume{d-removable}\`,
					Mount:          `D:\`,
					FSType:         "exFAT",
					TotalBytes:     64 * 1024 * 1024 * 1024,
					UsedBytes:      16 * 1024 * 1024 * 1024,
					AvailableBytes: 48 * 1024 * 1024 * 1024,
					ReadOnly:       true,
				}, nil
			},
			`\\?\Volume{folder}\`: func() (volumeInfo, error) {
				return volumeInfo{
					VolumeID:       `\\?\Volume{folder}\`,
					Mount:          `C:\Mounts\Données\`,
					FSType:         "ReFS",
					TotalBytes:     1024 * 1024 * 1024,
					UsedBytes:      256 * 1024 * 1024,
					AvailableBytes: 768 * 1024 * 1024,
				}, nil
			},
			`\\?\Volume{nopath}\`: func() (volumeInfo, error) {
				return volumeInfo{
					VolumeID:       `\\?\Volume{nopath}\`,
					FSType:         "FAT32",
					TotalBytes:     4096,
					UsedBytes:      1024,
					AvailableBytes: 3072,
				}, nil
			},
			`\\?\Volume{e-empty-optical}\`: func() (volumeInfo, error) {
				return volumeInfo{}, errors.New("not ready")
			},
			`\\?\Volume{f-ready-optical}\`: func() (volumeInfo, error) {
				return volumeInfo{
					VolumeID:       `\\?\Volume{f-ready-optical}\`,
					Mount:          `F:\`,
					FSType:         "UDF",
					TotalBytes:     700 * 1024 * 1024,
					UsedBytes:      600 * 1024 * 1024,
					AvailableBytes: 100 * 1024 * 1024,
				}, nil
			},
			`\\?\Volume{g-bitlocker}\`: func() (volumeInfo, error) {
				return volumeInfo{}, errors.New("access denied")
			},
			`\\?\Volume{zero}\`: func() (volumeInfo, error) {
				return volumeInfo{VolumeID: `\\?\Volume{zero}\`, Mount: `W:\`, FSType: "NTFS", TotalBytes: 0}, nil
			},
		},
	}
	// A missing probe entry proves the collector never probes network/pseudo drives.
	samples, err := collectFilesystemsFromVolumes(context.Background(), provider, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 5 {
		t.Fatalf("samples = %d, want 5: %+v", len(samples), samples)
	}
	byMount := make(map[string]int)
	for index, sample := range samples {
		byMount[sample.Mount] = index
	}
	fixedIndex, ok := byMount[`C:\`]
	if !ok {
		t.Fatalf("missing C:\\ sample: %+v", samples)
	}
	fixed := samples[fixedIndex]
	if fixed.TotalBytes != threeTiB || fixed.UsedBytes != threeTiB/2 || fixed.AvailableBytes != threeTiB/3 {
		t.Fatalf("fixed capacity = %+v", fixed)
	}
	if fixed.FSType != "NTFS" || fixed.Device != `\\?\Volume{c-fixed}\` || fixed.ReadOnly {
		t.Fatalf("fixed metadata = %+v", fixed)
	}
	removableIndex, ok := byMount[`D:\`]
	if !ok {
		t.Fatalf("missing D:\\ sample: %+v", samples)
	}
	removable := samples[removableIndex]
	if !removable.ReadOnly || removable.FSType != "exFAT" || removable.TotalBytes != 64*1024*1024*1024 {
		t.Fatalf("removable = %+v", removable)
	}
	folderIndex, ok := byMount[`C:\Mounts\Données`]
	if !ok {
		t.Fatalf("Unicode folder mount missing/normalized wrong: %+v", samples)
	}
	folder := samples[folderIndex]
	if folder.FSType != "ReFS" || folder.Device != `\\?\Volume{folder}\` {
		t.Fatalf("folder volume = %+v", folder)
	}
	if _, ok := byMount[`\\?\Volume{nopath}\`]; !ok {
		t.Fatalf("volume without drive letter missing: %+v", samples)
	}
	if _, ok := byMount[`Z:\`]; ok {
		t.Fatal("network drive must be skipped")
	}
	if provider.wasVisited(`Z:\`) {
		t.Fatal("network drive must be rejected before probing")
	}
	for _, skipped := range []string{
		`\\?\Volume{h-noroot}\`, `\\?\Volume{u-unknown}\`, `\\?\Volume{r-ram}\`,
	} {
		if provider.wasVisited(skipped) {
			t.Fatalf("pseudo/no-root volume probed: %s", skipped)
		}
	}
	if !provider.wasVisited(`\\?\Volume{e-empty-optical}\`) {
		t.Fatal("optical drive should be probed under timeout to detect empty media")
	}
	for _, sample := range samples {
		if sample.Mount == `E:\` || sample.Mount == `G:\` || sample.Mount == `W:\` {
			t.Fatalf("inaccessible/empty volume emitted: %+v", sample)
		}
	}
	for index := 1; index < len(samples); index++ {
		if strings.ToLower(samples[index-1].Mount) > strings.ToLower(samples[index].Mount) {
			t.Fatalf("samples not deterministically sorted: %+v", samples)
		}
	}
}

func TestCollectWindowsVolumesTimeoutIsBounded(t *testing.T) {
	provider := &fixtureVolumeProvider{
		descriptors: []volumeDescriptor{
			{VolumeID: `\\?\Volume{hang}\`, Mounts: []string{`C:\`}, DriveType: driveFixed},
		},
		probes: map[string]func() (volumeInfo, error){
			`\\?\Volume{hang}\`: func() (volumeInfo, error) {
				time.Sleep(500 * time.Millisecond)
				return volumeInfo{FSType: "NTFS", TotalBytes: 1024}, nil
			},
		},
	}
	start := time.Now()
	samples, err := collectFilesystemsFromVolumes(context.Background(), provider, 20*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("volume timeout took %s", elapsed)
	}
	if len(samples) != 0 {
		t.Fatalf("timed-out volume should be skipped: %+v", samples)
	}
}

func TestCollectWindowsVolumesSkipsRepeatedHungProbe(t *testing.T) {
	defaultVolumeProbeTracker = newVolumeProbeTracker()
	t.Cleanup(func() { defaultVolumeProbeTracker = newVolumeProbeTracker() })
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	var calls atomic.Int32
	provider := &fixtureVolumeProvider{
		descriptors: []volumeDescriptor{
			{VolumeID: `\\?\Volume{hung-cooldown}\`, Mounts: []string{`H:\`}, DriveType: driveFixed},
		},
		probes: map[string]func() (volumeInfo, error){
			`\\?\Volume{hung-cooldown}\`: func() (volumeInfo, error) {
				calls.Add(1)
				<-release
				return volumeInfo{}, errors.New("released")
			},
		},
	}
	for attempt := 0; attempt < 3; attempt++ {
		samples, err := collectFilesystemsFromVolumes(context.Background(), provider, 10*time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		if len(samples) != 0 {
			t.Fatalf("hung volume should be skipped: %+v", samples)
		}
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("hung volume was probed %d times, want 1 during cooldown", got)
	}
}

func TestCollectWindowsVolumesListErrorAndNilProvider(t *testing.T) {
	wantErr := errors.New("enumeration failed")
	provider := &fixtureVolumeProvider{listErr: wantErr}
	if _, err := collectFilesystemsFromVolumes(context.Background(), provider, time.Second); !errors.Is(err, wantErr) {
		t.Fatalf("list error = %v, want %v", err, wantErr)
	}
	if _, err := collectFilesystemsFromVolumes(context.Background(), nil, time.Second); err == nil {
		t.Fatal("nil provider should error")
	}
}

func TestCollectWindowsVolumesClampsAndTruncatesUnicode(t *testing.T) {
	longMount := `C:\` + strings.Repeat("é", 400)
	provider := &fixtureVolumeProvider{
		descriptors: []volumeDescriptor{
			{VolumeID: `\\?\Volume{long}\`, Mounts: []string{longMount}, DriveType: driveFixed},
			{VolumeID: `\\?\Volume{negative}\`, Mounts: []string{`D:\`}, DriveType: driveFixed},
		},
		probes: map[string]func() (volumeInfo, error){
			`\\?\Volume{long}\`: func() (volumeInfo, error) {
				return volumeInfo{
					VolumeID:       `\\?\Volume{long}\`,
					FSType:         "NTFS",
					TotalBytes:     1000,
					UsedBytes:      5000,
					AvailableBytes: -10,
				}, nil
			},
			`\\?\Volume{negative}\`: func() (volumeInfo, error) {
				return volumeInfo{
					VolumeID:       `\\?\Volume{negative}\`,
					FSType:         "NTFS",
					TotalBytes:     1000,
					UsedBytes:      -5,
					AvailableBytes: 5000,
				}, nil
			},
		},
	}
	samples, err := collectFilesystemsFromVolumes(context.Background(), provider, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 2 {
		t.Fatalf("samples = %+v", samples)
	}
	for _, sample := range samples {
		if len(sample.Mount) > 512 || !utf8.ValidString(sample.Mount) {
			t.Fatalf("mount truncation broke bounds/UTF-8: len=%d valid=%v", len(sample.Mount), utf8.ValidString(sample.Mount))
		}
		if sample.UsedBytes < 0 || sample.UsedBytes > sample.TotalBytes {
			t.Fatalf("used not clamped: %+v", sample)
		}
		if sample.AvailableBytes < 0 || sample.AvailableBytes > sample.TotalBytes {
			t.Fatalf("available not clamped: %+v", sample)
		}
	}
}

func TestShouldSkipVolumeAndNormalizeMount(t *testing.T) {
	cases := []struct {
		volume volumeDescriptor
		skip   bool
	}{
		{volumeDescriptor{VolumeID: `\\?\Volume{a}\`, Mounts: []string{`C:\`}, DriveType: driveFixed}, false},
		{volumeDescriptor{VolumeID: `\\?\Volume{b}\`, Mounts: []string{`D:\`}, DriveType: driveRemovable}, false},
		{volumeDescriptor{VolumeID: `\\?\Volume{c}\`, Mounts: []string{`E:\`}, DriveType: driveCDROM}, false},
		{volumeDescriptor{VolumeID: `\\?\Volume{d}\`, Mounts: []string{`Z:\`}, DriveType: driveRemote}, true},
		{volumeDescriptor{VolumeID: `\\?\Volume{e}\`, Mounts: []string{`A:\`}, DriveType: driveNoRootDir}, true},
		{volumeDescriptor{VolumeID: `\\?\Volume{f}\`, Mounts: []string{`B:\`}, DriveType: driveUnknown}, true},
		{volumeDescriptor{VolumeID: `\\?\Volume{g}\`, Mounts: []string{`R:\`}, DriveType: driveRAMDisk}, true},
		{volumeDescriptor{VolumeID: "", Mounts: nil, DriveType: driveFixed}, true},
		{volumeDescriptor{VolumeID: `\\?\Volume{h}\`, Mounts: []string{`\\server\share`}, DriveType: driveFixed}, true},
	}
	for _, tc := range cases {
		if actual := shouldSkipVolume(tc.volume); actual != tc.skip {
			t.Errorf("shouldSkipVolume(%+v) = %v, want %v", tc.volume, actual, tc.skip)
		}
	}
	if got := normalizeVolumeMount(`C:`); got != `C:\` {
		t.Fatalf("drive root without slash = %q", got)
	}
	if got := normalizeVolumeMount(`C:\Mounts\Data\`); got != `C:\Mounts\Data` {
		t.Fatalf("folder normalization = %q", got)
	}
	if got := normalizeVolumeMount(`\\?\Volume{abc}\`); got != `\\?\Volume{abc}\` {
		t.Fatalf("volume path normalization = %q", got)
	}
	volume := volumeDescriptor{VolumeID: `\\?\Volume{order}\`, Mounts: []string{`C:\Folder\`, `D:\`}, DriveType: driveFixed}
	if got := chooseVolumeMount(volume); got != `D:\` {
		t.Fatalf("chooseVolumeMount should prefer drive root: %q", got)
	}
}

func encodeUTF16MultiString(values ...string) []uint16 {
	buffer := make([]uint16, 0, 64)
	for _, value := range values {
		buffer = append(buffer, utf16.Encode([]rune(value))...)
		buffer = append(buffer, 0)
	}
	buffer = append(buffer, 0)
	return buffer
}

func TestParseVolumePathNamesUnicode(t *testing.T) {
	buffer := encodeUTF16MultiString(`C:\`, `C:\Mounts\Données\`, `\\?\Volume{abc}\`)
	paths := parseVolumePathNames(buffer)
	want := []string{`C:\`, `C:\Mounts\Données\`, `\\?\Volume{abc}\`}
	if len(paths) != len(want) {
		t.Fatalf("paths = %q, want %q", paths, want)
	}
	for index := range want {
		if paths[index] != want[index] {
			t.Fatalf("path[%d] = %q, want %q", index, paths[index], want[index])
		}
	}
	if got := parseVolumePathNames(encodeUTF16MultiString()); len(got) != 0 {
		t.Fatalf("empty multi-string = %q", got)
	}
}
