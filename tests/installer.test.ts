import { describe, expect, test } from 'bun:test'
import { installScript } from '../apps/server/src/app.ts'
import {
  systemdUnit,
  uninstallHelperScript,
  uninstallPathUnit,
  uninstallServiceUnit,
} from '../apps/server/src/modules/provisioning/agent-install.ts'

describe('agent installer', () => {
  const script = installScript(
    'https://monitoring.example.com',
    'wss://agents.example.com',
    'enr_example',
  )

  test('leaves enough task headroom for process collection on large hosts', () => {
    expect(script).toContain('TasksMax=256')
    expect(systemdUnit()).toContain('TasksMax=256')
  })

  test('points the agent at the split agent ingress hostname', () => {
    expect(script).toContain('"serverUrl": "wss://agents.example.com"')
    expect(script).toContain("BASE='https://monitoring.example.com'")
  })

  test('lets the unprivileged agent persist its credential after enrollment', () => {
    expect(script).toContain('ReadWritePaths=/var/lib/monitoring-agent /etc/monitoring-agent')
    expect(script).toContain('RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK')
    expect(script).toContain(
      'install -d -o monitoring-agent -g monitoring-agent -m 0700 /etc/monitoring-agent',
    )
    expect(script).toContain(
      'chown monitoring-agent:monitoring-agent /etc/monitoring-agent/agent.json',
    )
    expect(script).toContain('chmod 0600 /etc/monitoring-agent/agent.json')
  })

  test('quotes the enrollment token and rejects unsupported architectures', () => {
    expect(script).toContain("TOKEN='enr_example'")
    expect(script).toContain('Unsupported architecture')
  })

  test('supports explicit machine-bound identity recovery without replacing configuration', () => {
    const recovery = installScript(
      'https://monitoring.example.com',
      'wss://agents.example.com',
      'enr_recovery',
      true,
    )
    expect(recovery).toContain('RECOVER=1')
    expect(recovery).toContain('Identity recovery requires an existing enrolled')
    expect(recovery).toContain(
      'enroll --replace-identity --config /etc/monitoring-agent/agent.json',
    )
    expect(recovery).toContain('Existing configuration was preserved.')
    expect(script).toContain('RECOVER=0')
    expect(recovery).not.toBe(script)
  })

  test('installs the root self-uninstall helper and path unit', () => {
    expect(script).toContain('/usr/local/lib/rackonte-agent/uninstall-agent')
    expect(script).toContain('/etc/systemd/system/rackonte-agent-uninstall.path')
    expect(script).toContain('/etc/systemd/system/rackonte-agent-uninstall.service')
    expect(script).toContain('PathExists=/var/lib/monitoring-agent/uninstall-request')
    expect(script).toContain(
      'systemctl enable --now monitoring-agent.service rackonte-agent-uninstall.path',
    )
  })

  test('helper removes the installed agent only after the acknowledgement delay', () => {
    const helper = uninstallHelperScript()
    expect(helper).toContain('if [ "$(id -u)" -ne 0 ]')
    expect(helper).toContain('sleep 2')
    expect(helper).toContain('rackonte-agent-uninstall.path')
    expect(helper).toContain('/var/lib/monitoring-agent/uninstall-request')
    expect(helper).toContain('/etc/monitoring-agent')
    expect(helper).toContain('userdel monitoring-agent')
    expect(uninstallServiceUnit()).toContain(
      'ExecStart=/usr/local/lib/rackonte-agent/uninstall-agent',
    )
    expect(uninstallPathUnit()).toContain('Unit=rackonte-agent-uninstall.service')
  })
})
