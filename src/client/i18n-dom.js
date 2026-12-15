import {
  state,
  translateUiText,
} from './runtime.js';

const TRANSLATE_SKIP_SELECTOR =
  '[data-markdown-root], [data-testid="user-message"], [data-testid="user-message-content"], [data-lexical-editor], [data-testid="model-selector-trigger"], [data-aq-turn-usage], [data-aq-thinking-btn], [data-aq-thinking-card], [data-aq-native-menu-ext], [data-aq-settings-ext], [data-aq-titlebar-detach-btn], .aq-conv-width-resizer, #aq-turn-tooltip, #aq-context-tooltip, #aq-quota-tooltip, #aq-acct-quota-tooltip, #aq-qcap-tooltip, #aq-key-settings-modal, #aq-usage-stats-modal, #aq-batch-wake-panel, #aq-batch-toast, #aq-file-toast, #aq-window-toast, #aq-compat-fallback-pill, #aq-titlebar-tooltip, #aq-file-open-tooltip, #aq-context-chip, #aq-quota-chip, #aq-conv-groups, #aq-group-menu, #aq-grp-ctx-menu, #aq-file-ctx-menu, #aq-conv-drag-ghost, code, pre, script, style, .codicon, .google-symbols, .agy-sidebar-row';

const CHROME_ROOT_SELECTOR = [
  '.settings-modal-container',
  '[data-base-ui-portal]',
  '[data-testid="context-menu-popup"]',
  '[data-testid="context-menu-submenu-popup"]',
  '[data-popover-popup]',
  '[data-select-popup]',
  '[data-hover-card-popup]',
  '[data-bottom-sheet-popup]',
  '[data-drawer-content]',
  '[data-mention-menu]',
  '.agy-overlay',
  '[role="dialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tooltip"]',
  '[data-radix-popper-content-wrapper]',
  '[data-radix-popper-content]',
  '.bg-sidebar',
].join(', ');

export const TURN_CHROME_SELECTOR = [
  '[data-testid="worked-for-collapsible"]',
  '[data-testid="changed-files-card-header"]',
  '[data-testid="changed-files-card-review"]',
  '[data-testid="cascade-system-message-toolbar"]',
  '[data-testid="user-message-actions"]',
  '[data-testid="turn-cards-container"] button',
].join(', ');

function isProjectFolderNode(el) {
  const span = el?.closest?.('span');
  return Boolean(span && span.querySelector(':scope > [data-project-glyph="folder"]'));
}

function translateTextInRoot(root, allowRules = true) {
  const textCache = state.i18nTextCache;
  const attrCache = state.i18nAttrCache;
  if (!root || state.disposed || !textCache || !attrCache || typeof translateUiText !== 'function') return;
  if (root.nodeType === 1 && (root.matches?.(TRANSLATE_SKIP_SELECTOR) || isProjectFolderNode(root))) {
    return;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === 1) {
        if (node.matches?.(TRANSLATE_SKIP_SELECTOR) || isProjectFolderNode(node)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node;
  while ((node = walker.nextNode())) {
    const val = node.nodeValue;
    if (!val) continue;
    const cached = textCache.get(node);
    if (cached && cached.raw === val && (cached.rules || !allowRules)) continue;
    if (!/[A-Za-z]/.test(val)) {
      textCache.set(node, { raw: val, rules: true });
      continue;
    }
    const next = translateUiText(val, allowRules);
    if (next && next !== val) {
      node.nodeValue = next;
      textCache.set(node, { raw: next, rules: true });
    } else {
      textCache.set(node, { raw: val, rules: Boolean(cached?.rules || allowRules) });
    }
  }
  const translateAttrs = (el) => {
    if (!el || el.nodeType !== 1) return;
    let skipChecked = false;
    let elAttrs = attrCache.get(el);
    for (const attr of ['placeholder', 'aria-label', 'title']) {
      const val = el.getAttribute(attr);
      if (!val) continue;
      if (elAttrs && elAttrs[attr] === val) continue;
      if (!elAttrs) {
        elAttrs = Object.create(null);
        attrCache.set(el, elAttrs);
      }
      if (!/[A-Za-z]/.test(val)) {
        elAttrs[attr] = val;
        continue;
      }
      if (!skipChecked) {
        if (el.closest(TRANSLATE_SKIP_SELECTOR) || isProjectFolderNode(el)) {
          elAttrs[attr] = val;
          return;
        }
        skipChecked = true;
      }
      const nextVal = translateUiText(val, false);
      if (nextVal && nextVal !== val) {
        el.setAttribute(attr, nextVal);
        elAttrs[attr] = nextVal;
      } else {
        elAttrs[attr] = val;
      }
    }
  };
  translateAttrs(root);
  if (typeof root.querySelectorAll === 'function') {
    const fields = root.querySelectorAll('input[placeholder], textarea[placeholder], [aria-label], [title]');
    for (let i = 0; i < fields.length; i++) {
      translateAttrs(fields[i]);
    }
  }
}

export function applyUiTranslations({ includeSidebar = true } = {}) {
  const ctrlCache = state.i18nCtrlSigCache;
  if (state.disposed || state.isTranslating || !ctrlCache || typeof translateUiText !== 'function') return;
  state.isTranslating = true;
  try {
    const chromeRoots = document.querySelectorAll(CHROME_ROOT_SELECTOR);
    for (let i = 0; i < chromeRoots.length; i++) {
      const root = chromeRoots[i];
      if (!includeSidebar && root.classList?.contains('bg-sidebar') && root.getAttribute('data-testid') !== 'title-menu-bar') {
        continue;
      }
      translateTextInRoot(root, true);
    }

    const composerBox = document.getElementById('antigravity.agentSidePanelInputBox');
    if (composerBox) {
      const footerContainer = composerBox.parentElement?.parentElement || composerBox.parentElement || composerBox;
      translateTextInRoot(footerContainer, true);
    }

    const turnChrome = document.querySelectorAll(TURN_CHROME_SELECTOR);
    for (let i = 0; i < turnChrome.length; i++) {
      translateTextInRoot(turnChrome[i], true);
    }

    const chromeControls = document.querySelectorAll('button, [role="tab"], [data-testid="title-menu-bar"] *');
    for (let i = 0; i < chromeControls.length; i++) {
      const ctrl = chromeControls[i];
      if (ctrl.closest?.('#aq-conv-groups, #aq-sidebar-tabs, #aq-quota-chip, #aq-context-chip')) continue;
      const txt = ctrl.textContent;
      const aria = ctrl.getAttribute('aria-label');
      const title = ctrl.getAttribute('title');
      const sig = `${txt || ''}\u0000${aria || ''}\u0000${title || ''}`;
      if (ctrlCache.get(ctrl) === sig) continue;
      if (ctrl.closest(TRANSLATE_SKIP_SELECTOR) || isProjectFolderNode(ctrl)) {
        ctrlCache.set(ctrl, sig);
        continue;
      }
      if (
        ctrl.closest('[data-turn-content]') &&
        !ctrl.closest('[data-testid="turn-cards-container"], [data-testid="changed-files-card"], [data-testid="worked-for-collapsible"]')
      ) {
        ctrlCache.set(ctrl, sig);
        continue;
      }
      if ((txt && txt.length <= 60 && /[A-Za-z]/.test(txt)) || (aria && /[A-Za-z]/.test(aria)) || (title && /[A-Za-z]/.test(title))) {
        translateTextInRoot(ctrl, false);
        ctrlCache.set(
          ctrl,
          `${ctrl.textContent || ''}\u0000${ctrl.getAttribute('aria-label') || ''}\u0000${ctrl.getAttribute('title') || ''}`
        );
      } else {
        ctrlCache.set(ctrl, sig);
      }
    }

    if (translateUiText('Conversations', false)) {
      const standaloneSpans = document.querySelectorAll(
        '[data-testid="section-header"][data-section-id="standalone"] h2 span'
      );
      for (let i = 0; i < standaloneSpans.length; i++) {
        const sp = standaloneSpans[i];
        const cur = (sp.textContent || '').trim();
        if (cur === 'Conversations' || cur === '对话') {
          sp.textContent = '无项目对话';
        }
      }
    }
  } finally {
    state.isTranslating = false;
  }
}
