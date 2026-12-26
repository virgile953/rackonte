import { createRoute } from '@tanstack/react-router'
import { PageHeader } from '@/components/page'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ManualInstall } from '@/features/provisioning/enrollment-panel'
import { JobsAndKeys } from '@/features/provisioning/jobs-panel'
import { SshProvisioning } from '@/features/provisioning/ssh-provisioning-panel'
import { rootRoute } from '@/routes/root'

export const deploymentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/deployments',
  component: DeploymentsPage,
})

function DeploymentsPage() {
  return (
    <div>
      <PageHeader
        title="Agent deployments"
        description="Manual enrollment for Linux and Windows, and automated SSH provisioning for Linux. Agents connect outbound; no inbound listener is opened."
      />
      <Tabs defaultValue="manual">
        <TabsList>
          <TabsTrigger value="manual">Manual enrollment</TabsTrigger>
          <TabsTrigger value="ssh">SSH provisioning</TabsTrigger>
          <TabsTrigger value="jobs">Jobs & host keys</TabsTrigger>
        </TabsList>
        <TabsContent value="manual" className="mt-3">
          <ManualInstall />
        </TabsContent>
        <TabsContent value="ssh" className="mt-3">
          <SshProvisioning />
        </TabsContent>
        <TabsContent value="jobs" className="mt-3">
          <JobsAndKeys />
        </TabsContent>
      </Tabs>
    </div>
  )
}
