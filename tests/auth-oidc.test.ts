import { describe, expect, test } from 'bun:test'
import {
  createPendingOidcRoleStore,
  extractOidcGroups,
  getPublicOidcProviders,
  resolveOidcRole,
} from '../apps/server/src/auth/oidc.ts'
import { createConfig, type OidcConfig } from '../apps/server/src/config.ts'
import { ConfigError } from '../packages/shared/src/env.ts'

function baseOidc(overrides: Partial<OidcConfig> = {}): OidcConfig {
  return {
    enabled: true,
    providerId: 'authentik',
    displayName: 'Authentik',
    discoveryUrl:
      'https://authentik.example.test/application/o/rackonte/.well-known/openid-configuration',
    clientId: 'rackonte',
    clientSecret: 'test-oidc-client-secret',
    scopes: ['openid', 'profile', 'email', 'groups'],
    allowSignup: false,
    adminGroups: ['rackonte-admins'],
    groupsClaim: 'groups',
    ...overrides,
  }
}

function config(overrides: Parameters<typeof createConfig>[0] = {}) {
  return createConfig({
    env: 'test',
    isProduction: false,
    appUrl: 'http://127.0.0.1:3000',
    agentPublicUrl: 'ws://127.0.0.1:3001',
    ...overrides,
  })
}

describe('OIDC configuration', () => {
  test('defaults to disabled without requiring credentials', () => {
    const value = config()
    expect(value.oidc).toEqual({
      enabled: false,
      providerId: 'oidc',
      displayName: 'Single sign-on',
      discoveryUrl: undefined,
      clientId: undefined,
      clientSecret: undefined,
      scopes: ['openid', 'profile', 'email'],
      allowSignup: false,
      adminGroups: [],
      groupsClaim: 'groups',
    })
  })

  test('accepts a complete enabled configuration', () => {
    const oidc = baseOidc()
    expect(config({ oidc }).oidc).toEqual(oidc)
  })

  test('validates required fields when enabled', () => {
    expect(() => config({ oidc: baseOidc({ discoveryUrl: undefined }) })).toThrow(ConfigError)
    expect(() => config({ oidc: baseOidc({ clientId: undefined }) })).toThrow(/OIDC_CLIENT_ID/)
    expect(() => config({ oidc: baseOidc({ clientSecret: undefined }) })).toThrow(
      /OIDC_CLIENT_SECRET/,
    )
    expect(() => config({ oidc: baseOidc({ providerId: 'Bad Id' }) })).toThrow(/OIDC_PROVIDER_ID/)
    expect(() => config({ oidc: baseOidc({ scopes: [] }) })).toThrow(/OIDC_SCOPES/)
    expect(() => config({ oidc: baseOidc({ groupsClaim: ' ' }) })).toThrow(/OIDC_GROUPS_CLAIM/)
  })

  test('rejects insecure discovery URLs in production', () => {
    expect(() =>
      config({
        env: 'production',
        isProduction: true,
        appUrl: 'https://monitor.example.test',
        agentPublicUrl: 'wss://agents.example.test',
        oidc: baseOidc({
          discoveryUrl: 'http://authentik.example.test/.well-known/openid-configuration',
        }),
      }),
    ).toThrow(/OIDC_DISCOVERY_URL must use https/)
  })
})

describe('OIDC provider discovery metadata', () => {
  test('returns no providers while disabled', () => {
    expect(getPublicOidcProviders(baseOidc({ enabled: false }))).toEqual([])
  })

  test('exposes only the provider id and name', () => {
    expect(getPublicOidcProviders(baseOidc())).toEqual([{ id: 'authentik', name: 'Authentik' }])
  })
})

describe('OIDC group role mapping', () => {
  test('does not change roles when no admin groups are configured', () => {
    expect(resolveOidcRole({ groups: ['admins'] }, baseOidc({ adminGroups: [] }))).toBeUndefined()
  })

  test('maps matching groups to admin and others to viewer', () => {
    expect(resolveOidcRole({ groups: ['staff', 'Rackonte-Admins'] }, baseOidc())).toBe('admin')
    expect(resolveOidcRole({ groups: ['staff'] }, baseOidc())).toBe('viewer')
    expect(resolveOidcRole({}, baseOidc())).toBe('viewer')
  })

  test('reads string and custom claims', () => {
    expect(
      resolveOidcRole({ roles: 'staff, rackonte-admins' }, baseOidc({ groupsClaim: 'roles' })),
    ).toBe('admin')
    expect(extractOidcGroups({ groups: [' one ', '', 7, 'two'] }, 'groups')).toEqual(['one', 'two'])
    expect(extractOidcGroups({ groups: 'one two,three' }, 'groups')).toEqual([
      'one',
      'two',
      'three',
    ])
    expect(extractOidcGroups({}, 'groups')).toEqual([])
  })
})

describe('pending OIDC role store', () => {
  test('consumes roles once and ignores expired entries', () => {
    const store = createPendingOidcRoleStore(1000)
    store.set('Admin@Example.test', 'admin')
    expect(store.take('admin@example.test')).toBe('admin')
    expect(store.take('admin@example.test')).toBeUndefined()

    const expired = createPendingOidcRoleStore(-1)
    expired.set('viewer@example.test', 'viewer')
    expect(expired.take('viewer@example.test')).toBeUndefined()
  })
})
