'use strict';

// why: /gig:ci-setup がこの file だけを利用側 repo にコピーするので、node: 以外を require しない
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// why: import-artifact.js が受ける上限と名前に揃え、取り込めない成果物を公開しない
const MAX_BYTES = 100 * 1024 * 1024;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MANIFEST = 'manifest.json';
// why: manifest.json は他の手段で公開した release にもあるので、この script が公開した release を本文の印で見分ける
const MARKER = '<!-- gig-publish-artifacts -->';
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function fail(message) {
  return Object.assign(new Error(message), { expected: true });
}

// why: 一時的な API の失敗で、固定の確認や draft 戻しを諦めない
function retry(deps, run) {
  for (let i = 0; i < 2; i++) {
    try {
      return run();
    } catch {
      deps.sleep(2000 * (i + 1));
    }
  }
  return run();
}

// why: 設定を読む API は admin 権限が要るので、release が実際に固定されたかで確かめる。
// 読めないのは設定が無いのとは別なので、draft に戻さず別の文言で止める
function readImmutable(tag, deps) {
  try {
    return retry(deps, () => deps.gh(['api', `repos/{owner}/{repo}/releases/tags/${tag}`, '--jq', '.immutable']).trim());
  } catch (err) {
    throw fail(`${tag} が差し替え不可（immutable）かを確認できませんでした。workflow を再実行してください: ${String(err.stderr || err.message).trim()}`);
  }
}

function latestTag(deps) {
  try {
    return deps.gh(['api', 'repos/{owner}/{repo}/releases/latest', '--jq', '.tag_name']).trim();
  } catch (err) {
    // why: 公開済みの release が 1 つも無い repo は 404 を返す
    if (/HTTP 404/.test(String(err.stderr || err.message))) return '';
    throw err;
  }
}

function compareIds(a, b) {
  const [x, y] = [/^\d+$/.test(a), /^\d+$/.test(b)];
  if (x && y) return Number(a) - Number(b);
  if (x !== y) return x ? -1 : 1;
  return a < b ? -1 : Number(a > b);
}

// why: semver として比べられない tag は、GitHub の既定（公開した release を Latest にする）のままにする
function isOlder(tag, latest) {
  const [a, b] = [SEMVER_RE.exec(tag), SEMVER_RE.exec(latest)];
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const d = Number(a[i]) - Number(b[i]);
    if (d !== 0) return d < 0;
  }
  if (!a[4] || !b[4]) return Boolean(a[4]) && !b[4];
  const [p, q] = [a[4].split('.'), b[4].split('.')];
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    const c = compareIds(p[i], q[i]);
    if (c !== 0) return c < 0;
  }
  return p.length < q.length;
}

function inspect(dir, size) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.length === 0) throw fail(`${dir} にファイルがありません`);
  for (const e of entries) {
    if (!e.isFile()) throw fail(`${e.name} は通常のファイルではありません。${dir} の直下はファイルだけにしてください`);
    if (e.name === MANIFEST) throw fail(`${MANIFEST} という名前のファイルは置けません`);
    if (!NAME_RE.test(e.name)) throw fail(`ファイル名 ${JSON.stringify(e.name)} は使えません（英数字で始め、英数字と ._- だけ）`);
    if (size(path.join(dir, e.name)) > MAX_BYTES) throw fail(`${e.name} が 100 MB を超えています`);
  }
  return entries.map((e) => e.name).sort();
}

function revert(tag, deps) {
  const guide = `差し替え不可（immutable releases）の設定が入っていません。\`configure-github-repo.js --repo https://github.com/${deps.repo}\` を実行してから workflow を再実行してください`;
  try {
    retry(deps, () => deps.gh(['release', 'edit', tag, '--draft=true']));
  } catch (err) {
    throw fail(`${guide}。${tag} を draft に戻せませんでした。手で戻してください: ${String(err.stderr || err.message).trim()}`);
  }
  throw fail(guide);
}

// why: 公開の直後に job が止まるか draft 戻しに失敗すると、固定されていない release が公開されたまま残るので、draft に戻してやり直す。
// 印の無い release はこの script が公開したものではないので、asset を消さないよう触らない
function reopen(tag, release, deps) {
  if (!release.body.includes(MARKER) || readImmutable(tag, deps) === 'true') throw fail(`${tag} の release は draft ではありません`);
  retry(deps, () => deps.gh(['release', 'edit', tag, '--draft=true']));
}

// why: 印を公開と同じ更新で入れ、印の無いまま公開された release を残さない。本文は argv の上限を超えうるので file で渡す
function markArgs(body, scratch) {
  if (body.includes(MARKER)) return [];
  const notes = path.join(scratch, 'notes.md');
  fs.writeFileSync(notes, [body, MARKER].filter(Boolean).join('\n\n'));
  return ['--notes-file', notes];
}

function publish(tag, dir, deps) {
  const names = inspect(dir, deps.size);
  const manifest = {
    tag,
    commit: deps.git(['rev-parse', `refs/tags/${tag}^{commit}`]).trim(),
    files: names.map((name) => ({ name, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex') })),
  };
  const release = JSON.parse(deps.gh(['release', 'view', tag, '--json', 'isDraft,assets,body']));
  if (!release.isDraft) reopen(tag, release, deps);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gig-publish-'));
  try {
    const manifestPath = path.join(scratch, MANIFEST);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    for (const a of release.assets) deps.gh(['release', 'delete-asset', tag, a.name, '--yes']);
    deps.gh(['release', 'upload', tag, ...names.map((name) => path.join(dir, name)), manifestPath]);
    // why: 既定では公開した release が Latest になるので、失敗した古い版のやり直しで Latest を古い版に戻さない
    const older = isOlder(tag, latestTag(deps));
    deps.gh(['release', 'edit', tag, '--draft=false', ...(older ? ['--latest=false'] : []), ...markArgs(release.body, scratch)]);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  if (readImmutable(tag, deps) !== 'true') revert(tag, deps);
}

function main(argv, deps, io) {
  const [tag, dir] = argv;
  if (!tag || !dir) {
    io.writeStderr('usage: gig-publish-artifacts.cjs <tag> <dir>\n');
    return 1;
  }
  try {
    publish(tag, dir, deps);
    io.writeStdout(`published=${tag}\n`);
    return 0;
  } catch (err) {
    io.writeStderr((err.expected ? err.message : String(err.stderr || err.message)).trim() + '\n');
    return 1;
  }
}

function realDeps() {
  const exec = (cmd) => (args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    git: exec('git'),
    gh: exec('gh'),
    size: (p) => fs.statSync(p).size,
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    repo: process.env.GH_REPO,
  };
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2), realDeps(), {
    writeStdout: (s) => process.stdout.write(s),
    writeStderr: (s) => process.stderr.write(s),
  });
}

module.exports = { main, MAX_BYTES, MARKER };
