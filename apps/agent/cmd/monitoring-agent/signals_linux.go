//go:build linux

package main

import (
	"os"
	"os/signal"
	"sync/atomic"
	"syscall"
)

// installForegroundSignals preserves the historical Linux SIGTERM/SIGINT
// handling: SIGTERM maps to reason service-stop, SIGINT to signal, and a second
// signal restores the default disposition.
func installForegroundSignals(cancel func()) (func() string, func()) {
	signalChannel := make(chan os.Signal, 1)
	signal.Notify(signalChannel, syscall.SIGTERM, os.Interrupt)
	var receivedSignal atomic.Int32
	done := make(chan struct{})
	go func() {
		defer close(done)
		value, ok := <-signalChannel
		if !ok {
			return
		}
		if unixSignal, ok := value.(syscall.Signal); ok {
			receivedSignal.Store(int32(unixSignal))
		}
		// A second SIGTERM/SIGINT should use the default action if graceful
		// shutdown ever stalls.
		signal.Stop(signalChannel)
		signal.Reset(syscall.SIGTERM, os.Interrupt)
		cancel()
	}()
	stopReason := func() string {
		signalValue := receivedSignal.Load()
		if syscall.Signal(signalValue) == syscall.SIGTERM {
			return "service-stop"
		}
		if signalValue != 0 {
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
