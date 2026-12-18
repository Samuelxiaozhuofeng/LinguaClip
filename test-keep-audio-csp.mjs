/**
 * 桌面 CSP 守卫：保留原声的逐句播放校验 / 重新关联用 fetch 读 asset 地址的片段再解码（utils/keepAudioPlayCheck.ts 的 decodeUrl）。
 * connect-src 少了 asset 源，WKWebView 里每次 fetch 都被拦、每句判失败（浏览器测试没有这条 CSP，测不出来）。Run with: node test-keep-audio-csp.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const csp = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')).app.security.csp;
const connect = csp.split(';').map(s => s.trim()).find(s => s.startsWith('connect-src')).split(/\s+/);
assert.ok(readFileSync('utils/keepAudioPlayCheck.ts', 'utf8').includes('await fetch(url)'), '校验方式变了就改这份守卫');
for (const src of ['asset:', 'http://asset.localhost']) assert.ok(connect.includes(src), `connect-src 缺 ${src}（Mac 用 asset:，Windows 用 http://asset.localhost）`);
console.log('ok - 桌面 connect-src 放行 asset（原声片段校验能 fetch）');
