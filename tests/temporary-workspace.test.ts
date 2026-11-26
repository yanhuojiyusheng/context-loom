import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTemporaryWorkspace } from '../src/temporary-workspace.ts';

test('historical Unix temporary directories and configured roots use path boundaries', () => {
  const temporary = (cwd: unknown) =>
    isTemporaryWorkspace(cwd, 'linux', '/runtime/temp', '/scratch/pi');
  for (const root of [
    '/tmp',
    '/var/tmp',
    '/private/tmp',
    '/private/var/tmp',
    '/runtime/temp',
    '/scratch/pi',
  ]) {
    assert.equal(temporary(root), true, root);
    assert.equal(temporary(`${root}/work`), true, root);
    assert.equal(temporary(`${root}-project`), false, root);
    assert.equal(temporary(`${root}/../work`), false, root);
  }
  for (const cwd of [undefined, null, 0, '', '/home/me/work', 'tmp/work', '/tmp/\0']) {
    assert.equal(temporary(cwd), false);
  }
  assert.equal(isTemporaryWorkspace('/work', 'linux', 'relative', 'relative'), false);
});

test('Windows paths accept drive letters or UNC roots and reject relatives, siblings and escapes', () => {
  const temporary = (cwd: unknown) =>
    isTemporaryWorkspace(
      cwd,
      'win32',
      'C:\\Users\\Me\\AppData\\Local\\Temp',
      '\\\\host\\share\\pi-temp',
    );
  for (const cwd of [
    'c:/users/me/appdata/local/temp/fixture',
    '\\\\HOST\\SHARE\\PI-TEMP\\fixture',
    '/private/tmp/unix-history',
  ]) {
    assert.equal(temporary(cwd), true, cwd);
  }
  for (const cwd of [
    'C:Temp\\fixture',
    '\\Users\\Me\\AppData\\Local\\Temp\\fixture',
    'D:\\Users\\Me\\AppData\\Local\\Temp\\fixture',
    'C:\\Users\\Me\\AppData\\Local\\Temp-other',
    'C:\\Users\\Me\\AppData\\Local\\Temp\\..\\work',
    '\\\\host\\share\\pi-temp2',
    undefined,
  ]) {
    assert.equal(temporary(cwd), false, cwd);
  }
});
