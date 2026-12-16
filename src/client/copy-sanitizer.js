import { registerGlobalListener } from './runtime.js';

const SKIP_TAGS = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE']);
const LIST_CONTAINER_TAGS = new Set(['UL', 'OL']);
const TABLE_STRUCT_TAGS = new Set(['TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'DL']);
const MENTION_PILL_SELECTOR = 'bdi.context-scope-mention, button[data-uri], button[data-quotable-inline]';
const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'UL',
]);

const EXCLUDED_COPY_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '.monaco-editor',
  '.xterm',
  '[id^="aq-"]',
].join(', ');

function toElement(node) {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement || null;
}

function isNativeInputControl(node) {
  const el = toElement(node);
  if (!el) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}

function isExcludedNode(node) {
  const el = toElement(node);
  if (!el) return false;
  if (el.isContentEditable) return true;
  return Boolean(el.closest && el.closest(EXCLUDED_COPY_SELECTOR));
}

function isElement(node) {
  return Boolean(node && node.nodeType === Node.ELEMENT_NODE);
}

function isText(node) {
  return Boolean(node && node.nodeType === Node.TEXT_NODE);
}

function isWhitespaceOnlyText(node) {
  return isText(node) && /^\s+$/.test(node.nodeValue || '');
}

function isBlockElement(node) {
  return isElement(node) && BLOCK_TAGS.has(node.tagName);
}

function hasMeaningfulContent(el) {
  if (!el) return false;
  if ((el.textContent || '').trim().length > 0) return true;
  return Boolean(el.querySelector && el.querySelector('img, svg, video, audio, canvas, hr, table'));
}

function hasInterBlockWhitespace(root) {
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (isElement(cur) && (cur.tagName === 'PRE' || cur.tagName === 'CODE' || SKIP_TAGS.has(cur.tagName))) {
      continue;
    }
    const children = Array.from(cur.childNodes || []);
    const isStrictStruct = isElement(cur) && (LIST_CONTAINER_TAGS.has(cur.tagName) || TABLE_STRUCT_TAGS.has(cur.tagName));
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (isWhitespaceOnlyText(child)) {
        const val = child.nodeValue || '';
        if (isStrictStruct && val.includes('\n')) return true;
        if (val.includes('\n')) {
          const prev = children[i - 1];
          const next = children[i + 1];
          if (isBlockElement(prev) || isBlockElement(next)) return true;
        }
      } else if (isElement(child)) {
        stack.push(child);
      }
    }
  }
  return false;
}

function stripGhostWhitespace(root) {
  const children = Array.from(root.childNodes || []);
  const tag = isElement(root) ? root.tagName : '';
  if (tag === 'PRE' || tag === 'CODE' || SKIP_TAGS.has(tag)) return;

  const isStrictStruct = LIST_CONTAINER_TAGS.has(tag) || TABLE_STRUCT_TAGS.has(tag);
  const hasBlockChild = children.some((c) => isBlockElement(c));

  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (isWhitespaceOnlyText(child)) {
      if (isStrictStruct) {
        child.remove();
        continue;
      }
      if (hasBlockChild) {
        const prev = children[i - 1];
        const next = children[i + 1];
        if (isBlockElement(prev) || isBlockElement(next) || (child.nodeValue || '').includes('\n')) {
          child.remove();
          continue;
        }
      }
    } else if (isText(child) && hasBlockChild) {
      // 去掉紧贴块级元素（如嵌套 <ul>/<ol>）前后的尾随/前导缩进换行，避免富文本编辑器多出空行
      const prev = children[i - 1];
      const next = children[i + 1];
      let val = child.nodeValue || '';
      if (isBlockElement(prev)) val = val.replace(/^[ \t]*\r?\n\s*/, '');
      if (isBlockElement(next)) val = val.replace(/\s*\r?\n[ \t]*$/, '');
      if (val !== child.nodeValue) child.nodeValue = val;
    } else if (isElement(child)) {
      stripGhostWhitespace(child);
    }
  }
}

function sanitizeRichInlineWidgets(root) {
  // 将 Antigravity 文件/引用胶囊（含 <button>+块级 <div>+本地相对路径图标 <img>）还原为干净的行内文本，
  // 防止粘贴到备忘录/飞书/Word 时出现 [?] 破图或把列表项硬拆成多条圆点。
  if (root.querySelectorAll) {
    const pills = Array.from(root.querySelectorAll(MENTION_PILL_SELECTOR));
    for (let i = 0; i < pills.length; i += 1) {
      const pill = pills[i];
      if (!pill.parentNode) continue;
      const text = normalizeInlineLine(serializeInline(pill, false));
      if (text) {
        pill.replaceWith(document.createTextNode(text));
      } else {
        pill.remove();
      }
    }
    // 清理其余无法在外部应用加载的本地相对路径图标，以及仅用于页面淡入的 animation 行内样式
    const relImgs = Array.from(root.querySelectorAll('img[src^="/"]'));
    for (let i = 0; i < relImgs.length; i += 1) {
      relImgs[i].remove();
    }
    const styled = Array.from(root.querySelectorAll('[style]'));
    for (let i = 0; i < styled.length; i += 1) {
      const el = styled[i];
      if (el.style && el.style.animation) {
        el.style.animation = '';
        if (!el.getAttribute('style') || !el.getAttribute('style').trim()) {
          el.removeAttribute('style');
        }
      }
    }
  }
}

function pruneBoundaryEmptyListItems(root) {
  const trimList = (container) => {
    while (container.firstElementChild && container.firstElementChild.tagName === 'LI' && !hasMeaningfulContent(container.firstElementChild)) {
      container.firstElementChild.remove();
    }
    while (container.lastElementChild && container.lastElementChild.tagName === 'LI' && !hasMeaningfulContent(container.lastElementChild)) {
      container.lastElementChild.remove();
    }
  };
  trimList(root);
  if (root.querySelectorAll) {
    const lists = root.querySelectorAll('ol, ul');
    for (let i = 0; i < lists.length; i += 1) {
      trimList(lists[i]);
    }
  }
}

function resolveOrderedListStartIndex(sourceOl, range) {
  const rawStart = parseInt(sourceOl.getAttribute('start') || '1', 10);
  let num = Number.isFinite(rawStart) ? rawStart : 1;
  const children = sourceOl.children || [];
  for (let i = 0; i < children.length; i += 1) {
    const li = children[i];
    if (li.tagName !== 'LI') continue;
    const rawVal = li.getAttribute('value');
    if (rawVal !== null) {
      const parsedVal = parseInt(rawVal, 10);
      if (Number.isFinite(parsedVal)) num = parsedVal;
    }
    let intersects = false;
    try {
      intersects = range.intersectsNode(li);
    } catch {
      intersects = false;
    }
    if (intersects) {
      // 跳过仅被选区首尾边界擦过、未选中任何有效内容的空项，与 pruneBoundaryEmptyListItems 口径一致
      let hasSelectedContent = true;
      try {
        const sub = document.createRange();
        sub.selectNodeContents(li);
        if (range.compareBoundaryPoints(Range.START_TO_START, sub) > 0) {
          sub.setStart(range.startContainer, range.startOffset);
        }
        if (range.compareBoundaryPoints(Range.END_TO_END, sub) < 0) {
          sub.setEnd(range.endContainer, range.endOffset);
        }
        if (sub.collapsed) {
          hasSelectedContent = false;
        } else {
          hasSelectedContent = hasMeaningfulContent(sub.cloneContents());
        }
      } catch {
        hasSelectedContent = !(range.endContainer === li && range.endOffset === 0);
      }
      if (!hasSelectedContent) {
        num += 1;
        continue;
      }
      return num;
    }
    num += 1;
  }
  return Number.isFinite(rawStart) ? rawStart : 1;
}

function wrapBareTopLevelListItems(wrapper, range) {
  const directChildren = Array.from(wrapper.childNodes || []);
  const hasBareLi = directChildren.some((n) => isElement(n) && n.tagName === 'LI');
  if (!hasBareLi) return;

  const ancestorEl = toElement(range.commonAncestorContainer);
  const startEl = toElement(range.startContainer);
  const sourceList = (ancestorEl && ancestorEl.closest('ol, ul')) || (startEl && startEl.closest('ol, ul'));
  const listTag = sourceList && sourceList.tagName === 'OL' ? 'ol' : 'ul';
  const startNum = listTag === 'ol' && sourceList ? resolveOrderedListStartIndex(sourceList, range) : 1;

  let curList = null;
  let usedStart = false;
  for (let i = 0; i < directChildren.length; i += 1) {
    const node = directChildren[i];
    if (isElement(node) && node.tagName === 'LI') {
      if (!curList) {
        curList = document.createElement(listTag);
        if (listTag === 'ol' && !usedStart && startNum !== 1) {
          curList.setAttribute('start', String(startNum));
        }
        usedStart = true;
        wrapper.insertBefore(curList, node);
      }
      curList.appendChild(node);
    } else {
      curList = null;
    }
  }
}

function normalizeInlineLine(raw) {
  return String(raw || '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, '').replace(/^[ \t]+/g, ''))
    .join('\n')
    .trim();
}

function serializeInline(node, inCode = false) {
  if (!node) return '';
  if (isText(node)) {
    const val = node.nodeValue || '';
    if (inCode) {
      return val.replace(/\r\n?/g, '\n');
    }
    return val.replace(/[\r\n\t ]+/g, ' ');
  }
  if (!isElement(node) || SKIP_TAGS.has(node.tagName)) return '';
  if (node.tagName === 'BR') return '\n';
  const nextInCode = inCode || node.tagName === 'CODE';
  let out = '';
  const children = node.childNodes || [];
  for (let i = 0; i < children.length; i += 1) {
    out += serializeInline(children[i], nextInCode);
  }
  return out;
}

function serializeTable(tableEl) {
  const rows = [];
  const trs = tableEl.querySelectorAll('tr');
  for (let i = 0; i < trs.length; i += 1) {
    const cells = [];
    const children = trs[i].children || [];
    for (let j = 0; j < children.length; j += 1) {
      const cell = children[j];
      if (cell.tagName !== 'TD' && cell.tagName !== 'TH') continue;
      cells.push(normalizeInlineLine(serializeInline(cell, false)).replace(/\n+/g, ' '));
    }
    if (cells.length > 0) rows.push(cells.join('\t'));
  }
  return rows.join('\n');
}

function indentLines(text, indent) {
  if (!indent) return text;
  return text
    .split('\n')
    .map((line) => (line ? `${indent}${line}` : line))
    .join('\n');
}

function serializeList(listEl, depth) {
  const lines = [];
  const children = listEl.children || [];

  for (let i = 0; i < children.length; i += 1) {
    const li = children[i];
    if (li.tagName !== 'LI') continue;
    const liText = serializeListItem(li, depth);
    if (liText) lines.push(liText);
  }
  return lines.join('\n');
}

function serializeListItem(li, depth) {
  const indent = '  '.repeat(depth);
  const children = Array.from(li.childNodes || []);
  const parts = [];
  let inlineBuf = '';

  const flushInline = () => {
    const cleaned = normalizeInlineLine(inlineBuf);
    inlineBuf = '';
    if (cleaned) parts.push(indentLines(cleaned, indent));
  };

  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (isElement(child) && LIST_CONTAINER_TAGS.has(child.tagName)) {
      flushInline();
      const sub = serializeList(child, depth + 1);
      if (sub) parts.push(sub);
    } else if (isElement(child) && child.tagName === 'PRE') {
      flushInline();
      const code = (child.textContent || '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
      if (code) parts.push(code);
    } else if (isElement(child) && child.tagName === 'TABLE') {
      flushInline();
      const tbl = serializeTable(child);
      if (tbl) parts.push(indentLines(tbl, indent));
    } else if (isElement(child) && isBlockElement(child)) {
      flushInline();
      const blk = serializeBlocks(child, 1);
      if (blk) parts.push(indentLines(blk, indent));
    } else {
      inlineBuf += serializeInline(child, false);
    }
  }
  flushInline();
  return parts.join('\n');
}

function serializeBlocks(container, listDepth = 0) {
  const children = Array.from(container.childNodes || []);
  const blocks = [];
  let inlineBuf = '';

  const flushInline = () => {
    const cleaned = normalizeInlineLine(inlineBuf);
    inlineBuf = '';
    if (cleaned) blocks.push(cleaned);
  };

  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (isElement(child) && SKIP_TAGS.has(child.tagName)) continue;

    if (isElement(child) && child.tagName === 'PRE') {
      flushInline();
      const code = (child.textContent || '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
      if (code) blocks.push(code);
    } else if (isElement(child) && LIST_CONTAINER_TAGS.has(child.tagName)) {
      flushInline();
      const listText = serializeList(child, listDepth);
      if (listText) blocks.push(listText);
    } else if (isElement(child) && child.tagName === 'TABLE') {
      flushInline();
      const tbl = serializeTable(child);
      if (tbl) blocks.push(tbl);
    } else if (isElement(child) && child.tagName === 'HR') {
      flushInline();
      blocks.push('---');
    } else if (isElement(child) && isBlockElement(child)) {
      flushInline();
      const hasNestedBlock = Array.from(child.childNodes || []).some((c) => isBlockElement(c));
      const text = hasNestedBlock
        ? serializeBlocks(child, listDepth)
        : normalizeInlineLine(serializeInline(child, false));
      if (text) blocks.push(text);
    } else {
      inlineBuf += serializeInline(child, false);
    }
  }
  flushInline();
  return blocks.join('\n\n');
}

function buildSanitizedClipboardPayload(range) {
  const wrapper = document.createElement('div');
  wrapper.appendChild(range.cloneContents());

  const hasListItems = Boolean(wrapper.querySelector('li'));
  const hasGhostBreaks = hasInterBlockWhitespace(wrapper);
  const hasMentionPills = Boolean(wrapper.querySelector(MENTION_PILL_SELECTOR));
  if (!hasListItems && !hasGhostBreaks && !hasMentionPills) return null;

  sanitizeRichInlineWidgets(wrapper);
  stripGhostWhitespace(wrapper);
  pruneBoundaryEmptyListItems(wrapper);
  wrapBareTopLevelListItems(wrapper, range);
  // 若选区从有序列表中间某一项跨出到后续段落，cloneContents 克隆出的 <ol> 会丢失起始编号，这里同步补齐 start。
  const startEl = toElement(range.startContainer);
  const startOl = startEl && startEl.closest('ol');
  if (startOl) {
    const firstOl = wrapper.querySelector('ol');
    if (firstOl && !firstOl.hasAttribute('start')) {
      const startNum = resolveOrderedListStartIndex(startOl, range);
      if (startNum !== 1) firstOl.setAttribute('start', String(startNum));
    }
  }
  stripGhostWhitespace(wrapper);

  // 带标题/段落一起复制列表时一级列表缩进 2 空格以体现隶属关系；仅复制列表本体时一级顶格、子级每层缩进 2 空格。
  const hasOuterNonListBlock = Array.from(wrapper.children).some((el) => !LIST_CONTAINER_TAGS.has(el.tagName));
  const plainText = serializeBlocks(wrapper, hasOuterNonListBlock ? 1 : 0);
  if (!plainText) return null;

  // Chromium 写入 text/html 时会自动补 <meta charset='utf-8'>，此处直接输出干净片段避免重复 meta
  const html = wrapper.innerHTML;
  return { plainText, html };
}

function onDocumentCopy(event) {
  if (!event || event.defaultPrevented || !event.clipboardData) return;
  // 仅当原生表单控件持有焦点时提前放行；在消息区划词时底部 contenteditable 输入框往往仍占着 activeElement，必须以真实选区位置为准
  if (isNativeInputControl(event.target) || isNativeInputControl(document.activeElement)) return;

  const sel = getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;

  const range = sel.getRangeAt(0);
  if (
    isExcludedNode(range.startContainer)
    || isExcludedNode(range.endContainer)
    || isExcludedNode(range.commonAncestorContainer)
  ) {
    return;
  }

  // 纯代码块内部划词复制保持浏览器原生行为，绝不干预缩进与空行
  const ancestorEl = toElement(range.commonAncestorContainer);
  if (ancestorEl && ancestorEl.closest('pre')) return;

  const payload = buildSanitizedClipboardPayload(range);
  if (!payload) return;

  event.clipboardData.setData('text/plain', payload.plainText);
  event.clipboardData.setData('text/html', payload.html);
  event.preventDefault();
}

export function initCopySanitizer() {
  registerGlobalListener(document, 'copy', onDocumentCopy, true);
}
