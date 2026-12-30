import { PRODUCT } from '@monitoring/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createRoute, useNavigate } from '@tanstack/react-router'
import { EyeIcon, EyeOffIcon, Loader2Icon, LockKeyholeIcon, ShieldCheckIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import type { RackyReaction } from '@/components/branding/racky'
import { RackyBrand } from '@/components/branding/racky-brand'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useIsMobile } from '@/hooks/use-mobile'
import { fetchAuthProviders, fetchSession, queryKeys } from '@/lib/api'
import { rootRoute } from '@/routes/root'

interface AuthError {
  message?: string
  code?: string
}

async function authRequest<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`/api/auth${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const payload = (await response.json().catch(() => ({}))) as T & AuthError
  if (!response.ok) throw new Error(payload.message ?? `Authentication failed (${response.status})`)
  return payload
}

export const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.ensureQueryData({
      queryKey: queryKeys.session,
      queryFn: fetchSession,
      staleTime: 10_000,
    })
    if (session) {
      const { redirect } = await import('@tanstack/react-router')
      throw redirect({ to: '/' })
    }
  },
  component: LoginPage,
})

type LoginField = 'email' | 'password' | 'code' | null

function describeSsoError(error: string | null): string | null {
  if (!error) return null
  const normalized = error.toLowerCase().replaceAll('_', ' ')
  if (normalized === 'access denied' || normalized.includes('cancelled')) {
    return 'Single sign-on was cancelled.'
  }
  if (normalized.includes('signup disabled')) {
    return 'Single sign-on succeeded, but no Rackonte account is provisioned for this identity. Ask an administrator to create one or enable OIDC sign-up.'
  }
  if (normalized.includes('account not linked')) {
    return 'An existing account uses this email but could not be linked automatically. Ask an administrator to check the account.'
  }
  return 'Single sign-on failed. Please try again or sign in with your password.'
}

function safeNextPath(): string {
  const raw = new URLSearchParams(window.location.search).get('next')
  if (raw?.startsWith('/') !== true || raw.startsWith('//') || raw.includes('\\')) return '/'
  return raw
}

function LoginPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const isMobile = useIsMobile()
  const [nextPath] = useState(safeNextPath)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [passwordVisible, setPasswordVisible] = useState(false)
  const [code, setCode] = useState('')
  const [focusedField, setFocusedField] = useState<LoginField>(null)
  const [twoFactorMode, setTwoFactorMode] = useState<'totp' | 'backup' | null>(null)
  const [reaction, setReaction] = useState<{ kind: RackyReaction; key: number } | null>(null)
  const [ssoError] = useState(() =>
    describeSsoError(new URLSearchParams(window.location.search).get('error')),
  )
  const providersQuery = useQuery({
    queryKey: queryKeys.authProviders,
    queryFn: fetchAuthProviders,
    staleTime: 60_000,
    retry: false,
  })
  const providers = providersQuery.data?.providers ?? []
  const twoFactor = twoFactorMode !== null
  const privacyPose = !twoFactor
    ? focusedField === 'password' || passwordVisible
    : focusedField === 'code'
  const interaction = privacyPose
    ? 'cover-eyes'
    : focusedField === 'email' || focusedField === 'code'
      ? 'none'
      : 'follow-pointer'
  const gaze =
    focusedField === 'email' || focusedField === 'password' || focusedField === 'code'
      ? 'down'
      : 'center'
  const reactionKey = reaction?.key

  const login = useMutation({
    mutationFn: async () => {
      if (twoFactorMode) {
        await authRequest(
          twoFactorMode === 'totp' ? '/two-factor/verify-totp' : '/two-factor/verify-backup-code',
          { code },
        )
      } else {
        const result = await authRequest<{ twoFactorRedirect?: boolean }>('/sign-in/email', {
          email,
          password,
          rememberMe: true,
        })
        if (result.twoFactorRedirect) {
          setTwoFactorMode('totp')
          setPasswordVisible(false)
          setFocusedField(null)
          return
        }
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.session })
      const session = await fetchSession()
      if (!session) throw new Error('Session was not established')
      setReaction({ kind: 'success', key: Date.now() })
      if (nextPath !== '/') {
        window.location.assign(nextPath)
        return
      }
      await navigate({ to: '/' })
    },
    onError: (error: Error) => {
      setReaction({ kind: 'failure', key: Date.now() })
      toast.error(error.message)
    },
  })

  const ssoLogin = useMutation({
    mutationFn: async (providerId: string) => {
      const origin = window.location.origin
      const result = await authRequest<{ url?: string }>('/sign-in/social', {
        provider: providerId,
        callbackURL: `${origin}${nextPath}`,
        newUserCallbackURL: `${origin}${nextPath}`,
        errorCallbackURL:
          nextPath === '/'
            ? `${origin}/login`
            : `${origin}/login?next=${encodeURIComponent(nextPath)}`,
        disableRedirect: true,
      })
      if (!result.url) throw new Error('Single sign-on could not be started')
      window.location.assign(result.url)
    },
    onError: (error: Error) => {
      setReaction({ kind: 'failure', key: Date.now() })
      toast.error(error.message)
    },
  })

  const pending = login.isPending || ssoLogin.isPending

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-5">
      <div className="w-full max-w-sm">
        <div className="mb-5 flex flex-col items-center text-center">
          <RackyBrand
            size={isMobile ? 112 : 156}
            status={pending ? 'checking' : 'idle'}
            interaction={interaction}
            gaze={gaze}
            reaction={reaction?.kind ?? null}
            reactionKey={reactionKey}
            label={
              privacyPose
                ? 'Racky covers his eyes while credentials are entered'
                : pending
                  ? 'Racky is signing you in'
                  : 'Racky the Rackonte mascot'
            }
          />
          <div className="mt-2 text-sm font-semibold">
            {PRODUCT.name} · {PRODUCT.tagline}
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">Private operations console</div>
        </div>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {twoFactor ? 'Two-factor authentication' : 'Sign in'}
            </CardTitle>
            <CardDescription>
              {twoFactorMode === 'totp'
                ? 'Enter the six-digit code from your authenticator app.'
                : twoFactorMode === 'backup'
                  ? 'Enter one of the single-use backup codes you saved when enabling two-factor authentication.'
                  : 'Administrator access is restricted. Sessions expire automatically.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {!twoFactor && providers.length > 0 ? (
              <div className="space-y-3">
                {ssoError ? (
                  <p
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
                  >
                    {ssoError}
                  </p>
                ) : null}
                {providers.map((provider) => (
                  <Button
                    key={provider.id}
                    type="button"
                    variant="outline"
                    className="w-full"
                    disabled={pending}
                    onClick={() => {
                      setReaction(null)
                      ssoLogin.mutate(provider.id)
                    }}
                  >
                    {ssoLogin.isPending && ssoLogin.variables === provider.id ? (
                      <Loader2Icon className="animate-spin" />
                    ) : (
                      <ShieldCheckIcon />
                    )}
                    Continue with {provider.name}
                  </Button>
                ))}
                <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <div className="h-px flex-1 bg-border" />
                  <span>or sign in with password</span>
                  <div className="h-px flex-1 bg-border" />
                </div>
              </div>
            ) : null}
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault()
                login.mutate()
              }}
            >
              {ssoError && (twoFactor || providers.length === 0) ? (
                <p
                  role="alert"
                  className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
                >
                  {ssoError}
                </p>
              ) : null}
              {login.error ? (
                <p
                  role="alert"
                  className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
                >
                  {login.error.message}
                </p>
              ) : null}
              {twoFactor ? (
                <div className="space-y-1.5">
                  <Label htmlFor="code">
                    {twoFactorMode === 'backup' ? 'Backup code' : 'Authentication code'}
                  </Label>
                  <Input
                    id="code"
                    inputMode={twoFactorMode === 'backup' ? 'text' : 'numeric'}
                    autoComplete="one-time-code"
                    autoFocus
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    onFocus={() => setFocusedField('code')}
                    onBlur={() => setFocusedField((field) => (field === 'code' ? null : field))}
                    placeholder={twoFactorMode === 'backup' ? 'Backup code' : '000000'}
                    maxLength={twoFactorMode === 'backup' ? 64 : 6}
                  />
                </div>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="email">Email</Label>
                    <Input
                      id="email"
                      type="email"
                      autoComplete="email"
                      required
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      onFocus={() => setFocusedField('email')}
                      onBlur={() => setFocusedField((field) => (field === 'email' ? null : field))}
                      placeholder="admin@example.com"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="password">Password</Label>
                    <div className="relative">
                      <Input
                        id="password"
                        type={passwordVisible ? 'text' : 'password'}
                        autoComplete="current-password"
                        required
                        minLength={12}
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        onFocus={() => setFocusedField('password')}
                        onBlur={() =>
                          setFocusedField((field) => (field === 'password' ? null : field))
                        }
                        className="pr-9"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="absolute top-1/2 right-1 -translate-y-1/2"
                        aria-label={passwordVisible ? 'Hide input' : 'Show input'}
                        aria-pressed={passwordVisible}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => setPasswordVisible((visible) => !visible)}
                      >
                        {passwordVisible ? <EyeOffIcon /> : <EyeIcon />}
                      </Button>
                    </div>
                  </div>
                </>
              )}
              <Button type="submit" className="w-full" disabled={pending}>
                {login.isPending ? <Loader2Icon className="animate-spin" /> : <LockKeyholeIcon />}
                {twoFactor ? 'Verify code' : 'Sign in'}
              </Button>
              {twoFactor ? (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    className="w-full"
                    onClick={() => {
                      setTwoFactorMode(twoFactorMode === 'totp' ? 'backup' : 'totp')
                      setCode('')
                      setFocusedField(null)
                    }}
                  >
                    {twoFactorMode === 'totp' ? 'Use a backup code' : 'Use authenticator code'}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className="w-full"
                    onClick={() => {
                      setTwoFactorMode(null)
                      setCode('')
                      setFocusedField(null)
                    }}
                  >
                    Back
                  </Button>
                </>
              ) : null}
            </form>
          </CardContent>
        </Card>
        <p className="mt-3 text-center text-[11px] text-muted-foreground">
          {providers.length > 0
            ? 'Use single sign-on or an administrator-created account.'
            : 'Public registration is disabled. Access requires an administrator-created account.'}
        </p>
      </div>
    </div>
  )
}
