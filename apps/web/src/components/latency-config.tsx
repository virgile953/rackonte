import type { LatencyMatrixDTO, LatencyTargetDTO } from '@monitoring/protocol'
import { formatRelativeTime } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { PlusIcon, Trash2Icon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { LatencyMatrix } from '@/components/latency-matrix'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { api, type MachineListResponse, queryKeys } from '@/lib/api'
import { useSessionQuery } from '@/lib/session'

export function LatencyPanel({ matrix }: { matrix: LatencyMatrixDTO }) {
  const queryClient = useQueryClient()
  const session = useSessionQuery()
  const isAdmin = session.data?.user.role === 'admin'
  const machines = useQuery({
    queryKey: queryKeys.machines,
    queryFn: () => api.get<MachineListResponse>('/machines'),
  })
  const [sourceId, setSourceId] = useState(matrix.machines[0]?.id ?? '')
  const [targetId, setTargetId] = useState(matrix.machines[1]?.id ?? '')
  const [transport, setTransport] = useState('tailscale')
  const [method, setMethod] = useState('tailscale')
  const [address, setAddress] = useState('')
  const [port, setPort] = useState('')
  const target = machines.data?.machines.find((machine) => machine.id === targetId)
  const addresses = target?.ipAddresses ?? []
  const machineLabel = (machine: { id: string; displayName: string }) => {
    const full = machines.data?.machines.find((item) => item.id === machine.id)
    if (!full) return machine.displayName
    const platform = full.os?.trim() || full.platform || 'unknown'
    return `${machine.displayName} · ${platform}`
  }

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.latency })
  }
  const add = useMutation({
    mutationFn: () =>
      api.post<LatencyTargetDTO>('/latency/targets', {
        sourceMachineId: sourceId,
        targetMachineId: targetId,
        transport,
        method,
        address,
        port: method === 'tcp' ? Number(port) : null,
      }),
    onSuccess: () => {
      toast.success('Latency target added')
      setAddress('')
      refresh()
    },
    onError: (error) => toast.error(error.message),
  })
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.patch(`/latency/targets/${id}`, { enabled }),
    onSuccess: refresh,
    onError: (error) => toast.error(error.message),
  })
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/latency/targets/${id}`),
    onSuccess: () => {
      toast.success('Latency target removed')
      refresh()
    },
    onError: (error) => toast.error(error.message),
  })

  return (
    <div className="mt-3 space-y-3">
      <LatencyMatrix matrix={matrix} machines={machines.data?.machines} />
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-xs">Latency measurement targets</CardTitle>
          <CardDescription>
            Every machine automatically measures Tailscale latency to every other machine using its{' '}
            <code>100.xx</code> address. These defaults rebuild themselves and can be disabled; add
            a custom target below for other networks or methods. Addresses must be literal IPs
            reported by the target.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 p-3 pt-0">
          <div className="grid gap-2 md:grid-cols-6">
            <div className="space-y-1">
              <Label>Source</Label>
              <Select
                value={sourceId}
                onValueChange={(value) => {
                  setSourceId(value)
                  setAddress('')
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {matrix.machines.map((machine) => (
                    <SelectItem key={machine.id} value={machine.id}>
                      {machineLabel(machine)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Target</Label>
              <Select
                value={targetId}
                onValueChange={(value) => {
                  setTargetId(value)
                  setAddress('')
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {matrix.machines.map((machine) => (
                    <SelectItem key={machine.id} value={machine.id}>
                      {machineLabel(machine)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Transport</Label>
              <Select value={transport} onValueChange={setTransport}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {['tailscale', 'lan', 'private', 'public'].map((value) => (
                    <SelectItem key={value} value={value}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Method</Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {['tailscale', 'icmp', 'tcp'].map((value) => (
                    <SelectItem key={value} value={value}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Approved address</Label>
              <Select value={address} onValueChange={setAddress}>
                <SelectTrigger>
                  <SelectValue placeholder="Target IP" />
                </SelectTrigger>
                <SelectContent>
                  {addresses.map((value) => (
                    <SelectItem key={value} value={value}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {method === 'tcp' ? (
              <div className="space-y-1">
                <Label>TCP port</Label>
                <Input
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                  inputMode="numeric"
                  placeholder="443"
                />
              </div>
            ) : null}
          </div>
          <Button
            size="sm"
            disabled={
              !isAdmin ||
              add.isPending ||
              !sourceId ||
              !targetId ||
              sourceId === targetId ||
              !address ||
              (method === 'tcp' && !port)
            }
            onClick={() => add.mutate()}
          >
            <PlusIcon /> Add measurement
          </Button>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-xs">
              <thead className="border-b text-[10px] uppercase text-muted-foreground">
                <tr>
                  <th className="py-1.5">Source → target</th>
                  <th>Transport / method</th>
                  <th>Address</th>
                  <th>Configured</th>
                  <th>Enabled</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {matrix.targets.map((item) => (
                  <tr key={item.id} className="border-b border-border/40 last:border-0">
                    <td className="py-1.5">
                      <span className="inline-flex items-center gap-1.5">
                        {item.sourceName} → {item.targetName}
                        {item.isDefault ? (
                          <Badge variant="secondary" className="px-1 py-0 text-[9px]">
                            Default
                          </Badge>
                        ) : null}
                      </span>
                    </td>
                    <td>
                      {item.transport} / {item.method}
                      {item.port ? `:${item.port}` : ''}
                    </td>
                    <td className="font-mono">{item.address}</td>
                    <td className="text-muted-foreground">{formatRelativeTime(item.createdAt)}</td>
                    <td>
                      <Switch
                        checked={item.enabled}
                        disabled={!isAdmin}
                        aria-label={`Enable ${item.sourceName} to ${item.targetName}`}
                        onCheckedChange={(enabled) => toggle.mutate({ id: item.id, enabled })}
                      />
                    </td>
                    <td className="text-right">
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label="Remove latency target"
                        disabled={!isAdmin || item.isDefault}
                        title={
                          item.isDefault
                            ? 'Default targets are managed automatically. Disable it instead.'
                            : undefined
                        }
                        onClick={() => remove.mutate(item.id)}
                      >
                        <Trash2Icon />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!matrix.targets.length ? (
              <p className="py-3 text-xs text-muted-foreground">
                No approved latency pairs. Select a target address reported by the target machine.
              </p>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
