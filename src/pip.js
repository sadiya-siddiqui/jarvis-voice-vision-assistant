import { callHelperAction } from './helper-bridge.js';

let pipWindow = null;
let bodyObserver = null;
let feedObserver = null;

function copyStylesToPip(pipDoc) {
  for (const node of document.querySelectorAll('link[rel="stylesheet"], style')) {
    pipDoc.head.appendChild(node.cloneNode(true));
  }

  const extra = pipDoc.createElement('style');
  extra.textContent = `
    html, body {
      height: 100%;
      margin: 0;
      padding: 0;
      background: #000;
      color: #fff;
      overflow: hidden;
    }
    .pip-wrap {
      height: 100%;
      display: flex;
      flex-direction: column;
      gap: 14px;
      padding: 16px 18px;
      box-sizing: border-box;
    }
    .pip-status {
      display: flex;
      align-items: center;
      gap: 10px;
      font: 700 12px/1 var(--mono);
      letter-spacing: .22em;
      text-transform: uppercase;
      color: var(--lime);
      flex: none;
    }
    [data-s=error] .pip-status { color: var(--red); }
    .pip-feed {
      display: flex;
      flex-direction: column;
      gap: 12px;
      overflow: hidden;
      min-height: 0;
    }
    .pip-feed .msg {
      grid-template-columns: 54px 1fr;
      column-gap: 12px;
      animation: none;
    }
    .pip-feed .you p { font-size: 14px; line-height: 1.4; }
    .pip-feed .jv p { font-size: 15px; line-height: 1.38; }
  `;
  pipDoc.head.appendChild(extra);
}

function syncPipContents() {
  if (!pipWindow || pipWindow.closed) return;
  const pipDoc = pipWindow.document;
  const currentState = document.body.dataset.s || 'standby';
  pipDoc.body.dataset.s = currentState;

  const stSrc = document.querySelector('.status .st');
  const stDst = pipDoc.getElementById('pipSt');
  if (stDst && stSrc) {
    stDst.textContent = stSrc.textContent;
  }

  const pipFeed = pipDoc.getElementById('pipFeed');
  const feedIn = document.getElementById('feedIn');
  if (pipFeed && feedIn) {
    const captionRows = [...feedIn.querySelectorAll('.msg.you, .msg.jv')].slice(-2);
    pipFeed.replaceChildren(...captionRows.map(row => row.cloneNode(true)));
  }
}

function teardownObservers() {
  if (bodyObserver) {
    bodyObserver.disconnect();
    bodyObserver = null;
  }
  if (feedObserver) {
    feedObserver.disconnect();
    feedObserver = null;
  }
}

async function openPipInWindowContext() {
  if (!('documentPictureInPicture' in window)) return false;
  if (pipWindow && !pipWindow.closed) {
    syncPipContents();
    return true;
  }

  const win = await window.documentPictureInPicture.requestWindow({
    width: 380,
    height: 210,
  });

  pipWindow = win;
  const pipDoc = win.document;
  pipDoc.title = 'Jarvis';
  copyStylesToPip(pipDoc);

  const wrap = pipDoc.createElement('div');
  wrap.className = 'pip-wrap';

  const status = pipDoc.createElement('div');
  status.className = 'pip-status';
  const dot = pipDoc.createElement('span');
  dot.className = 'dot';
  const st = pipDoc.createElement('span');
  st.id = 'pipSt';
  status.append(dot, st);

  const feed = pipDoc.createElement('div');
  feed.id = 'pipFeed';
  feed.className = 'pip-feed';

  wrap.append(status, feed);
  pipDoc.body.appendChild(wrap);

  teardownObservers();
  bodyObserver = new MutationObserver(syncPipContents);
  bodyObserver.observe(document.body, { attributes: true, attributeFilter: ['data-s'] });

  const feedIn = document.getElementById('feedIn');
  if (feedIn) {
    feedObserver = new MutationObserver(syncPipContents);
    feedObserver.observe(feedIn, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  win.addEventListener('pagehide', () => {
    if (pipWindow === win) pipWindow = null;
    teardownObservers();
  });

  syncPipContents();
  return true;
}

window.__jarvisOpenPip = async () => {
  try {
    return await openPipInWindowContext();
  } catch {
    return false;
  }
};

export async function openFloatingPanel() {
  if (!('documentPictureInPicture' in window)) return false;
  if (pipWindow && !pipWindow.closed) {
    syncPipContents();
    return true;
  }
  try {
    const res = await callHelperAction(
      'gesture',
      { expr: 'window.__jarvisOpenPip()' },
      1500,
    );
    if (res?.ok && res?.value) return true;
  } catch {}
  try {
    return await openPipInWindowContext();
  } catch {
    return false;
  }
}

export function closeFloatingPanel() {
  teardownObservers();
  if (pipWindow && !pipWindow.closed) {
    try {
      pipWindow.close();
    } catch {}
  }
  pipWindow = null;
}
