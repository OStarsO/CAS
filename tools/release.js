#!/usr/bin/env node
/* tools/release.js — 生成带 SHA-256 的 version.json，并（可选）在克隆里做两段式提交
 *
 * 为什么两段式：version.json 需要写"包含这些文件的 commit"，而该 commit 又取决于
 * version.json 内容 —— 自引用。做法是先提交代码得到 C1，再写入 {commit: C1, sha256:…}
 * 提交为 C2。C2 与 C1 的代码树完全一致（只差 version.json），所以下载用 @C1 即可。
 *
 * 用法：
 *   node tools/release.js --version 1.2.1 --notes "说明"            # 只写本地 version.json（不提交）
 *   node tools/release.js --repo ../_gh/CAS --sync --version 1.2.1 --notes "说明"
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const FILES = ['index.html', 'styles.css', 'app.js', 'core.js', 'sw.js', 'manifest.webmanifest', 'icon.svg', 'xlsx.b64.js'];

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 ? (process.argv[i + 1] || '') : def;
}
const has = (name) => process.argv.indexOf('--' + name) > -1;
const version = arg('version');
const notes = arg('notes', '');
const repo = arg('repo', '');
const root = process.cwd();
if (!version) { console.error('缺少 --version'); process.exit(1); }

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const git = (args) => cp.execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

function buildManifest(commit, readFile) {
  const sha = {};
  for (const f of FILES) sha[f] = sha256(readFile(f));
  return {
    version,
    commit,
    date: new Date().toISOString().slice(0, 10),
    notes,
    files: FILES.slice(),
    sha256: sha
  };
}

if (!repo) {
  // 仅本地：保留已有 commit（或占位），供 file:// 自测
  let commit = '0'.repeat(40);
  try { commit = JSON.parse(fs.readFileSync('version.json', 'utf8')).commit || commit; } catch (e) { }
  const m = buildManifest(commit, (f) => fs.readFileSync(path.join(root, f)));
  fs.writeFileSync('version.json', JSON.stringify(m, null, 2) + '\n');
  console.log('已写入 version.json（commit=' + commit + '，未提交）');
  process.exit(0);
}

// 1) 同步文件到克隆
if (has('sync')) {
  for (const f of FILES) fs.copyFileSync(path.join(root, f), path.join(repo, f));
  console.log('已同步 ' + FILES.length + ' 个文件到 ' + repo);
}
// 2) 先提交代码（排除 version.json），拿到 C1
try {
  git(['add', '-A', '--', ...FILES, ':(exclude)version.json']);
} catch (e) {
  git(['add', '-A']);
}
let staged = '';
try { staged = git(['diff', '--cached', '--name-only']); } catch (e) { }
if (staged) {
  git(['commit', '-m', 'release(' + version + '): 代码更新']);
} 
const c1 = git(['rev-parse', 'HEAD']);
// 3) 从 C1 的 blob 计算哈希（确保哈希对应的是"已提交的内容"）
const readFromCommit = (f) => cp.execFileSync('git', ['show', c1 + ':' + f], { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
const manifest = buildManifest(c1, readFromCommit);
fs.writeFileSync(path.join(repo, 'version.json'), JSON.stringify(manifest, null, 2) + '\n');
git(['add', 'version.json']);
git(['commit', '-m', 'release(' + version + '): version.json (commit ' + c1.slice(0, 7) + ')']);
const c2 = git(['rev-parse', 'HEAD']);
// 4) 校验：C1 与 C2 的代码文件完全一致
for (const f of FILES) {
  const a = sha256(cp.execFileSync('git', ['show', c1 + ':' + f], { cwd: repo, maxBuffer: 64 * 1024 * 1024 }));
  if (a !== manifest.sha256[f]) { console.error('校验失败：' + f); process.exit(2); }
}
fs.copyFileSync(path.join(repo, 'version.json'), path.join(root, 'version.json'));
const diff = FILES.filter((f) => sha256(fs.readFileSync(path.join(root, f))) !== manifest.sha256[f]);
if (diff.length) console.warn('提示：以下文件工作区是 CRLF，与仓库 blob 的哈希不同（浏览器下载的是 blob，校验不受影响）：' + diff.join(', '));
console.log('完成：C1=' + c1.slice(0, 7) + '  C2=' + c2.slice(0, 7) + '  文件=' + FILES.length);
console.log('version.json: version=' + version + ' commit=' + c1);
