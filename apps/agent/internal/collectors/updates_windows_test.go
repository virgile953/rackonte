//go:build windows

package collectors

import (
	"context"
	"errors"
	"testing"
)

func TestUpdatesWindowsUnsupportedNeverReturnsZeroSuccess(t *testing.T) {
	set := &Set{}
	updates, err := set.Updates(context.Background())
	if err == nil {
		t.Fatalf("Windows Updates() returned success: %+v", updates)
	}
	if !errors.Is(err, ErrUpdatesUnsupportedPlatform) {
		t.Fatalf("err = %v, want ErrUpdatesUnsupportedPlatform", err)
	}
	if updates.PendingCount != nil || updates.SecurityCount != nil || updates.RebootRequired != nil || updates.Detail != nil {
		t.Fatalf("unsupported updates must not carry zero/patched fields: %+v", updates)
	}
	if reason, ok := UnavailableReason(err); ok {
		t.Fatalf("unsupported updates should be a plain error, got UnavailableError reason %q", reason)
	}
}
