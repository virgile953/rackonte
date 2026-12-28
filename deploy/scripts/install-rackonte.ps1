#Requires -Version 5.1
<#
.SYNOPSIS
Installs the Rackonte Agent on Windows as the native RackonteAgent service.

.DESCRIPTION
Requires an elevated Windows PowerShell 5.1 or PowerShell 7+ session on Windows
amd64 (Windows 10/11 or Windows Server 2016+).

The installer:
  * validates -ServerUrl (and optional -AgentUrl) and TLS using the platform
    trust store (no bypass);
  * downloads the signed release metadata and the Windows agent artifact;
  * verifies the Ed25519 signature against the embedded Rackonte official
    release public key(s) and verifies the SHA-256 checksum and size;
  * installs monitoring-agent.exe under %ProgramFiles%\Rackonte\Agent;
  * creates protected directories under %ProgramData%\Rackonte\Agent;
  * enrolls against -AgentUrl (or -ServerUrl when AgentUrl is omitted) with the
    enrollment token passed over stdin only (secure prompt or
    -EnrollmentTokenFile; tokens are never accepted as arguments or URLs);
  * registers and starts RackonteAgent and RackonteAgentUpdater;
  * verifies connectivity and service state, preserving identity/config on
    re-run/upgrade and rolling back on failure.

Rackonte uses Ed25519 signed release metadata and SHA-256 integrity, not
Microsoft Authenticode, Defender, UAC or execution-policy changes.

.PARAMETER ServerUrl
Required for online installs. HTTPS origin of the Rackonte app/dashboard
listener used for signed release metadata/artifact download and TLS health
validation (http/ws are only accepted for loopback development hosts). Also
used as the agent server URL when -AgentUrl is not supplied.

.PARAMETER AgentUrl
Optional agent ingress origin (https/wss; http/ws accepted only for loopback
development hosts) used for the agent's enrollment --server-url and the
persisted serverUrl on fresh installs. Defaults to -ServerUrl. Use this for
split-listener deployments where the app listener (metadata/download/health)
differs from the agent ingress listener. The enrollment token is only sent to
this origin via the agent's stdin enrollment; existing enrolled configuration
is preserved on re-run and its local serverUrl is never overwritten.

.PARAMETER EnrollmentTokenFile
Optional protected file containing the enrollment token (for unattended use).

.PARAMETER ArtifactPath
Optional offline path to monitoring-agent.exe. Offline mode requires either
-ReleaseMetadataPath (signed metadata verified with the embedded key) or an
explicit -ArtifactSha256 checksum.

.PARAMETER ArtifactSha256
Optional expected SHA-256 of the artifact (must match signed metadata if both
are supplied).

.PARAMETER ReleaseMetadataPath
Optional local signed release metadata (legacy signed manifest or signed
release-catalog envelope).

.PARAMETER ReleaseMetadataUrl
Optional signed release metadata URL. Must use HTTPS (loopback HTTP allowed)
and the same origin as -ServerUrl when supplied; the enrollment token is never
sent cross-origin. Defaults to the server endpoint
/api/v1/agents/release-manifest?platform=windows&arch=amd64.

.PARAMETER ReleasePublicKey
Optional additional trusted Ed25519 public key PEM (inline or file path).

.PARAMETER Version
Optional exact agent version to install. Online download uses the server's
latest Windows release unless the server supports the version query; a
mismatch with signed metadata fails closed.

.PARAMETER ConfigPath
Agent configuration path (default %ProgramData%\Rackonte\Agent\agent.json).

.PARAMETER Uninstall
Uninstall the agent via the installed CLI. Add -Purge to remove config/data.

.PARAMETER Purge
With -Uninstall, remove local configuration and data.

.PARAMETER AllowLocalSystemFallback
Explicitly allow the agent service to fall back to LocalSystem when the
least-privilege virtual service account NT SERVICE\RackonteAgent cannot be
registered on the host. The default is to fail installation with a diagnostic
instead of silently escalating the agent service account.

.PARAMETER RecoverIdentity
Explicit credential recovery for an existing enrolled agent. Requires a fresh
server-issued recovery token bound to the same machine identity; preserves the
existing configuration fields and serverUrl while replacing machineId and
credential.
#>
[CmdletBinding()]
param(
    [string]$ServerUrl = '',
    [string]$AgentUrl = '',
    [string]$EnrollmentTokenFile = '',
    [string]$ArtifactPath = '',
    [string]$ArtifactSha256 = '',
    [string]$ReleaseMetadataPath = '',
    [string]$ReleaseMetadataUrl = '',
    [string]$ReleasePublicKey = '',
    [string]$Version = '',
    [string]$ConfigPath = '',
    [switch]$Uninstall,
    [switch]$Purge,
    [switch]$Force,
    [switch]$AllowLocalSystemFallback,
    [switch]$RecoverIdentity
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    $ConfigPath = Join-Path $env:ProgramData 'Rackonte\Agent\agent.json'
}
$script:InstallDir = Join-Path $env:ProgramFiles 'Rackonte\Agent'
$script:BinaryPath = Join-Path $script:InstallDir 'monitoring-agent.exe'
$script:DataDir = Join-Path $env:ProgramData 'Rackonte\Agent'
$script:LogDir = Join-Path $script:DataDir 'logs'
$script:StateDir = Join-Path $script:DataDir 'state'
$script:UpdateDir = Join-Path $script:DataDir 'updates'
$script:CacheDir = Join-Path $script:DataDir 'cache'
$script:TrustedReleaseKeysPath = Join-Path $script:InstallDir 'trusted-release-keys.pem'
$script:ServiceName = 'RackonteAgent'
$script:HelperServiceName = 'RackonteAgentUpdater'
$script:LogFile = $null
$script:LogWriter = $null
$script:Token = $null

# Embedded official Rackonte release public keys from
# config/official-release-keys.json (public keys only; never private keys).
$script:EmbeddedReleasePublicKeys = @(
@'
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAIDeHcvCXp/7k2Xa26VZUP7jbzCb8+92RtZO8/Iqm/hg=
-----END PUBLIC KEY-----
'@
)

$script:VerifierSource = @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;

public static class RackonteReleaseVerifier
{
    private static readonly BigInteger Q = BigInteger.Pow(2, 255) - 19;
    private static readonly BigInteger L = BigInteger.Pow(2, 252) + BigInteger.Parse("27742317777372353535851937790883648493");
    private static readonly BigInteger D = Mod(BigInteger.Multiply(-121665, Inv(121666)));
    private static readonly BigInteger I = BigInteger.ModPow(2, (Q - 1) / 4, Q);
    private static readonly Point BasePointValue = CreateBasePoint();

    private sealed class Point
    {
        public BigInteger X;
        public BigInteger Y;
        public BigInteger Z;
        public BigInteger T;
    }

    private static BigInteger Mod(BigInteger x)
    {
        x %= Q;
        if (x < 0) x += Q;
        return x;
    }

    private static BigInteger ModL(BigInteger x)
    {
        x %= L;
        if (x < 0) x += L;
        return x;
    }

    private static BigInteger Inv(BigInteger x)
    {
        return BigInteger.ModPow(Mod(x), Q - 2, Q);
    }

    private static Point PointOf(BigInteger x, BigInteger y)
    {
        Point p = new Point();
        p.X = Mod(x);
        p.Y = Mod(y);
        p.Z = BigInteger.One;
        p.T = Mod(p.X * p.Y);
        return p;
    }

    private static Point ZeroPoint()
    {
        return PointOf(BigInteger.Zero, BigInteger.One);
    }

    private static Point Add(Point p, Point q)
    {
        BigInteger a = Mod((p.Y - p.X) * (q.Y - q.X));
        BigInteger b = Mod((p.Y + p.X) * (q.Y + q.X));
        BigInteger c = Mod(p.T * 2 * D * q.T);
        BigInteger d = Mod(p.Z * 2 * q.Z);
        BigInteger e = Mod(b - a);
        BigInteger f = Mod(d - c);
        BigInteger g = Mod(d + c);
        BigInteger h = Mod(b + a);
        Point r = new Point();
        r.X = Mod(e * f);
        r.Y = Mod(g * h);
        r.T = Mod(e * h);
        r.Z = Mod(f * g);
        return r;
    }

    private static Point Mul(Point p, BigInteger e)
    {
        Point result = ZeroPoint();
        Point addend = p;
        while (e > 0)
        {
            if ((e & BigInteger.One) == BigInteger.One)
            {
                result = Add(result, addend);
            }
            addend = Add(addend, addend);
            e >>= 1;
        }
        return result;
    }

    private static bool Equal(Point p, Point q)
    {
        if (Mod(p.X * q.Z - q.X * p.Z) != 0) return false;
        if (Mod(p.Y * q.Z - q.Y * p.Z) != 0) return false;
        return true;
    }

    private static bool XRecover(BigInteger y, out BigInteger x)
    {
        x = BigInteger.Zero;
        BigInteger y2 = Mod(y * y);
        BigInteger u = Mod(y2 - 1);
        BigInteger v = Mod(D * y2 + 1);
        BigInteger x2 = Mod(u * Inv(v));
        BigInteger xp = BigInteger.ModPow(x2, (Q + 3) / 8, Q);
        if (Mod(xp * xp - x2) != 0)
        {
            xp = Mod(xp * I);
        }
        if (Mod(xp * xp - x2) != 0) return false;
        if ((xp & BigInteger.One) != 0)
        {
            xp = Q - xp;
        }
        x = xp;
        return true;
    }

    private static Point CreateBasePoint()
    {
        BigInteger y = Mod(BigInteger.Multiply(4, Inv(5)));
        BigInteger x;
        if (!XRecover(y, out x))
        {
            throw new InvalidOperationException("unable to derive Ed25519 base point");
        }
        return PointOf(x, y);
    }

    private static BigInteger FromLittleEndian(byte[] bytes)
    {
        BigInteger result = BigInteger.Zero;
        for (int i = bytes.Length - 1; i >= 0; i--)
        {
            result = (result << 8) + bytes[i];
        }
        return result;
    }

    private static bool DecodePoint(byte[] bytes, out Point point)
    {
        point = null;
        if (bytes == null || bytes.Length != 32) return false;
        byte[] yBytes = new byte[32];
        Array.Copy(bytes, yBytes, 32);
        int sign = (yBytes[31] >> 7) & 1;
        yBytes[31] = (byte)(yBytes[31] & 0x7f);
        BigInteger y = FromLittleEndian(yBytes);
        if (y >= Q) return false;
        BigInteger x;
        if (!XRecover(y, out x)) return false;
        if (x == BigInteger.Zero && sign == 1) return false;
        bool odd = (x & BigInteger.One) == BigInteger.One;
        if ((odd ? 1 : 0) != sign)
        {
            x = Q - x;
        }
        point = PointOf(x, y);
        return true;
    }

    public static byte[] PublicKeyFromPem(string pem)
    {
        if (pem == null) throw new ArgumentException("public key is empty");
        string normalized = pem.Replace("\\n", "\n").Trim();
        string[] lines = normalized.Split(new char[] { '\r', '\n' });
        StringBuilder b64 = new StringBuilder();
        bool inside = false;
        bool sawEnd = false;
        for (int i = 0; i < lines.Length; i++)
        {
            string line = lines[i].Trim();
            if (line.StartsWith("-----BEGIN ") && line.IndexOf("PUBLIC KEY-----") >= 0)
            {
                inside = true;
                continue;
            }
            if (line.StartsWith("-----END "))
            {
                if (inside)
                {
                    inside = false;
                    sawEnd = true;
                    break;
                }
                continue;
            }
            if (inside && line.Length > 0)
            {
                b64.Append(line);
            }
        }
        if (b64.Length == 0 || !sawEnd)
        {
            throw new ArgumentException("invalid public key PEM");
        }
        byte[] der = Convert.FromBase64String(b64.ToString());
        byte[] prefix = new byte[] { 0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00 };
        if (der.Length != prefix.Length + 32)
        {
            throw new ArgumentException("unexpected Ed25519 public key length");
        }
        for (int i = 0; i < prefix.Length; i++)
        {
            if (der[i] != prefix[i])
            {
                throw new ArgumentException("public key is not an Ed25519 SPKI key");
            }
        }
        byte[] raw = new byte[32];
        Array.Copy(der, prefix.Length, raw, 0, 32);
        return raw;
    }

    public static bool VerifyRaw(byte[] publicKey, byte[] message, byte[] signature)
    {
        if (publicKey == null || publicKey.Length != 32) return false;
        if (message == null) return false;
        if (signature == null || signature.Length != 64) return false;
        Point a;
        if (!DecodePoint(publicKey, out a)) return false;
        byte[] rBytes = new byte[32];
        Array.Copy(signature, 0, rBytes, 0, 32);
        Point r;
        if (!DecodePoint(rBytes, out r)) return false;
        byte[] sBytes = new byte[32];
        Array.Copy(signature, 32, sBytes, 0, 32);
        BigInteger s = FromLittleEndian(sBytes);
        if (s >= L) return false;
        byte[] hInput = new byte[64 + message.Length];
        Array.Copy(rBytes, 0, hInput, 0, 32);
        Array.Copy(publicKey, 0, hInput, 32, 32);
        Array.Copy(message, 0, hInput, 64, message.Length);
        byte[] hash;
        using (SHA512 sha = SHA512.Create())
        {
            hash = sha.ComputeHash(hInput);
        }
        BigInteger h = ModL(FromLittleEndian(hash));
        Point left = Mul(BasePointValue, s);
        Point right = Add(r, Mul(a, h));
        return Equal(left, right);
    }

    public static bool Verify(string pem, byte[] message, byte[] signature)
    {
        try
        {
            byte[] raw = PublicKeyFromPem(pem);
            return VerifyRaw(raw, message, signature);
        }
        catch (Exception)
        {
            return false;
        }
    }

    public static string CompactJsonProperty(string json, string propertyName)
    {
        if (json == null) throw new FormatException("JSON input is empty");
        Parser parser = new Parser(json);
        JsonValue root = parser.ParseDocument();
        if (root.Kind != 0) throw new FormatException("JSON metadata must be an object");
        JsonValue found = null;
        for (int i = 0; i < root.Properties.Count; i++)
        {
            if (root.Properties[i].Key == propertyName)
            {
                if (found != null) throw new FormatException("duplicate JSON property " + propertyName);
                found = root.Properties[i].Value;
            }
        }
        if (found == null) throw new FormatException("missing JSON property " + propertyName);
        StringBuilder builder = new StringBuilder();
        WriteCompact(found, builder);
        return builder.ToString();
    }

    private sealed class JsonValue
    {
        public int Kind;
        public string Text;
        public List<KeyValuePair<string, JsonValue>> Properties;
        public List<JsonValue> Items;
    }

    private sealed class Parser
    {
        private readonly string input;
        private int position;

        public Parser(string text)
        {
            input = text;
            position = 0;
        }

        public JsonValue ParseDocument()
        {
            SkipWhitespace();
            JsonValue value = ParseValue();
            SkipWhitespace();
            if (position != input.Length) throw new FormatException("trailing data after JSON value");
            return value;
        }

        private void SkipWhitespace()
        {
            while (position < input.Length)
            {
                char c = input[position];
                if (c == ' ' || c == '\t' || c == '\n' || c == '\r') position++;
                else break;
            }
        }

        private JsonValue ParseValue()
        {
            if (position >= input.Length) throw new FormatException("unexpected end of JSON");
            char c = input[position];
            if (c == '{') return ParseObject();
            if (c == '[') return ParseArray();
            if (c == '"')
            {
                JsonValue v = new JsonValue();
                v.Kind = 2;
                v.Text = ParseString();
                return v;
            }
            if (c == 't' && Match("true"))
            {
                JsonValue v = new JsonValue();
                v.Kind = 4;
                v.Text = "true";
                return v;
            }
            if (c == 'f' && Match("false"))
            {
                JsonValue v = new JsonValue();
                v.Kind = 5;
                v.Text = "false";
                return v;
            }
            if (c == 'n' && Match("null"))
            {
                JsonValue v = new JsonValue();
                v.Kind = 6;
                v.Text = "null";
                return v;
            }
            if (c == '-' || (c >= '0' && c <= '9'))
            {
                JsonValue v = new JsonValue();
                v.Kind = 3;
                v.Text = ParseNumber();
                return v;
            }
            throw new FormatException("unexpected character in JSON");
        }

        private bool Match(string literal)
        {
            if (position + literal.Length > input.Length) return false;
            if (string.CompareOrdinal(input, position, literal, 0, literal.Length) != 0) return false;
            position += literal.Length;
            return true;
        }

        private JsonValue ParseObject()
        {
            JsonValue value = new JsonValue();
            value.Kind = 0;
            value.Properties = new List<KeyValuePair<string, JsonValue>>();
            position++;
            SkipWhitespace();
            if (position < input.Length && input[position] == '}')
            {
                position++;
                return value;
            }
            while (true)
            {
                SkipWhitespace();
                if (position >= input.Length || input[position] != '"')
                {
                    throw new FormatException("expected object property name");
                }
                string key = ParseString();
                for (int i = 0; i < value.Properties.Count; i++)
                {
                    if (value.Properties[i].Key == key) throw new FormatException("duplicate JSON property " + key);
                }
                SkipWhitespace();
                if (position >= input.Length || input[position] != ':') throw new FormatException("expected ':'");
                position++;
                SkipWhitespace();
                JsonValue nested = ParseValue();
                value.Properties.Add(new KeyValuePair<string, JsonValue>(key, nested));
                SkipWhitespace();
                if (position >= input.Length) throw new FormatException("unterminated JSON object");
                char c = input[position++];
                if (c == '}') break;
                if (c != ',') throw new FormatException("expected ',' or '}'");
            }
            return value;
        }

        private JsonValue ParseArray()
        {
            JsonValue value = new JsonValue();
            value.Kind = 1;
            value.Items = new List<JsonValue>();
            position++;
            SkipWhitespace();
            if (position < input.Length && input[position] == ']')
            {
                position++;
                return value;
            }
            while (true)
            {
                SkipWhitespace();
                value.Items.Add(ParseValue());
                SkipWhitespace();
                if (position >= input.Length) throw new FormatException("unterminated JSON array");
                char c = input[position++];
                if (c == ']') break;
                if (c != ',') throw new FormatException("expected ',' or ']'");
            }
            return value;
        }

        private string ParseString()
        {
            if (position >= input.Length || input[position] != '"') throw new FormatException("expected string");
            position++;
            StringBuilder builder = new StringBuilder();
            while (position < input.Length)
            {
                char c = input[position++];
                if (c == '"') return builder.ToString();
                if (c == '\\')
                {
                    if (position >= input.Length) throw new FormatException("unterminated escape");
                    char esc = input[position++];
                    if (esc == '"') builder.Append('"');
                    else if (esc == '\\') builder.Append('\\');
                    else if (esc == '/') builder.Append('/');
                    else if (esc == 'b') builder.Append('\b');
                    else if (esc == 'f') builder.Append('\f');
                    else if (esc == 'n') builder.Append('\n');
                    else if (esc == 'r') builder.Append('\r');
                    else if (esc == 't') builder.Append('\t');
                    else if (esc == 'u')
                    {
                        if (position + 4 > input.Length) throw new FormatException("invalid unicode escape");
                        string hex = input.Substring(position, 4);
                        int code;
                        if (!int.TryParse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                        {
                            throw new FormatException("invalid unicode escape");
                        }
                        position += 4;
                        builder.Append((char)code);
                    }
                    else throw new FormatException("invalid string escape");
                }
                else
                {
                    if (c < 0x20) throw new FormatException("control character in JSON string");
                    builder.Append(c);
                }
            }
            throw new FormatException("unterminated JSON string");
        }

        private string ParseNumber()
        {
            int start = position;
            if (input[position] == '-') position++;
            if (position >= input.Length) throw new FormatException("invalid JSON number");
            if (input[position] == '0')
            {
                position++;
            }
            else if (input[position] >= '1' && input[position] <= '9')
            {
                while (position < input.Length && input[position] >= '0' && input[position] <= '9') position++;
            }
            else
            {
                throw new FormatException("invalid JSON number");
            }
            if (position < input.Length && input[position] == '.')
            {
                position++;
                if (position >= input.Length || input[position] < '0' || input[position] > '9')
                {
                    throw new FormatException("invalid JSON number fraction");
                }
                while (position < input.Length && input[position] >= '0' && input[position] <= '9') position++;
            }
            if (position < input.Length && (input[position] == 'e' || input[position] == 'E'))
            {
                position++;
                if (position < input.Length && (input[position] == '+' || input[position] == '-')) position++;
                if (position >= input.Length || input[position] < '0' || input[position] > '9')
                {
                    throw new FormatException("invalid JSON exponent");
                }
                while (position < input.Length && input[position] >= '0' && input[position] <= '9') position++;
            }
            return input.Substring(start, position - start);
        }
    }

    private static void WriteJsonString(string value, StringBuilder builder)
    {
        builder.Append('"');
        for (int i = 0; i < value.Length; i++)
        {
            char c = value[i];
            if (c == '"') builder.Append("\\\"");
            else if (c == '\\') builder.Append("\\\\");
            else if (c == '\b') builder.Append("\\b");
            else if (c == '\f') builder.Append("\\f");
            else if (c == '\n') builder.Append("\\n");
            else if (c == '\r') builder.Append("\\r");
            else if (c == '\t') builder.Append("\\t");
            else if (c < 0x20)
            {
                builder.Append("\\u");
                builder.Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
            }
            else
            {
                builder.Append(c);
            }
        }
        builder.Append('"');
    }

    private static void WriteCompact(JsonValue value, StringBuilder builder)
    {
        if (value.Kind == 0)
        {
            builder.Append('{');
            for (int i = 0; i < value.Properties.Count; i++)
            {
                if (i > 0) builder.Append(',');
                WriteJsonString(value.Properties[i].Key, builder);
                builder.Append(':');
                WriteCompact(value.Properties[i].Value, builder);
            }
            builder.Append('}');
        }
        else if (value.Kind == 1)
        {
            builder.Append('[');
            for (int i = 0; i < value.Items.Count; i++)
            {
                if (i > 0) builder.Append(',');
                WriteCompact(value.Items[i], builder);
            }
            builder.Append(']');
        }
        else if (value.Kind == 2)
        {
            WriteJsonString(value.Text, builder);
        }
        else
        {
            builder.Append(value.Text);
        }
    }
}
'@

function Write-InstallerLog {
    param([string]$Message, [string]$Level = 'INFO')
    $line = '{0} [{1}] {2}' -f ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')), $Level, $Message
    Write-Host $line
    if ($null -ne $script:LogWriter) {
        try {
            $script:LogWriter.WriteLine($line)
        } catch {
            # Logging must never include secrets and must not fail installation.
        }
    }
}

function Initialize-InstallerLog {
    $logDirectory = $script:LogDir
    if (-not (Test-Path -LiteralPath $logDirectory -PathType Container)) { return }
    Set-ProtectedDirectoryAcl $logDirectory 'Modify'
    $logPath = Join-Path $logDirectory 'install.log'
    Assert-NoReparsePoint -Path $logPath -Label 'installer log'
    if (Test-Path -LiteralPath $logPath) {
        $item = Get-Item -LiteralPath $logPath -Force -ErrorAction Stop
        if ($item.PSIsContainer) { throw "Installer log path is a directory: $logPath" }
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Installer log path is a reparse point: $logPath"
        }
        # Recreate a fresh file instead of following a pre-created hard link or
        # reparse point planted by a lower-privileged process in the log dir.
        Remove-Item -LiteralPath $logPath -Force
    }
    $stream = [System.IO.File]::Open($logPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
    $writer = New-Object System.IO.StreamWriter($stream, (New-Object System.Text.UTF8Encoding($false)))
    $writer.AutoFlush = $true
    try { Set-ProtectedBinaryAcl -Path $logPath } catch { }
    $script:LogFile = $logPath
    $script:LogWriter = $writer
}

function Get-OptionalProperty {
    param($Object, [string]$Name, $Default = $null)
    if ($null -eq $Object) { return $Default }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $Default }
    return $property.Value
}

function Assert-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'This installer must run from an elevated PowerShell session (Run as Administrator).'
    }
}

function Assert-ServerUrl {
    param([string]$Candidate)
    if ([string]::IsNullOrWhiteSpace($Candidate)) {
        throw 'The -ServerUrl parameter is required for online installation.'
    }
    $uri = $null
    if (-not [System.Uri]::TryCreate($Candidate.Trim(), [System.UriKind]::Absolute, [ref]$uri)) {
        throw 'The -ServerUrl value is not a valid absolute URL.'
    }
    $scheme = $uri.Scheme.ToLowerInvariant()
    if ($scheme -notin @('https', 'http', 'wss', 'ws')) {
        throw 'The -ServerUrl value must use https or wss (http/ws are permitted only for loopback development hosts).'
    }
    if (-not [string]::IsNullOrEmpty($uri.UserInfo)) {
        throw 'The -ServerUrl value must not embed credentials.'
    }
    $isLoopback = $uri.IsLoopback -or ($uri.Host -ieq 'localhost')
    $secure = ($scheme -eq 'https' -or $scheme -eq 'wss')
    if (-not $secure -and -not $isLoopback) {
        throw 'The -ServerUrl value must use https or wss for non-loopback hosts. TLS validation is never disabled.'
    }
    $builder = New-Object System.UriBuilder($uri)
    if ($scheme -eq 'ws') { $builder.Scheme = 'http' }
    elseif ($scheme -eq 'wss') { $builder.Scheme = 'https' }
    $builder.Path = $uri.AbsolutePath.TrimEnd('/')
    $builder.Query = ''
    $builder.Fragment = ''
    return $builder.Uri.AbsoluteUri.TrimEnd('/')
}

function Assert-AgentUrl {
    param([string]$Candidate)
    if ([string]::IsNullOrWhiteSpace($Candidate)) {
        throw 'The -AgentUrl value is empty.'
    }
    $uri = $null
    if (-not [System.Uri]::TryCreate($Candidate.Trim(), [System.UriKind]::Absolute, [ref]$uri)) {
        throw 'The -AgentUrl value is not a valid absolute URL.'
    }
    $scheme = $uri.Scheme.ToLowerInvariant()
    if ($scheme -notin @('https', 'wss', 'http', 'ws')) {
        throw 'The -AgentUrl value must use https or wss (http/ws are permitted only for loopback development hosts).'
    }
    if (-not [string]::IsNullOrEmpty($uri.UserInfo)) {
        throw 'The -AgentUrl value must not embed credentials.'
    }
    $isLoopback = $uri.IsLoopback -or ($uri.Host -ieq 'localhost')
    $secure = ($scheme -eq 'https' -or $scheme -eq 'wss')
    if (-not $secure -and -not $isLoopback) {
        throw 'The -AgentUrl value must use https or wss for non-loopback hosts. TLS validation is never disabled.'
    }
    $builder = New-Object System.UriBuilder($uri)
    $builder.Path = $uri.AbsolutePath.TrimEnd('/')
    $builder.Query = ''
    $builder.Fragment = ''
    return $builder.Uri.AbsoluteUri.TrimEnd('/')
}

function Get-PlatformArchitecture {
    $architecture = ''
    try {
        $architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
    } catch {
        $architecture = [string]$env:PROCESSOR_ARCHITECTURE
    }
    switch -Regex ($architecture) {
        '^(AMD64|X64|x64|x86_64)$' { return 'amd64' }
        default { throw "Unsupported architecture: $architecture (Windows amd64 is required)." }
    }
}

function Assert-WindowsVersion {
    $version = [Environment]::OSVersion.Version
    if ($version.Major -lt 10) {
        throw "Unsupported Windows version $version (Windows 10/11 or Windows Server 2016+ is required)."
    }
}

function Assert-NoReparsePoint {
    param([string]$Path, [string]$Label = 'path')
    if ([string]::IsNullOrWhiteSpace($Path)) { return }
    $full = [System.IO.Path]::GetFullPath($Path)
    $root = [System.IO.Path]::GetPathRoot($full)
    if ([string]::IsNullOrEmpty($root)) { return }
    $relative = $full.Substring($root.Length)
    $current = $root.TrimEnd('\')
    if ([string]::IsNullOrEmpty($current)) { $current = $root }
    foreach ($part in ($relative -split '[\\/]+')) {
        if ([string]::IsNullOrWhiteSpace($part)) { continue }
        if ($current.EndsWith('\')) { $current = $current + $part } else { $current = $current + '\' + $part }
        if (-not (Test-Path -LiteralPath $current)) { continue }
        $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw ("The {0} path component {1} is a reparse point and cannot be used." -f $Label, $current)
        }
    }
}

function Get-TrustedOwnerSidList {
    return @(
        'S-1-5-18',
        'S-1-5-32-544',
        'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
    )
}

function Get-AgentServiceVirtualSidString {
    $sha1 = [System.Security.Cryptography.SHA1]::Create()
    try {
        $bytes = [System.Text.Encoding]::Unicode.GetBytes('RACKONTEAGENT')
        $hash = $sha1.ComputeHash($bytes)
    } finally {
        $sha1.Dispose()
    }
    $parts = New-Object System.Collections.Generic.List[string]
    for ($index = 0; $index -lt 5; $index++) {
        $parts.Add([string][BitConverter]::ToUInt32($hash, $index * 4))
    }
    return 'S-1-5-80-' + ($parts -join '-')
}

function Resolve-AclOwnerSid {
    param($Acl, [string]$Path)
    $owner = $Acl.Owner
    if ($null -eq $owner) { throw "Unable to resolve the owner of $Path." }
    # Ask the ACL object for its owner directly as a SID so no localized
    # account-name lookup is required (PowerShell exposes Owner as a string).
    try {
        $sidOwner = $Acl.GetOwner([System.Security.Principal.SecurityIdentifier])
        if ($sidOwner -is [System.Security.Principal.SecurityIdentifier] -and -not [string]::IsNullOrWhiteSpace($sidOwner.Value)) {
            return $sidOwner.Value
        }
    } catch { }
    if ($owner -is [System.Security.Principal.SecurityIdentifier]) { return $owner.Value }
    if ($owner -is [System.Security.Principal.IdentityReference]) {
        return $owner.Translate([System.Security.Principal.SecurityIdentifier]).Value
    }
    try {
        return ([System.Security.Principal.SecurityIdentifier]([string]$owner)).Value
    } catch { }
    # Last-resort fallback translates only the actual owner name read from the
    # ACL (never a hardcoded English account name) to its SID.
    try {
        return (New-Object System.Security.Principal.NTAccount([string]$owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value
    } catch {
        throw "Unable to resolve the owner SID of $Path ($owner): $($_.Exception.Message). Run elevated and repair ownership to SYSTEM/Administrators or Administrateurs."
    }
}

function Assert-TrustedOwner {
    param([string]$Path, [string]$Label = 'path')
    $acl = Get-Acl -LiteralPath $Path
    $ownerSid = Resolve-AclOwnerSid -Acl $acl -Path $Path
    if ((Get-TrustedOwnerSidList) -notcontains $ownerSid) {
        throw "The $Label ($Path) is owned by an untrusted principal ($($acl.Owner) / $ownerSid). Run the elevated installer as SYSTEM/Administrator, or remove/recreate the path so the installer can set a trusted owner."
    }
}

function Test-PathWithinDirectory {
    param([string]$Base, [string]$Path)
    if ([string]::IsNullOrWhiteSpace($Base) -or [string]::IsNullOrWhiteSpace($Path)) { return $false }
    $baseClean = [System.IO.Path]::GetFullPath($Base).TrimEnd('\')
    $pathClean = [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
    if ($pathClean -ieq $baseClean) { return $true }
    return $pathClean.StartsWith($baseClean + '\', [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-DedicatedRackontePath {
    param([string]$Path)
    $roots = New-Object System.Collections.Generic.List[string]
    foreach ($name in @('ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'ALLUSERSPROFILE')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if (-not [string]::IsNullOrWhiteSpace($value)) { $roots.Add($value) }
    }
    $roots.Add((Join-Path $env:SystemDrive 'Program Files'))
    $roots.Add((Join-Path $env:SystemDrive 'ProgramData'))
    foreach ($root in $roots) {
        $dedicated = Join-Path $root 'Rackonte'
        if (Test-PathWithinDirectory -Base $dedicated -Path $Path) { return $true }
    }
    return $false
}

function Test-SharedSystemDirectory {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    $clean = [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
    $root = [System.IO.Path]::GetPathRoot($clean)
    if (-not [string]::IsNullOrEmpty($root) -and $clean -ieq $root.TrimEnd('\')) { return $true }
    $systemRoot = [Environment]::GetEnvironmentVariable('SystemRoot')
    if ([string]::IsNullOrWhiteSpace($systemRoot)) { $systemRoot = [Environment]::GetEnvironmentVariable('windir') }
    if ([string]::IsNullOrWhiteSpace($systemRoot)) { $systemRoot = 'C:\Windows' }
    if (Test-PathWithinDirectory -Base $systemRoot -Path $clean) { return $true }
    $programRoots = New-Object System.Collections.Generic.List[string]
    foreach ($name in @('ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'ALLUSERSPROFILE')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if (-not [string]::IsNullOrWhiteSpace($value)) { $programRoots.Add($value) }
    }
    $programRoots.Add((Join-Path $env:SystemDrive 'Program Files'))
    $programRoots.Add((Join-Path $env:SystemDrive 'ProgramData'))
    if (Test-DedicatedRackontePath -Path $clean) { return $false }
    foreach ($sharedRoot in $programRoots) {
        if (-not (Test-PathWithinDirectory -Base $sharedRoot -Path $clean)) { continue }
        if ($clean -ieq $sharedRoot.TrimEnd('\')) { return $true }
        # Existing descendants of Program Files/ProgramData outside a dedicated
        # Rackonte path must not be rewritten; new dedicated directories are
        # allowed when they do not exist yet.
        if (Test-Path -LiteralPath $clean) { return $true }
        return $false
    }
    foreach ($name in @('USERPROFILE', 'TEMP', 'TMP')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ([string]::IsNullOrWhiteSpace($value)) { continue }
        if ($clean -ieq $value.TrimEnd('\')) { return $true }
    }
    return $false
}

function Assert-ExistingProtectedDirectoryAclAndOwner {
    param([string]$Path, [string]$Label = 'protected directory')
    Assert-NoReparsePoint -Path $Path -Label $Label
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (-not $item.PSIsContainer) { throw "The $Label ($Path) is not a directory." }
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "The $Label ($Path) is a reparse point."
    }
    Assert-TrustedOwner -Path $Path -Label $Label
    $acl = Get-Acl -LiteralPath $Path
    if (-not $acl.AreAccessRulesProtected) {
        throw "The $Label ($Path) DACL does not disable inheritance; create a new dedicated directory or restrict it to SYSTEM/Administrators/agent read-only with a trusted owner."
    }
    $agentSid = Get-AgentServiceVirtualSidString
    $allowedSids = @('S-1-5-18', 'S-1-5-32-544', $agentSid)
    $forbiddenAgentMask = 2 -bor 4 -bor 16 -bor 64 -bor 256 -bor 65536 -bor 262144 -bor 524288 -bor 1073741824 -bor 268435456
    foreach ($rule in $acl.Access) {
        if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
        $sid = ''
        try {
            $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
        } catch {
            throw "The $Label ($Path) grants access to an unresolvable principal ($($rule.IdentityReference.Value))."
        }
        if ($allowedSids -notcontains $sid) {
            throw "The $Label ($Path) grants access to an unexpected principal ($($rule.IdentityReference.Value) / $sid); restrict it to SYSTEM/Administrators and the RackonteAgent service SID."
        }
        if ($sid -eq $agentSid -and (([int]$rule.FileSystemRights -band $forbiddenAgentMask) -ne 0)) {
            throw "The $Label ($Path) grants write/delete/WRITE_DAC/WRITE_OWNER to the RackonteAgent service account; agent access must be read-only."
        }
    }
}

function Assert-ProtectedFileAclAndOwner {
    param([string]$Path, [string]$Label = 'protected file')
    Assert-NoReparsePoint -Path $Path -Label $Label
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.PSIsContainer) { throw "The $Label ($Path) is a directory, not a regular file." }
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "The $Label ($Path) is a reparse point."
    }
    Assert-TrustedOwner -Path $Path -Label $Label
    $acl = Get-Acl -LiteralPath $Path
    if (-not $acl.AreAccessRulesProtected) {
        throw "The $Label ($Path) DACL does not disable inheritance; restrict it to SYSTEM/Administrators/agent read-only and a trusted owner."
    }
    $agentSid = Get-AgentServiceVirtualSidString
    $allowedSids = @('S-1-5-18', 'S-1-5-32-544', $agentSid)
    # WriteData/CreateFiles(2) | AppendData/CreateDirectories(4) | WriteEA(16) |
    # DeleteChild(64) | WriteAttributes(256) | Delete(65536) |
    # ChangePermissions/WRITE_DAC(262144) | TakeOwnership/WRITE_OWNER(524288) |
    # GenericWrite(0x40000000) | GenericAll(0x10000000)
    $forbiddenAgentMask = 2 -bor 4 -bor 16 -bor 64 -bor 256 -bor 65536 -bor 262144 -bor 524288 -bor 1073741824 -bor 268435456
    foreach ($rule in $acl.Access) {
        if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
        $sid = ''
        try {
            $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
        } catch {
            throw "The $Label ($Path) grants access to an unresolvable principal ($($rule.IdentityReference.Value))."
        }
        if ($allowedSids -notcontains $sid) {
            throw "The $Label ($Path) grants access to an unexpected principal ($($rule.IdentityReference.Value) / $sid); restrict it to SYSTEM/Administrators and the RackonteAgent service SID."
        }
        if ($sid -eq $agentSid) {
            $rights = [int]$rule.FileSystemRights
            if (($rights -band $forbiddenAgentMask) -ne 0) {
                throw "The $Label ($Path) grants write/delete/WRITE_DAC/WRITE_OWNER permissions ($($rule.FileSystemRights)) to the RackonteAgent service account; protected config/custom release key files must be read-only for the agent. Recreate the file or restrict the agent ACE to Read."
            }
        }
    }
}

function Test-ProtectedTokenFileAcl {
    param([string]$Path)
    Assert-NoReparsePoint -Path $Path -Label 'enrollment token file'
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'The enrollment token file is a reparse point and cannot be used.'
    }
    $acl = Get-Acl -LiteralPath $Path
    if (-not $acl.AreAccessRulesProtected) {
        throw 'The enrollment token file must disable ACL inheritance and grant only SYSTEM, Administrators or the current user.'
    }
    $allowedSids = @('S-1-5-18', 'S-1-5-32-544')
    try {
        $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        if (-not [string]::IsNullOrWhiteSpace($currentSid)) { $allowedSids += $currentSid }
    } catch {
        $currentSid = ''
    }
    foreach ($rule in $acl.Access) {
        if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
        $sid = ''
        try {
            $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
        } catch {
            throw "The enrollment token file grants access to an unresolvable principal ($($rule.IdentityReference.Value)); restrict it to SYSTEM/Administrators/current user."
        }
        if ($allowedSids -notcontains $sid) {
            throw "The enrollment token file permissions are too broad (granted to $($rule.IdentityReference.Value)); restrict it to SYSTEM/Administrators/current user with inheritance disabled."
        }
    }
}

function Read-EnrollmentToken {
    if (-not [string]::IsNullOrWhiteSpace($EnrollmentTokenFile)) {
        if (-not (Test-Path -LiteralPath $EnrollmentTokenFile -PathType Leaf)) {
            throw 'The -EnrollmentTokenFile path does not exist.'
        }
        Test-ProtectedTokenFileAcl $EnrollmentTokenFile
        $value = ([System.IO.File]::ReadAllText($EnrollmentTokenFile)).Trim()
        if ($value.Length -lt 8 -or $value.Length -gt 200 -or $value -match '\s') {
            throw 'The enrollment token file does not contain a valid token.'
        }
        return $value
    }
    Write-InstallerLog 'Enter the enrollment token at the secure prompt (input is hidden).'
    $secure = Read-Host -AsSecureString 'Enter the Rackonte enrollment token'
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim()
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        $secure.Dispose()
    }
    if ($value.Length -lt 8 -or $value.Length -gt 200 -or $value -match '\s') {
        throw 'A valid enrollment token is required.'
    }
    return $value
}

function Get-Sha256Hex {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Compare-SemVer {
    param([string]$Left, [string]$Right)
    $leftParts = $Left -split '-', 2
    $rightParts = $Right -split '-', 2
    $leftCore = $leftParts[0] -split '\.'
    $rightCore = $rightParts[0] -split '\.'
    for ($index = 0; $index -lt 3; $index++) {
        $leftNumber = 0
        $rightNumber = 0
        if ($index -lt $leftCore.Length) { [void][int]::TryParse($leftCore[$index], [ref]$leftNumber) }
        if ($index -lt $rightCore.Length) { [void][int]::TryParse($rightCore[$index], [ref]$rightNumber) }
        if ($leftNumber -lt $rightNumber) { return -1 }
        if ($leftNumber -gt $rightNumber) { return 1 }
    }
    $leftPre = $leftParts.Length -gt 1
    $rightPre = $rightParts.Length -gt 1
    if ($leftPre -and -not $rightPre) { return -1 }
    if (-not $leftPre -and $rightPre) { return 1 }
    if ($leftPre -and $rightPre) {
        return [string]::CompareOrdinal($leftParts[1], $rightParts[1])
    }
    return 0
}

function Invoke-RackonteHttpGet {
    param(
        [string]$Uri,
        [hashtable]$Headers = @{},
        [string]$OutFile = '',
        [int]$TimeoutMs = 30000,
        [int64]$MaxBytes = 536870912
    )
    $request = [System.Net.HttpWebRequest]::Create($Uri)
    $request.Method = 'GET'
    $request.Timeout = $TimeoutMs
    $request.ReadWriteTimeout = $TimeoutMs
    $request.UserAgent = 'Rackonte-Installer/1.0'
    $request.AllowAutoRedirect = $false
    foreach ($key in $Headers.Keys) {
        $request.Headers[$key] = [string]$Headers[$key]
    }
    try {
        $response = [System.Net.HttpWebResponse]$request.GetResponse()
    } catch [System.Net.WebException] {
        $exception = $_.Exception
        if ($null -ne $exception.Response) {
            $statusCode = [int]$exception.Response.StatusCode
            $body = ''
            try {
                $stream = $exception.Response.GetResponseStream()
                $reader = New-Object System.IO.StreamReader($stream)
                $body = $reader.ReadToEnd()
                $reader.Dispose()
                $stream.Dispose()
            } catch {
                $body = ''
            }
            if ($body.Length -gt 400) { $body = $body.Substring(0, 400) }
            throw "Request failed with HTTP $statusCode ($Uri): $body"
        }
        throw "Request failed ($Uri): $($exception.Message)"
    }
    try {
        $headersOut = @{}
        foreach ($key in $response.Headers.AllKeys) {
            $headersOut[$key.ToLowerInvariant()] = [string]$response.Headers[$key]
        }
        $responseStream = $response.GetResponseStream()
        if (-not [string]::IsNullOrWhiteSpace($OutFile)) {
            $fileStream = [System.IO.File]::Open($OutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
            try {
                $buffer = New-Object byte[] 81920
                [int64]$total = 0
                while (($read = $responseStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                    $total += $read
                    if ($total -gt $MaxBytes) { throw 'Server response exceeds maximum allowed size.' }
                    $fileStream.Write($buffer, 0, $read)
                }
            } finally {
                $fileStream.Dispose()
                $responseStream.Dispose()
            }
            return $headersOut
        }
        $reader = New-Object System.IO.StreamReader($responseStream, [System.Text.Encoding]::UTF8)
        try {
            $body = $reader.ReadToEnd()
        } finally {
            $reader.Dispose()
            $responseStream.Dispose()
        }
        if ([System.Text.Encoding]::UTF8.GetByteCount($body) -gt $MaxBytes) {
            throw 'Server response exceeds maximum allowed size.'
        }
        return @{ Headers = $headersOut; Body = $body }
    } finally {
        $response.Dispose()
    }
}

function Get-CustomReleasePublicKeyBlocks {
    param([string]$Value, [string]$Label = 'custom release public key')
    if ([string]::IsNullOrWhiteSpace($Value)) { return @() }
    $candidate = $Value.Trim()
    if ($candidate.IndexOf('-----BEGIN PUBLIC KEY-----') -lt 0) {
        if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            throw "The $Label value is neither a PEM public key nor an existing file."
        }
        Assert-NoReparsePoint -Path $candidate -Label $Label
        $item = Get-Item -LiteralPath $candidate -Force -ErrorAction Stop
        if ($item.PSIsContainer) { throw "The $Label file is a directory." }
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "The $Label file is a reparse point."
        }
        if ([int64]$item.Length -le 0 -or [int64]$item.Length -gt 65536) {
            throw "The $Label file size is invalid (maximum 64 KiB)."
        }
        $candidate = [System.IO.File]::ReadAllText($candidate)
    } else {
        $candidate = $candidate.Replace('\n', "`n").Replace("`r`n", "`n").Replace("`r", "`n")
    }
    $lines = $candidate.Replace("`r`n", "`n").Replace("`r", "`n") -split "`n"
    $blocks = New-Object System.Collections.Generic.List[string]
    $current = New-Object System.Collections.Generic.List[string]
    $inside = $false
    foreach ($line in $lines) {
        if (-not $inside) {
            if ([string]::IsNullOrWhiteSpace($line)) { continue }
            if ($line.Trim() -ne '-----BEGIN PUBLIC KEY-----') {
                throw "The $Label data contains unsupported content; only Ed25519 PUBLIC KEY PEM blocks are allowed."
            }
            $inside = $true
            $current.Clear()
            $current.Add('-----BEGIN PUBLIC KEY-----')
            continue
        }
        $current.Add($line.Trim())
        if ($line.Trim() -eq '-----END PUBLIC KEY-----') {
            $blockText = ($current.ToArray() -join "`n")
            try {
                [void][RackonteReleaseVerifier]::PublicKeyFromPem($blockText)
            } catch {
                throw "The $Label contains an invalid Ed25519 PUBLIC KEY block: $($_.Exception.Message)"
            }
            $blocks.Add($blockText)
            if ($blocks.Count -gt 16) { throw "The $Label contains too many public keys (maximum 16)." }
            $inside = $false
        }
    }
    if ($inside) { throw "The $Label contains an unterminated PUBLIC KEY PEM block." }
    if ($blocks.Count -eq 0) { throw "The $Label contains no PUBLIC KEY PEM block." }
    return $blocks.ToArray()
}

function Get-PersistedCustomReleaseKeyBlocks {
    if (-not (Test-Path -LiteralPath $script:TrustedReleaseKeysPath)) { return @() }
    if (-not (Test-Path -LiteralPath $script:TrustedReleaseKeysPath -PathType Leaf)) {
        throw "The persisted custom release key path $($script:TrustedReleaseKeysPath) exists and is not a regular file."
    }
    Assert-ProtectedFileAclAndOwner -Path $script:TrustedReleaseKeysPath -Label 'persisted custom release key file'
    return @(Get-CustomReleasePublicKeyBlocks -Value ([System.IO.File]::ReadAllText($script:TrustedReleaseKeysPath)) -Label 'persisted custom release key file')
}

function Get-TrustedPublicKeys {
    $keys = New-Object System.Collections.Generic.List[string]
    foreach ($key in $script:EmbeddedReleasePublicKeys) {
        $keys.Add($key.Trim())
    }
    if (Test-Path -LiteralPath $script:TrustedReleaseKeysPath) {
        foreach ($block in (Get-PersistedCustomReleaseKeyBlocks)) {
            $keys.Add($block.Trim())
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($ReleasePublicKey)) {
        foreach ($block in (Get-CustomReleasePublicKeyBlocks -Value $ReleasePublicKey -Label '-ReleasePublicKey')) {
            $keys.Add($block.Trim())
        }
    }
    return $keys.ToArray()
}

function Assert-Ed25519Signature {
    param([string]$SignedText, [string]$SignatureBase64, [string[]]$Keys)
    $signatureBytes = $null
    try {
        $signatureBytes = [Convert]::FromBase64String($SignatureBase64)
    } catch {
        throw 'Release metadata signature is not valid base64.'
    }
    if ($null -eq $signatureBytes -or $signatureBytes.Length -ne 64) {
        throw 'Release metadata signature has an invalid length.'
    }
    $messageBytes = [System.Text.Encoding]::UTF8.GetBytes($SignedText)
    foreach ($key in $Keys) {
        if ([string]::IsNullOrWhiteSpace($key)) { continue }
        try {
            if ([RackonteReleaseVerifier]::Verify($key, $messageBytes, $signatureBytes)) {
                return
            }
        } catch {
            # Try the next trusted key.
        }
    }
    throw 'Signed release metadata signature verification failed against the trusted Rackonte release public key(s).'
}

function Read-SignedReleaseMetadata {
    param([string]$SourceText, [string]$SourceDescription)
    if ([string]::IsNullOrWhiteSpace($SourceText)) {
        throw "Signed release metadata from $SourceDescription is empty."
    }
    try {
        $metadata = $SourceText | ConvertFrom-Json
    } catch {
        throw "Signed release metadata from $SourceDescription is not valid JSON."
    }
    $signature = [string](Get-OptionalProperty $metadata 'signature' '')
    if ([string]::IsNullOrWhiteSpace($signature)) {
        throw "Release metadata from $SourceDescription is unsigned; refusing to trust it."
    }
    $keys = Get-TrustedPublicKeys
    $payloadProperty = $metadata.PSObject.Properties['payload']
    $releasesProperty = $metadata.PSObject.Properties['releases']
    if ($null -ne $payloadProperty) {
        $signedJson = [RackonteReleaseVerifier]::CompactJsonProperty($SourceText, 'payload')
        Assert-Ed25519Signature $signedJson $signature $keys
        $payload = $payloadProperty.Value
        $schemaVersion = Get-OptionalProperty $payload 'schemaVersion' $null
        if ($null -eq $schemaVersion -or ([int]$schemaVersion) -ne 1) {
            throw "Release metadata from $SourceDescription uses an unsupported signed release catalog schema version."
        }
        $releasesValue = Get-OptionalProperty $payload 'releases' $null
        if ($null -eq $releasesValue) {
            throw "Release metadata from $SourceDescription is missing its signed releases list."
        }
        $releases = @($releasesValue)
        Write-InstallerLog "Verified signed release catalog metadata from $SourceDescription"
        return @{ Kind = 'catalog'; Entries = $releases }
    }
    if ($null -ne $releasesProperty) {
        $signedJson = [RackonteReleaseVerifier]::CompactJsonProperty($SourceText, 'releases')
        Assert-Ed25519Signature $signedJson $signature $keys
        $releases = @($releasesProperty.Value)
        Write-InstallerLog "Verified signed release manifest metadata from $SourceDescription"
        return @{ Kind = 'manifest'; Entries = $releases }
    }
    throw "Release metadata from $SourceDescription is missing its signed payload or releases list."
}

function Select-ReleaseArtifact {
    param($Metadata, [string]$Platform, [string]$Arch, [string]$RequestedVersion)
    $best = $null
    $bestVersion = ''
    if ($Metadata.Kind -eq 'catalog') {
        foreach ($entry in $Metadata.Entries) {
            if ([string](Get-OptionalProperty $entry 'component' '') -ne 'agent') { continue }
            if ($null -ne (Get-OptionalProperty $entry 'revokedAt' $null)) { continue }
            $entryVersion = [string](Get-OptionalProperty $entry 'version' '')
            if ([string]::IsNullOrWhiteSpace($entryVersion)) { continue }
            if ($entryVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$') { continue }
            if ($RequestedVersion -and $entryVersion -ne $RequestedVersion) { continue }
            $channel = [string](Get-OptionalProperty $entry 'channel' 'stable')
            if ([string]::IsNullOrWhiteSpace($RequestedVersion) -and $channel -ne 'stable') { continue }
            $range = Get-OptionalProperty $entry 'protocolRange' $null
            if ($null -eq $range) {
                throw "Signed release catalog entry $entryVersion is missing protocol compatibility metadata."
            }
            $minimum = [int](Get-OptionalProperty $range 'minimum' 0)
            $maximum = [int](Get-OptionalProperty $range 'maximum' 0)
            if (1 -lt $minimum -or 1 -gt $maximum) { continue }
            $artifactsValue = Get-OptionalProperty $entry 'artifacts' $null
            $artifacts = @()
            if ($null -ne $artifactsValue) { $artifacts = @($artifactsValue) }
            foreach ($artifact in $artifacts) {
                $artifactPlatform = [string](Get-OptionalProperty $artifact 'platform' '')
                $artifactArch = [string](Get-OptionalProperty $artifact 'architecture' (Get-OptionalProperty $artifact 'arch' ''))
                if ($artifactPlatform -ne $Platform -or $artifactArch -ne $Arch) { continue }
                $checksum = ([string](Get-OptionalProperty $artifact 'checksum' '')).ToLowerInvariant()
                $sizeValue = Get-OptionalProperty $artifact 'sizeBytes' $null
                if ($checksum -notmatch '^[a-f0-9]{64}$' -or $null -eq $sizeValue -or [int64]$sizeValue -le 0 -or [int64]$sizeValue -gt 536870912) { continue }
                if ($null -eq $best -or (Compare-SemVer $entryVersion $bestVersion) -gt 0) {
                    $best = @{ Version = $entryVersion; Checksum = $checksum; SizeBytes = [int64]$sizeValue }
                    $bestVersion = $entryVersion
                }
            }
        }
    } else {
        foreach ($entry in $Metadata.Entries) {
            $entryPlatform = [string](Get-OptionalProperty $entry 'platform' 'linux')
            if ($entryPlatform -ne $Platform) { continue }
            $entryArch = [string](Get-OptionalProperty $entry 'arch' (Get-OptionalProperty $entry 'architecture' ''))
            if ($entryArch -ne $Arch) { continue }
            $protocol = [int](Get-OptionalProperty $entry 'protocolVersion' 0)
            if ($protocol -ne 1) { continue }
            $entryVersion = [string](Get-OptionalProperty $entry 'version' '')
            if ([string]::IsNullOrWhiteSpace($entryVersion)) { continue }
            if ($entryVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$') { continue }
            if ($RequestedVersion -and $entryVersion -ne $RequestedVersion) { continue }
            $channel = [string](Get-OptionalProperty $entry 'channel' 'stable')
            if ([string]::IsNullOrWhiteSpace($RequestedVersion) -and $channel -ne 'stable') { continue }
            $checksum = ([string](Get-OptionalProperty $entry 'checksum' '')).ToLowerInvariant()
            $sizeValue = Get-OptionalProperty $entry 'sizeBytes' $null
            if ($checksum -notmatch '^[a-f0-9]{64}$' -or $null -eq $sizeValue -or [int64]$sizeValue -le 0 -or [int64]$sizeValue -gt 536870912) { continue }
            if ($null -eq $best -or (Compare-SemVer $entryVersion $bestVersion) -gt 0) {
                $best = @{ Version = $entryVersion; Checksum = $checksum; SizeBytes = [int64]$sizeValue }
                $bestVersion = $entryVersion
            }
        }
    }
    if ($null -eq $best) {
        if ([string]::IsNullOrWhiteSpace($RequestedVersion)) {
            throw "Signed release metadata contains no stable $Platform/$Arch agent artifact."
        }
        throw "Signed release metadata contains no $Platform/$Arch agent artifact for version $RequestedVersion."
    }
    return $best
}

function Test-SameHttpOrigin {
    param([System.Uri]$Left, [System.Uri]$Right)
    return (
        $Left.Scheme -ieq $Right.Scheme -and
        $Left.Host -ieq $Right.Host -and
        $Left.Port -eq $Right.Port
    )
}

function Get-ServerSignedMetadata {
    param([string]$BaseUrl, [string]$Arch, [string]$Token)
    $headers = @{}
    $sendToken = $false
    if (-not [string]::IsNullOrWhiteSpace($ReleaseMetadataUrl)) {
        $metadataUri = $null
        if (-not [System.Uri]::TryCreate($ReleaseMetadataUrl, [System.UriKind]::Absolute, [ref]$metadataUri)) {
            throw 'The -ReleaseMetadataUrl value is not a valid absolute URL.'
        }
        if ($metadataUri.UserInfo) {
            throw 'The -ReleaseMetadataUrl value must not embed credentials.'
        }
        if ($metadataUri.Scheme -ne 'https' -and -not $metadataUri.IsLoopback) {
            throw 'The -ReleaseMetadataUrl value must use https (http is permitted only for loopback development hosts).'
        }
        $baseUri = $null
        if (-not [string]::IsNullOrWhiteSpace($BaseUrl) -and [System.Uri]::TryCreate($BaseUrl, [System.UriKind]::Absolute, [ref]$baseUri)) {
            if (-not (Test-SameHttpOrigin $metadataUri $baseUri)) {
                throw 'The -ReleaseMetadataUrl origin must match -ServerUrl; enrollment tokens are never sent to another origin.'
            }
            $sendToken = $true
        } elseif (-not $metadataUri.IsLoopback) {
            throw 'The -ReleaseMetadataUrl requires a matching -ServerUrl origin unless it targets the loopback host.'
        }
        $candidates = @($ReleaseMetadataUrl)
    } else {
        $candidates = @(
            "$BaseUrl/api/v1/agents/release-manifest?platform=windows&arch=$Arch"
        )
        $sendToken = $true
    }
    if ($sendToken -and -not [string]::IsNullOrWhiteSpace($Token)) {
        $headers['X-Rackonte-Enrollment-Token'] = $Token
    }
    $lastError = $null
    foreach ($candidate in $candidates) {
        try {
            $result = Invoke-RackonteHttpGet -Uri $candidate -Headers $headers -TimeoutMs 30000 -MaxBytes 2097152
            return @{ Body = $result.Body; Source = $candidate }
        } catch {
            $lastError = $_.Exception.Message
            if ($lastError -notmatch 'HTTP 404') {
                break
            }
        }
    }
    throw "Unable to download signed release metadata from the server (expected GET /api/v1/agents/release-manifest?platform=windows&arch=$Arch): $lastError"
}

function Set-ProtectedDirectoryAcl {
    param([string]$Path, [string]$ServiceRights = 'Modify')
    if ([string]::IsNullOrWhiteSpace($Path)) { return }
    if (-not [System.IO.Path]::IsPathRooted($Path)) {
        throw "Protected directory path must be absolute: $Path"
    }
    Assert-NoReparsePoint -Path $Path -Label 'protected directory'
    if (Test-SharedSystemDirectory -Path $Path) {
        throw "Refusing to rewrite the ACL/owner of shared system directory path $Path; use a dedicated Rackonte path or a new dedicated directory."
    }
    if (Test-Path -LiteralPath $Path) {
        $existing = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if (-not $existing.PSIsContainer) {
            throw "Protected directory path exists and is not a directory: $Path"
        }
        if (($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Protected directory path is a reparse point: $Path"
        }
    } else {
        New-Item -ItemType Directory -Force -Path $Path | Out-Null
        Write-InstallerLog "Created directory $Path"
    }
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $propagate = [System.Security.AccessControl.PropagationFlags]::None
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    # Use well-known SIDs instead of localized account names: account-name
    # resolution fails with IdentityNotMappedException on non-English Windows.
    $system = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
    $admins = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
    $acl.SetOwner($admins)
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($system, 'FullControl', $inherit, $propagate, $allow)))
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($admins, 'FullControl', $inherit, $propagate, $allow)))
    # The RackonteAgent virtual service account SID is derived from the service
    # name (locale-independent), matching Get-AgentServiceVirtualSidString.
    $service = New-Object System.Security.Principal.SecurityIdentifier((Get-AgentServiceVirtualSidString))
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($service, $ServiceRights, $inherit, $propagate, $allow)))
    try {
        Set-Acl -LiteralPath $Path -AclObject $acl
    } catch {
        throw "Unable to set trusted owner (Administrators) and protected ACL on directory $Path; run elevated as Administrator/SYSTEM and remove any untrusted owner: $($_.Exception.Message)"
    }
    $verified = Get-Acl -LiteralPath $Path
    if (-not $verified.AreAccessRulesProtected) {
        throw "Failed to apply a protected ACL to directory $Path."
    }
    Assert-TrustedOwner -Path $Path -Label 'protected directory'
}

function Set-ProtectedBinaryAcl {
    param([string]$Path, [string]$ServiceRights = 'ReadAndExecute')
    if ([string]::IsNullOrWhiteSpace($Path)) { return }
    Assert-NoReparsePoint -Path $Path -Label 'protected binary'
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    $inherit = [System.Security.AccessControl.InheritanceFlags]::None
    $propagate = [System.Security.AccessControl.PropagationFlags]::None
    # Use well-known SIDs instead of localized account names: account-name
    # resolution fails with IdentityNotMappedException on non-English Windows.
    $system = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
    $admins = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
    $acl.SetOwner($admins)
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($system, 'FullControl', $inherit, $propagate, $allow)))
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($admins, 'FullControl', $inherit, $propagate, $allow)))
    # The RackonteAgent virtual service account SID is derived from the service
    # name (locale-independent), matching Get-AgentServiceVirtualSidString.
    $service = New-Object System.Security.Principal.SecurityIdentifier((Get-AgentServiceVirtualSidString))
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($service, $ServiceRights, $inherit, $propagate, $allow)))
    try {
        Set-Acl -LiteralPath $Path -AclObject $acl
    } catch {
        throw "Unable to set trusted owner (Administrators) and protected ACL on file $Path; run elevated as Administrator/SYSTEM and remove any untrusted owner: $($_.Exception.Message)"
    }
    $verified = Get-Acl -LiteralPath $Path
    if (-not $verified.AreAccessRulesProtected) {
        throw "Failed to apply a protected ACL to file $Path."
    }
    Assert-TrustedOwner -Path $Path -Label 'protected file'
}

function ConvertTo-ProcessArgument {
    param([string]$Value)
    if ($null -eq $Value) { return '""' }
    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append([char]34)
    $backslashes = 0
    for ($index = 0; $index -lt $Value.Length; $index++) {
        $char = $Value[$index]
        if ($char -eq [char]92) {
            $backslashes++
        } elseif ($char -eq [char]34) {
            if ($backslashes -gt 0) {
                [void]$builder.Append([char]92, ($backslashes * 2) + 1)
            } else {
                [void]$builder.Append([char]92)
            }
            [void]$builder.Append([char]34)
            $backslashes = 0
        } else {
            if ($backslashes -gt 0) { [void]$builder.Append([char]92, $backslashes); $backslashes = 0 }
            [void]$builder.Append($char)
        }
    }
    if ($backslashes -gt 0) { [void]$builder.Append([char]92, $backslashes * 2) }
    [void]$builder.Append([char]34)
    return $builder.ToString()
}

function Invoke-AgentProcess {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$StandardInput = '',
        [switch]$CaptureOutput
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $argumentLine = ''
    foreach ($argument in $Arguments) {
        if ($argumentLine.Length -gt 0) { $argumentLine += ' ' }
        $argumentLine += (ConvertTo-ProcessArgument $argument)
    }
    $psi.Arguments = $argumentLine
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    if (Test-Path -LiteralPath $script:InstallDir -PathType Container) {
        $psi.WorkingDirectory = $script:InstallDir
    } else {
        $psi.WorkingDirectory = Join-Path $env:SystemRoot 'System32'
    }
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi
    [void]$process.Start()
    try {
        if (-not [string]::IsNullOrEmpty($StandardInput)) {
            $process.StandardInput.WriteLine($StandardInput)
        }
        $process.StandardInput.Close()
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(120000)) {
            try { $process.Kill() } catch { }
            throw "Process $FilePath timed out."
        }
        $process.WaitForExit()
        $stdout = $stdoutTask.Result
        $stderr = $stderrTask.Result
        return @{ ExitCode = $process.ExitCode; Stdout = $stdout; Stderr = $stderr }
    } finally {
        $process.Dispose()
    }
}

function Stop-RackonteServiceIfRunning {
    param([string]$Name)
    $service = Get-Service -Name $Name -ErrorAction SilentlyContinue
    if ($null -eq $service) { return $false }
    if ($service.Status -eq 'Stopped') { return $true }
    Write-InstallerLog "Stopping service $Name (current status: $($service.Status))"
    try {
        Stop-Service -Name $Name -Force -ErrorAction Stop
        $service.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(35))
    } catch {
        throw "Unable to stop service $Name gracefully: $($_.Exception.Message)"
    }
    return $true
}

function Wait-RackonteUninstallCompletion {
    param([bool]$PurgeData, [string]$ConfigPathToCheck = '')
    $deadline = (Get-Date).AddSeconds(45)
    while ($true) {
        $agentSvc = Get-Service -Name 'RackonteAgent' -ErrorAction SilentlyContinue
        $helperSvc = Get-Service -Name 'RackonteAgentUpdater' -ErrorAction SilentlyContinue
        $binaryGone = -not (Test-Path -LiteralPath $script:BinaryPath)
        $configGone = $true
        $dataGone = $true
        if ($PurgeData) {
            if (-not [string]::IsNullOrWhiteSpace($ConfigPathToCheck)) {
                $configGone = -not (Test-Path -LiteralPath $ConfigPathToCheck)
            }
            $dataGone = -not (Test-Path -LiteralPath $script:DataDir)
        }
        if ($null -eq $agentSvc -and $null -eq $helperSvc -and $binaryGone -and $configGone -and $dataGone) {
            return
        }
        if ((Get-Date) -ge $deadline) {
            throw 'Agent uninstall did not finish within 45 seconds (services or files are still present).'
        }
        Start-Sleep -Milliseconds 250
    }
}

function Find-ExistingReleaseMetadata {
    param([string]$Token, [string]$BaseUrl, [string]$Arch)
    if (-not [string]::IsNullOrWhiteSpace($ReleaseMetadataPath)) {
        if (-not (Test-Path -LiteralPath $ReleaseMetadataPath -PathType Leaf)) {
            throw 'The -ReleaseMetadataPath file was not found.'
        }
        Assert-NoReparsePoint -Path $ReleaseMetadataPath -Label 'release metadata file'
        $metadataInfo = Get-Item -LiteralPath $ReleaseMetadataPath -Force -ErrorAction Stop
        if (($metadataInfo.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw 'The -ReleaseMetadataPath file is a reparse point.'
        }
        if ([int64]$metadataInfo.Length -le 0 -or [int64]$metadataInfo.Length -gt 2097152) {
            throw 'The -ReleaseMetadataPath file size is invalid (maximum 2 MiB).'
        }
        $text = [System.IO.File]::ReadAllText($ReleaseMetadataPath)
        return Read-SignedReleaseMetadata -SourceText $text -SourceDescription $ReleaseMetadataPath
    }
    if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
        throw 'Signed release metadata is required: provide -ReleaseMetadataPath (offline) or -ServerUrl (online).'
    }
    $downloaded = Get-ServerSignedMetadata -BaseUrl $BaseUrl -Arch $Arch -Token $Token
    return Read-SignedReleaseMetadata -SourceText $downloaded.Body -SourceDescription $downloaded.Source
}

function Install-RackonteAgent {
    $arch = Get-PlatformArchitecture
    Assert-WindowsVersion
    Write-InstallerLog "Rackonte Agent installer starting (platform=windows arch=$arch)"

    if ($Uninstall) {
        if (-not (Test-Path -LiteralPath $script:BinaryPath -PathType Leaf)) {
            throw "Installed agent binary not found at $($script:BinaryPath); cannot run uninstall."
        }
        Assert-NoReparsePoint -Path $script:BinaryPath -Label 'installed agent binary'
        $arguments = @('--config', $ConfigPath, 'service', 'uninstall')
        if ($Purge) { $arguments += '--purge' }
        $result = Invoke-AgentProcess -FilePath $script:BinaryPath -Arguments $arguments
        if ($result.Stdout) { Write-Host $result.Stdout.TrimEnd() }
        if ($result.Stderr) { Write-Error $result.Stderr.TrimEnd() -ErrorAction Continue }
        if ($result.ExitCode -ne 0) {
            throw "Agent uninstall failed with exit code $($result.ExitCode)."
        }
        # The installed binary detaches a temporary helper (it cannot delete its
        # own running image). Wait for services and files to actually be removed
        # before reporting success so automation never observes a partial state.
        Wait-RackonteUninstallCompletion -PurgeData ([bool]$Purge) -ConfigPathToCheck $ConfigPath
        Write-InstallerLog 'Rackonte Agent uninstalled.'
        return
    }
    if ($Purge) {
        throw 'The -Purge switch requires -Uninstall.'
    }

    $offline = -not [string]::IsNullOrWhiteSpace($ArtifactPath)
    $baseUrl = ''
    if (-not $offline) {
        $baseUrl = Assert-ServerUrl $ServerUrl
        Write-InstallerLog "Validating server URL and TLS trust: $baseUrl"
        try {
            $health = Invoke-RackonteHttpGet -Uri "$baseUrl/api/v1/health" -TimeoutMs 15000 -MaxBytes 65536
            [void]$health
        } catch {
            throw "Unable to reach the Rackonte server over a trusted TLS connection: $($_.Exception.Message)"
        }
    } else {
        if (-not (Test-Path -LiteralPath $ArtifactPath -PathType Leaf)) {
            throw 'The -ArtifactPath file was not found.'
        }
        Assert-NoReparsePoint -Path $ArtifactPath -Label 'offline artifact'
        $offlineInfo = Get-Item -LiteralPath $ArtifactPath -Force -ErrorAction Stop
        if (($offlineInfo.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw 'The -ArtifactPath file is a reparse point.'
        }
        if ([int64]$offlineInfo.Length -le 0 -or [int64]$offlineInfo.Length -gt 536870912) {
            throw 'The -ArtifactPath file size is invalid (maximum 512 MiB).'
        }
        if ([string]::IsNullOrWhiteSpace($ArtifactSha256) -and [string]::IsNullOrWhiteSpace($ReleaseMetadataPath)) {
            throw 'Offline installation requires either -ReleaseMetadataPath (signed metadata) or an explicit -ArtifactSha256 checksum.'
        }
        if (-not [string]::IsNullOrWhiteSpace($ArtifactSha256) -and $ArtifactSha256.Trim() -notmatch '^[a-fA-F0-9]{64}$') {
            throw 'The -ArtifactSha256 value must be a 64-character hex SHA-256 checksum.'
        }
        if (-not [string]::IsNullOrWhiteSpace($ServerUrl)) {
            $baseUrl = Assert-ServerUrl $ServerUrl
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($ArtifactSha256) -and $ArtifactSha256.Trim() -notmatch '^[a-fA-F0-9]{64}$') {
        throw 'The -ArtifactSha256 value must be a 64-character hexadecimal SHA-256 checksum.'
    }

    $agentBaseUrl = ''
    if (-not [string]::IsNullOrWhiteSpace($AgentUrl)) {
        $agentBaseUrl = Assert-AgentUrl $AgentUrl
    } elseif (-not [string]::IsNullOrWhiteSpace($ServerUrl)) {
        $agentBaseUrl = Assert-AgentUrl $ServerUrl
    } elseif (-not [string]::IsNullOrWhiteSpace($baseUrl)) {
        $agentBaseUrl = Assert-AgentUrl $baseUrl
    }

    $existingConfig = $false
    $existingServerUrl = ''
    if (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
        Assert-ProtectedFileAclAndOwner -Path $ConfigPath -Label 'existing agent configuration'
        try {
            $existing = [System.IO.File]::ReadAllText($ConfigPath) | ConvertFrom-Json
            $machineId = [string](Get-OptionalProperty $existing 'machineId' '')
            $credential = [string](Get-OptionalProperty $existing 'credential' '')
            $existingServerUrl = [string](Get-OptionalProperty $existing 'serverUrl' '')
            if (-not [string]::IsNullOrWhiteSpace($machineId) -and -not [string]::IsNullOrWhiteSpace($credential)) {
                $existingConfig = $true
            }
        } catch {
            $existingConfig = $false
        }
    }
    if (-not $existingConfig -and $RecoverIdentity) {
        throw '-RecoverIdentity requires an existing enrolled agent configuration at the configured -ConfigPath.'
    }
    if ($existingConfig -and $RecoverIdentity) {
        if ([string]::IsNullOrWhiteSpace($existingServerUrl) -and [string]::IsNullOrWhiteSpace($agentBaseUrl)) {
            throw '-RecoverIdentity requires the existing configuration to contain serverUrl or an explicit -ServerUrl/-AgentUrl.'
        }
        Write-InstallerLog "Credential recovery requested for $ConfigPath; existing local settings and serverUrl will be preserved while machineId/credential are replaced using a machine-bound recovery token."
    } elseif ($existingConfig) {
        Write-InstallerLog "Existing enrolled configuration detected at $ConfigPath; identity and local settings will be preserved."
        if (-not [string]::IsNullOrWhiteSpace($agentBaseUrl)) {
            $normalizedExistingUrl = $existingServerUrl.Trim().TrimEnd('/')
            if (-not ($normalizedExistingUrl -ieq $agentBaseUrl)) {
                Write-InstallerLog 'Existing enrolled configuration preserves its locally owned serverUrl; -AgentUrl is only applied during fresh enrollment.' 'WARN'
            }
        }
    }
    if (-not $existingConfig -and [string]::IsNullOrWhiteSpace($agentBaseUrl)) {
        throw 'An agent server URL is required to enroll a new agent (provide -ServerUrl or -AgentUrl).'
    }
    if (-not $existingConfig -and -not [string]::IsNullOrWhiteSpace($baseUrl) -and -not ($baseUrl -ieq $agentBaseUrl)) {
        Write-InstallerLog "Using split origins: installer metadata/download/TLS origin $baseUrl; agent ingress/enrollment origin $agentBaseUrl"
    }

    $tokenNeeded = (-not $existingConfig) -or $RecoverIdentity -or (-not $offline)
    $token = ''
    if ($tokenNeeded) {
        $token = Read-EnrollmentToken
        $script:Token = $token
    }

    $workDirBase = [System.IO.Path]::GetTempPath()
    if (Test-SharedSystemDirectory -Path $workDirBase) {
        # Windows 11/Server SYSTEM contexts can return C:\Windows\SystemTemp
        # (or another shared system directory). Use a protected dedicated
        # Rackonte temp root so the work directory can be safely ACL-locked.
        $programDataRoot = [Environment]::GetEnvironmentVariable('ProgramData')
        if ([string]::IsNullOrWhiteSpace($programDataRoot)) {
            $programDataRoot = Join-Path $env:SystemDrive 'ProgramData'
        }
        $workDirBase = Join-Path (Join-Path $programDataRoot 'Rackonte') 'InstallerTemp'
        Set-ProtectedDirectoryAcl $workDirBase 'ReadAndExecute'
        Write-InstallerLog "Using dedicated installer temp root $workDirBase"
    }
    $workDir = Join-Path $workDirBase ('rackonte-install-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $workDir | Out-Null
    $artifactFile = Join-Path $workDir 'monitoring-agent.exe'
    $stagedBinary = Join-Path $script:InstallDir 'monitoring-agent.exe.new'
    $rollback = @{
        BinaryReplaced = $false
        HadBinary = $false
        BackupPath = ''
        AgentExisted = $false
        HelperExisted = $false
        AgentWasRunning = $false
        HelperWasRunning = $false
        NewService = $false
        FreshConfig = $false
        ServicesStopped = $false
        CustomKeyWritten = $false
    }
    try {
        Set-ProtectedDirectoryAcl $workDir 'ReadAndExecute'
        $metadata = $null
        $selected = $null
        $expectedChecksum = ''
        if ($offline) {
            Copy-Item -LiteralPath $ArtifactPath -Destination $artifactFile -Force
            if (-not [string]::IsNullOrWhiteSpace($ReleaseMetadataPath)) {
                $metadata = Find-ExistingReleaseMetadata -Token $token -BaseUrl '' -Arch $arch
                $selected = Select-ReleaseArtifact -Metadata $metadata -Platform 'windows' -Arch $arch -RequestedVersion $Version
                $expectedChecksum = $selected.Checksum
                if (-not [string]::IsNullOrWhiteSpace($ArtifactSha256) -and $ArtifactSha256.Trim().ToLowerInvariant() -ne $expectedChecksum) {
                    throw 'The supplied -ArtifactSha256 does not match the signed release metadata checksum.'
                }
                Write-InstallerLog "Using signed release metadata for agent $($selected.Version)"
            } else {
                $expectedChecksum = $ArtifactSha256.Trim().ToLowerInvariant()
                Write-InstallerLog 'Offline artifact will be verified against the caller-supplied SHA-256 checksum (no signed metadata supplied).' 'WARN'
            }
        } else {
            $metadata = Find-ExistingReleaseMetadata -Token $token -BaseUrl $baseUrl -Arch $arch
            $selected = Select-ReleaseArtifact -Metadata $metadata -Platform 'windows' -Arch $arch -RequestedVersion $Version
            $expectedChecksum = $selected.Checksum
            $downloadUrl = "$baseUrl/api/v1/agents/download?platform=windows&arch=$arch&version=" + [System.Uri]::EscapeDataString($selected.Version)
            Write-InstallerLog "Downloading Rackonte Agent $($selected.Version) for windows/$arch"
            $headers = @{ 'X-Rackonte-Enrollment-Token' = $token }
            $responseHeaders = Invoke-RackonteHttpGet -Uri $downloadUrl -Headers $headers -OutFile $artifactFile -TimeoutMs 120000 -MaxBytes 536870912
            $headerChecksum = ''
            if ($responseHeaders.ContainsKey('x-checksum-sha256')) {
                $headerChecksum = ([string]$responseHeaders['x-checksum-sha256']).Trim().ToLowerInvariant()
            }
            if (-not [string]::IsNullOrWhiteSpace($headerChecksum) -and $headerChecksum -ne $expectedChecksum) {
                throw 'The server checksum header does not match the signed release metadata checksum.'
            }
            if (-not [string]::IsNullOrWhiteSpace($ArtifactSha256) -and $ArtifactSha256.Trim().ToLowerInvariant() -ne $expectedChecksum) {
                throw 'The supplied -ArtifactSha256 does not match the signed release metadata checksum.'
            }
        }
        Set-ProtectedBinaryAcl -Path $artifactFile
        $artifactInfo = Get-Item -LiteralPath $artifactFile
        if ($null -ne $selected -and $artifactInfo.Length -ne [int64]$selected.SizeBytes) {
            throw "Agent artifact size mismatch: expected $($selected.SizeBytes) bytes, got $($artifactInfo.Length)."
        }
        $actualChecksum = Get-Sha256Hex $artifactFile
        if ($actualChecksum -ne $expectedChecksum) {
            throw "Agent checksum verification failed: expected $expectedChecksum, got $actualChecksum."
        }
        Write-InstallerLog "Verified agent artifact SHA-256 $actualChecksum"

        $configDir = Split-Path -Parent $ConfigPath
        # The agent service has read/execute only on its install directory and
        # read-only access to its config file/parent (the data root itself is not
        # agent-writable); only logs/state/updates/cache are agent-writable.
        Set-ProtectedDirectoryAcl $script:InstallDir 'ReadAndExecute'
        Set-ProtectedDirectoryAcl $script:DataDir 'ReadAndExecute'
        $writableDirs = @($script:LogDir, $script:StateDir, $script:UpdateDir, $script:CacheDir)
        foreach ($directory in $writableDirs) {
            Set-ProtectedDirectoryAcl $directory 'Modify'
        }
        if (-not [string]::IsNullOrWhiteSpace($configDir)) {
            if (-not ($configDir.TrimEnd('\') -ieq $script:DataDir.TrimEnd('\'))) {
                if ((Test-Path -LiteralPath $configDir -PathType Container) -and (Test-SharedSystemDirectory -Path $configDir)) {
                    # Existing non-dedicated directory under shared Program
                    # Files/ProgramData must already be safely protected; never
                    # rewrite an unrelated/system directory in place.
                    Assert-ExistingProtectedDirectoryAclAndOwner -Path $configDir -Label 'existing custom configuration directory'
                    Write-InstallerLog "Using existing protected custom configuration directory $configDir"
                } else {
                    Set-ProtectedDirectoryAcl $configDir 'ReadAndExecute'
                }
            }
        }
        if (Test-Path -LiteralPath $script:TrustedReleaseKeysPath) {
            if (-not (Test-Path -LiteralPath $script:TrustedReleaseKeysPath -PathType Leaf)) {
                throw "The custom release key path $($script:TrustedReleaseKeysPath) exists and is not a regular file."
            }
            if ([string]::IsNullOrWhiteSpace($ReleasePublicKey)) {
                [void](Get-PersistedCustomReleaseKeyBlocks)
                Write-InstallerLog 'Existing admin-managed custom release key file will be preserved and is included in metadata verification.'
            }
        }
        Initialize-InstallerLog

        $existingAgent = Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue
        $existingHelper = Get-Service -Name $script:HelperServiceName -ErrorAction SilentlyContinue
        if ($null -ne $existingAgent) {
            $rollback.AgentExisted = $true
            if ($existingAgent.Status -ne 'Stopped') { $rollback.AgentWasRunning = $true }
        }
        if ($null -ne $existingHelper) {
            $rollback.HelperExisted = $true
            if ($existingHelper.Status -ne 'Stopped') { $rollback.HelperWasRunning = $true }
        }
        $rollback.ServicesStopped = $true
        [void](Stop-RackonteServiceIfRunning -Name $script:ServiceName)
        [void](Stop-RackonteServiceIfRunning -Name $script:HelperServiceName)

        if (Test-Path -LiteralPath $script:BinaryPath -PathType Leaf) {
            Assert-NoReparsePoint -Path $script:BinaryPath -Label 'installed agent binary'
            $rollback.HadBinary = $true
            $rollback.BackupPath = Join-Path $script:InstallDir 'monitoring-agent.exe.previous'
            Copy-Item -LiteralPath $script:BinaryPath -Destination $rollback.BackupPath -Force
            Set-ProtectedBinaryAcl -Path $rollback.BackupPath
        }
        if (Test-Path -LiteralPath $stagedBinary) { Remove-Item -LiteralPath $stagedBinary -Force }
        Copy-Item -LiteralPath $artifactFile -Destination $stagedBinary -Force
        Set-ProtectedBinaryAcl -Path $stagedBinary
        $stagedHash = Get-Sha256Hex $stagedBinary
        if ($stagedHash -ne $expectedChecksum) {
            Remove-Item -LiteralPath $stagedBinary -Force -ErrorAction SilentlyContinue
            throw 'Staged agent binary checksum mismatch inside the protected install directory.'
        }
        if (Test-Path -LiteralPath $script:BinaryPath) {
            Remove-Item -LiteralPath $script:BinaryPath -Force
        }
        Move-Item -LiteralPath $stagedBinary -Destination $script:BinaryPath -Force
        Assert-NoReparsePoint -Path $script:BinaryPath -Label 'installed agent binary'
        Set-ProtectedBinaryAcl -Path $script:BinaryPath
        $rollback.BinaryReplaced = $true
        Write-InstallerLog "Installed agent binary to $($script:BinaryPath)"

        if ((-not $existingConfig) -or $RecoverIdentity) {
            if ($RecoverIdentity) {
                Write-InstallerLog 'Recovering existing agent identity using a machine-bound recovery token from stdin'
                $enrollArgs = @('enroll', '--replace-identity', '--config', $ConfigPath)
            } else {
                Write-InstallerLog "Enrolling agent against $agentBaseUrl using token from stdin"
                $enrollArgs = @('enroll', '--config', $ConfigPath, '--server-url', $agentBaseUrl)
            }
            $enrollResult = Invoke-AgentProcess -FilePath $script:BinaryPath -Arguments $enrollArgs -StandardInput $token
            if ($enrollResult.ExitCode -ne 0) {
                $detail = ($enrollResult.Stderr + ' ' + $enrollResult.Stdout).Trim()
                if ($detail.Length -gt 800) { $detail = $detail.Substring($detail.Length - 800) }
                throw "Agent enrollment failed (exit code $($enrollResult.ExitCode)): $detail"
            }
            if (-not $RecoverIdentity) { $rollback.FreshConfig = $true }
            if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
                throw "Agent enrollment completed but configuration was not written to $ConfigPath."
            }
            Assert-ProtectedFileAclAndOwner -Path $ConfigPath -Label 'enrolled agent configuration'
            if ($RecoverIdentity) {
                Write-InstallerLog 'Agent credential recovery completed; existing local configuration was preserved.'
            } else {
                Write-InstallerLog 'Agent enrollment completed and identity persisted.'
            }
        }

        $serviceInstallArgs = @('--config', $ConfigPath, 'service', 'install')
        if ($AllowLocalSystemFallback) { $serviceInstallArgs += '--allow-localsystem-fallback' }
        $installResult = Invoke-AgentProcess -FilePath $script:BinaryPath -Arguments $serviceInstallArgs
        if ($installResult.Stdout) { Write-InstallerLog ($installResult.Stdout.Trim()) }
        if ($installResult.ExitCode -ne 0) {
            $detail = ($installResult.Stderr + ' ' + $installResult.Stdout).Trim()
            throw "Agent service registration failed (exit code $($installResult.ExitCode)): $detail"
        }
        if (-not $rollback.AgentExisted) { $rollback.NewService = $true }
        Write-InstallerLog 'Service RackonteAgent and helper RackonteAgentUpdater registered.'

        $startResult = Invoke-AgentProcess -FilePath $script:BinaryPath -Arguments @('--config', $ConfigPath, 'service', 'start')
        if ($startResult.Stdout) { Write-InstallerLog ($startResult.Stdout.Trim()) }
        if ($startResult.ExitCode -ne 0) {
            $detail = ($startResult.Stderr + ' ' + $startResult.Stdout).Trim()
            throw "Agent service start failed (exit code $($startResult.ExitCode)): $detail"
        }
        $agentService = Get-Service -Name $script:ServiceName -ErrorAction Stop
        $agentService.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Running, [TimeSpan]::FromSeconds(30))
        $helperService = Get-Service -Name $script:HelperServiceName -ErrorAction Stop
        if ($helperService.Status -ne 'Running') {
            $helperService.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Running, [TimeSpan]::FromSeconds(30))
        }

        Write-InstallerLog 'Running agent diagnostics and connectivity verification'
        $doctorResult = Invoke-AgentProcess -FilePath $script:BinaryPath -Arguments @('--config', $ConfigPath, 'doctor')
        if ($doctorResult.Stdout) {
            foreach ($line in ($doctorResult.Stdout -split "`r?`n")) {
                if (-not [string]::IsNullOrWhiteSpace($line)) { Write-InstallerLog ("doctor: " + $line.Trim()) }
            }
        }
        if ($doctorResult.ExitCode -ne 0) {
            throw "Agent doctor check failed after installation (exit code $($doctorResult.ExitCode)). Review the diagnostics above and the agent log in $($script:LogDir)."
        }
        if (-not [string]::IsNullOrWhiteSpace($ReleasePublicKey)) {
            $customKeyBlocks = Get-CustomReleasePublicKeyBlocks -Value $ReleasePublicKey -Label '-ReleasePublicKey'
            $customKeyContent = (($customKeyBlocks -join "`n") + "`n")
            Assert-NoReparsePoint -Path $script:TrustedReleaseKeysPath -Label 'custom release key file'
            $previousKeyBackup = Join-Path $workDir 'trusted-release-keys.previous'
            if (Test-Path -LiteralPath $script:TrustedReleaseKeysPath -PathType Leaf) {
                Copy-Item -LiteralPath $script:TrustedReleaseKeysPath -Destination $previousKeyBackup -Force
            }
            $tempKeyPath = Join-Path $script:InstallDir ('.trusted-release-keys.' + [Guid]::NewGuid().ToString('N') + '.tmp')
            $keyReplaceBackupPath = Join-Path $script:InstallDir ('.trusted-release-keys.' + [Guid]::NewGuid().ToString('N') + '.previous')
            try {
                $encoding = New-Object System.Text.UTF8Encoding($false)
                [System.IO.File]::WriteAllText($tempKeyPath, $customKeyContent, $encoding)
                Set-ProtectedBinaryAcl -Path $tempKeyPath -ServiceRights 'Read'
                if (Test-Path -LiteralPath $script:TrustedReleaseKeysPath -PathType Leaf) {
                    $existingKeyItem = Get-Item -LiteralPath $script:TrustedReleaseKeysPath -Force -ErrorAction Stop
                    if (($existingKeyItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                        throw 'Existing custom release key path is a reparse point.'
                    }
                    # File.Replace requires a concrete backup path for
                    # PowerShell 5.1 (.NET Framework) and PowerShell 7. Keep
                    # the backup beside the key for same-volume atomic replace.
                    [System.IO.File]::Replace($tempKeyPath, $script:TrustedReleaseKeysPath, $keyReplaceBackupPath)
                    $rollback.CustomKeyWritten = $true
                    if (Test-Path -LiteralPath $keyReplaceBackupPath) {
                        Remove-Item -LiteralPath $keyReplaceBackupPath -Force -ErrorAction SilentlyContinue
                    }
                } else {
                    if (Test-Path -LiteralPath $script:TrustedReleaseKeysPath) {
                        throw "Custom release key path $($script:TrustedReleaseKeysPath) exists and is not a regular file."
                    }
                    [System.IO.File]::Move($tempKeyPath, $script:TrustedReleaseKeysPath)
                    # Mark rollback immediately after replacement so a failure in
                    # the subsequent ACL/assert steps restores or removes the key.
                    $rollback.CustomKeyWritten = $true
                }
                Set-ProtectedBinaryAcl -Path $script:TrustedReleaseKeysPath -ServiceRights 'Read'
                Assert-ProtectedFileAclAndOwner -Path $script:TrustedReleaseKeysPath -Label 'custom release key file'
                Write-InstallerLog 'Installed admin-managed custom trusted release public key(s) in the protected install directory.'
            } catch {
                if (Test-Path -LiteralPath $tempKeyPath) { Remove-Item -LiteralPath $tempKeyPath -Force -ErrorAction SilentlyContinue }
                if (Test-Path -LiteralPath $keyReplaceBackupPath) { Remove-Item -LiteralPath $keyReplaceBackupPath -Force -ErrorAction SilentlyContinue }
                throw "Failed to install custom trusted release key file: $($_.Exception.Message)"
            }
        }
        if (-not [string]::IsNullOrWhiteSpace($rollback.BackupPath) -and (Test-Path -LiteralPath $rollback.BackupPath -PathType Leaf)) {
            Remove-Item -LiteralPath $rollback.BackupPath -Force -ErrorAction SilentlyContinue
        }
        if (Test-Path -LiteralPath $stagedBinary) {
            Remove-Item -LiteralPath $stagedBinary -Force -ErrorAction SilentlyContinue
        }
        Write-InstallerLog 'Rackonte Agent installed and connected. Verify the machine appears in the dashboard.'
    } catch {
        $failure = $_
        Write-InstallerLog ("Installation failed: " + $failure.Exception.Message) 'ERROR'
        if ($rollback.BinaryReplaced -or $rollback.NewService -or $rollback.FreshConfig -or $rollback.ServicesStopped) {
            Write-InstallerLog 'Rolling back binary and service state.' 'WARN'
            # Stop both services before restoring the previous binary/key. A
            # successfully restarted new agent still locks monitoring-agent.exe
            # and previously caused a secondary "file in use" rollback error.
            try {
                [void](Stop-RackonteServiceIfRunning -Name $script:HelperServiceName)
                [void](Stop-RackonteServiceIfRunning -Name $script:ServiceName)
            } catch {
                Write-InstallerLog ("Rollback service stop failed: " + $_.Exception.Message) 'ERROR'
            }
            if (-not $rollback.AgentExisted -and ($rollback.NewService -or $rollback.FreshConfig -or $rollback.BinaryReplaced)) {
                # Fresh install failure: remove any partially registered
                # service, binary and fresh state through a non-running copy of
                # the agent (the work-dir artifact copy is not locked) and wait
                # for cleanup completion before restoring/returning.
                try {
                    $agentService = Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue
                    if (($null -ne $agentService -or $rollback.NewService -or $rollback.FreshConfig) -and (Test-Path -LiteralPath $script:BinaryPath -PathType Leaf)) {
                        $uninstaller = $script:BinaryPath
                        if (-not [string]::IsNullOrWhiteSpace($artifactFile) -and (Test-Path -LiteralPath $artifactFile -PathType Leaf)) {
                            $uninstaller = $artifactFile
                        }
                        $cleanupArgs = @('--config', $ConfigPath, 'service', 'uninstall')
                        $cleanupPurge = (-not $existingConfig)
                        if ($cleanupPurge) { $cleanupArgs += '--purge' }
                        $cleanup = Invoke-AgentProcess -FilePath $uninstaller -Arguments $cleanupArgs
                        if ($cleanup.ExitCode -ne 0) {
                            Write-InstallerLog ("Rollback service cleanup failed (exit code " + [string]$cleanup.ExitCode + "): " + (($cleanup.Stderr + ' ' + $cleanup.Stdout).Trim())) 'ERROR'
                        } else {
                            Wait-RackonteUninstallCompletion -PurgeData $cleanupPurge -ConfigPathToCheck $ConfigPath
                        }
                    }
                } catch {
                    Write-InstallerLog ("Rollback service cleanup failed: " + $_.Exception.Message) 'ERROR'
                }
            }
            if ($rollback.BinaryReplaced -or (Test-Path -LiteralPath $stagedBinary)) {
                try {
                    if (Test-Path -LiteralPath $stagedBinary) { Remove-Item -LiteralPath $stagedBinary -Force -ErrorAction SilentlyContinue }
                    if ($rollback.BinaryReplaced) {
                        if ($rollback.HadBinary -and (Test-Path -LiteralPath $rollback.BackupPath -PathType Leaf)) {
                            $restoreError = $null
                            for ($restoreAttempt = 0; $restoreAttempt -lt 20; $restoreAttempt++) {
                                try {
                                    if (Test-Path -LiteralPath $script:BinaryPath) {
                                        Remove-Item -LiteralPath $script:BinaryPath -Force -ErrorAction Stop
                                    }
                                    Copy-Item -LiteralPath $rollback.BackupPath -Destination $script:BinaryPath -Force -ErrorAction Stop
                                    $restoreError = $null
                                    break
                                } catch {
                                    $restoreError = $_
                                    Start-Sleep -Milliseconds 250
                                }
                            }
                            if ($null -ne $restoreError) { throw $restoreError }
                            Assert-NoReparsePoint -Path $script:BinaryPath -Label 'restored agent binary'
                            Set-ProtectedBinaryAcl -Path $script:BinaryPath
                            Remove-Item -LiteralPath $rollback.BackupPath -Force -ErrorAction SilentlyContinue
                        } elseif (-not $rollback.HadBinary) {
                            if (Test-Path -LiteralPath $script:BinaryPath) { Remove-Item -LiteralPath $script:BinaryPath -Force -ErrorAction SilentlyContinue }
                        }
                    }
                } catch {
                    Write-InstallerLog ("Rollback binary restore failed: " + $_.Exception.Message) 'ERROR'
                }
            }
            if (-not $rollback.AgentExisted -and $rollback.FreshConfig -and (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
                try { Remove-Item -LiteralPath $ConfigPath -Force -ErrorAction SilentlyContinue } catch { }
            }
            if ($rollback.CustomKeyWritten) {
                try {
                    $previousKeyBackup = Join-Path $workDir 'trusted-release-keys.previous'
                    if (Test-Path -LiteralPath $previousKeyBackup -PathType Leaf) {
                        $restoreKeyTemp = Join-Path $script:InstallDir ('.trusted-release-keys.' + [Guid]::NewGuid().ToString('N') + '.restore.tmp')
                        $restoreKeyBackup = Join-Path $script:InstallDir ('.trusted-release-keys.' + [Guid]::NewGuid().ToString('N') + '.restore.previous')
                        try {
                            Copy-Item -LiteralPath $previousKeyBackup -Destination $restoreKeyTemp -Force
                            Set-ProtectedBinaryAcl -Path $restoreKeyTemp -ServiceRights 'Read'
                            if (Test-Path -LiteralPath $script:TrustedReleaseKeysPath -PathType Leaf) {
                                [System.IO.File]::Replace($restoreKeyTemp, $script:TrustedReleaseKeysPath, $restoreKeyBackup)
                            } else {
                                [System.IO.File]::Move($restoreKeyTemp, $script:TrustedReleaseKeysPath)
                            }
                        } finally {
                            if (Test-Path -LiteralPath $restoreKeyTemp) { Remove-Item -LiteralPath $restoreKeyTemp -Force -ErrorAction SilentlyContinue }
                            if (Test-Path -LiteralPath $restoreKeyBackup) { Remove-Item -LiteralPath $restoreKeyBackup -Force -ErrorAction SilentlyContinue }
                        }
                        Set-ProtectedBinaryAcl -Path $script:TrustedReleaseKeysPath -ServiceRights 'Read'
                    } elseif (Test-Path -LiteralPath $script:TrustedReleaseKeysPath -PathType Leaf) {
                        Remove-Item -LiteralPath $script:TrustedReleaseKeysPath -Force -ErrorAction SilentlyContinue
                    }
                } catch {
                    Write-InstallerLog ("Rollback custom release key restore failed: " + $_.Exception.Message) 'ERROR'
                }
            }
            if ($rollback.AgentExisted) {
                foreach ($item in @(
                        @{ Name = $script:HelperServiceName; WasRunning = [bool]$rollback.HelperWasRunning },
                        @{ Name = $script:ServiceName; WasRunning = [bool]$rollback.AgentWasRunning })) {
                    if (-not $item.WasRunning) { continue }
                    try {
                        $service = Get-Service -Name $item.Name -ErrorAction SilentlyContinue
                        if ($null -ne $service -and $service.Status -eq 'Stopped') {
                            Start-Service -Name $item.Name -ErrorAction Stop
                        }
                    } catch {
                        Write-InstallerLog ("Rollback service restart failed for " + $item.Name + ": " + $_.Exception.Message) 'ERROR'
                    }
                }
            }
        }
        throw $failure
    } finally {
        $token = $null
        $script:Token = $null
        if (Test-Path -LiteralPath $workDir) {
            Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

try {
    Assert-Administrator
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    } catch {
        # PowerShell 7 uses the platform TLS stack.
    }
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        Add-Type -TypeDefinition $script:VerifierSource -ReferencedAssemblies 'System.Numerics' -ErrorAction Stop
    } else {
        try {
            Add-Type -TypeDefinition $script:VerifierSource -ErrorAction Stop
        } catch {
            Add-Type -TypeDefinition $script:VerifierSource -ReferencedAssemblies 'System.Numerics' -ErrorAction Stop
        }
    }
    Install-RackonteAgent
} catch {
    $message = $_.Exception.Message
    Write-Host ("Rackonte Agent installer failed: " + $message) -ForegroundColor Red
    exit 1
} finally {
    if ($null -ne $script:LogWriter) {
        try { $script:LogWriter.Dispose() } catch { }
        $script:LogWriter = $null
    }
}
exit 0
