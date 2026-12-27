import { defineConfig } from 'vite';
import WebSocket from 'ws';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

const CDP_HOST = 'http://127.0.0.1:9222';
const APP_ORIGIN = 'http://localhost:5173';
const SCREEN_TMP_PATH = path.join(os.tmpdir(), 'jarvis-screen.jpg');

const BUDGET_RTF = `{\\rtf1\\ansi\\ansicpg1252\\deff0
{\\fonttbl{\\f0\\fmodern\\fcharset0 Menlo;}}
\\viewkind4\\uc1\\pard\\f0\\fs56 Monthly budget\\par
Rent 12,000\\par
Food 6,500\\par
Travel 2,300\\par
Internet 999\\par
Total 21,799\\par
}
`;

const ALLOWED_APPS = {
  textedit: 'TextEdit',
  notes: 'Notes',
  safari: 'Safari',
  finder: 'Finder',
  calculator: 'Calculator',
};

const WIN_APP_MAP = {
  TextEdit: () => {
    const wordpad = 'C:\\Program Files\\Windows NT\\Accessories\\wordpad.exe';
    return fs.existsSync(wordpad) ? [wordpad, []] : ['notepad.exe', []];
  },
  Notes: () => ['notepad.exe', []],
  Safari: () => {
    const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    return fs.existsSync(edge) ? [edge, []] : ['msedge.exe', []];
  },
  Finder: () => ['explorer.exe', []],
  Calculator: () => ['calc.exe', []],
};

function resolveDesktopDir() {
  const home = os.homedir();
  const oneDriveDesktop = path.join(home, 'OneDrive', 'Desktop');
  const plainDesktop = path.join(home, 'Desktop');
  if (fs.existsSync(oneDriveDesktop)) return oneDriveDesktop;
  return plainDesktop;
}

function ensureBudgetFile() {
  const budgetPath = path.join(resolveDesktopDir(), 'budget.rtf');
  if (!fs.existsSync(budgetPath)) {
    fs.mkdirSync(path.dirname(budgetPath), { recursive: true });
    fs.writeFileSync(budgetPath, BUDGET_RTF, 'utf8');
  }
  return budgetPath;
}

let captureInFlight = null;

async function captureScreenOnce() {
  if (captureInFlight) return captureInFlight;
  captureInFlight = (async () => {
    if (process.platform === 'darwin') {
      await execFileAsync('screencapture', ['-x', '-D', '1', '-t', 'jpg', SCREEN_TMP_PATH], {
        timeout: 8000,
      });
      await execFileAsync('sips', ['--resampleWidth', '1280', SCREEN_TMP_PATH], {
        timeout: 8000,
      });
      return SCREEN_TMP_PATH;
    }

    if (process.platform === 'win32') {
      const escapedOut = SCREEN_TMP_PATH.replace(/'/g, "''");
      const psScript = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class JarvisDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[JarvisDpi]::SetProcessDPIAware() | Out-Null
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$g.Dispose()
$targetW = 1280
$targetH = [Math]::Max(1, [int][Math]::Round($bounds.Height * ($targetW / $bounds.Width)))
$scaled = New-Object System.Drawing.Bitmap $targetW, $targetH
$sg = [System.Drawing.Graphics]::FromImage($scaled)
$sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$sg.DrawImage($bmp, 0, 0, $targetW, $targetH)
$sg.Dispose()
$bmp.Dispose()
$scaled.Save('${escapedOut}', [System.Drawing.Imaging.ImageFormat]::Jpeg)
$scaled.Dispose()
`;
      await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], {
        timeout: 8000,
      });
      return SCREEN_TMP_PATH;
    }

    throw new Error('Screen capture is not supported on this OS');
  })().finally(() => {
    captureInFlight = null;
  });
  return captureInFlight;
}

async function openAllowedTarget({ kind, name }) {
  const key = String(name || '').trim().toLowerCase();

  if (kind === 'app') {
    const canonical = ALLOWED_APPS[key];
    if (!canonical) {
      throw new Error(`App "${name}" is not in the allowlist`);
    }
    if (process.platform === 'darwin') {
      await execFileAsync('open', ['-a', canonical]);
      return { opened: canonical };
    }
    if (process.platform === 'win32') {
      const [bin, args] = WIN_APP_MAP[canonical]();
      execFile(bin, args, { detached: true, stdio: 'ignore' }).unref();
      return { opened: canonical };
    }
    throw new Error('Unsupported OS for open_app');
  }

  if (kind === 'file') {
    if (key !== 'budget' && key !== 'budget.rtf') {
      throw new Error(`File "${name}" is not in the allowlist`);
    }
    const filePath = ensureBudgetFile();
    if (process.platform === 'darwin') {
      await execFileAsync('open', [filePath]);
      return { opened: filePath };
    }
    if (process.platform === 'win32') {
      execFile('explorer.exe', [filePath], { detached: true, stdio: 'ignore' }).unref();
      return { opened: filePath };
    }
    throw new Error('Unsupported OS for open_file');
  }

  throw new Error('Invalid open kind');
}

async function activateJarvisWindowFallback() {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('pgrep', ['-f', '.jarvis-chrome']);
      const pids = stdout
        .split(/\s+/)
        .map(s => Number(s.trim()))
        .filter(n => Number.isInteger(n) && n > 0);
      for (const pid of pids) {
        try {
          await execFileAsync('osascript', [
            '-e',
            `tell application "System Events" to set frontmost of every process whose unix id is ${pid} to true`,
          ]);
          return true;
        } catch {}
      }
    } catch {}
    return false;
  }

  if (process.platform === 'win32') {
    const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class JarvisWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
}
"@
$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -eq 'chrome.exe' -and $_.CommandLine -like '*.jarvis-chrome*' }
foreach ($p in $procs) {
  $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
  if ($gp -and $gp.MainWindowHandle -ne 0) {
    [JarvisWin]::ShowWindowAsync($gp.MainWindowHandle, 3) | Out-Null
    [JarvisWin]::SetForegroundWindow($gp.MainWindowHandle) | Out-Null
  }
}
`;
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], { timeout: 4000 });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function jarvisHelperPlugin() {
  return {
    name: 'jarvis-helper',
    apply: 'serve',
    configureServer(server) {
      let cdpWs = null;
      let connecting = false;
      let closed = false;
      let retryTimer = null;
      let nextId = 1;
      const pending = new Map();
      let bootedThisLoad = false;
      let bootInFlight = false;
      let screenOk = false;

      // Ensure budget.rtf exists and run one test screen capture at startup
      try {
        ensureBudgetFile();
      } catch {}

      const initialScreenCheck = captureScreenOnce()
        .then(() => {
          screenOk = true;
        })
        .catch(() => {
          screenOk = false;
        });

      server.middlewares.use('/jarvis/screen', async (req, res) => {
        try {
          const jpgPath = await captureScreenOnce();
          screenOk = true;
          const bytes = await fs.promises.readFile(jpgPath);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'image/jpeg');
          res.setHeader('Cache-Control', 'no-store');
          res.end(bytes);
        } catch {
          screenOk = false;
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: false, error: 'Screen capture failed' }));
        }
      });

      const clearRetry = () => {
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
      };

      const scheduleReconnect = () => {
        if (closed || retryTimer) return;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          connect();
        }, 1000);
      };

      const rejectAllPending = reason => {
        for (const { reject } of pending.values()) {
          reject(new Error(reason));
        }
        pending.clear();
      };

      const sendTo = (ws, method, params = {}) =>
        new Promise((resolve, reject) => {
          if (!ws || ws.readyState !== WebSocket.OPEN) {
            reject(new Error('DevTools socket is not open'));
            return;
          }
          const id = nextId++;
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });

      const cdpSend = (method, params = {}) => sendTo(cdpWs, method, params);

      let gmailTargetId = null;

      const listTargets = async () => {
        const res = await fetch(`${CDP_HOST}/json/list`, { signal: AbortSignal.timeout(1000) });
        const targets = await res.json();
        return Array.isArray(targets) ? targets : [];
      };

      const findGmailTarget = async () => {
        const targets = await listTargets();
        if (gmailTargetId) {
          const match = targets.find(t => t.id === gmailTargetId && t.type === 'page');
          if (match) return match;
        }
        const byUrl = targets.find(
          t =>
            t.type === 'page' &&
            typeof t.url === 'string' &&
            (t.url.startsWith('https://mail.google.com') || t.url.includes('accounts.google.com')),
        );
        if (byUrl) {
          gmailTargetId = byUrl.id;
          return byUrl;
        }
        return null;
      };

      const withTargetWs = async (target, fn) => {
        if (!target?.webSocketDebuggerUrl) throw new Error('Target debugger URL unavailable');
        const tws = new WebSocket(target.webSocketDebuggerUrl);
        let msgId = 1;
        const tPending = new Map();
        await new Promise((resolve, reject) => {
          tws.once('open', resolve);
          tws.once('error', reject);
        });
        tws.on('message', raw => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.id && tPending.has(msg.id)) {
              const { resolve, reject } = tPending.get(msg.id);
              tPending.delete(msg.id);
              if (msg.error) reject(new Error(msg.error.message));
              else resolve(msg.result);
            }
          } catch {}
        });
        const send = (method, params = {}) =>
          new Promise((resolve, reject) => {
            if (tws.readyState !== WebSocket.OPEN) {
              reject(new Error('Target socket closed'));
              return;
            }
            const id = msgId++;
            tPending.set(id, { resolve, reject });
            tws.send(JSON.stringify({ id, method, params }));
          });
        try {
          return await fn(send);
        } finally {
          tws.close();
        }
      };

      const ensureGmailWindow = async () => {
        let target = await findGmailTarget();
        if (!target) {
          const created = await withBrowserWs(send =>
            send('Target.createTarget', {
              url: 'https://mail.google.com',
              newWindow: true,
            }),
          );
          gmailTargetId = created?.targetId || null;
          for (let i = 0; i < 20; i++) {
            await new Promise(r => setTimeout(r, 150));
            const targets = await listTargets();
            target = targets.find(t => t.id === gmailTargetId) || (await findGmailTarget());
            if (target?.webSocketDebuggerUrl) break;
          }
        }
        if (!target) throw new Error('Could not open Gmail window');

        try {
          await withBrowserWs(async send => {
            const win = await send('Browser.getWindowForTarget', { targetId: target.id });
            if (win?.windowId) {
              await send('Browser.setWindowBounds', {
                windowId: win.windowId,
                bounds: { windowState: 'normal' },
              });
            }
          });
        } catch {}

        await withTargetWs(target, async send => {
          await send('Page.enable');
          await send('Page.bringToFront');
          for (let i = 0; i < 25; i++) {
            const ready = await send('Runtime.evaluate', {
              expression: 'document.readyState',
              returnByValue: true,
            });
            if (ready?.result?.value === 'complete') break;
            await new Promise(r => setTimeout(r, 200));
          }
        });

        // Re-fetch target in case URL redirected (e.g. to accounts.google.com)
        const refreshed = (await listTargets()).find(t => t.id === target.id) || target;
        return refreshed;
      };

      const checkGmailNeedsLogin = async target => {
        return withTargetWs(target, async send => {
          const res = await send('Runtime.evaluate', {
            expression: `(() => {
              const href = location.href || '';
              if (href.includes('accounts.google.com')) return true;
              if (document.querySelector('#identifierId, input[type="password"], form[action*="signin"]')) return true;
              return false;
            })()`,
            returnByValue: true,
          });
          return Boolean(res?.result?.value);
        });
      };

      const withBrowserWs = async fn => {
        const res = await fetch(`${CDP_HOST}/json/version`, { signal: AbortSignal.timeout(800) });
        const info = await res.json();
        if (!info.webSocketDebuggerUrl) throw new Error('No browser debugger URL');
        const bws = new WebSocket(info.webSocketDebuggerUrl);
        let msgId = 1;
        const bPending = new Map();
        await new Promise((resolve, reject) => {
          bws.once('open', resolve);
          bws.once('error', reject);
        });
        bws.on('message', raw => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.id && bPending.has(msg.id)) {
              const { resolve, reject } = bPending.get(msg.id);
              bPending.delete(msg.id);
              if (msg.error) reject(new Error(msg.error.message));
              else resolve(msg.result);
            }
          } catch {}
        });
        const send = (method, params = {}) =>
          new Promise((resolve, reject) => {
            const id = msgId++;
            bPending.set(id, { resolve, reject });
            bws.send(JSON.stringify({ id, method, params }));
          });
        try {
          return await fn(send);
        } finally {
          bws.close();
        }
      };

      const grantPermissions = async () => {
        const params = {
          origin: APP_ORIGIN,
          permissions: ['audioCapture', 'videoCapture'],
        };
        try {
          await cdpSend('Browser.grantPermissions', params);
          return true;
        } catch {
          try {
            await withBrowserWs(send => send('Browser.grantPermissions', params));
            return true;
          } catch {
            return false;
          }
        }
      };

      const waitForBootFn = async () => {
        for (let i = 0; i < 30; i++) {
          if (closed || !cdpWs || cdpWs.readyState !== WebSocket.OPEN) return false;
          const res = await cdpSend('Runtime.evaluate', {
            expression: "typeof window.jarvisBoot === 'function'",
            returnByValue: true,
          });
          if (res?.result?.value === true) return true;
          await new Promise(r => setTimeout(r, 150));
        }
        return false;
      };

      const printChecklist = status => {
        const screenFix =
          process.platform === 'darwin'
            ? 'Allow Terminal in System Settings → Privacy & Security → Screen & System Audio Recording, then restart Terminal.'
            : 'Check display capture permissions in system settings, then restart Jarvis.';

        const items = [
          { ok: true, label: 'Jarvis window open' },
          {
            ok: Boolean(status?.mic),
            label: 'microphone',
            fix: 'Connect a microphone or allow microphone access in your system settings, then reload.',
          },
          {
            ok: Boolean(status?.camera),
            label: 'camera',
            fix: 'Connect a camera or allow camera access in your system settings, then reload.',
          },
          {
            ok: Boolean(status?.hasKey),
            label: 'API key found',
            fix: 'Paste your Gemini API key into gemini-key.txt and save the file.',
          },
          {
            ok: Boolean(status?.wakeWord),
            label: 'wake word',
            fix: 'Open Jarvis in Google Chrome so the built-in speech recognizer can listen for "Hi Jarvis".',
          },
          {
            ok: screenOk,
            label: 'screen',
            fix: screenFix,
          },
        ];

        console.log('\nJarvis ready checklist:');
        for (const item of items) {
          if (item.ok) {
            console.log(`  ✓ ${item.label}`);
          } else {
            console.log(`  ✗ ${item.label} — ${item.fix}`);
          }
        }
        console.log('');
      };

      const bootPage = async () => {
        if (closed || bootInFlight || bootedThisLoad) return;
        bootedThisLoad = true;
        bootInFlight = true;
        try {
          const granted = await grantPermissions();
          if (!granted) {
            console.log('✗ permissions — Could not grant microphone and camera permissions; try restarting Jarvis.');
          }
          const ready = await waitForBootFn();
          if (!ready) {
            console.log('✗ Jarvis window open — The page did not finish loading; try reloading the Jarvis window.');
            return;
          }
          const evalRes = await cdpSend('Runtime.evaluate', {
            expression: 'window.jarvisBoot()',
            userGesture: true,
            awaitPromise: true,
            returnByValue: true,
          });
          if (evalRes?.exceptionDetails) {
            console.log('✗ Jarvis boot — Something went wrong starting the page; try reloading the Jarvis window.');
            return;
          }
          await initialScreenCheck;
          printChecklist(evalRes?.result?.value || {});
        } catch {
          bootedThisLoad = false;
        } finally {
          bootInFlight = false;
        }
      };

      // Extensible helper action handlers triggered from the page via import.meta.hot.send('jarvis:action', ...)
      const actions = {
        gesture: async ({ expr }) => {
          if (typeof expr !== 'string' || !expr.trim()) return { ok: false };
          if (!cdpWs || cdpWs.readyState !== WebSocket.OPEN) return { ok: false };
          const evalRes = await cdpSend('Runtime.evaluate', {
            expression: expr,
            userGesture: true,
            awaitPromise: true,
            returnByValue: true,
          });
          return { ok: !evalRes?.exceptionDetails, value: evalRes?.result?.value };
        },
        screen: async () => {
          await captureScreenOnce();
          screenOk = true;
          return { ok: true, url: '/jarvis/screen' };
        },
        open: async ({ kind, name }) => {
          const result = await openAllowedTarget({ kind, name });
          return { ok: true, ...result };
        },
        come_back: async () => {
          if (cdpWs && cdpWs.readyState === WebSocket.OPEN) {
            try {
              await cdpSend('Page.bringToFront');
            } catch {}
            try {
              await withBrowserWs(async send => {
                const targetsRes = await send('Target.getTargets');
                const pageTarget = (targetsRes?.targetInfos || []).find(
                  t => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith(APP_ORIGIN),
                );
                if (pageTarget?.targetId) {
                  const win = await send('Browser.getWindowForTarget', { targetId: pageTarget.targetId });
                  if (win?.windowId) {
                    await send('Browser.setWindowBounds', {
                      windowId: win.windowId,
                      bounds: { windowState: 'fullscreen' },
                    });
                  }
                }
              });
            } catch {}
            try {
              const focusRes = await cdpSend('Runtime.evaluate', {
                expression: 'document.hasFocus()',
                returnByValue: true,
              });
              if (focusRes?.result?.value === true) {
                return { ok: true };
              }
            } catch {}
          }
          await activateJarvisWindowFallback();
          if (cdpWs && cdpWs.readyState === WebSocket.OPEN) {
            try {
              await cdpSend('Page.bringToFront');
            } catch {}
          }
          return { ok: true };
        },
        gmail_open: async () => {
          const target = await ensureGmailWindow();
          const needsLogin = await checkGmailNeedsLogin(target);
          return { ok: true, needsLogin };
        },
        gmail_write: async ({ to, subject, body }) => {
          const target = await ensureGmailWindow();
          const needsLogin = await checkGmailNeedsLogin(target);
          if (needsLogin) {
            return { ok: false, needsLogin: true };
          }
          const url = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to || '')}&su=${encodeURIComponent(subject || '')}&body=${encodeURIComponent(body || '')}`;
          const writeStatus = await withTargetWs(target, async send => {
            await send('Page.enable');
            await send('Page.bringToFront');
            await send('Page.navigate', { url });
            for (let i = 0; i < 30; i++) {
              await new Promise(r => setTimeout(r, 250));
              const check = await send('Runtime.evaluate', {
                expression: `(() => {
                  if (location.href.includes('accounts.google.com')) return 'login';
                  const subj = document.querySelector('input[name="subjectbox"]');
                  const body = document.querySelector('div[role="textbox"][contenteditable="true"]');
                  if (subj && body) return 'ready';
                  return 'loading';
                })()`,
                returnByValue: true,
              });
              if (check?.result?.value === 'login') return 'login';
              if (check?.result?.value === 'ready') return 'ready';
            }
            return 'ready';
          });
          if (writeStatus === 'login') {
            return { ok: false, needsLogin: true };
          }
          return { ok: true };
        },
        gmail_update: async ({ to, subject, body }) => {
          const target = await findGmailTarget();
          if (!target) {
            return { ok: false, needsReopen: true };
          }
          const needsLogin = await checkGmailNeedsLogin(target);
          if (needsLogin) {
            return { ok: false, needsLogin: true };
          }
          const updatedInPlace = await withTargetWs(target, async send => {
            await send('Page.bringToFront');
            const evalRes = await send('Runtime.evaluate', {
              expression: `((subjVal, bodyVal) => {
                const subjEl = document.querySelector('input[name="subjectbox"]');
                const bodyEl =
                  document.querySelector('div[role="textbox"][contenteditable="true"][aria-label*="Message Body" i]') ||
                  document.querySelector('div[role="textbox"][contenteditable="true"]');
                if (!subjEl || !bodyEl) return false;
                if (typeof subjVal === 'string') {
                  subjEl.focus();
                  subjEl.value = subjVal;
                  subjEl.dispatchEvent(new Event('input', { bubbles: true }));
                  subjEl.dispatchEvent(new Event('change', { bubbles: true }));
                }
                if (typeof bodyVal === 'string') {
                  bodyEl.focus();
                  bodyEl.replaceChildren();
                  const lines = bodyVal.replace(/\\r\\n/g, '\\n').split('\\n');
                  lines.forEach((line, idx) => {
                    if (idx > 0) bodyEl.appendChild(document.createElement('br'));
                    if (line.length > 0) bodyEl.appendChild(document.createTextNode(line));
                  });
                  try {
                    bodyEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
                  } catch {
                    bodyEl.dispatchEvent(new Event('input', { bubbles: true }));
                  }
                }
                return true;
              })(${JSON.stringify(subject ?? null)}, ${JSON.stringify(body ?? null)})`,
              returnByValue: true,
            });
            return Boolean(evalRes?.result?.value);
          });

          if (updatedInPlace) {
            return { ok: true, inPlace: true };
          }

          // Fallback: reopen compose URL with the updated text
          const url = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to || '')}&su=${encodeURIComponent(subject || '')}&body=${encodeURIComponent(body || '')}`;
          await withTargetWs(target, async send => {
            await send('Page.enable');
            await send('Page.bringToFront');
            await send('Page.navigate', { url });
            for (let i = 0; i < 25; i++) {
              await new Promise(r => setTimeout(r, 250));
              const ready = await send('Runtime.evaluate', {
                expression: `Boolean(document.querySelector('input[name="subjectbox"]') && document.querySelector('div[role="textbox"][contenteditable="true"]'))`,
                returnByValue: true,
              });
              if (ready?.result?.value === true) break;
            }
          });
          return { ok: true, inPlace: false };
        },
        gmail_send: async () => {
          const target = await findGmailTarget();
          if (!target) {
            return { ok: false, error: 'Gmail is not open' };
          }
          const needsLogin = await checkGmailNeedsLogin(target);
          if (needsLogin) {
            return { ok: false, needsLogin: true };
          }

          const sent = await withTargetWs(target, async send => {
            await send('Page.bringToFront');
            const btnRes = await send('Runtime.evaluate', {
              expression: `(() => {
                const btns = [...document.querySelectorAll('div[role="button"]')];
                const sendBtn = btns.find(b => {
                  if (b.offsetParent === null) return false;
                  const tip = (b.getAttribute('data-tooltip') || '').trim();
                  const aria = (b.getAttribute('aria-label') || '').trim();
                  return /^Send\\b/i.test(tip) || /^Send\\b/i.test(aria);
                });
                if (!sendBtn) return null;
                const r = sendBtn.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return null;
                return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
              })()`,
              returnByValue: true,
            });

            const coords = btnRes?.result?.value;
            if (coords) {
              await send('Input.dispatchMouseEvent', {
                type: 'mouseMoved',
                x: coords.x,
                y: coords.y,
              });
              await send('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x: coords.x,
                y: coords.y,
                button: 'left',
                clickCount: 1,
              });
              await send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x: coords.x,
                y: coords.y,
                button: 'left',
                clickCount: 1,
              });
            } else {
              const modifier = process.platform === 'darwin' ? 4 : 2;
              await send('Input.dispatchKeyEvent', {
                type: 'keyDown',
                modifiers: modifier,
                key: 'Enter',
                code: 'Enter',
                windowsVirtualKeyCode: 13,
                nativeVirtualKeyCode: 13,
              });
              await send('Input.dispatchKeyEvent', {
                type: 'keyUp',
                modifiers: modifier,
                key: 'Enter',
                code: 'Enter',
                windowsVirtualKeyCode: 13,
                nativeVirtualKeyCode: 13,
              });
            }

            // Wait for Gmail's "Message sent" confirmation
            for (let i = 0; i < 40; i++) {
              await new Promise(r => setTimeout(r, 250));
              const check = await send('Runtime.evaluate', {
                expression: `(() => {
                  const alerts = [...document.querySelectorAll('[role="alert"], .bAq, .vh')];
                  for (const el of alerts) {
                    if (/message sent/i.test(el.textContent || '')) return true;
                  }
                  return /message sent/i.test(document.body?.innerText || '');
                })()`,
                returnByValue: true,
              });
              if (check?.result?.value === true) return true;
            }
            return false;
          });

          if (!sent) {
            return { ok: false, error: 'Did not see "Message sent" confirmation in Gmail' };
          }
          return { ok: true };
        },
        page_save: async ({ name, html }) => {
          const safeName = String(name || '')
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'jarvis-page';
          if (typeof html !== 'string' || !html.trim()) {
            return { ok: false, error: 'No page HTML to save' };
          }
          const desktop = resolveDesktopDir();
          fs.mkdirSync(desktop, { recursive: true });
          const filePath = path.join(desktop, `${safeName}.html`);
          fs.writeFileSync(filePath, html, 'utf8');
          return { ok: true, name: safeName, path: filePath };
        },
        page_load_latest: async () => {
          const desktop = resolveDesktopDir();
          if (!fs.existsSync(desktop)) {
            return { ok: false, error: 'No saved pages found on Desktop' };
          }
          const entries = fs.readdirSync(desktop, { withFileTypes: true });
          let newest = null;
          for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
            const base = entry.name.slice(0, -5);
            if (!/^[a-zA-Z0-9-]+$/.test(base)) continue;
            const full = path.join(desktop, entry.name);
            try {
              const stat = fs.statSync(full);
              if (!newest || stat.mtimeMs > newest.mtimeMs) {
                newest = { name: base, path: full, mtimeMs: stat.mtimeMs };
              }
            } catch {}
          }
          if (!newest) {
            return { ok: false, error: 'No saved pages found on Desktop' };
          }
          const html = fs.readFileSync(newest.path, 'utf8');
          return { ok: true, name: newest.name, html };
        },
      };

      server.ws.on('jarvis:action', async payload => {
        const handler = actions[payload?.type];
        const replyId = payload?.id;
        if (!handler) {
          if (replyId) {
            server.ws.send('jarvis:action-result', { id: replyId, ok: false, error: 'Unknown action' });
          }
          return;
        }
        try {
          const res = await handler(payload);
          if (replyId) {
            server.ws.send('jarvis:action-result', { id: replyId, ok: true, ...(res || {}) });
          }
        } catch (err) {
          if (replyId) {
            server.ws.send('jarvis:action-result', {
              id: replyId,
              ok: false,
              error: err?.message || 'Action failed',
            });
          }
        }
      });

      const connect = async () => {
        if (closed || connecting || (cdpWs && cdpWs.readyState === WebSocket.OPEN)) return;
        connecting = true;
        try {
          const res = await fetch(`${CDP_HOST}/json/list`, { signal: AbortSignal.timeout(800) });
          const targets = await res.json();
          const page = Array.isArray(targets)
            ? targets.find(t => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith(APP_ORIGIN))
            : null;
          if (!page?.webSocketDebuggerUrl) {
            scheduleReconnect();
            return;
          }

          const ws = new WebSocket(page.webSocketDebuggerUrl);
          cdpWs = ws;

          ws.on('open', async () => {
            bootedThisLoad = false;
            try {
              await cdpSend('Page.enable');
              await cdpSend('Runtime.enable');
              const stateRes = await cdpSend('Runtime.evaluate', {
                expression: 'document.readyState',
                returnByValue: true,
              });
              if (stateRes?.result?.value === 'complete') {
                bootPage();
              }
            } catch {
              ws.close();
            }
          });

          ws.on('message', raw => {
            let msg;
            try {
              msg = JSON.parse(raw.toString());
            } catch {
              return;
            }
            if (msg.id && pending.has(msg.id)) {
              const { resolve, reject } = pending.get(msg.id);
              pending.delete(msg.id);
              if (msg.error) reject(new Error(msg.error.message));
              else resolve(msg.result);
              return;
            }
            if (msg.method === 'Page.frameStartedLoading') {
              bootedThisLoad = false;
            } else if (msg.method === 'Page.loadEventFired') {
              bootPage();
            } else if (msg.method === 'Inspector.detached') {
              ws.close();
            }
          });

          ws.on('close', () => {
            if (cdpWs === ws) cdpWs = null;
            rejectAllPending('DevTools connection closed');
            scheduleReconnect();
          });

          ws.on('error', () => {
            // close event handles cleanup and reconnect
          });
        } catch {
          scheduleReconnect();
        } finally {
          connecting = false;
        }
      };

      connect();

      server.httpServer?.once('close', () => {
        closed = true;
        clearRetry();
        rejectAllPending('Server closed');
        if (cdpWs) {
          try {
            cdpWs.close();
          } catch {}
          cdpWs = null;
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [jarvisHelperPlugin()],
  server: {
    port: 5173,
    strictPort: true,
  },
});
