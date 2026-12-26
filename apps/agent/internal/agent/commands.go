package agent

import (
	"context"
	"fmt"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

func (runtime *Runtime) handleCommand(command protocol.AgentCommand) {
	now := runtime.nowMillis()
	if command.Deadline < now {
		runtime.sendCommandResult(command.RequestID, false, nil, "Command deadline expired")
		return
	}
	runtime.mu.Lock()
	if _, busy := runtime.commands[command.RequestID]; busy {
		runtime.mu.Unlock()
		return
	}
	if len(runtime.commands) >= 4 {
		runtime.mu.Unlock()
		runtime.sendCommandResult(command.RequestID, false, nil, "Agent command concurrency limit reached")
		return
	}
	runtime.commands[command.RequestID] = struct{}{}
	runtime.mu.Unlock()
	defer func() {
		runtime.mu.Lock()
		delete(runtime.commands, command.RequestID)
		runtime.mu.Unlock()
	}()

	timeout := 60 * time.Second
	if command.Command == "speedtest_start" {
		// External iperf3 runs selection, two directions and a latency phase.
		timeout = 420 * time.Second
	}
	if command.Command == "speedtest_probe" {
		timeout = 30 * time.Second
	}
	if command.Command == "agent_update" {
		// Signed metadata/artifact download and verification can take several
		// minutes on slow links; the command deadline still bounds it.
		timeout = 10 * time.Minute
	}
	if remaining := time.Duration(command.Deadline-now) * time.Millisecond; remaining > 0 && remaining < timeout {
		timeout = remaining
	}
	ctx, cancel := context.WithTimeout(runtime.rootCtx, timeout)
	defer cancel()
	var result map[string]any
	var commandErr error
	switch command.Command {
	case "refresh_inventory":
		commandErr = runtime.refreshInventory(ctx)
		if commandErr == nil {
			result = map[string]any{"refreshed": true}
		}
	case "refresh_collectors":
		runtime.sendCollectorStatus()
		result = map[string]any{"collectors": len(runtime.supportedCollectors())}
	case "refresh_services":
		commandErr = runtime.collectServices(ctx)
		if commandErr == nil {
			runtime.sendServices()
			runtime.mu.Lock()
			count := len(runtime.state.services)
			runtime.mu.Unlock()
			result = map[string]any{"services": count}
		}
	case "refresh_containers":
		commandErr = runtime.collectContainers(ctx)
		if commandErr == nil {
			runtime.sendContainers()
			runtime.mu.Lock()
			count := len(runtime.state.containers)
			enabled := runtime.cfg.Load().DockerEnabled
			runtime.mu.Unlock()
			result = map[string]any{"containers": count, "dockerEnabled": enabled}
		}
	case "refresh_updates":
		commandErr = runtime.collectUpdates(ctx)
		if commandErr == nil {
			runtime.mu.Lock()
			updates := runtime.state.updates
			runtime.mu.Unlock()
			result = map[string]any{"updates": updates}
		}
	case "latency_refresh":
		count := runtime.runDueLatencyProbes(ctx, true)
		result = map[string]any{"targets": count}
	case "speedtest_start":
		result, commandErr = runtime.runSpeedtestCommand(ctx, command)
	case "speedtest_probe":
		result, commandErr = runtime.runSpeedtestProbeCommand(ctx, command)
	case "speedtest_cancel":
		testID, ok := command.Payload["testId"].(string)
		if !ok || testID == "" {
			commandErr = fmt.Errorf("speedtest_cancel requires a testId")
			break
		}
		if !runtime.cancelSpeedtest(testID) {
			commandErr = fmt.Errorf("no matching speedtest is running")
			break
		}
		result = map[string]any{"testId": testID, "cancelled": true}
	case "agent_update":
		result, commandErr = runtime.handleAgentUpdateCommand(ctx, command)
	case "self_uninstall":
		requestedBy, _ := command.Payload["requestedBy"].(string)
		cfg := runtime.cfg.Load()
		commandErr = requestSelfUninstall(
			cfg,
			defaultUninstallPaths(cfg),
			command.RequestID,
			requestedBy,
		)
		if commandErr == nil {
			result = map[string]any{"requested": true}
		}
	default:
		commandErr = fmt.Errorf("unsupported command %q", command.Command)
	}
	if commandErr != nil {
		runtime.sendCommandResult(command.RequestID, false, nil, shared.TruncateBytes(commandErr.Error(), 500))
		return
	}
	runtime.sendCommandResult(command.RequestID, true, result, "")
}

func (runtime *Runtime) sendCommandResult(requestID string, ok bool, result map[string]any, errorText string) {
	var errorPointer *string
	if errorText != "" {
		value := shared.TruncateBytes(errorText, 500)
		errorPointer = &value
	}
	runtime.sendRaw(protocol.CommandResultMessage{
		Type:        "command_result",
		BootID:      runtime.bootID,
		SessionID:   runtime.sessionID,
		RequestID:   requestID,
		OK:          ok,
		CompletedAt: runtime.nowMillis(),
		Error:       errorPointer,
		Result:      result,
	})
}
