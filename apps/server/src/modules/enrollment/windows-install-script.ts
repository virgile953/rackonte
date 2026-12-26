import installerScript from '../../../../../deploy/scripts/install-rackonte.ps1' with {
  type: 'text',
}

/**
 * PowerShell installer served by `GET /install.ps1`.
 *
 * The canonical `deploy/scripts/install-rackonte.ps1` is imported as text so
 * the published script and the repository installer cannot drift, including
 * in bundled Docker/release layouts. It contains the official release public
 * key and performs independent Ed25519 signed-metadata and SHA-256
 * verification.
 */
export interface WindowsInstallScriptOptions {
  /** Deprecated and ignored: the canonical installer embeds its trusted keys. */
  publicKey?: string
}

export function windowsInstallScript(_options: WindowsInstallScriptOptions = {}): string {
  return installerScript
}
