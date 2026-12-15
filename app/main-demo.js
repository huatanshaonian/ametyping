'use strict';
// Scripted self-test & real Electron visual capture harness (AME_DEMO*) for the redesigned desktop pet.

const fs = require('fs');
const path = require('path');
const { BrowserWindow } = require('electron');

function createDemoRunner({
  app,
  screen,
  ipcMain,
  getWin,
  getBubbleWin,
  morning,
  mailNotice,
  quotaNotice,
  settings,
  cfg,
  VX,
  setScale,
  setPanelMode,
  onClaudeEvent,
  folded,
  save,
}) {
  return function runDemo(outDir) {
    const win = getWin();
    const bubbleWin = getBubbleWin();
    fs.mkdirSync(outDir, { recursive: true });

    win.webContents.once('did-finish-load', async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await wait(900);

      if (process.env.AME_DEMO_PET) {
        const logs = [];
        const log = (...a) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
        try {
          const js = (s) => win.webContents.executeJavaScript(s);
          setScale(1.0, false);
          win.setPosition(60, 60);
          await wait(600);

          const waitReady = async () => {
            for (let i = 0; i < 25; i++) {
              const ok = await js('window.__petDebug && window.__petDebug.isReady()');
              if (ok) break;
              await wait(100);
            }
            await wait(350);
          };

          const modes = (process.env.AME_DEMO_MODES || 'idle,thinking,waiting,bar_full,bar_transparent,shot,collapsed,placeholder').split(',');
          const aspects = (process.env.AME_DEMO_ASPECTS || '1:1').split(',');
          const report = [];
          for (const aspect of aspects) {
            settings.aspect = aspect;
            setScale(1.0, false);
            await wait(400);
            const tag = aspect.replace(':', 'x');
            for (const mode of modes) {
              const st = await js(`window.__petDebug.setMode(${JSON.stringify(mode)})`);
              await waitReady();
              const png = (await win.webContents.capturePage()).toPNG();
              fs.writeFileSync(path.join(outDir, `pet_${tag}_${mode}.png`), png);
              const cur = await js('window.__petDebug.getState()');
              report.push({ aspect, mode, ...st, ...cur });
              log('[demo:pet]', aspect, mode, cur);
            }
          }
          if (process.env.AME_DEMO_SKIP_DIALOGS) {
            fs.writeFileSync(path.join(outDir, 'demo_report.json'), JSON.stringify(report, null, 2));
            return;
          }

          // Capture all 4 redesigned Pandemonium Dark companion dialogs
          setPanelMode('popup');
          onClaudeEvent('message', { session: 'demo-a', project: 'ame-typing', text: '重构 Pandemonium Dark 副窗' });
          onClaudeEvent('thinking', { session: 'demo-a', project: 'ame-typing', text: '校验 4 个副窗样式一致性' });
          onClaudeEvent('message', { session: 'demo-b', project: 'femme-pet', text: '运行自测脚本' });
          onClaudeEvent('waiting', { session: 'demo-b', project: 'femme-pet', text: '等待审批：允许执行测试？' });
          await wait(700);
          if (bubbleWin && !bubbleWin.isDestroyed()) {
            bubbleWin.showInactive();
            await wait(350);
            fs.writeFileSync(path.join(outDir, 'dialog_bubble.png'), (await bubbleWin.webContents.capturePage()).toPNG());
            log('[demo:dialog] bubble', bubbleWin.getBounds());
          }

          const today = new Date().toISOString().slice(0, 10);
          if (morning && morning()) {
            morning().setNote({
              date: today,
              headline: '昨日完成 T1 全量皮肤包提取（68 透明 WebM + 858 音频）',
              projects: ['ame-typing', 'femme-soule'],
              open: 2,
              done: 5,
              today: {
                date: today,
                events: [{ time: '14:00', title: 'T2 桌宠引擎实机视觉验收' }],
                todos: ['审阅 4 个 Pandemonium Dark 副窗'],
                mail: { todo: 1, reading: 2, top: ['会议纪要更新'], due: today },
                papers: { new: 3, cards: 2, review: 1, top: ['EM Scattering Surrogate'] },
              },
            });
            morning().onKey();
            await wait(800);
          }

          if (mailNotice && mailNotice()) {
            mailNotice().add({
              id: 'demo-mail-1',
              key: 'demo-mail-key',
              kind: 'action',
              summary: '有一封需要今天确认的日程回执',
              subject: '【会议通知】本周五下午 3 点方案评审',
              todo: '回复参会确认并上传 PDF',
              deadline: today,
            });
            await wait(800);
          }

          if (quotaNotice && quotaNotice()) {
            const nowTs = Date.now();
            quotaNotice().add({
              id: 'a1b2c3d4e5f60718293a4b5c',
              title: 'AGY Claude 5小时额度即将重置',
              body: '5小时额度将在 45分钟后重置。',
              resetAt: nowTs + 45 * 60 * 1000,
              expiresAt: nowTs + 45 * 60 * 1000,
              createdAt: nowTs - 1000,
            });
            await wait(800);
          }

          for (const bw of BrowserWindow.getAllWindows()) {
            if (bw.isDestroyed() || bw === win || bw === bubbleWin) continue;
            const url = bw.webContents.getURL() || '';
            const m = /\/([a-z0-9-]+)\.html/i.exec(url);
            if (!m) continue;
            const tag = m[1];
            bw.showInactive();
            await wait(350);
            fs.writeFileSync(path.join(outDir, `dialog_${tag}.png`), (await bw.webContents.capturePage()).toPNG());
            log('[demo:dialog]', tag, bw.getBounds());
          }

          fs.writeFileSync(path.join(outDir, 'demo_report.json'), JSON.stringify(report, null, 2));
        } catch (err) {
          log('[demo:error]', String((err && err.stack) || err));
        } finally {
          fs.writeFileSync(path.join(outDir, 'demo_log.txt'), logs.join('\n'));
          app.quit();
        }
        return;
      }

      if (process.env.AME_DEMO_PANEL) {
        const shot = async (n) => {
          await wait(500);
          fs.writeFileSync(path.join(outDir, `panel_${n}.png`), (await bubbleWin.webContents.capturePage()).toPNG());
          console.log(n, JSON.stringify(bubbleWin.getBounds()));
        };
        setPanelMode('popup');
        const ev = (session, project, type, text) => onClaudeEvent(type, { session, project, text });
        ev('a', 'ame-typing', 'message', '测试面板折叠与展开');
        ev('a', 'ame-typing', 'thinking', '检查 Pandemonium Dark 风格');
        ev('b', 'medstat', 'waiting', '是否继续执行？');
        await shot('1_expanded');
        return app.quit();
      }

      if (process.env.AME_DEMO_DRAG) {
        ipcMain.emit('gesture', null, 'drag-start');
        const log = [];
        const t0 = Date.now();
        while (Date.now() - t0 < 1500) {
          const p = screen.getCursorScreenPoint(), b = win.getBounds();
          log.push([Date.now() - t0, p.x - b.x, p.y - b.y, b.width, b.height].join(' '));
          await wait(40);
        }
        ipcMain.emit('gesture', null, 'drag-end');
        fs.writeFileSync(path.join(outDir, 'drag.log'), log.join('\n'));
        return app.quit();
      }

      // Default quick smoke shot
      await wait(600);
      fs.writeFileSync(path.join(outDir, 'demo_idle.png'), (await win.webContents.capturePage()).toPNG());
      app.quit();
    });
  };
}

module.exports = { createDemoRunner };
