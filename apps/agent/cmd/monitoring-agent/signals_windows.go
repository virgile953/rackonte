//go:build windows

package main

import (
	"os"
	"os/signal"
	"sync/atomic"
)

// installForegroundSignals handles Ctrl+C / Ctrl+Break in foreground console
// mode. Windows service mode uses svc.Run control events instead.
func installForegroundSignals(cancel func()) (func() string, func()) {
	signalChannel := make(chan os.Signal, 1)
	signal.Notify(signalChannel, os.Interrupt)
	var received atomic.Bool
	done := make(chan struct{})
	go func() {
		defer close(done)
		if _, ok := <-signalChannel; !ok {
			return
		}
		received.Store(true)
		signal.Stop(signalChannel)
		signal.Reset(os.Interrupt)
		cancel()
	}()
	stopReason := func() string {
		if received.Load() {
			return "signal"
		}
		return "manual"
	}
	restore := func() {
		signal.Stop(signalChannel)
		select {
		case <-done:
		default:
		}
	}
	return stopReason, restore
}
