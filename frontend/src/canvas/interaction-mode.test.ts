// @vitest-environment jsdom
import { afterEach, expect, test } from 'vitest';
import { blocksCanvasShortcut, readCanvasMode, rememberCanvasMode } from './interaction-mode.js';

afterEach(() => {
  document.body.replaceChildren();
  localStorage.removeItem('atlasdesk.canvas.interaction-mode');
});

function blocked(target: HTMLElement, init: KeyboardEventInit) {
  let result = false;
  target.addEventListener(
    'keydown',
    (event) => {
      result = blocksCanvasShortcut(event);
    },
    { once: true },
  );
  target.dispatchEvent(new KeyboardEvent('keydown', init));
  return result;
}

test('defaults to edit and persists only a valid explicit preference', () => {
  expect(readCanvasMode()).toBe('edit');
  rememberCanvasMode('browse');
  expect(readCanvasMode()).toBe('browse');
  rememberCanvasMode('edit');
  expect(readCanvasMode()).toBe('edit');
  localStorage.setItem('atlasdesk.canvas.interaction-mode', 'invalid');
  expect(readCanvasMode()).toBe('edit');
});

test('leaves IME, modifiers, text controls, menu and native button activation alone', () => {
  const h = { key: 'h', code: 'KeyH' };
  const space = { key: ' ', code: 'Space' };
  const body = document.body;
  expect(blocked(body, h)).toBe(false);
  expect(blocked(body, space)).toBe(false);
  for (const modifier of ['isComposing', 'ctrlKey', 'altKey', 'metaKey', 'shiftKey'])
    expect(blocked(body, { ...h, [modifier]: true })).toBe(true);
  for (const name of ['input', 'textarea', 'select']) {
    const item = document.createElement(name);
    body.append(item);
    expect(blocked(item, h)).toBe(true);
    expect(blocked(item, space)).toBe(true);
  }
  const editor = document.createElement('div');
  editor.setAttribute('contenteditable', 'true');
  body.append(editor);
  expect(blocked(editor, h)).toBe(true);
  const button = document.createElement('button');
  body.append(button);
  expect(blocked(button, space)).toBe(true);
  const popup = document.createElement('div');
  popup.className = 'workspace-popup';
  body.append(popup);
  expect(blocked(body, h)).toBe(true);
  popup.remove();
  const dialog = document.createElement('dialog');
  dialog.setAttribute('open', '');
  body.append(dialog);
  expect(blocked(body, h)).toBe(true);
});
