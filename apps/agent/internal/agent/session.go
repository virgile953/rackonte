package agent

import (
	"crypto/tls"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/virgile953/rackonte/apps/agent/internal/buildinfo"
	"github.com/virgile953/rackonte/apps/agent/internal/collectors"
	"github.com/virgile953/rackonte/apps/agent/internal/enrollment"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

const (
	writeTimeout      = 15 * time.Second
	announceTimeout   = 15 * time.Second
	ackTimeout        = 15 * time.Second
	shutdownGrace     = 150 * time.Millisecond
	sessionSendBuffer = 256
)

type agentSession struct {
	conn      *websocket.Conn
	send      chan []byte
	done      chan struct{}
	closeOnce sync.Once
	announced atomic.Bool
}

func newAgentSession(conn *websocket.Conn) *agentSession {
	return &agentSession{
		conn: conn,
		send: make(chan []byte, sessionSendBuffer),
		done: make(chan struct{}),
	}
}

func (session *agentSession) enqueue(data []byte) bool {
	select {
	case <-session.done:
		return false
	default:
	}
	select {
	case session.send <- data:
		return true
	case <-session.done:
		return false
	default:
		return false
	}
}

func (session *agentSession) shutdown(code int, reason string) {
	session.closeOnce.Do(func() {
		close(session.done)
		closeFrameSent := make(chan struct{})
		go func() {
			defer close(closeFrameSent)
			_ = session.conn.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(code, shared.TruncateBytes(reason, 120)),
				time.Now().Add(time.Second),
			)
		}()
		select {
		case <-closeFrameSent:
		case <-time.After(time.Second):
		}
		_ = session.conn.Close()
	})
}

func (session *agentSession) writeLoop() {
	for {
		select {
		case <-session.done:
			return
		case data := <-session.send:
			_ = session.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
			if err := session.conn.WriteMessage(websocket.TextMessage, data); err != nil {
				session.shutdown(1011, "write failed")
				return
			}
		}
	}
}

type sessionOutcome struct {
	hello  bool
	stop   bool
	code   int
	reason string
}

func (runtime *Runtime) connectionLoop() {
	attempt := 0
	for {
		if runtime.stopping.Load() {
			return
		}
		runtime.waitForStableAgentUpdateState()
		if runtime.stopping.Load() {
			return
		}
		runtime.log.Info("connecting to server", map[string]any{
			"url":     runtime.cfg.Load().ServerURL,
			"attempt": attempt,
		})
		session, err := runtime.dial()
		if err != nil {
			runtime.log.Error("websocket connection failed", map[string]any{"error": err.Error()})
			delay := shared.BackoffDelay(attempt, shared.ReconnectBaseMS, shared.ReconnectMaxMS, shared.ReconnectJitter)
			if !runtime.waitReconnect(delay) {
				return
			}
			attempt++
			continue
		}
		outcome := runtime.runSession(session)
		if outcome.hello {
			attempt = 0
		}
		if runtime.stopping.Load() {
			return
		}
		if outcome.stop {
			runtime.Stop("manual")
			return
		}
		runtime.log.Warn("connection closed", map[string]any{"code": outcome.code, "reason": outcome.reason})
		delay := shared.BackoffDelay(attempt, shared.ReconnectBaseMS, shared.ReconnectMaxMS, shared.ReconnectJitter)
		runtime.log.Info("reconnect scheduled", map[string]any{"delayMs": delay.Milliseconds(), "attempt": attempt + 1})
		if !runtime.waitReconnect(delay) {
			return
		}
		attempt++
	}
}

func (runtime *Runtime) waitReconnect(delay time.Duration) bool {
	if delay <= 0 {
		delay = time.Second
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-runtime.rootCtx.Done():
		return false
	case <-timer.C:
		return notStopping(runtime)
	}
}

func notStopping(runtime *Runtime) bool { return !runtime.stopping.Load() }

func (runtime *Runtime) dial() (*agentSession, error) {
	cfg := runtime.cfg.Load()
	websocketURL, err := enrollment.WebSocketURL(cfg.ServerURL)
	if err != nil {
		return nil, err
	}
	var tlsConfig *tls.Config
	if cfg.AllowInsecureTLS {
		tlsConfig = &tls.Config{InsecureSkipVerify: true} // #nosec G402 -- explicitly opt-in for self-signed agent ingress.
	}
	dialer := websocket.Dialer{
		HandshakeTimeout: 15 * time.Second,
		Proxy:            http.ProxyFromEnvironment,
		TLSClientConfig:  tlsConfig,
	}
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+cfg.Credential)
	headers.Set("User-Agent", "monitoring-agent/"+buildinfo.Version)
	connection, response, err := dialer.DialContext(runtime.rootCtx, websocketURL, headers)
	if err != nil {
		if response != nil {
			_ = response.Body.Close()
			return nil, fmt.Errorf("%w (HTTP %s)", err, response.Status)
		}
		return nil, err
	}
	connection.SetReadLimit(protocol.AgentMessageMaxBytes)
	return newAgentSession(connection), nil
}

func (runtime *Runtime) runSession(session *agentSession) sessionOutcome {
	outcome := sessionOutcome{code: 1006}
	runtime.mu.Lock()
	if runtime.stopping.Load() {
		runtime.mu.Unlock()
		session.shutdown(1000, "agent stopping")
		return outcome
	}
	runtime.session = session
	runtime.outstandingSeq = 0
	if runtime.ackTimer != nil {
		runtime.ackTimer.Stop()
		runtime.ackTimer = nil
	}
	runtime.mu.Unlock()

	go session.writeLoop()
	announcement := runtime.buildAnnouncement()
	if !runtime.sendOnSessionRaw(session, announcement) {
		runtime.clearSessionState(session)
		session.shutdown(1011, "announcement send failed")
		return outcome
	}
	announceTimer := time.AfterFunc(announceTimeout, func() {
		if !session.announced.Load() {
			runtime.log.Warn("server did not acknowledge announcement", nil)
			session.shutdown(4000, "announcement timeout")
		}
	})

readLoop:
	for {
		_, data, err := session.conn.ReadMessage()
		if err != nil {
			if closeError, ok := err.(*websocket.CloseError); ok {
				outcome.code = closeError.Code
				outcome.reason = closeError.Text
			} else {
				outcome.reason = err.Error()
			}
			if outcome.code == 4003 {
				runtime.log.Error("agent authentication rejected", map[string]any{
					"code": outcome.code, "reason": outcome.reason,
				})
				outcome.stop = true
			}
			break
		}
		message, err := protocol.ParseServerMessage(data)
		if err != nil {
			runtime.log.Warn("received invalid server message", map[string]any{"error": err.Error()})
			continue
		}
		switch value := message.(type) {
		case *protocol.ServerHello:
			session.announced.Store(true)
			announceTimer.Stop()
			outcome.hello = true
			if value.MonitoringConfig != nil {
				runtime.applyMonitoringSnapshot(*value.MonitoringConfig)
			} else {
				runtime.applyServerConfig(value.Config)
			}
			runtime.confirmAgentUpdateAfterHandshake()
			runtime.log.Info("announced to server", map[string]any{"machineId": value.MachineID})
			runtime.sendCollectorStatus()
			runtime.sendInventory()
			runtime.mu.Lock()
			hasUpdates := runtime.state.updates != nil
			hasContainers := len(runtime.state.containers) > 0
			hasServices := len(runtime.state.services) > 0
			runtime.mu.Unlock()
			if hasUpdates {
				runtime.sendUpdates()
			}
			if hasContainers {
				runtime.sendContainers()
			}
			if hasServices {
				runtime.sendServices()
			}
			runtime.sendProcesses()
			runtime.flushQueue()
			runtime.flushLatencyReports()
		case *protocol.ServerAck:
			runtime.handleAck(value.AckSeq)
		case *protocol.ServerConfig:
			if value.MonitoringConfig != nil {
				runtime.applyMonitoringSnapshot(*value.MonitoringConfig)
			} else {
				runtime.applyServerConfig(value.Config)
			}
		case *protocol.ServerError:
			runtime.log.Error("server reported error", map[string]any{"code": value.Code, "message": value.Message, "fatal": value.Fatal})
			if value.Fatal {
				outcome.stop = true
				break readLoop
			}
		case *protocol.ServerRevoked:
			runtime.log.Error("machine credential revoked", map[string]any{"reason": value.Reason})
			outcome.stop = true
			break readLoop
		case *protocol.AgentCommand:
			if session.announced.Load() {
				go runtime.handleCommand(*value)
			}
		case *protocol.LatencyPlan:
			runtime.applyLatencyPlan(value.Targets, value.Revision)
		}
	}
	announceTimer.Stop()
	session.shutdown(1000, "agent session ended")
	runtime.clearSessionState(session)
	return outcome
}

func (runtime *Runtime) nextSeq() int64 {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	return runtime.nextSeqLocked()
}

func (runtime *Runtime) buildAnnouncement() protocol.Announcement {
	runtime.mu.Lock()
	var system protocol.SystemInventory
	if runtime.state.system != nil {
		system = *runtime.state.system
	}
	var hardware protocol.HardwareInventory
	if runtime.state.hardware != nil {
		hardware = *runtime.state.hardware
	}
	network := append([]protocol.NetworkInterfaceSample{}, runtime.state.network...)
	tailscale := runtime.state.tailscale
	runtime.mu.Unlock()
	interfaces := make([]protocol.AnnouncementInterface, 0, len(network))
	for _, iface := range network {
		interfaces = append(interfaces, protocol.AnnouncementInterface{
			Name:           iface.Interface,
			Classification: iface.Classification,
			Addresses:      iface.Addresses,
			SpeedMbps:      iface.SpeedMbps,
			LinkUp:         iface.LinkUp,
		})
	}
	return protocol.Announcement{
		Type:            "announce",
		Seq:             runtime.nextSeq(),
		ProtocolVersion: protocol.ProtocolVersion,
		AgentVersion:    buildinfo.Version,
		MachineID:       runtime.cfg.Load().MachineID,
		BootID:          runtime.bootID,
		SessionID:       runtime.sessionID,
		Hostname:        system.Hostname,
		StartedAt:       runtime.startedAt,
		OS: protocol.AnnouncementOS{
			Distribution:        system.Distribution,
			DistributionVersion: system.DistributionVersion,
			Kernel:              system.Kernel,
			Arch:                system.Arch,
			Platform:            announcementPlatform(system.Platform),
		},
		HardwareSummary:        collectors.HardwareSummary(hardware),
		Collectors:             runtime.collectorsSnapshot(),
		Interfaces:             interfaces,
		Tailscale:              tailscale,
		Capabilities:           agentCapabilities(runtime.cfg.Load(), defaultUninstallPaths(runtime.cfg.Load())),
		ActiveMonitoringConfig: runtime.activeMonitoringConfigSummary(),
		AgentUpdate:            runtime.buildAgentUpdateAnnouncement(),
	}
}

func announcementPlatform(value string) string {
	if value != "" {
		return value
	}
	return collectors.PlatformName()
}
