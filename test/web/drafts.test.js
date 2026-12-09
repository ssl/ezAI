import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import {
  clearDraft,
  forgetSession,
  paneKey,
  pushPromptHistory,
  readDraft,
  readPromptHistory,
  readTabs,
  writeDraft,
  writeMessageDraft,
  writeTabs,
} from '../../web/core/drafts.js';
import { setGlobal } from './helpers.js';

/** @type {Map<string, string>} */
let kept;
/** Whether the stand-in localStorage refuses writes, as a full or shut one does. */
let full = false;
beforeEach(() => {
  kept = new Map();
  full = false;
  setGlobal('localStorage', {
    /** @param {string} key */
    getItem: (key) => kept.get(key) ?? null,
    /**
     * @param {string} key
     * @param {string} value
     */
    setItem(key, value) {
      if (full) throw new DOMException('no room', 'QuotaExceededError');
      kept.set(key, value);
    },
    /** @param {string} key */
    removeItem: (key) => void kept.delete(key),
    /** @param {number} i */
    key: (i) => [...kept.keys()][i] ?? null,
    get length() {
      return kept.size;
    },
  });
});

test('a draft is kept per file path, with the version it was typed over, until it is cleared', () => {
  assert.equal(readDraft('/w/a.txt'), null);
  assert.equal(writeDraft('/w/a.txt', { text: 'mine', mtime: '2026-01-01T00:00:00.000Z' }), true);
  assert.equal(writeDraft('/w/b.txt', { text: 'other', mtime: '2026-01-02T00:00:00.000Z' }), true);
  assert.deepEqual(readDraft('/w/a.txt'), { text: 'mine', mtime: '2026-01-01T00:00:00.000Z' });
  clearDraft('/w/a.txt');
  assert.equal(readDraft('/w/a.txt'), null);
  assert.deepEqual(readDraft('/w/b.txt'), { text: 'other', mtime: '2026-01-02T00:00:00.000Z' });
});

test('a draft the browser could not keep is reported, and what is kept but unreadable counts as no draft', () => {
  full = true;
  assert.equal(writeDraft('/w/a.txt', { text: 'mine', mtime: 'm' }), false);
  assert.equal(readDraft('/w/a.txt'), null);
  kept.set('ez.draft./w/a.txt', '{not json');
  assert.equal(readDraft('/w/a.txt'), null);
  kept.set('ez.draft./w/a.txt', JSON.stringify({ text: 1, mtime: 'm' }));
  assert.equal(readDraft('/w/a.txt'), null);
});

test('the file tabs of a session are kept per session; the active one must be one of them', () => {
  assert.deepEqual(readTabs('s1'), { paths: [], active: null });
  writeTabs('s1', { paths: ['/w/a.txt', '/w/b.txt'], active: '/w/b.txt' });
  writeTabs('s2', { paths: ['/w/c.txt'], active: null });
  assert.deepEqual(readTabs('s1'), { paths: ['/w/a.txt', '/w/b.txt'], active: '/w/b.txt' });
  assert.deepEqual(readTabs('s2'), { paths: ['/w/c.txt'], active: null });
  kept.set('ez.files.s1', JSON.stringify({ paths: ['/w/a.txt', 7, '/w/a.txt'], active: '/w/gone.txt' }));
  assert.deepEqual(readTabs('s1'), { paths: ['/w/a.txt'], active: null });
  // without tabs nothing stays behind
  writeTabs('s2', { paths: [], active: null });
  assert.equal(kept.has('ez.files.s2'), false);
});

test('a deleted session takes its tabs, its pane, its message and the drafts of its files along; a file open elsewhere keeps its draft', () => {
  writeTabs('gone', { paths: ['/w/own.txt', '/w/shared.txt'], active: '/w/own.txt' });
  writeTabs('stays', { paths: ['/w/shared.txt'], active: null });
  kept.set(paneKey('gone'), '1');
  kept.set(paneKey('stays'), '1');
  writeMessageDraft('gone', 'unsent');
  writeMessageDraft('stays', 'unsent too');
  for (const path of ['/w/own.txt', '/w/shared.txt', '/w/loose.txt']) writeDraft(path, { text: 'mine', mtime: 'm' });
  forgetSession('gone');
  assert.deepEqual([...kept.keys()].sort(), [
    'ez.draft./w/loose.txt',
    'ez.draft./w/shared.txt',
    'ez.files.stays',
    'ez.message.stays',
    'ez.pane.stays',
  ]);
});

test('forgetting a session with localStorage shut does nothing and does not throw', () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    },
  });
  forgetSession('gone');
});

test('sent prompts: a repeat moves to the end, the oldest fall off after 50, junk reads as nothing', () => {
  assert.deepEqual(readPromptHistory(), []);
  for (const text of ['a', 'b', 'a']) pushPromptHistory(text);
  assert.deepEqual(readPromptHistory(), ['b', 'a']);
  for (let i = 0; i < 60; i++) pushPromptHistory(`p${i}`);
  assert.equal(readPromptHistory().length, 50);
  assert.equal(readPromptHistory()[0], 'p10');
  kept.set('ez.prompt-history', '{');
  assert.deepEqual(readPromptHistory(), []);
});
