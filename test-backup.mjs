/**
 * Checks the pure part of backup / restore (utils/backup.ts, docs/backup.md):
 * which settings go in, the check, path moving, the daily trigger and rotation.
 * Run with: node test-backup.mjs
 *
 * Bundles the real module (same as the other test-*.mjs) so this fails when it drifts.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `backup-${process.pid}.mjs`);
// review.ts too, so the cards checked here are the shape the app really writes (newCard).
await build({
  stdin: { contents: "export * from './utils/backup'; export { newCard, schedule } from './utils/review'; export { mergeSettings } from './utils/syncRekey'; export { exprCount, EXPR_ROWS } from './utils/speakDrill/exprModel';", resolveDir: '.', loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
});
const B = await import(out);

// --- backupKeys: our settings by prefix + two import choices, never this computer's own state ---
const keys = [
  'linguaclip_practice_config', 'linguaclip_ai_config', 'linguaclip_transcribe_config', 'linguaclip_sync_auth', 'linguaclip_some_future_key',
  'import_lang', 'import_trash_original',
  'linguaclip_pro_license', 'linguaclip_anki_tpl', 'linguaclip_today', 'linguaclip_days', 'linguaclip_restore_pending',
  'linguaclip_sync_device', 'linguaclip_sync_state', 'linguaclip_days_dev', 'linguaclip_auto_add_default',
  'linguaclip_ai_usage', 'linguaclip_remap_pending',
  'other_app_key', 'lang',
];
assert.equal(B.inBackup('linguaclip_ai_usage'), false, 'linguaclip_ai_usage is LOCAL_ONLY and never enters backups');
assert.equal(B.inBackup('linguaclip_remap_pending'), false, 'linguaclip_remap_pending is LOCAL_ONLY and never enters backups');
assert.deepEqual(B.backupKeys(keys), [
  'linguaclip_practice_config', 'linguaclip_ai_config', 'linguaclip_transcribe_config', 'linguaclip_sync_auth', 'linguaclip_some_future_key',
  'import_lang', 'import_trash_original',
]);

// --- remapPath ---
assert.equal(B.remapPath('/Users/amy/Movies/LinguaClip/a b.mp4', '/Users/amy/Movies/LinguaClip', '/Users/bob/Movies/LinguaClip'),
  '/Users/bob/Movies/LinguaClip/a b.mp4', 'Mac → Mac, other user name');
assert.equal(B.remapPath('/Users/amy/Movies/LinguaClip/sub/x.mp4', '/Users/amy/Movies/LinguaClip/', 'C:\\Users\\bob\\Videos\\LinguaClip'),
  'C:\\Users\\bob\\Videos\\LinguaClip\\sub\\x.mp4', 'Mac → Windows');
assert.equal(B.remapPath('C:\\Users\\bob\\Videos\\LinguaClip\\x.mp4', 'C:\\Users\\bob\\Videos\\LinguaClip', '/Users/amy/Movies/LinguaClip'),
  '/Users/amy/Movies/LinguaClip/x.mp4', 'Windows → Mac');
assert.equal(B.remapPath('/Users/amy/Movies/LinguaClip2/x.mp4', '/Users/amy/Movies/LinguaClip', '/Users/bob/Movies/LinguaClip'),
  '/Users/amy/Movies/LinguaClip2/x.mp4', 'sibling LinguaClip2 stays');
assert.equal(B.remapPath('/Volumes/Disk/show.mp4', '/Users/amy/Movies/LinguaClip', '/Users/bob/Movies/LinguaClip'),
  '/Volumes/Disk/show.mp4', 'outside the folder stays');
assert.equal(B.remapPath('/Users/amy/Movies/LinguaClip', '/Users/amy/Movies/LinguaClip', '/x'), '/Users/amy/Movies/LinguaClip', 'the folder itself stays');

// --- checkBackup ---
const DAY = 86400000;
const video = (over = {}) => ({
  id: 'v1', displayName: 'a.mp4', videoFileName: 'a.mp4', subtitleFileName: 'a.srt', subtitleText: '1\n00:00:01,000 --> 00:00:02,000\nHi\n',
  videoPath: '/Users/amy/Movies/LinguaClip/a.mp4', currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0,
  dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0, ...over,
});
// A real card as the app makes it (graded once, so last_review is set), with a clip.
const card = (over = {}) => ({
  ...B.schedule(B.newCard({ id: 'v1|1.00', deck: 'line', videoId: 'v1', videoName: 'a.mp4', videoPath: '/Users/amy/Movies/LinguaClip/a.mp4', text: 'Hi', start: 1, end: 2 }, 'saved', 1), 3, 2),
  clip: { kind: 'video', file: 'v1_1.00.mp4', from: 0 }, ...over,
});
const wordCard = (over = {}) => ({
  ...B.newCard({ id: 'v1|1.00|w|hi', deck: 'word', videoId: 'v1', videoName: 'a.mp4', text: 'Hi', start: 1, end: 2, word: 'hi', definition: 'hello', example: 'Hi there.' }, 'lookup', 1),
  ...over,
});
const make = ({ videos = [video()], cards = [card()], ls = { linguaclip_lang: 'zh' }, m = {} } = {}) => ({
  manifest: { format: 1, app: '0.2.1', createdAt: Date.now(), platform: 'mac', ownDir: '/Users/amy/Movies/LinguaClip',
    videos: videos.length, cards: cards.length, hadLicense: false, files: true, clips: B.clipFiles(cards), ...m },
  data: { videos, cards, reviewMeta: [{ id: 'migrated', at: 1, count: 0 }], localStorage: ls },
});
const check = b => B.checkBackup(b.manifest, b.data, '0.2.1');
assert.equal(check(make()), null, 'a good backup passes');
assert.equal(check(make({ videos: [video({ videoFileName: 'https://www.youtube.com/watch?v=abc', videoPath: undefined, importJob: { stage: 'download', source: 'https://www.youtube.com/watch?v=abc', error: 'x' } })] })), null,
  'a record whose videoFileName is a URL (unfinished import) passes');
assert.equal(check(make({ videos: [video({ subtitleFileName: '' })] })), null, 'no subtitle file name passes');
assert.equal(check(make({ cards: [card(), wordCard(), B.newCard({ id: 'legacy|7', deck: 'line', videoId: '', videoName: '', text: 'Old', start: -1, end: -1 }, 'saved', 1)] })), null,
  'line, word and unmatched old-bookmark cards pass');
assert.equal(check(make({ videos: [video({ id: 'podcast-episode-1', podcast: { show: 'S', feed: 'https://f', guid: 'g', name: 'ep', audio: 'https://cdn.example/ep.mp3' } })] })), null,
  'a non-UUID id and a podcast episode with audio URL pass');
assert.equal(check(make({ videos: [video({ importJob: { stage: 'segment', percent: undefined, source: '/a.mkv', lang: 'en', quality: 1080, subs: 'own', trashOriginal: true, converted: '/a.mp4', convert: true } })] })), null,
  'every import field, set as the app sets them, passes');
assert.deepEqual(check(make({ m: { format: 2 } })), { newer: true, why: 'format' }, 'format too new');
assert.equal(check(make({ m: { app: '0.3.0' } })).newer, true, 'app version too new');
assert.equal(check(make({ m: { app: '0.2.0' } })), null, 'older app version is fine');
const rejects = {
  'record without id': make({ videos: [video({ id: undefined })] }),
  'record without subtitles': make({ videos: [video({ subtitleText: undefined })] }),
  'card without id': make({ cards: [card({ id: undefined })] }),
  'card without fsrs': make({ cards: [card({ fsrs: undefined })] }),
  'card fsrs.due not a number': make({ cards: [card({ fsrs: { due: '2026', state: 0, stability: 0 } })] }),
  'clip.file with ../': make({ cards: [card({ clip: { kind: 'video', file: '../x.mp4', from: 0 } })], m: { clips: [] } }),
  'clip.image with a folder': make({ cards: [card({ clip: { kind: 'audio', file: 'a.m4a', image: 'a/b.jpg', from: 0 } })], m: { clips: [] } }),
  'subtitleFileName with ../': make({ videos: [video({ subtitleFileName: '../../x.srt' })] }),
  'subtitleFileName with a backslash': make({ videos: [video({ subtitleFileName: '..\\x.srt' })] }),
  'localStorage value not a string': make({ ls: { linguaclip_lang: 3 } }),
  'manifest counts disagree': make({ m: { videos: 5 } }),
  'manifest clip name with ../': make({ m: { clips: ['../x'] } }),
  // ids that would turn into paths (a record's caches, the card's video)
  'video id climbing folders': make({ videos: [video({ id: '../../Documents/x' })] }),
  'video id with a backslash': make({ videos: [video({ id: '..\\x' })] }),
  'card videoId climbing folders': make({ cards: [card({ videoId: '../x' })] }),
  // repeated keys would silently replace each other
  'two records with one id': make({ videos: [video(), video({ displayName: 'other' })] }),
  'two cards with one id': make({ cards: [card(), card({ text: 'other' })] }),
  'two meta rows with one id': (() => { const b = make(); b.data.reviewMeta.push({ id: 'migrated' }); return b; })(),
  // types the app start and the shelves read straight away
  'importJob.error not a string': make({ videos: [video({ importJob: { stage: 'download', source: 'x', error: 42 } })] }),
  'importJob.subs neither own nor a number': make({ videos: [video({ importJob: { stage: 'download', source: 'x', subs: 'all' } })] }),
  'record totalPracticeTime not a number': make({ videos: [video({ totalPracticeTime: 'x' })] }),
  'record lastPracticed a string': make({ videos: [video({ lastPracticed: '2026' })] }),
  'podcast without a show': make({ videos: [video({ podcast: { feed: 'f', guid: 'g', name: 'n' } })] }),
  'word card word not a string': make({ cards: [wordCard({ word: 7 })] }),
  'word card definition an object': make({ cards: [wordCard({ definition: {} })] }),
  'card example a number': make({ cards: [wordCard({ example: 1 })] }),
  'card saved not a boolean': make({ cards: [card({ saved: 'yes' })] }),
  'card reasons not strings': make({ cards: [card({ reasons: [1] })] }),
  'card fsrs learning_steps not a number': make({ cards: [card({ fsrs: { ...card().fsrs, learning_steps: 'x' } })] }),
  'card clip kind unknown': make({ cards: [card({ clip: { kind: 'gif', file: 'a.gif', from: 0 } })] }),
};
for (const [what, b] of Object.entries(rejects)) {
  const p = check(b);
  assert.ok(p && !p.newer, `should reject: ${what}`);
}
assert.ok(B.checkBackup(null, {}, '0.2.1'), 'no manifest');
assert.ok(B.checkBackup(make().manifest, { videos: {}, cards: [], reviewMeta: [], localStorage: {} }, '0.2.1'), 'videos not an array');
// Records written by old versions lack (or hold null in) the later fields: the user's own data must pass.
assert.equal(check(make({ videos: [video({ totalPracticeTime: undefined, lastPracticed: null, videoPath: null, displayName: undefined })] })), null, 'old-shape record passes');
assert.equal(check(make({ videos: [video({ subtitleFileName: undefined })], cards: [card({ videoId: null })] })), null, 'no subtitle file name / no video id passes');
assert.equal(check(make({ cards: [card({ saved: undefined, reasons: undefined, createdAt: undefined, fsrs: { ...card().fsrs, learning_steps: undefined } })] })), null, 'old-shape card passes');

// --- compareVersions ---
assert.equal(B.compareVersions('0.2.10', '0.2.9'), 1);
assert.equal(B.compareVersions('0.2', '0.2.0'), 0);
assert.equal(B.compareVersions('1.0.0-beta', '1.0.0'), 0);
assert.equal(B.compareVersions('0.1.9', '0.2.0'), -1);

// --- restoring settings: AI / transcription / sync auth settings already here are never touched ---
{
  const current = {
    linguaclip_ai_config: 'mine', linguaclip_sync_auth: 'my-dav', linguaclip_lang: 'en', linguaclip_old: 'x',
    linguaclip_pro_license: 'L', linguaclip_today: 'T', linguaclip_days: 'D',
    linguaclip_sync_device: 'dev-1', linguaclip_sync_state: '{"dirty":true}', linguaclip_days_dev: '{}',
    linguaclip_ai_usage: '{"2026-11-29":{"lookup":{"input":10,"output":5,"calls":1}}}', other: 'o',
  };
  const backup = {
    linguaclip_ai_config: 'theirs', linguaclip_transcribe_config: 'theirs-t', linguaclip_sync_auth: 'their-dav',
    linguaclip_lang: 'zh', linguaclip_pro_license: 'evil',
    linguaclip_sync_device: 'dev-2', linguaclip_sync_state: '{"dirty":false}', linguaclip_days_dev: '{"2026-01-01":{}}',
    linguaclip_ai_usage: '{"2026-01-01":{"lookup":{"input":99,"output":1,"calls":1}}}',
  };
  const plan = B.planLocalStorage(current, backup);
  assert.deepEqual(Object.fromEntries(plan.set), { linguaclip_transcribe_config: 'theirs-t', linguaclip_lang: 'zh' },
    'local AI / sync auth settings kept, missing transcription settings taken, license, ai usage and sync local state never written');
  assert.deepEqual(plan.remove, ['linguaclip_old'], 'only in-range keys missing from the backup go; secrets / license / today / ai usage / sync local state stay');
  // A computer with no secret keys takes all three (and still skips LOCAL_ONLY linguaclip_ai_usage).
  assert.deepEqual(B.planLocalStorage({}, backup).set.map(([k]) => k).sort(), ['linguaclip_ai_config', 'linguaclip_lang', 'linguaclip_sync_auth', 'linguaclip_transcribe_config']);
  // Local sync_auth, ai_usage, and remap_pending stay untouched even when backup omits or includes them.
  assert.deepEqual(B.planLocalStorage({ linguaclip_sync_auth: 'my-dav', linguaclip_ai_usage: '{}', linguaclip_remap_pending: '{"remapId":"r1"}' }, { linguaclip_lang: 'zh', linguaclip_remap_pending: '{"remapId":"evil"}' }).remove, []);
  assert.equal('linguaclip_remap_pending' in Object.fromEntries(B.planLocalStorage({}, { linguaclip_lang: 'zh', linguaclip_remap_pending: '{"remapId":"evil"}' }).set), false);
}

// --- empty / daily trigger ---
assert.equal(B.isEmpty({ videos: [], cards: [] }), true, 'nothing to back up automatically');
assert.equal(B.isEmpty({ videos: [], cards: [card()] }), false);
const at = (y, mo, d, h = 12) => new Date(y, mo - 1, d, h).getTime();
const entry = (kind, t, size = 1, name = t) => ({ path: `/x/backups/LinguaClip-${kind}-${name}.zip`, manifest: { createdAt: t, videos: size, cards: 0 } });
const now = at(2026, 10, 2, 9);
assert.equal(B.dueForAuto([], now, false), true, 'none yet → due');
assert.equal(B.dueForAuto([entry('auto', at(2026, 10, 1, 23))], now, false), true, 'yesterday only → due');
assert.equal(B.dueForAuto([entry('auto', at(2026, 10, 2, 0))], now, false), false, 'today already → not due');
assert.equal(B.dueForAuto([entry('pre', at(2026, 10, 2, 8))], now, false), true, 'a before-restore one does not count');
assert.equal(B.dueForAuto([], now, true), false, 'restore under way → not due');
assert.equal(B.lastAuto([entry('pre', 50), entry('auto', 30), entry('auto', 40)]), 40);
assert.equal(B.lastAuto([entry('pre', 50)]), null);

// --- rotate ---
{
  const autos = Array.from({ length: 10 }, (_, i) => entry('auto', (i + 1) * DAY, 5)); // day 1 … day 10
  assert.deepEqual(B.rotate(autos).sort(), [1, 2, 3].map(i => `LinguaClip-auto-${i * DAY}.zip`).sort(), 'daily: newest 7 stay');
  // A big old one (data lost since) stays on top of the 7; only one extra.
  const big = [...autos.slice(3), entry('auto', 2 * DAY, 50), entry('auto', 1 * DAY, 40), entry('auto', 0.5 * DAY, 60, 'older')];
  assert.deepEqual(B.rotate(big).sort(), [`LinguaClip-auto-${2 * DAY}.zip`, `LinguaClip-auto-${1 * DAY}.zip`].sort(), 'the biggest old one is kept');
  // Not bigger than every one of the newest 7 → no exception.
  const tie = [...autos.slice(3), entry('auto', 1 * DAY, 5)];
  assert.deepEqual(B.rotate(tie), [`LinguaClip-auto-${1 * DAY}.zip`]);
  const pres = Array.from({ length: 5 }, (_, i) => entry('pre', (i + 1) * DAY));
  assert.deepEqual(B.rotate([...pres, ...autos.slice(5)]).sort(), [`LinguaClip-pre-${DAY}.zip`, `LinguaClip-pre-${2 * DAY}.zip`].sort(), 'before-restore: newest 3, apart from the daily ones');
  assert.deepEqual(B.rotate([...autos, { path: '/x/backups/mine.zip', manifest: { createdAt: 99 * DAY, videos: 0, cards: 0 } }]).length, 3,
    'other zips are left alone and do not count');
  // One of ours without proper counts / time: nothing is deleted at all.
  for (const broken of [{ createdAt: 11 * DAY, cards: 0 }, { createdAt: 11 * DAY, videos: 1, cards: 'x' }, { videos: 1, cards: 0 }]) {
    assert.deepEqual(B.rotate([...autos, { path: '/x/backups/LinguaClip-auto-bad.zip', manifest: broken }]), [], `broken manifest ${JSON.stringify(broken)} → delete nothing`);
  }
  // A broken zip that isn't ours doesn't stop rotation.
  assert.equal(B.rotate([...autos, { path: '/x/backups/mine.zip', manifest: {} }]).length, 3);
  assert.equal(B.countsOk({ path: 'x', manifest: { createdAt: 1, videos: 1 } }), false, 'not listed for restore without a card count');
  assert.equal(B.countsOk(entry('auto', 5)), true);
}

// --- clip names in a manifest = what the cards use ---
assert.deepEqual(B.clipFiles([card(), card({ clip: { kind: 'audio', file: 'b.m4a', image: 'b.jpg', from: 0 } }), card({ clip: undefined }), card()]),
  ['v1_1.00.mp4', 'b.m4a', 'b.jpg']);

// --- cross-platform migration (desktop → android) ---
{
  // Android & desktop share the same app version from tauri.conf.json, so version guard stays active.
  assert.equal(B.checkBackup(make({ m: { app: '0.10.0', platform: 'mac' } }).manifest, make().data, '0.10.0'), null);
  assert.deepEqual(B.checkBackup(make({ m: { app: '0.11.0', platform: 'mac' } }).manifest, make().data, '0.10.0'), { newer: true, why: 'app 0.11.0' });
  assert.deepEqual(B.checkBackup(make({ m: { format: 2, app: '0.10.0' } }).manifest, make().data, '0.10.0'), { newer: true, why: 'format' });
  // Cross-platform planLocalStorage skips DEVICE_ONLY keys in both set and remove, and downgrades desktop-only choices.
  const currentPhone = {
    linguaclip_android_battery_dismissed: '1',
    linguaclip_lang: 'en',
    linguaclip_old: 'x',
  };
  const desktopBackup = {
    linguaclip_lang: 'zh',
    linguaclip_keys: '{"studio":{}}',
    linguaclip_transcribe_config: JSON.stringify({ mode: 'local', gpu: true, groqKey: 'gsk_1', bailianKey: '' }),
    linguaclip_dict_sources: JSON.stringify({ online: false, local: true, localFirst: true }),
  };
  const plan = B.planLocalStorage(currentPhone, desktopBackup, { crossPlatform: true, target: 'android' });
  const setObj = Object.fromEntries(plan.set);
  assert.equal(setObj.linguaclip_lang, 'zh');
  assert.equal('linguaclip_keys' in setObj, false, 'desktop shortcuts are not imported to android');
  assert.equal(JSON.parse(setObj.linguaclip_transcribe_config).mode, 'cloud', 'local whisper downgrades to cloud');
  assert.equal(JSON.parse(setObj.linguaclip_transcribe_config).gpu, false);
  assert.equal(JSON.parse(setObj.linguaclip_dict_sources).online, true, 'local-only dict falls back to online enabled');
  assert.deepEqual(plan.remove, ['linguaclip_old'], 'android-only keys stay untouched');
  // If desktop backup had bailianKey without groqKey, local downgrades to bailian.
  const bPlan = B.planLocalStorage({}, { linguaclip_transcribe_config: JSON.stringify({ mode: 'local', groqKey: '', bailianKey: 'sk-b' }) }, { crossPlatform: true, target: 'android' });
  assert.equal(JSON.parse(Object.fromEntries(bPlan.set).linguaclip_transcribe_config).mode, 'bailian');
}

// --- cross-platform migration (android → desktop) ---
{
  const androidManifest = make({ m: { app: '0.12.0', platform: 'android' } }).manifest;
  assert.equal(B.checkBackup(androidManifest, make().data, '0.10.0', { crossPlatform: true }), null,
    'crossPlatform accepts higher app version');
  assert.deepEqual(
    B.checkBackup({ ...androidManifest, format: 2 }, make().data, '0.10.0', { crossPlatform: true }),
    { newer: true, why: 'format' },
    'crossPlatform still rejects format: 2',
  );
  const currentDesktop = {
    linguaclip_keys: '{"studio":{"play":"Space"}}',
    linguaclip_shortcuts: '{"a":1}',
    linguaclip_keys_pinned: '1',
    linguaclip_lang: 'en',
    linguaclip_old: 'stale',
  };
  const androidBackup = {
    linguaclip_lang: 'zh',
    linguaclip_android_battery_dismissed: '1',
    linguaclip_podcast_wifi_only: '1',
    linguaclip_transcribe_config: JSON.stringify({
      mode: 'custom',
      customUrl: 'https://my.asr.example/v1',
      customKey: 'sk-custom',
      customModel: 'whisper-large-v3',
      groqKey: '',
    }),
  };
  const plan = B.planLocalStorage(currentDesktop, androidBackup, { crossPlatform: true, target: 'desktop' });
  const setObj = Object.fromEntries(plan.set);
  assert.equal(setObj.linguaclip_lang, 'zh');
  assert.equal('linguaclip_android_battery_dismissed' in setObj, false, 'android battery flag skipped on desktop');
  assert.equal('linguaclip_podcast_wifi_only' in setObj, false, 'android wifi-only flag skipped on desktop');
  assert.deepEqual(plan.remove, ['linguaclip_old'], 'desktop shortcut keys preserved and not removed');
  const tr = JSON.parse(setObj.linguaclip_transcribe_config);
  assert.equal(tr.mode, 'local', 'android custom mode safely downgraded to local on desktop');
  assert.equal(tr.customUrl, 'https://my.asr.example/v1');
  assert.equal(tr.customKey, 'sk-custom');
  assert.equal(tr.customModel, 'whisper-large-v3');
  // Existing desktop transcribe config is never overwritten even on cross-platform restore.
  const keepPlan = B.planLocalStorage(
    { ...currentDesktop, linguaclip_transcribe_config: '{"mode":"cloud","groqKey":"gsk_mine"}' },
    androidBackup,
    { crossPlatform: true, target: 'desktop' },
  );
  assert.equal('linguaclip_transcribe_config' in Object.fromEntries(keepPlan.set), false);
}

// --- speaking_* meta (Speak Drill) counts as user asset and passes checkBackup ---
{
  assert.equal(
    B.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'speaking_sched', entries: { 'v1|1.00': { box: 1, dueAt: 1, lastAt: 1 } } }] }),
    false,
    'speaking_sched meta keeps library non-empty for auto/pre backups',
  );
  assert.equal(
    B.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'speaking_ai', items: [] }] }),
    false,
    'speaking_ai meta counts as user asset meta',
  );
  assert.equal(
    B.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'speaking_excluded', keys: {} }] }),
    false,
    'speaking_excluded meta counts as user asset meta',
  );
  assert.equal(
    B.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'speaking_notes', notes: {} }] }),
    false,
    'speaking_notes meta counts as user asset meta',
  );
  const b = make();
  b.data.reviewMeta.push(
    { id: 'speaking_sched', entries: { 'v1|1.00': { box: 1, dueAt: 100, lastAt: 50 } } },
    { id: 'speaking_excluded', keys: { 'v1|2.00': 50 } },
    { id: 'speaking_ai', items: [{ id: 'a1', lang: 'en', text: 'Could I get the check?', zh: '买单', aiGroup: '点餐', createdAt: 50 }] },
    { id: 'speaking_notes', notes: {} },
  );
  assert.equal(check(b), null, 'backup containing speaking_* meta rows passes checkBackup');
}

// --- 「我的表达」 rows (speaking_expr*): ride in the full backup, are checked, count as user assets ---
{
  const src = { videoId: 'v1', srt: 'h1', line: 0, at: 0, len: 2, start: 1, end: 2, text: 'Hi', addedAt: 5 };
  const expr = { id: 'e1', key: 'en|hi|hello', lang: 'en', base: 'hi', text: 'Hi', meaning: 'hello', sources: [src], addedAt: 5, sched: { stage: 0, dueAt: 9 } };
  const exprRow = { id: 'speaking_expr', v: 1, items: { e1: expr } };
  const logRow = { id: 'speaking_expr_log', v: 1, items: { e1: { entries: [{ r: 'r1', a: 'a1', l: 'e1', at: 6, way: 'voice', hint: 0, saw: false, trans: false, use: 'used', by: 'me', again: false, alone: true, topic: { videoId: 'v1', line: 0 } }], alone: 1 } } };
  const seenRow = { id: 'speaking_expr_seen', v: 1, items: { v1: { srt: 'h1', media: 'm1', at: 6, sound: [[0, 2, 6]] } } };
  assert.equal(B.isEmpty({ videos: [], cards: [], reviewMeta: [exprRow] }), false, 'a library with only expressions is not empty');
  assert.equal(B.isEmpty({ videos: [], cards: [], reviewMeta: [seenRow] }), false, 'expression exposure alone also counts');
  const b = make();
  b.data.reviewMeta.push(exprRow, logRow, seenRow);
  assert.equal(check(b), null, 'a backup with all three expression rows passes');
  assert.equal(check(make()), null, 'an old backup without the rows passes');
  assert.equal(B.exprCount(make().data.reviewMeta), 0, 'old backup counts 0 expressions');
  assert.equal(B.exprCount(b.data.reviewMeta), 1, 'counts the expressions');
  const broken = (row, tag) => {
    const x = make(); x.data.reviewMeta.push(row);
    assert.ok(check(x), `broken ${tag} is rejected`);
  };
  broken({ id: 'speaking_expr', v: 1, items: { e1: { ...expr, sources: 'x' } } }, 'sources');
  broken({ id: 'speaking_expr', v: 1, items: { e2: expr } }, 'id mismatch');
  broken({ id: 'speaking_expr', v: 1, items: [] }, 'items array');
  broken({ id: 'speaking_expr_log', v: 1, items: { e1: { entries: Array(11).fill(logRow.items.e1.entries[0]) } } }, 'log over cap');
  broken({ id: 'speaking_expr_seen', v: 1, items: { v1: { srt: 'h1', media: 'm1', at: 1, sound: [[2, 1, 1]] } } }, 'empty span');
  broken({ id: 'speaking_expr', v: 'x', items: {} }, 'version');
  assert.equal(B.exprCount([{ id: 'speaking_expr', v: 1, items: { e2: expr } }]), null, 'an unreadable row counts as unknown, not 0');
  const newer = make(); newer.data.reviewMeta.push({ id: 'speaking_expr', v: 9, items: 'whatever' });
  assert.equal(check(newer), null, 'a row from a newer version passes (kept as is, never read as empty)');
  assert.deepEqual([...B.EXPR_ROWS], ['speaking_expr', 'speaking_expr_log', 'speaking_expr_seen']);
}

// --- restore effective pictureToPhone preview and final override (#1) ---
{
  const syncOn = JSON.stringify({ enabled: true, preset: 'jianguoyun', url: 'https://dav.jianguoyun.com/dav/', username: 'u', password: 'p', rootDir: 'LinguaClip', syncClips: true, wifiOnlyClips: false });
  const syncOffPic = JSON.stringify({ enabled: true, preset: 'jianguoyun', url: 'https://dav.jianguoyun.com/dav/', username: 'u', password: 'p', rootDir: 'LinguaClip', syncClips: true, wifiOnlyClips: false, pictureToPhone: false });
  const syncDisabled = JSON.stringify({ enabled: false, preset: 'jianguoyun', url: 'https://dav.jianguoyun.com/dav/', username: 'u', password: 'p', rootDir: 'LinguaClip', syncClips: true, wifiOnlyClips: false });

  // Fresh desktop (no local sync_auth) restoring a backup with sync enabled -> effective sync WILL upload pictures!
  assert.equal(typeof B.effectiveSyncConfigAfterRestore, 'function', 'effectiveSyncConfigAfterRestore helper exists');
  const effFresh = B.effectiveSyncConfigAfterRestore({}, { linguaclip_sync_auth: syncOn });
  assert.equal(effFresh.enabled, true, 'fresh machine inherits backup sync enabled');
  assert.notEqual(effFresh.pictureToPhone, false, 'fresh machine inherits default pictureToPhone=true');

  // If user chooses "don't send to phone", planLocalStorage applies pictureToPhone:false onto the restored sync_auth
  // without losing backup credentials.
  const planFreshOff = B.planLocalStorage({}, { linguaclip_sync_auth: syncOn }, { disablePictureToPhone: true });
  const freshAuth = JSON.parse(Object.fromEntries(planFreshOff.set).linguaclip_sync_auth);
  assert.equal(freshAuth.enabled, true, 'backup sync stays enabled');
  assert.equal(freshAuth.username, 'u', 'backup sync credentials preserved');
  assert.equal(freshAuth.pictureToPhone, false, 'user choice pictureToPhone:false persists onto restored sync_auth');

  // Machine that already has sync enabled locally (backup omits or also enables sync) -> disablePictureToPhone still sets false.
  const effExisting = B.effectiveSyncConfigAfterRestore({ linguaclip_sync_auth: syncOn }, {});
  assert.equal(effExisting.enabled && effExisting.pictureToPhone !== false, true);
  const planExistingOff = B.planLocalStorage({ linguaclip_sync_auth: syncOn }, {}, { disablePictureToPhone: true });
  const existingAuth = JSON.parse(Object.fromEntries(planExistingOff.set).linguaclip_sync_auth);
  assert.equal(existingAuth.pictureToPhone, false, 'user choice overrides existing local sync_auth');

  // Machine with local sync disabled keeps local disabled even when backup has sync enabled -> no picture prompt needed.
  const effLocalOff = B.effectiveSyncConfigAfterRestore({ linguaclip_sync_auth: syncDisabled }, { linguaclip_sync_auth: syncOn });
  assert.equal(effLocalOff.enabled, false, 'local disabled sync_auth is not overwritten by backup');

  // Fresh machine restoring backup that already has pictureToPhone:false -> no picture prompt needed.
  const effBackupPicOff = B.effectiveSyncConfigAfterRestore({}, { linguaclip_sync_auth: syncOffPic });
  assert.equal(effBackupPicOff.pictureToPhone, false);
}

// --- PictureRecord with items[].article & pos passes checkBackup ---
{
  const picVideo = video({
    id: 'img-de-bak1',
    displayName: 'Wohnzimmer',
    videoFileName: '',
    videoPath: '',
    subtitleFileName: '',
    subtitleText: '',
    mediaKind: 'image',
    lang: 'de',
    picture: {
      image: '0123456789abcdef0123456789abcdef.jpg',
      level: 'daily',
      rev: 1,
      nextSlot: 1,
      items: [{ slot: 0, word: 'Tisch', article: 'der', meaning: '桌子', pos: 'n.m.', box: [100, 100, 300, 300] }],
    },
  });
  const picCard = wordCard({
    id: 'img-de-bak1|0.00|w|tisch',
    videoId: 'img-de-bak1',
    videoName: 'Wohnzimmer',
    videoPath: '',
    start: 0,
    end: 0,
    word: 'der Tisch',
    definition: '桌子',
    text: 'Der Tisch ist groß.',
    clip: undefined,
  });
  const backup = make({ videos: [picVideo], cards: [picCard] });
  assert.equal(check(backup), null, 'picture item with article & pos passes checkBackup');
  const roundTripped = JSON.parse(JSON.stringify(backup));
  assert.equal(check(roundTripped), null);
  assert.equal(roundTripped.data.videos[0].picture.items[0].article, 'der');
  assert.equal(roundTripped.data.videos[0].picture.items[0].pos, 'n.m.');
  assert.equal(roundTripped.data.cards[0].word, 'der Tisch');
}

// --- Key ownership (docs/backup.md「localStorage 范围」): desktop-only keys, model-list cache, old bookmarks ---
{
  const DESKTOP_KEYS = [
    'linguaclip_subtitle_mask', 'linguaclip_deck_lang', 'linguaclip_speak_drill_asr',
    'linguaclip_drill_cloud_noticed', 'import_trash_original', 'linguaclip_anki_config',
  ];
  const desktopNow = Object.fromEntries(DESKTOP_KEYS.map(k => [k, `mine:${k}`]));
  // 1 + 4. Android backup onto a desktop: the six are neither written nor removed, even a stale anki_config left in an old Android backup.
  const androidBk = { linguaclip_lang: 'zh', linguaclip_anki_config: '{"deckName":"phone-leftover"}' };
  const a2d = B.planLocalStorage({ ...desktopNow, linguaclip_lang: 'en' }, androidBk, { crossPlatform: true, target: 'desktop' });
  for (const k of DESKTOP_KEYS) {
    assert.equal(a2d.set.some(([sk]) => sk === k), false, `android → desktop never writes ${k}`);
    assert.equal(a2d.remove.includes(k), false, `android → desktop never removes ${k}`);
  }
  assert.deepEqual(Object.fromEntries(a2d.set), { linguaclip_lang: 'zh' });
  // 2. Desktop backup onto Android: none of the six come along.
  const d2a = B.planLocalStorage({}, desktopNow, { crossPlatform: true, target: 'android' });
  assert.deepEqual(d2a.set.filter(([k]) => DESKTOP_KEYS.includes(k)), [], 'desktop → android carries none of the desktop-only keys');
  // 3. Same-platform desktop restore: mask and Anki config come back.
  const d2d = Object.fromEntries(B.planLocalStorage({}, desktopNow).set);
  for (const k of DESKTOP_KEYS) assert.equal(d2d[k], `mine:${k}`, `desktop → desktop restores ${k}`);
  // Cross-device setting sync never carries deck_lang.
  const snap = (devId, at, v) => ({ devId, settings: { linguaclip_deck_lang: { value: v, at, by: devId }, linguaclip_loop: { value: v, at, by: devId } } });
  const merged = B.mergeSettings([snap('a', 1, 'en'), snap('b', 2, 'ja')]);
  assert.equal('linguaclip_deck_lang' in merged, false, 'deck_lang never syncs across devices');
  assert.equal(merged.linguaclip_loop?.value, 'ja', 'control: safe settings still sync');

  // 5. ai_models: the model-list cache never enters a backup; a restore neither writes nor removes it.
  assert.equal(B.inBackup('linguaclip_ai_models'), false, 'ai_models is LOCAL_ONLY');
  assert.deepEqual(B.backupKeys(['linguaclip_ai_models', 'linguaclip_lang']), ['linguaclip_lang']);
  const am = B.planLocalStorage({ linguaclip_ai_models: '["mine"]' }, { linguaclip_lang: 'zh' });
  assert.equal(am.remove.includes('linguaclip_ai_models'), false, 'a restore keeps this computer\'s model list');
  assert.equal(B.planLocalStorage({}, { linguaclip_ai_models: '["theirs"]' }).set.some(([k]) => k === 'linguaclip_ai_models'), false,
    'an old backup carrying ai_models does not write it');

  // 6. saved_lines: kept when present, filled in when missing, never removed (same rule on every restore path).
  const SL = 'linguaclip_saved_lines';
  for (const opts of [undefined, { crossPlatform: true, target: 'desktop' }, { crossPlatform: true, target: 'android' }]) {
    const tag = JSON.stringify(opts ?? 'same');
    const keep = B.planLocalStorage({ [SL]: '[mine]' }, { [SL]: '[theirs]' }, opts);
    assert.equal(keep.set.some(([k]) => k === SL), false, `${tag}: present saved_lines is not overwritten`);
    const gone = B.planLocalStorage({ [SL]: '[mine]' }, { linguaclip_lang: 'zh' }, opts);
    assert.equal(gone.remove.includes(SL), false, `${tag}: saved_lines is never removed`);
    const fill = Object.fromEntries(B.planLocalStorage({}, { [SL]: '[theirs]' }, opts).set);
    assert.equal(fill[SL], '[theirs]', `${tag}: missing saved_lines is filled in from the backup`);
  }
  assert.equal(B.inBackup(SL), true, 'saved_lines still goes into backups');
  for (const k of DESKTOP_KEYS) {
    assert.ok(B.DEVICE_ONLY.includes(k), `${k} belongs to DEVICE_ONLY`);
    assert.equal(B.inBackup(k), true, `${k} still goes into same-platform backups`);
  }
}

// --- Watch marks (watch_marks:*) & markReview default keys (docs/relisten.md「数据」) ---
{
  const m1 = { id: '1.00', start: 1, end: 2, text: 'Hi', session: 100, createdAt: 100, updatedAt: 100 };
  const row = { id: 'watch_marks:v1', v: 1, srt: 'h1', items: { '1.00': m1 } };
  assert.equal(B.isEmpty({ videos: [], cards: [], reviewMeta: [row] }), false, 'only watch_marks:* is not empty');
  for (const [tag, r] of [
    ['valid', row],
    ['single bad item allowed', { id: 'watch_marks:v1', v: 1, srt: 'h1', items: { '1.00': m1, '9.00': { broken: true } } }],
    ['newer v>1 allowed', { id: 'watch_marks:v1', v: 2, items: 'future-shape' }],
  ]) { const b = make(); b.data.reviewMeta.push(r); assert.equal(check(b), null, `watch_marks pass: ${tag}`); }
  for (const [tag, r] of [
    ['v str', { id: 'watch_marks:v1', v: 'x', items: {} }], ['v<1', { id: 'watch_marks:v1', v: 0, items: {} }],
    ['items arr', { id: 'watch_marks:v1', v: 1, items: [] }], ['items str', { id: 'watch_marks:v1', v: 1, items: 'oops' }],
    ['empty vid', { id: 'watch_marks:', v: 1, items: {} }],
  ]) { const b = make(); b.data.reviewMeta.push(r); assert.ok(check(b), `watch_marks bad skeleton rejected: ${tag}`); }
  for (const k of ['linguaclip_mark_review_since', 'linguaclip_mark_review_default']) {
    assert.equal(B.inBackup(k), true, `${k} enters backups`);
    assert.equal(k in B.mergeSettings([{ devId: 'a', settings: { [k]: { value: '1', at: 1, by: 'a' } } }]), false, `${k} never syncs`);
  }
  const p = B.planLocalStorage({ linguaclip_mark_review_since: '200', linguaclip_mark_review_default: '0' }, { linguaclip_lang: 'zh' });
  assert.ok(p.remove.includes('linguaclip_mark_review_since') && p.remove.includes('linguaclip_mark_review_default'), 'old backup removes both keys');
}

console.log('test-backup: all passed');
