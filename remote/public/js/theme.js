// Appearance, picked in 显示属性 and remembered per browser (js/theme-boot.js applies both before the first paint):
//   colour scheme  Windose（粉, default), Windows 标准 (css/theme-win98.css), or 万魔殿（哥特） (css/theme-gothic.css)
//   icon pack      跟随配色方案 (auto), 哥特像素 (gothic), or Win98 经典 (win98)
//   size           five steps of zoom over the whole page; 小 is the original size, 中 the default (小 on phones)
import { h, prefs, swapLiveIcons } from './util.js';
import * as shade from './shade.js';

export const THEMES = [
  ['windose', 'Windose（粉）'],
  ['win98', 'Windows 标准'],
  ['gothic', '万魔殿（哥特）'],
];
export const ICON_PACKS = [
  ['auto', '跟随配色方案'],
  ['gothic', '哥特像素'],
  ['win98', 'Win98 经典'],
];
export const DESK_ICON_TONES = [
  ['dark', '暗色底托（深壁纸）'],
  ['light', '亮色底托（浅壁纸）'],
  ['none', '透明无底'],
  ['auto', '跟随色调'],
];
// the wallpaper that goes with each scheme, used when switching while the other scheme's default is on
const WALL = { windose: 'pc', win98: 'teal', gothic: 'gothic-bar' };

const iconListeners = new Set();
export function onIconPackChange(fn) {
  iconListeners.add(fn);
  return () => iconListeners.delete(fn);
}
function notifyIcons() {
  swapLiveIcons();
  for (const fn of iconListeners) { try { fn(); } catch {} }
}

export const current = () => prefs.get('theme', 'windose');
export const currentIconPack = () => prefs.get('iconPack', 'auto');
export const currentDeskIconTone = () => prefs.get('deskIconTone', 'dark');

export function applyDeskIconTone() {
  const v = DESK_ICON_TONES.some((x) => x[0] === currentDeskIconTone()) ? currentDeskIconTone() : 'dark';
  document.documentElement.dataset.deskIcon = v;
  return v;
}

export function setDeskIconTone(tone) {
  const v = DESK_ICON_TONES.some((x) => x[0] === tone) ? tone : 'dark';
  prefs.set('deskIconTone', v);
  document.documentElement.dataset.deskIcon = v;
}

export function set(theme, onWall) {
  const prev = current();
  prefs.set('theme', theme);
  if (theme === 'windose') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  shade.apply(true);                           // each look has its own shades (js/shade.js) & syncs login theme
  notifyIcons();
  const wall = prefs.get('wall', 'pc');
  if (wall === WALL[prev] || (theme === 'win98' && wall === 'plain') || (theme === 'gothic' && (wall === 'plain' || wall === 'teal'))) {
    prefs.set('wall', WALL[theme]);
    onWall && onWall();
  }
}

export function setIconPack(pack) {
  const v = ICON_PACKS.some((x) => x[0] === pack) ? pack : 'auto';
  prefs.set('iconPack', v);
  notifyIcons();
}

// the <select> for the settings window; onWall runs when the wallpaper changed along with the scheme
export function picker(onWall) {
  const sel = h('select', { class: 'field', title: '配色方案' },
    ...THEMES.map(([v, l]) => h('option', { value: v, text: l, selected: current() === v })));
  sel.addEventListener('change', () => set(sel.value, onWall));
  return sel;
}

export function iconPackPicker() {
  const sel = h('select', { class: 'field', title: '图标风格（哥特像素或经典 Win98）' },
    ...ICON_PACKS.map(([v, l]) => h('option', { value: v, text: l, selected: currentIconPack() === v })));
  sel.addEventListener('change', () => setIconPack(sel.value));
  return sel;
}

export function deskIconTonePicker() {
  const sel = h('select', { class: 'field', title: '桌面图标底托亮暗（独立于窗口色调，按壁纸深浅自由选择）' },
    ...DESK_ICON_TONES.map(([v, l]) => h('option', { value: v, text: l, selected: currentDeskIconTone() === v })));
  sel.addEventListener('change', () => setDeskIconTone(sel.value));
  return sel;
}

// ---- size ----
export const SCALES = [['xs', '特小', 0.9], ['s', '小', 1], ['m', '中', 1.15], ['l', '大', 1.3], ['xl', '特大', 1.5]];
const defaultScale = () => (matchMedia('(pointer: coarse)').matches ? 's' : 'm');
export const currentScale = () => prefs.get('scale', defaultScale());

export function setScale(key) {
  const s = SCALES.find((x) => x[0] === key) || SCALES[2];
  prefs.set('scale', s[0]);
  document.documentElement.style.zoom = s[2] === 1 ? '' : String(s[2]);
  dispatchEvent(new Event('resize'));          // windows re-fit the (now smaller or larger) desktop
}

export function scalePicker() {
  const sel = h('select', { class: 'field', title: '界面大小（字体、窗口、图标一起缩放）' },
    ...SCALES.map(([v, l]) => h('option', { value: v, text: l, selected: currentScale() === v })));
  sel.addEventListener('change', () => setScale(sel.value));
  return sel;
}
