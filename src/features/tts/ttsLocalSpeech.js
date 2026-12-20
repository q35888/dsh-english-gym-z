import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const WINDOWS_SPEECH_TIMEOUT_MS = 8000
const CLI_TIMEOUT_MS = 10_000
const SYSTEM_PROXY_TTL_MS = 30_000

let systemProxyCache = { value: null, expiresAt: 0 }

export function invalidateSystemProxyCache() {
  systemProxyCache = { value: null, expiresAt: 0 }
}

// Windows 离线合成脚本：按 WinRT OneCore -> .NET System.Speech -> COM SAPI 顺序回退。
// 文本经 stdin 以 Base64 传入，避免命令行注入、引号转义及 Windows 代码页乱码；
// stdout 仅输出二进制 WAV，所有错误写 stderr。
function buildWindowsSpeechScript({ accent = 'us', rate = 'normal' } = {}) {
  const langTag = accent === 'uk' ? 'en-GB' : 'en-US'
  const lcid = accent === 'uk' ? '809' : '409'
  const winrtRate = rate === 'slow' ? '0.8' : rate === 'fast' ? '1.15' : '1.0'
  const sapiRate = rate === 'slow' ? '-2' : rate === 'fast' ? '3' : '0'

  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$b64 = [Console]::In.ReadToEnd().Trim()
if ([string]::IsNullOrWhiteSpace($b64)) { [Console]::Error.WriteLine('empty input'); exit 1 }
$text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
$langTag = '${langTag}'
$lcid = '${lcid}'
$winrtRate = [double]${winrtRate}
$sapiRate = ${sapiRate}

function Test-WavBytes([byte[]]$bytes) {
  if ($null -eq $bytes -or $bytes.Length -lt 44) { return $false }
  return ($bytes[0] -eq 0x52 -and $bytes[1] -eq 0x49 -and $bytes[2] -eq 0x46 -and $bytes[3] -eq 0x46)
}

function Try-WinRt([string]$inputText) {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]
  $null = [Windows.Media.SpeechSynthesis.SpeechSynthesisStream, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]
  $null = [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType=WindowsRuntime]
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
  })[0]
  if ($null -eq $asTaskGeneric) { throw 'AsTask not found' }
  function Await-Op($op, $resultType) {
    $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
    $task.Wait()
    return $task.Result
  }
  $synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
  try {
    $voice = $null
    $fallbackVoice = $null
    foreach ($v in $synth.AllVoices) {
      if ($v.Language -ieq $langTag) { $voice = $v; break }
      if ($null -eq $fallbackVoice -and $v.Language -ilike 'en-*') { $fallbackVoice = $v }
    }
    if ($null -eq $voice) { $voice = $fallbackVoice }
    if ($null -ne $voice) { $synth.Voice = $voice }
    if ($null -ne $synth.Options) { $synth.Options.SpeakingRate = $winrtRate }
    $streamOp = $synth.SynthesizeTextToStreamAsync($inputText)
    $stream = Await-Op $streamOp ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
    $size = [uint32]$stream.Size
    if ($size -lt 44) { throw 'empty winrt stream' }
    $input = $stream.GetInputStreamAt(0)
    $reader = New-Object Windows.Storage.Streams.DataReader($input)
    $null = Await-Op ($reader.LoadAsync($size)) ([uint32])
    $bytes = New-Object byte[] $size
    $reader.ReadBytes($bytes)
    if (-not (Test-WavBytes $bytes)) { throw 'invalid winrt wav' }
    $outStream = [Console]::OpenStandardOutput()
    $outStream.Write($bytes, 0, $bytes.Length)
    $outStream.Flush()
  } finally {
    if ($null -ne $synth) { $synth.Dispose() }
  }
}

function Try-SystemSpeech([string]$inputText) {
  Add-Type -AssemblyName System.Speech
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $ms = New-Object System.IO.MemoryStream
  try {
    $voice = $null
    $fallbackVoice = $null
    foreach ($v in $synth.GetInstalledVoices()) {
      if (-not $v.Enabled -or $null -eq $v.VoiceInfo -or $null -eq $v.VoiceInfo.Culture) { continue }
      $name = $v.VoiceInfo.Culture.Name
      if ($name -ieq $langTag) { $voice = $v; break }
      if ($null -eq $fallbackVoice -and $name -ilike 'en-*') { $fallbackVoice = $v }
    }
    if ($null -eq $voice) { $voice = $fallbackVoice }
    if ($null -ne $voice) { $synth.SelectVoice($voice.VoiceInfo.Name) }
    $synth.Rate = $sapiRate
    $synth.SetOutputToWaveStream($ms)
    $synth.Speak($inputText)
    $bytes = $ms.ToArray()
    if (-not (Test-WavBytes $bytes)) { throw 'invalid system.speech wav' }
    $outStream = [Console]::OpenStandardOutput()
    $outStream.Write($bytes, 0, $bytes.Length)
    $outStream.Flush()
  } finally {
    $synth.Dispose()
    $ms.Dispose()
  }
}

function Try-SapiCom([string]$inputText) {
  $tmp = [System.IO.Path]::GetTempFileName()
  try {
    $stream = New-Object -ComObject SAPI.SpFileStream
    $format = New-Object -ComObject SAPI.SpAudioFormat
    $format.Type = 22
    $stream.Format = $format
    $stream.Open($tmp, 3, $false)
    $voice = New-Object -ComObject SAPI.SpVoice
    $match = $voice.GetVoices() | Where-Object {
      $_.GetAttribute('Language') -match $lcid
    } | Select-Object -First 1
    if ($null -ne $match) { $voice.Voice = $match }
    $voice.Rate = $sapiRate
    $voice.AudioOutputStream = $stream
    $null = $voice.Speak($inputText)
    $stream.Close()
    $bytes = [System.IO.File]::ReadAllBytes($tmp)
    if (-not (Test-WavBytes $bytes)) { throw 'invalid sapi wav' }
    $outStream = [Console]::OpenStandardOutput()
    $outStream.Write($bytes, 0, $bytes.Length)
    $outStream.Flush()
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
}

$errs = @()
foreach ($fn in @('Try-WinRt', 'Try-SystemSpeech', 'Try-SapiCom')) {
  try {
    & $fn $text
    exit 0
  } catch {
    $errs += ($fn + ': ' + $_.Exception.Message)
  }
}
[Console]::Error.WriteLine(($errs -join '; '))
exit 1
`.trim()
}

function encodePowerShellCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64')
}

function isPathLike(candidate) {
  return candidate.includes('/') || candidate.includes('\\') || path.isAbsolute(candidate)
}

function defaultCheckExecutable(filePath) {
  const mode = process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK
  fs.accessSync(filePath, mode)
}

function getPathValue(env, isWin) {
  if (!env) return ''
  if (!isWin) return env.PATH || ''
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path')
  return key ? env[key] || '' : ''
}

function getPathExts(env, isWin) {
  if (!isWin) return ['']
  const key = Object.keys(env || {}).find((k) => k.toLowerCase() === 'pathext')
  const raw = (key && env[key]) || '.COM;.EXE;.BAT;.CMD'
  return raw
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
}

function listWindowsPythonEdgeCandidates(pathApi, baseDir, readdirSync = fs.readdirSync) {
  if (!baseDir) return []
  const out = []
  try {
    for (const entry of readdirSync(baseDir)) {
      if (!/^python/i.test(entry)) continue
      const scriptsDir = pathApi.join(baseDir, entry, 'Scripts')
      out.push(pathApi.join(scriptsDir, 'edge-tts.exe'))
      out.push(pathApi.join(scriptsDir, 'edge-tts.cmd'))
    }
  } catch {
    /* 目录不存在时忽略 */
  }
  return out
}

/**
 * 跨平台可执行文件解析：支持 POSIX 与 Windows 反斜杠路径及 PATH/PATHEXT 查找。
 * 未验证存在时返回空串，绝不盲目返回不存在的裸命令名。
 */
export function resolveExecutable(
  candidates,
  {
    platform = process.platform,
    env = process.env,
    accessSync = defaultCheckExecutable,
    readdirSync = fs.readdirSync,
  } = {},
) {
  const isWin = platform === 'win32'
  const pathApi = isWin ? path.win32 : path.posix
  const pathExts = getPathExts(env, isWin)

  const exists = (p) => {
    if (!p) return false
    try {
      accessSync(p)
      return true
    } catch {
      return false
    }
  }

  for (const raw of candidates) {
    const item = String(raw || '').trim()
    if (!item) continue

    if (isPathLike(item)) {
      if (exists(item)) return item
      // Windows 上若未写扩展名，按 PATHEXT 补全探测
      if (isWin && !pathApi.extname(item)) {
        for (const ext of pathExts) {
          if (exists(`${item}${ext}`)) return `${item}${ext}`
          if (exists(`${item}${ext.toLowerCase()}`)) return `${item}${ext.toLowerCase()}`
        }
      }
      continue
    }

    const pathEnv = getPathValue(env, isWin)
    const sep = isWin ? ';' : ':'
    const dirs = pathEnv.split(sep).filter(Boolean)
    for (const dir of dirs) {
      if (isWin) {
        for (const ext of pathExts) {
          const full = pathApi.join(dir, `${item}${ext}`)
          if (exists(full)) return full
          const lower = pathApi.join(dir, `${item}${ext.toLowerCase()}`)
          if (exists(lower)) return lower
        }
      } else {
        const full = pathApi.join(dir, item)
        if (exists(full)) return full
      }
    }
  }
  return ''
}

export function findEdgeTtsBin({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
  accessSync = defaultCheckExecutable,
  readdirSync = fs.readdirSync,
} = {}) {
  const isWin = platform === 'win32'
  const pathApi = isWin ? path.win32 : path.posix
  const home = homedir || ''

  const candidates = []
  if (env?.EDGE_TTS_BIN) candidates.push(env.EDGE_TTS_BIN)

  if (isWin) {
    if (home) {
      candidates.push(pathApi.join(home, '.local', 'bin', 'edge-tts.exe'))
      candidates.push(pathApi.join(home, '.local', 'bin', 'edge-tts.cmd'))
      candidates.push(pathApi.join(home, 'pipx', 'venvs', 'edge-tts', 'Scripts', 'edge-tts.exe'))
      candidates.push(pathApi.join(home, 'scoop', 'shims', 'edge-tts.exe'))
      candidates.push(pathApi.join(home, 'scoop', 'shims', 'edge-tts.cmd'))
    }
    if (env?.LOCALAPPDATA) {
      candidates.push(pathApi.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'edge-tts.exe'))
      candidates.push(
        ...listWindowsPythonEdgeCandidates(pathApi, pathApi.join(env.LOCALAPPDATA, 'Programs', 'Python'), readdirSync),
      )
    }
    if (env?.APPDATA) {
      candidates.push(
        ...listWindowsPythonEdgeCandidates(pathApi, pathApi.join(env.APPDATA, 'Python'), readdirSync),
      )
    }
    if (env?.ProgramData) {
      candidates.push(pathApi.join(env.ProgramData, 'chocolatey', 'bin', 'edge-tts.exe'))
    }
  } else {
    if (home) {
      candidates.push(pathApi.join(home, '.local', 'bin', 'edge-tts'))
      candidates.push(pathApi.join(home, '.local', 'pipx', 'venvs', 'edge-tts', 'bin', 'edge-tts'))
    }
    candidates.push('/opt/homebrew/bin/edge-tts', '/usr/local/bin/edge-tts', '/usr/bin/edge-tts')
  }

  candidates.push('edge-tts')
  return resolveExecutable(candidates, { platform, env, accessSync, readdirSync })
}

export { buildWindowsSpeechScript }

export function findPowerShellBin({
  platform = process.platform,
  env = process.env,
  accessSync = defaultCheckExecutable,
} = {}) {
  if (platform !== 'win32') return ''
  const sysRoot = env?.SystemRoot || env?.SYSTEMROOT || 'C:\\Windows'
  return resolveExecutable(
    [
      path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      'powershell.exe',
    ],
    { platform, env, accessSync },
  )
}

export function findSayBin(opts = {}) {
  if ((opts.platform || process.platform) !== 'darwin') return ''
  return resolveExecutable(['/usr/bin/say', 'say'], opts)
}

export function findAfconvertBin(opts = {}) {
  if ((opts.platform || process.platform) !== 'darwin') return ''
  return resolveExecutable(['/usr/bin/afconvert', 'afconvert'], opts)
}

/** 校验 WAV 头（RIFF + WAVE），防止子进程异常输出污染音频。 */
export function isWavBuffer(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 44 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  )
}

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout
        err.stderr = stderr
        return reject(err)
      }
      resolve({ stdout, stderr })
    })
    if (typeof opts.stdinText === 'string') {
      child.stdin?.on('error', () => {})
      child.stdin?.end(opts.stdinText, 'ascii')
    }
  })
}

const WIN_BATCH_UNSAFE_RE = /[\0\r\n%"^&|<>]/

/** 校验 Windows 批处理参数，拒绝控制符与 cmd.exe 元字符以防止命令注入。 */
export function buildWinBatchArgs(bin, args = []) {
  const items = [bin, ...args].map((item) => String(item))
  for (const item of items) {
    if (WIN_BATCH_UNSAFE_RE.test(item)) {
      throw new Error('Windows batch argument contains unsafe characters')
    }
  }
  const quoted = items.map((a) => `"${a}"`).join(' ')
  return ['/d', '/s', '/v:off', '/c', `"${quoted}"`]
}

/** 安全执行外部 CLI：Windows 下对 .cmd/.bat 走 ComSpec 包装避免 Node 22+ EINVAL。 */
export async function execCliFile(
  bin,
  args,
  { timeoutMs = CLI_TIMEOUT_MS, env = process.env, signal, platform = process.platform } = {},
) {
  const isWinBatch = platform === 'win32' && /\.(cmd|bat)$/i.test(bin)
  if (isWinBatch) {
    const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe'
    const batchArgs = buildWinBatchArgs(bin, args)
    return execFileAsync(comspec, batchArgs, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      ...(signal ? { signal } : {}),
    })
  }
  return execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    ...(signal ? { signal } : {}),
  })
}

/** Windows 原生离线语音合成（WinRT OneCore -> System.Speech -> SAPI COM）。 */
export async function synthesizeWithWindowsSpeech({
  text,
  accent = 'us',
  rate = 'normal',
  powershellBin = null,
  timeoutMs = WINDOWS_SPEECH_TIMEOUT_MS,
  runPowerShell = null,
} = {}) {
  const bin = powershellBin !== null ? powershellBin : findPowerShellBin()
  if (!bin) throw new Error('Windows PowerShell unavailable')

  const script = buildWindowsSpeechScript({ accent, rate })
  const encoded = encodePowerShellCommand(script)
  const stdinText = Buffer.from(String(text || ''), 'utf8').toString('base64')
  const args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded]

  if (runPowerShell) {
    const stdout = await runPowerShell({ bin, args, stdinText, timeoutMs })
    if (!isWavBuffer(stdout) || stdout.length < 128) {
      throw new Error('Windows speech returned invalid audio')
    }
    return { buffer: stdout, contentType: 'audio/wav', engine: 'windows-speech' }
  }

  const { stdout } = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'buffer',
    windowsHide: true,
    stdinText,
  })
  if (!isWavBuffer(stdout) || stdout.length < 128) {
    throw new Error('Windows speech returned invalid audio')
  }
  return { buffer: stdout, contentType: 'audio/wav', engine: 'windows-speech' }
}

/** macOS 原生离线语音合成（say + afconvert）。 */
export async function synthesizeWithMacSay({
  text,
  accent,
  rate,
  sayBin,
  afconvertBin,
  tmpPath,
  timeoutMs = CLI_TIMEOUT_MS,
}) {
  if (!sayBin || process.platform !== 'darwin') {
    throw new Error('macOS say unavailable')
  }
  const voice = accent === 'uk' ? 'Daniel' : 'Samantha'
  const rateArg = rate === 'slow' ? '125' : rate === 'fast' ? '205' : '175'
  const aiffPath = `${tmpPath}.aiff`
  const m4aPath = `${tmpPath}.m4a`
  try {
    // '--' 阻止以 '-' 开头的文本被 macOS say 当作命令行选项解析。
    await execFileAsync(sayBin, ['-v', voice, '-r', rateArg, '-o', aiffPath, '--', text], {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    })
    if (afconvertBin) {
      try {
        await execFileAsync(afconvertBin, ['-f', 'm4af', '-d', 'aac', aiffPath, m4aPath], {
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
        })
        const buf = fs.readFileSync(m4aPath)
        if (!buf || buf.length < 128) throw new Error('afconvert returned empty audio')
        return { buffer: buf, contentType: 'audio/mp4', engine: 'macos-say' }
      } catch {
        const buf = fs.readFileSync(aiffPath)
        if (!buf || buf.length < 128) throw new Error('say returned empty audio')
        return { buffer: buf, contentType: 'audio/aiff', engine: 'macos-say' }
      }
    }
    const buf = fs.readFileSync(aiffPath)
    if (!buf || buf.length < 128) throw new Error('say returned empty audio')
    return { buffer: buf, contentType: 'audio/aiff', engine: 'macos-say' }
  } finally {
    try {
      if (fs.existsSync(aiffPath)) fs.unlinkSync(aiffPath)
    } catch {
      /* ignore */
    }
    try {
      if (fs.existsSync(m4aPath)) fs.unlinkSync(m4aPath)
    } catch {
      /* ignore */
    }
  }
}

function normalizeProxyUrl(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s
  return `http://${s}`
}

/** 解析 Windows 注册表 Internet Settings 中的系统代理配置。 */
export function parseWindowsProxyRegistry(stdout) {
  const values = {}
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\w+)\s+REG_\w+\s+(.+?)\s*$/)
    if (m) values[m[1].toLowerCase()] = m[2].trim()
  }
  if (values.proxyenable !== '0x1' && values.proxyenable !== '1') return null
  const server = values.proxyserver || ''
  if (!server) return null
  let chosen = server
  if (server.includes('=')) {
    const map = {}
    for (const seg of server.split(';')) {
      const idx = seg.indexOf('=')
      if (idx > 0) map[seg.slice(0, idx).trim().toLowerCase()] = seg.slice(idx + 1).trim()
    }
    chosen = map.https || map.http || ''
  }
  const url = normalizeProxyUrl(chosen)
  return url ? { url, noProxy: values.proxyoverride || '' } : null
}

/** 解析 macOS `scutil --proxy` 输出。 */
export function parseMacScutilProxy(stdout) {
  const values = {}
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/)
    if (m) values[m[1]] = m[2].trim()
  }
  const host = (values.HTTPSEnable === '1' && values.HTTPSProxy)
    ? values.HTTPSProxy
    : (values.HTTPEnable === '1' && values.HTTPProxy)
      ? values.HTTPProxy
      : ''
  const port = (values.HTTPSEnable === '1' && values.HTTPSPort)
    ? values.HTTPSPort
    : (values.HTTPEnable === '1' && values.HTTPPort)
      ? values.HTTPPort
      : ''
  if (!host || !port) return null
  const exceptions = []
  let inExceptions = false
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (/ExceptionsList\s*:\s*<array>/.test(line)) {
      inExceptions = true
      continue
    }
    if (inExceptions) {
      const m = line.match(/^\s*(\d+)\s*:\s*(.+?)\s*$/)
      if (!m) {
        if (/^\s*\}/.test(line)) inExceptions = false
        continue
      }
      const rule = m[2].trim().replace(/^\*\./, '.')
      if (rule && !rule.includes('*')) exceptions.push(rule)
    }
  }
  return { url: normalizeProxyUrl(`${host}:${port}`), noProxy: exceptions.join(',') }
}

/**
 * 跨平台系统代理探测：当 GUI 进程未继承 HTTPS_PROXY 环境变量时，
 * 自动读取 Windows 系统代理注册表或 macOS scutil 配置，并做短时缓存。
 */
export async function detectSystemProxy({
  platform = process.platform,
  env = process.env,
  now = Date.now,
  timeoutMs = 1200,
} = {}) {
  const ts = now()
  if (systemProxyCache.expiresAt > ts && systemProxyCache.platform === platform) {
    return systemProxyCache.value
  }

  let detected = null
  try {
    if (platform === 'win32') {
      const sysRoot = env?.SystemRoot || env?.SYSTEMROOT || 'C:\\Windows'
      const regBin = path.win32.join(sysRoot, 'System32', 'reg.exe')
      const { stdout } = await execFileAsync(
        regBin,
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true },
      )
      detected = parseWindowsProxyRegistry(stdout)
    } else if (platform === 'darwin') {
      const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--proxy'], {
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      })
      detected = parseMacScutilProxy(stdout)
    }
  } catch {
    detected = null
  }

  systemProxyCache = {
    platform,
    value: detected,
    expiresAt: ts + SYSTEM_PROXY_TTL_MS,
  }
  return detected
}
