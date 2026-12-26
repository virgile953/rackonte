//go:build linux

package collectors

import (
	"context"
	"sync"
	"testing"
	"time"
)

func TestNetworkFilesystemsAreExcludedBeforeStatfs(t *testing.T) {
	mountTable := `
/dev/sda1 / ext4 rw,relatime 0 0
10.0.0.5:/export /mnt/r410-data nfs4 rw,hard,vers=4.2 0 0
10.0.0.6:/export /mnt/nfs3 nfs rw,hard 0 0
//nas/share /mnt/cifs cifs rw 0 0
//nas/share3 /mnt/smb3 smb3 rw 0 0
//nas/share-old /mnt/smbfs smbfs rw 0 0
user@host:/data /mnt/sshfs fuse.sshfs rw 0 0
user@host:/data /mnt/sshfs2 sshfs rw 0 0
server:/export /mnt/autofs autofs rw 0 0
tmpfs /run tmpfs rw 0 0
proc /proc proc rw 0 0
overlay /var/lib/docker/overlay2/abc overlay rw 0 0
/dev/loop0 /snap/core/1 squashfs ro 0 0
/dev/sdb1 /mnt/local ext4 ro,relatime 0 0
/dev/sdc1 /mnt/with\040space ext4 rw 0 0
`
	var mu sync.Mutex
	var visited []string
	stat := func(path string) (StatfsResult, error) {
		mu.Lock()
		visited = append(visited, path)
		mu.Unlock()
		return StatfsResult{Blocks: 1000, Bfree: 400, Bavail: 300, Bsize: 4096}, nil
	}
	samples, err := CollectFilesystemsFromMounts(context.Background(), mountTable, stat, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	blocked := map[string]bool{
		"/mnt/r410-data": true, "/mnt/nfs3": true, "/mnt/cifs": true, "/mnt/smb3": true,
		"/mnt/smbfs": true, "/mnt/sshfs": true, "/mnt/sshfs2": true, "/mnt/autofs": true,
	}
	for _, path := range visited {
		if blocked[path] {
			t.Fatalf("statfs was called on network mount %s; visited=%v", path, visited)
		}
	}
	if len(visited) != 3 {
		t.Fatalf("visited local mounts = %v, want root, /mnt/local, /mnt/with space", visited)
	}
	if len(samples) != 3 {
		t.Fatalf("samples = %d, want 3: %+v", len(samples), samples)
	}
	foundReadOnly := false
	foundEscaped := false
	for _, sample := range samples {
		if sample.Mount == "/mnt/local" {
			foundReadOnly = sample.ReadOnly
		}
		if sample.Mount == "/mnt/with space" {
			foundEscaped = true
		}
	}
	if !foundReadOnly || !foundEscaped {
		t.Fatalf("read-only or escaped mount missing: %+v", samples)
	}
}

func TestFilesystemStatfsTimeoutIsBounded(t *testing.T) {
	raw := `/dev/sda1 / ext4 rw 0 0`
	stat := func(string) (StatfsResult, error) {
		time.Sleep(500 * time.Millisecond)
		return StatfsResult{}, nil
	}
	start := time.Now()
	samples, err := CollectFilesystemsFromMounts(context.Background(), raw, stat, 20*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("statfs timeout took %s", elapsed)
	}
	if len(samples) != 0 {
		t.Fatalf("timed-out mount should be skipped: %+v", samples)
	}
}

func TestFilesystemDeduplicationAndBounds(t *testing.T) {
	raw := `
/dev/md0 /data ext4 rw 0 0
/dev/md0 /data-bind ext4 rw 0 0
`
	stat := func(string) (StatfsResult, error) {
		return StatfsResult{Blocks: 10, Bfree: 5, Bavail: 5, Bsize: 1024}, nil
	}
	samples, err := CollectFilesystemsFromMounts(context.Background(), raw, stat, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 1 {
		t.Fatalf("duplicate device/type/total not deduplicated: %+v", samples)
	}
	if samples[0].TotalBytes != 10240 || samples[0].UsedBytes != 5120 || samples[0].AvailableBytes != 5120 {
		t.Fatalf("capacity math wrong: %+v", samples[0])
	}
}

func TestIsNetworkFileSystem(t *testing.T) {
	for _, fsType := range []string{"nfs", "nfs4", "cifs", "smb3", "smbfs", "fuse.sshfs", "cephfs", "virtiofs"} {
		if !IsNetworkFileSystem(fsType) {
			t.Fatalf("%s should be treated as a network filesystem", fsType)
		}
	}
	for _, fsType := range []string{"ext4", "xfs", "btrfs", "fuse.mergerfs"} {
		if IsNetworkFileSystem(fsType) {
			t.Fatalf("%s should not be treated as a network filesystem", fsType)
		}
	}
}

func TestMountTableUnescape(t *testing.T) {
	entries := parseMountTable(`/dev/sda1 /mnt/with\040space ext4 rw 0 0`)
	if len(entries) != 1 || entries[0].Mount != "/mnt/with space" {
		t.Fatalf("unexpected entries: %+v", entries)
	}
}
