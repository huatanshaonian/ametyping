// Continues a session whose terminal process is gone in the background (`claude -p --resume`, `codex exec resume`, etc.).
'use strict';
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { findUnixBin } = require('./cli-bin');
const { codexBin, execResumeArgs } = require('./codex');
const { agyBin, execResumeArgs: agyResumeArgs, AGY_SSH_HINT, needsFileTokenHint } = require('./agy');
const { kiroBin, execResumeArgs: kiroResumeArgs } = require('./kiro');

const claudeBin = (env) => findUnixBin('claude', env);

function resume(id, cwd, env, text, onExit, codex = false, settingsFile = '', launchPlan = null, model = '') {
  const isAgy = codex === 'agy';
  const isKiro = codex === 'kiro';
  const isCodex = codex === true || codex === 'codex';
  const bin = launchPlan ? launchPlan.exe : isAgy ? agyBin(env) : isKiro ? kiroBin(env) : isCodex ? codexBin(env) : claudeBin(env);
  if (!bin) return { ok: false, msg: `找不到 ${isAgy ? 'agy' : isKiro ? 'kiro-cli' : isCodex ? 'codex' : 'claude'}，没法在后台续聊` };
  const cleanM = typeof model === 'string' && /^[A-Za-z0-9._:/-]{1,120}$/.test(model.trim()) ? model.trim() : '';
  const args = launchPlan
    ? launchPlan.args
    : isAgy ? agyResumeArgs(id, cleanM)
    : isKiro ? kiroResumeArgs(id, text, cleanM)
    : isCodex ? execResumeArgs(id, cleanM)
    : [...(settingsFile ? ['--settings', settingsFile] : []), ...(cleanM ? ['--model', cleanM] : []), '-p', '--resume', id];
  const baseEnv = env || process.env;
  const runEnv = isAgy && needsFileTokenHint(baseEnv) ? { ...baseEnv, SSH_CONNECTION: AGY_SSH_HINT } : baseEnv;
  const p = spawn(bin, args, {
    cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
    env: runEnv,
    stdio: [isKiro ? 'ignore' : 'pipe', 'ignore', 'ignore'],
  });
  p.on('error', () => {});
  if (!isKiro) { p.stdin.on('error', () => {}); p.stdin.end(text); }
  p.once('close', onExit);
  return { ok: true, pid: p.pid };
}

module.exports = { resume };
