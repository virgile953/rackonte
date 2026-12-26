//go:build windows

package collectors

import (
	"context"
	"fmt"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

// Updates is unsupported on Windows: Windows Update is out of scope for this
// phase. It never runs apt/dpkg/Linux reboot checks and never returns a zero
// pending count or "fully patched". The zero Updates value accompanies an
// explicit error and must not be emitted as a successful updates message.
func (set *Set) Updates(ctx context.Context) (protocol.Updates, error) {
	return protocol.Updates{}, fmt.Errorf("%w: Windows Update is not collected by the Rackonte agent", ErrUpdatesUnsupportedPlatform)
}
