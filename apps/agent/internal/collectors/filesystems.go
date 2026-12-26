package collectors

import (
	"context"
	"math"
	"strings"
	"time"
)

// networkFileSystems are never passed to statfs. A hard NFS mount can block a
// process in uninterruptible sleep indefinitely, which is exactly the failure
// the Go agent must avoid. This list is intentionally broader than the four
// types that triggered the original incident. It is also used to refuse
// Windows network filesystem types before probing a volume.
var networkFileSystems = map[string]struct{}{
	"9p":             {},
	"afs":            {},
	"beegfs":         {},
	"ceph":           {},
	"cephfs":         {},
	"cifs":           {},
	"davfs":          {},
	"davfs2":         {},
	"fuse.ceph":      {},
	"fuse.cephfs":    {},
	"fuse.davfs2":    {},
	"fuse.gcsfuse":   {},
	"fuse.glusterfs": {},
	"fuse.goofys":    {},
	"fuse.juicefs":   {},
	"fuse.obsfs":     {},
	"fuse.rclone":    {},
	"fuse.s3fs":      {},
	"fuse.smbnetfs":  {},
	"fuse.sshfs":     {},
	"gfs":            {},
	"gfs2":           {},
	"glusterfs":      {},
	"gpfs":           {},
	"lustre":         {},
	"ncpfs":          {},
	"nfs":            {},
	"nfs4":           {},
	"ocfs2":          {},
	"orangefs":       {},
	"pvfs2":          {},
	"rclone":         {},
	"smb3":           {},
	"smbfs":          {},
	"sshfs":          {},
	"virtiofs":       {},
}

// StatfsResult is the subset of statfs needed by the filesystem collector and
// keeps tests independent of syscall.Statfs.
type StatfsResult struct {
	Blocks uint64
	Bfree  uint64
	Bavail uint64
	Bsize  uint64
}

// StatfsFunc probes a mountpoint. Tests inject a fake to prove that no network
// mount reaches this function.
type StatfsFunc func(path string) (StatfsResult, error)

// IsNetworkFileSystem reports whether a filesystem type is treated as unsafe
// for statfs. It is exported for the NFS regression test and operational tools.
func IsNetworkFileSystem(fsType string) bool {
	_, ok := networkFileSystems[strings.ToLower(fsType)]
	return ok
}

func statfsWithTimeout(ctx context.Context, path string, stat StatfsFunc, timeout time.Duration) (StatfsResult, error) {
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	type response struct {
		result StatfsResult
		err    error
	}
	responseChannel := make(chan response, 1)
	go func() {
		result, err := stat(path)
		responseChannel <- response{result: result, err: err}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return StatfsResult{}, ctx.Err()
	case <-timer.C:
		return StatfsResult{}, context.DeadlineExceeded
	case value := <-responseChannel:
		return value.result, value.err
	}
}

func filesystemSaturatingMultiply(left, right uint64) int64 {
	if left == 0 || right == 0 {
		return 0
	}
	if left > math.MaxInt64/right {
		return math.MaxInt64
	}
	return int64(left * right)
}

func filesystemClampUint64ToInt64(value uint64) int64 {
	if value > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(value)
}
