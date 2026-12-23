'use strict';
const { ipcRenderer } = require('electron');

// Capture on the real target so dragging continues outside the region.
for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'dblclick']) {
  window.addEventListener(type, e => {
    if (type === 'pointerdown') e.target.setPointerCapture(e.pointerId);
    const { pointerId, pointerType, clientX, clientY, button, buttons, isPrimary } = e;
    ipcRenderer.send('touch-input', type, { pointerId, pointerType, clientX, clientY, button, buttons, isPrimary });
  });
}
