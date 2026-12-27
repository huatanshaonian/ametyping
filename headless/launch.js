// Starts Claude Code in a folder, in a new detached tmux session (the same tmux server you use: `tmux attach -t <name>`
// takes it over), so it shows up on the dashboard and can be replied to like any other session. On Linux tmux is started
// in a systemd scope of its own, so an update restarting the service leaves the sessions running (newSession).
// The service's own environment usually lacks what your shell sets up (a proxy, API settings), so those variables
// are carried over from a Claude session you started yourself -- through a private temp file the new shell reads and
// deletes, never on a command line where other users could see them. ~/.ametyping/launch.sh, if present, is sourced
// right before starting (e.g. `source ~/proxy.sh`) for when no session of yours has been seen yet.
// A folder Claude Code has not seen before first asks whether to trust it -- before any hook runs, so the dashboard
// could not even see the session. Starting it from the dashboard is the choice to trust that folder: the prompt is
// answered here (the pane is watched for a little while after the start).
// A Codex thread ("codex:<id>") is opened again the same way, with `codex resume <id>`; tool 'codex' starts a new
// Codex session instead (its questions before it is ready -- trust this folder, update now -- answered likewise).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { codexBin, threadOf } = require('./codex');
let harnessProxy = () => '', harnessNoProxy = 'localhost,127.0.0.1,::1';
try { ({ proxyFor: harnessProxy, NO_PROXY: harnessNoProxy } = require('../remote/agent/harness')); } catch {}
const { agyBin, threadOf: agyThreadOf, AGY_SSH_HINT, needsFileTokenHint } = require('./agy');
const { agyDisplayToSlug } = require('../app/agy-records');
const { kiroBin, threadOf: kiroThreadOf } = require('./kiro');
const { findUnixBin } = require('./cli-bin');
const { cleanMeshEnv } = require('../app/cli-common');
const { prepareCodexTrust } = require('../app/codex-trust');
const { ensureClaudeTrust } = require('../app/claude-trust');
const { isCodexTrustPrompt, codexTrustNeedsUp, questionTitle, hooksReview, optionMoves } = require('../app/codex-cli');
const opencode = require('../app/opencode');
const claudeApi = require('../app/claude-api');
const meshLaunch = require('../app/mesh-launch');

const CARRY = /^(https?_proxy|all_proxy|no_proxy|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|ANTHROPIC_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+|OPENAI_[A-Z0-9_]+|CODEX_[A-Z0-9_]+|GEMINI_[A-Z0-9_]+|AGY_[A-Z0-9_]+|GOOGLE_[A-Z0-9_]+|LANG|LC_ALL)$/;
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function cleanModel(v) {
  return typeof v === 'string' && /^[A-Za-z0-9._:/-]{1,120}$/.test(v.trim()) ? v.trim() : '';
}

// a Codex pool model may carry its reasoning effort as a suffix (gpt-6.3-astra-high): Codex has no model id per
// effort, so the model goes without it and the effort as model_reasoning_effort (as app/remote-control.js does)
function codexModelFlag(m) {
  const e = /^(.+)-(low|medium|high|xhigh|max|ultra)$/i.exec(m || '');
  return !m ? '' : e ? ' --model ' + q(e[1]) + ' -c ' + q(`model_reasoning_effort="${e[2].toLowerCase()}"`) : ' --model ' + q(m);
}

function buildTail({ thread, agyThread, kiroThread, kiro, agy, codex, resume, prompt, model = '', trustArgs = [] }) {
  const trimmed = prompt && prompt.trim();
  const isAgy = Boolean(agy || agyThread);
  const isKiro = Boolean(kiro || kiroThread);
  const rawMod = typeof model === 'string' ? model.trim() : '';
  const m = isAgy ? agyDisplayToSlug(rawMod)
    : (isKiro && rawMod.toLowerCase() === 'auto') ? ''
    : cleanModel(rawMod);
  const mFlag = m ? ' --model ' + q(m) : '';
  const codexNoUpdate = ' -c check_for_update_on_startup=false';
  const codexTrust = Array.isArray(trustArgs) && trustArgs.length
    ? trustArgs.map((a) => ' ' + q(a)).join('')
    : '';
  const codexFlags = codexNoUpdate + codexTrust;
  return thread ? codexFlags + codexModelFlag(m) + ' resume ' + q(thread) : agyThread ? mFlag + ' --conversation ' + q(agyThread)
    : kiroThread ? ' chat --resume-id ' + q(kiroThread) + mFlag : kiro ? ' chat' + mFlag + (trimmed ? ' ' + q(prompt) : '')
    : agy ? mFlag + (trimmed ? ' -i ' + q(trimmed) : '')
    : codex ? codexFlags + codexModelFlag(m) + (trimmed ? ' ' + q(prompt) : '')
    : resume ? mFlag + ' --resume ' + q(resume) : mFlag + (trimmed ? ' ' + q(prompt) : '');
}

const claudeBin = (env) => findUnixBin('claude', env);

// cwd: a folder the agent already checked; env: a recent session's environment (or null); prompt: optional first message;
// resume: a past conversation's id -- `claude --resume <id>` in its folder instead of a new session; a Codex thread's
// ("codex:<id>") -- `codex resume <id>`
function launch({ cwd, prompt, env, resume = '', tool = 'claude', api: apiArg = null, meshEnv = null, model = '', onCliUpdate = null }) {
  return new Promise((resolve) => {
    const mEnv = cleanMeshEnv(meshEnv);
    const thread = threadOf(resume);
    const agyThread = agyThreadOf(resume);
    const kiroThread = kiroThreadOf(resume);
    const cleanMod = cleanModel(model) || ((agyThread || (!resume && tool === 'agy')) ? agyDisplayToSlug(model) : '');
    const ocThread = /^opencode:/.test(resume) ? opencode.rawId(resume) : '';
    const openMode = !!ocThread || (!resume && tool === 'opencode');
    if (resume && openMode) { if (!opencode.isId(ocThread)) return resolve({ ok: false, msg: '无效请求' }); }
    else if (resume && !thread && !agyThread && !kiroThread && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(resume)) return resolve({ ok: false, msg: '无效请求' });
    let st; try { st = fs.statSync(cwd); } catch { return resolve({ ok: false, msg: resume ? '这个会话原来的文件夹已经不在了：' + cwd : '找不到这个文件夹' }); }
    if (!st.isDirectory()) return resolve({ ok: false, msg: '这不是文件夹' });
    if (openMode) {
      const oc = opencode.command(env);
      if (!oc) return resolve({ ok: false, msg: '找不到 opencode' });
      const tag = crypto.randomBytes(3).toString('hex');
      const name = `opencode-${path.basename(cwd).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'dir'}-${tag}`;
      const first = String(prompt || '').trim();
      const meshPrefix = mEnv ? `export ${Object.entries(mEnv).map(([k, v]) => `${k}=${q(v)}`).join(' ')}; ` : '';
      // The TUI has no --model flag (-m makes it print its usage and exit, so the tmux session vanishes at once). A
      // chosen model goes in by creating the session first, with that model, through the background service, then
      // opening it with -s (opencode.createSession); if that fails the TUI starts with its default model.
      const start = (presetSid, modelNote) => {
        const args = [...oc.args, ...(ocThread ? ['-s', ocThread] : [...(presetSid ? ['-s', presetSid] : []), ...(first ? ['--prompt', first] : [])])];
        const cmd = `${meshPrefix}exec ${q(oc.exe)}${args.map((a) => ' ' + q(a)).join('')}`;
        newSession(['new-session', '-d', '-s', name, '-c', cwd, cmd], tag, (err, _o, stderr) => {
          if (err) return resolve({ ok: false, msg: '启动失败：' + String(stderr || err.message).trim().slice(0, 150) });
          resolve({ ok: true, msg: (ocThread ? `已在 tmux 会话「${name}」里接着这个 OpenCode 对话（ssh 上去 tmux attach -t ${name} 可接手）` : `已在 tmux 会话「${name}」里启动 OpenCode（ssh 上去 tmux attach -t ${name} 可接手）`) + modelNote });
        });
      };
      if (!ocThread && cleanMod.includes('/')) {
        opencode.createSession({ cwd, model: cleanMod, env: { ...process.env, ...(env || {}) } })
          .then((made) => start(made.ok ? made.id : '', made.ok ? '' : `（没能预设模型 ${cleanMod}：${made.msg}，用的是默认模型）`));
      } else start('', '');
      return;
    }
    const codex = !!thread || (!resume && tool === 'codex');
    const agy = !!agyThread || (!resume && tool === 'agy');
    const kiro = !!kiroThread || (!resume && tool === 'kiro');
    const bin = codex ? codexBin(env) : agy ? agyBin(env) : kiro ? kiroBin(env) : claudeBin(env);
    if (!bin) return resolve({ ok: false, msg: codex ? '找不到 codex' : agy ? '找不到 agy' : kiro ? '找不到 kiro-cli' : '找不到 claude' });
    const api = (codex || agy || kiro) ? null : claudeApi.valid(apiArg);
    if (!codex && !agy && !kiro && apiArg && !api) return resolve({ ok: false, msg: 'API 别名配置不对' });
    const sf = api ? claudeApi.settingsFile(api) : null;
    if (api && !sf) return resolve({ ok: false, msg: '写 API 设置失败' });
    const tag = crypto.randomBytes(3).toString('hex');
    const name = `${codex ? 'codex' : agy ? 'agy' : kiro ? 'kiro' : 'claude'}-${path.basename(cwd).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'dir'}-${tag}`;
    const envFile = path.join(os.tmpdir(), `ame-launch-${crypto.randomBytes(8).toString('hex')}.env`);
    // an alias is the authority for the API: do not carry a recent session's ANTHROPIC_* / CLAUDE_* along with it
    const lines = Object.entries(env || {}).filter(([k]) => CARRY.test(k) && !/^CLAUDE_CONFIG_DIR$/i.test(k) && (!api || !/^(ANTHROPIC_|CLAUDE_)/.test(k))).map(([k, v]) => `export ${k}=${q(v)}`);
    if (api) lines.push(`export AME_CLAUDE_API=${q(api.id)}`);
    if (mEnv) for (const [k, v] of Object.entries(mEnv)) lines.push(`export ${k}=${q(v)}`);
    if (agy && needsFileTokenHint(env || process.env)) lines.push(`export SSH_CONNECTION=${q(AGY_SSH_HINT)}`);
    const proxy = api ? (claudeApi.PROXY.test(api.proxy || '') ? api.proxy : 'inherit') : 'inherit';
    if (api && proxy !== 'inherit' && /^https?:\/\//.test(proxy)) {
      for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) lines.push(`export ${k}=${q(proxy)}`);
    }
    try { fs.writeFileSync(envFile, lines.join('\n') + '\n', { mode: 0o600 }); } catch { if (sf) sf.cleanup(); return resolve({ ok: false, msg: '写临时文件失败' }); }
    const pre = path.join(os.homedir(), '.ametyping', 'launch.sh');
    const direct = api && proxy === 'direct'
      ? `unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy; export NO_PROXY='*' no_proxy='*'; ` : '';
    // an inherited NO_PROXY=* (from a recent direct session or launch.sh) would bypass an explicit proxy
    const explicit = api && proxy !== 'inherit' && /^https?:\/\//.test(proxy)
      ? `export NO_PROXY='localhost,127.0.0.1' no_proxy='localhost,127.0.0.1'; ` : '';
    const settings = sf ? ' ' + sf.args.map(q).join(' ') : '';
    // Codex goes abroad: the proxy set for this computer or found by its agent (remote/agent/harness.js), last so that
    // neither launch.sh nor a recent session's NO_PROXY=* takes it away
    const hp = codex ? harnessProxy('codex') : '';
    const viaProxy = hp ? `export ${['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].map((k) => `${k}=${q(hp)}`).join(' ')} NO_PROXY=${q(harnessNoProxy)} no_proxy=${q(harnessNoProxy)}; ` : '';
    // every alias uses the default ~/.claude memory, even if launch.sh or a recent session set another one
    const codexTrust = codex ? prepareCodexTrust(cwd, { codexHome: (env && env.CODEX_HOME) || '' }) : null;
    // a mesh worker's folder already passed the project's workspace check: trust it up front (answerTrust stays)
    if (!codex && !agy && !kiro && !resume && mEnv) { try { ensureClaudeTrust(cwd, { file: path.join(os.homedir(), '.claude.json') }); } catch {} }
    const tail = buildTail({ thread, agyThread, kiroThread, kiro, agy, codex, resume, prompt, model: cleanMod, trustArgs: codexTrust ? codexTrust.cliArgs : [] });
    // NO_COLOR / TERM=dumb from an agent that started the service would leave the CLI without colours (mesh-launch.js)
    const cmd = `. ${q(envFile)}; rm -f ${q(envFile)}; [ -f ${q(pre)} ] && . ${q(pre)}; unset CLAUDE_CONFIG_DIR NO_COLOR; [ "$TERM" = dumb ] && unset TERM; ${direct}${explicit}${viaProxy}exec ${q(bin)}${settings}${tail}`;
    newSession(['new-session', '-d', '-s', name, '-c', cwd, cmd], tag, (err, _o, stderr) => {
      if (err) { try { fs.unlinkSync(envFile); } catch {} if (sf) sf.cleanup(); return resolve({ ok: false, msg: '启动失败：' + String(stderr || err.message).trim().slice(0, 150) }); }
      const follow = Boolean(mEnv && !resume && (agy || codex) && String(prompt || '').trim());
      const answered = answerTrust(name, codex || kiro, agy, onCliUpdate, follow ? { waitMs: 150e3, prompt, cwd } : { cwd });
      // a mesh worker: report how far it got and claim its session by the contract, as the pet does on Windows
      if (follow) meshLaunch.followMeshLaunch({ tool: codex ? 'codex' : 'agy', cwd, meshEnv: mEnv, greet: answered }).catch(() => {});
      resolve({ ok: true, msg: resume ? `已在 tmux 会话「${name}」里接着这个对话（ssh 上去 tmux attach -t ${name} 可接手）` : `已在 tmux 会话「${name}」里启动（ssh 上去 tmux attach -t ${name} 可接手；新文件夹会自动确认信任）` });
    });
  });
}

// `tmux new-session`, in a systemd scope of its own (ame-tmux-<tag>.scope) on Linux: when it starts the tmux server,
// the server and every session in it then live outside ame-headless.service, so restarting or stopping the service
// (each update) does not take them down with it. (When a server is already running, the session goes to it and the
// scope is gone as soon as the client exits.) No systemd for this user (no user bus, not Linux): tmux directly.
const NO_SCOPE = /Failed to (connect|start|create|allocate)|Unknown (operation|option)|System has not been booted with systemd|ENOENT/i;
function newSession(args, tag, done) {
  const plain = () => execFile('tmux', args, { timeout: 8000 }, done);
  if (process.platform !== 'linux') return plain();
  execFile('systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=ame-tmux-${tag}`, '--', 'tmux', ...args], { timeout: 8000 }, (err, o, stderr) => {
    if (err && (err.code === 'ENOENT' || NO_SCOPE.test(String(stderr || '')))) return plain();
    done(err, o, stderr);
  });
}

// answer the folder-trust prompt of a freshly started session (only that prompt; gives up after ~25 s, or waitMs)
// codex: Codex's own wording of it, and its "update now?" (not now)
// -> a promise of how it ended, for a mesh worker's launch progress (app/mesh-launch.js): agy / Codex get their first
// message on the command line, so the CLI up and past its questions means the contract is in: 'sent' (or 'ready'
// for Claude), 'gone' (the tmux session vanished), 'timeout'
function answerTrust(name, codex = false, agy = false, onCliUpdate = null, { waitMs = 25e3, prompt = '', cwd = '' } = {}) {
  const pane = () => new Promise((r) => execFile('tmux', ['capture-pane', '-p', '-t', name + ':'], { timeout: 3000 }, (e, out) => r(e ? null : String(out))));
  const keys = (...k) => new Promise((r) => execFile('tmux', ['send-keys', '-t', name + ':', ...k], { timeout: 3000 }, () => r()));
  let finish;
  const outcome = new Promise((r) => { finish = r; });
  const end = Date.now() + waitMs;
  let updateNotified = false;
  let hooksTried = false;
  const tick = async () => {
    if (Date.now() > end) return finish('timeout');
    const text = await pane();
    if (text == null) return finish('gone');                         // the session is gone
    if (agy) {
      if (/currently not signed in|Select login method/i.test(text)) {
        return finish('stopped:未登录 Antigravity');
      }
      if (/Do you trust the contents of this (?:project|directory)|Yes, I trust this folder/i.test(text)) {
        if (/❯\s*(\d\.\s*)?No|›\s*2\.\s*No/i.test(text)) await keys('Up');
        await keys('Enter');
      } else if (String(prompt || '').trim() ? /esc to cancel|Generating/i.test(text) : /Type your message|shift\+tab/i.test(text)) {
        return finish(String(prompt || '').trim() ? 'sent' : 'ready');   // with a first message: working on it
      }
      return void setTimeout(tick, 700);
    }
    if (codex) {
      const hr = hooksReview(text, cwd, hooksTried);   // "Hooks need review": trusted only when all are AmeTyping's
      if (hr && hr.stop) return finish('stopped:' + hr.stop);
      if (hr) {
        hooksTried = true;
        const d = optionMoves(text, hr.trust);
        for (let k = 0; k < Math.abs(d); k++) await keys(d > 0 ? 'Down' : 'Up');
        await keys('Enter');
        return void setTimeout(tick, 700);
      }
      if (isCodexTrustPrompt(text)) { if (codexTrustNeedsUp(text)) await keys('Up'); await keys('Enter'); }
      else if (/Update available|New version available/i.test(text) && /(\d)\.\s*(?:Skip|Not now|Ignore|Dismiss|Later|Continue without)/i.test(text)) {
        // [暂时没用] 当前启动 Codex 已默认传入 `-c check_for_update_on_startup=false` 禁用启动更新弹窗，
        // 此处的 cli-update 信号回传与自动按 Skip 仅保留作兜底，暂不再主动触发。
        if (!updateNotified && typeof onCliUpdate === 'function') {
          updateNotified = true;
          const verLine = String(text).split(/\r?\n/).find((l) => /Update available|New version available/i.test(l)) || 'Update available';
          try { onCliUpdate({ tool: 'codex', detail: verLine.trim().slice(0, 160), at: Date.now() }); } catch {}
        }
        const skipM = /(\d)\.\s*(?:Skip|Not now|Ignore|Dismiss|Later|Continue without)/i.exec(text);
        const curM = /[›>❯]\s*(\d)\./.exec(text);
        const diff = (skipM ? Number(skipM[1]) : 2) - (curM ? Number(curM[1]) : 1);
        for (let k = 0; k < Math.abs(diff); k++) await keys(diff > 0 ? 'Down' : 'Up');
        await keys('Enter');
      }
      else if (/enter confirm|Press enter to continue/i.test(text) && !/Update available|New version available/i.test(text)) {
        // a question it does not know (12-22 on dell97: "Hooks need review"): left for a person, and said
        return finish('stopped:' + questionTitle(text));
      } else if (/esc to interrupt/.test(text)) return finish('sent');   // working on the first message
      else if (/›\s+Ask Codex to do anything/.test(text) && !String(prompt || '').trim()) return finish('ready');
      // (an empty input box with a first message given is not it: drawn ~2 s before a question shows up)
      return void setTimeout(tick, 700);
    }
    if (/Yes, I trust this folder|Do you trust the contents of this project/i.test(text)) {
      const onNo = /❯\s*(\d\.\s*)?No, exit/.test(text);
      if (onNo) await keys('Down');
      await keys('Enter');
      return finish('ready');
    }
    // keep watching the whole window: the normal prompt can be drawn for a moment before the question appears
    setTimeout(tick, 700);
  };
  setTimeout(tick, 700);
  return outcome;
}

module.exports = { launch, newSession, cleanMeshEnv, buildTail };
