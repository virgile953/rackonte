package collectors

import (
	"errors"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

// UnavailableError classifies a collector result that is unavailable for a
// reason other than a transient failure. The runtime maps it to the additive
// CollectorState reason field without logging a recurring collector failure.
type UnavailableError struct {
	Reason string
	Detail string
	Err    error
}

func (e *UnavailableError) Error() string {
	if e.Detail != "" {
		return e.Detail
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return e.Reason
}

func (e *UnavailableError) Unwrap() error { return e.Err }

// DependencyMissing marks a collector whose optional external tool or service
// is not installed or not running on this host.
func DependencyMissing(detail string, err error) error {
	return &UnavailableError{Reason: protocol.CollectorReasonMissingDependency, Detail: detail, Err: err}
}

// PermissionDenied marks a collector blocked by OS access controls.
func PermissionDenied(detail string, err error) error {
	return &UnavailableError{Reason: protocol.CollectorReasonPermissionDenied, Detail: detail, Err: err}
}

// TemporarilyUnavailable marks a collector that may recover without local
// configuration changes.
func TemporarilyUnavailable(detail string, err error) error {
	return &UnavailableError{Reason: protocol.CollectorReasonTemporarilyUnavailable, Detail: detail, Err: err}
}

// UnavailableReason extracts the additive reason code from a classified error.
func UnavailableReason(err error) (string, bool) {
	var unavailable *UnavailableError
	if errors.As(err, &unavailable) && unavailable.Reason != "" {
		return unavailable.Reason, true
	}
	return "", false
}
