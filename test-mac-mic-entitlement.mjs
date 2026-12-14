// 守 macOS 麦克风授权：打包签名带 hardened runtime，没有 audio-input 权限声明时系统静默拒绝（不弹窗、隐私里也没条目）。
import { existsSync, readFileSync } from 'node:fs';

if (!existsSync('src-tauri/tauri.conf.json')) process.exit(0);
const conf = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
const ent = conf.bundle?.macOS?.entitlements;
let bad = 0;
if (!ent) { console.error('tauri.conf.json 的 bundle.macOS.entitlements 没配：正式包拿不到麦克风权限'); bad++; }
else {
  const plist = readFileSync(`src-tauri/${ent}`, 'utf8');
  if (!/com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/.test(plist)) { console.error(`${ent} 缺 com.apple.security.device.audio-input = true`); bad++; }
}
if (!/NSMicrophoneUsageDescription/.test(readFileSync('src-tauri/Info.plist', 'utf8'))) { console.error('Info.plist 缺 NSMicrophoneUsageDescription'); bad++; }
process.exit(bad ? 1 : 0);
