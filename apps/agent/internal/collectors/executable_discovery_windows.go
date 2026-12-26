//go:build windows

package collectors

import "github.com/virgile953/rackonte/apps/agent/internal/shared"

// verifyDiscoveredExecutable is injectable for Windows unit tests that use
// synthetic paths; production uses the shared ACL/symlink trust check.
var verifyDiscoveredExecutable = shared.VerifyDiscoveredExecutable
