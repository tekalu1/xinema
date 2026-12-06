// 決定台帳と分野の仕様の検査（Git フック・CI・手元で同じものを流す）。
//   node scripts/lint-decisions.mjs                       作業ツリー全体
//   node scripts/lint-decisions.mjs --staged              ステージ済みの内容（pre-commit）
//   node scripts/lint-decisions.mjs --commit-msg FILE     コミットの末尾の Decision:/Why:（commit-msg）
//   node scripts/lint-decisions.mjs --range BASE HEAD     BASE..HEAD の全コミットの末尾（CI。BASE が全部 0 なら履歴の最初から）
// 失敗の文言は、次に何をすればよいかまで書く。AGENTS.md には手順を写さず、止まったらその文言に従う。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';

const AREAS = 'docs/decision-areas.json';
const LIMITS = 'docs/decision-limits.json';
const SCHEMA = 'docs/decision-frontmatter.schema.json';
const DECISIONS = 'docs/decisions/';
const SPECS = 'docs/specs/';
const SLUG = '[a-z][a-z0-9]*(?:-[a-z0-9]+)*';
const slug = new RegExp('^' + SLUG + '$');
const markdown = /\.mdx?$/i;
const decisionHeadings = ['決定', '理由', '守り方'];
const MAX_DECISION_LINES = 35;
const MAX_DECISION_BYTES = 1600;
const limitFields = ['decisions', 'specBytes'];
const limitsTrailer = 'Decision: policy/limits edit';
const allowlistTrailer = 'Decision: policy/allowlist expand';
const whyTemplate = 'Why: <この変更の理由>';
const ZERO = /^0+$/;

function git(args, input) {
  return execFileSync('git', args, {
    input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function nulList(output) {
  return output.split('\0').filter(Boolean);
}

function repoPath(value) {
  return typeof value === 'string' && Boolean(value) && !/^[./]*\/|[\\:*?[\]\x00-\x1f]/.test(value) &&
    value.split('/').slice(0, value.endsWith('/') ? -1 : undefined).every(part => part && part !== '.' && part !== '..');
}

function owns(root, file) {
  return root.endsWith('/') ? file.startsWith(root) : file === root;
}

function managedPath(file) {
  for (const [prefix, kind] of [[DECISIONS, 'Decision'], [SPECS, 'Spec']]) {
    if (!file.startsWith(prefix)) continue;
    const id = new RegExp('^(' + SLUG + ')\\.md$').exec(file.slice(prefix.length))?.[1];
    return { kind, id };
  }
  return null;
}

function readJson(read, file) {
  try {
    return JSON.parse(read(file));
  } catch (error) {
    throw new Error(file + ': ' + error.message);
  }
}

function readPolicy(read) {
  const policy = readJson(read, AREAS);
  const limits = readJson(read, LIMITS);
  const object = z => z && typeof z === 'object' && !Array.isArray(z);
  if (!object(policy?.areas) || !Array.isArray(policy.allowedMarkdown) ||
      Object.keys(policy).length !== 2 || !object(limits)) {
    throw new Error(AREAS + ' は { "areas": {...}, "allowedMarkdown": [...] } の形、' + LIMITS + ' は分野ごとの { "decisions", "specBytes" } の形にしてください');
  }
  const entries = Object.entries(policy.areas);
  if (!entries.length || Object.keys(limits).length !== entries.length) {
    throw new Error('分野ごとに ' + LIMITS + ' の項目が 1 つ要ります（' + AREAS + ' と同じ分野の一覧にしてください）');
  }
  const roots = [];
  for (const [area, paths] of entries) {
    if (!slug.test(area) || !Array.isArray(paths) || !paths.length || !paths.every(repoPath)) {
      throw new Error('分野 ' + area + ' の名前（小文字とハイフン）かパスの一覧（リポジトリの相対パス。フォルダーは末尾が /）が正しくありません');
    }
    if (!Object.hasOwn(limits, area) || !object(limits[area]) ||
        Object.keys(limits[area]).length !== limitFields.length ||
        !limitFields.every(field => Number.isSafeInteger(limits[area][field]) && limits[area][field] >= 0)) {
      throw new Error('分野 ' + area + ' の ' + LIMITS + ' は { "decisions": 整数, "specBytes": 整数 } にしてください');
    }
    for (const path of paths) {
      if (roots.some(([root]) => owns(root, path) || owns(path, root) ||
          path.replace(/\/$/, '') === root.replace(/\/$/, ''))) {
        throw new Error('分野のパスが重なっているか繰り返しています: ' + path);
      }
      roots.push([path, area]);
    }
  }
  const allowed = new Set(policy.allowedMarkdown);
  if (allowed.size !== policy.allowedMarkdown.length || [...allowed].some(file =>
    !repoPath(file) || !markdown.test(file) || managedPath(file))) {
    throw new Error('allowedMarkdown は重複の無い .md のパスで、' + DECISIONS + ' と ' + SPECS + ' の外のものだけにしてください');
  }
  return { roots, limits, allowed };
}

function frontmatter(text, parseDocument) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error('先頭を --- で囲んだ YAML の前置き（title / area / paths / enforced_by）が要ります');
  const doc = parseDocument(match[1], { schema: 'core', uniqueKeys: true });
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) throw new Error(problem.message.split('\n')[0]);
  return [doc.toJS({ maxAliasCount: 0 }), match[2].trim()];
}

function decisionBody(body) {
  const headings = [...body.matchAll(/^ *(?:(?:>|[-+*]|\d+[.)]) +)*#+[ \t]+.*$/gm)];
  if (headings.length !== decisionHeadings.length) return false;
  return headings.every((match, i) =>
    match[0] === '## ' + decisionHeadings[i] &&
    (i !== 0 || match.index === 0) &&
    body.slice(match.index + match[0].length, headings[i + 1]?.index).trim());
}

function checkReferences(body, file, exists, roots, fail) {
  // 台帳は単純な Markdown。確かめたい参照は、リンク（空白を含むパスは <> で囲む）かリポジトリのパスをそのまま書く。
  const check = (target, missing) => {
    if (!repoPath(target) || !exists(target)) fail(missing);
  };
  const destinations = /!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))|^[ \t]{0,3}\[[^\]\n]+\]:\s*(?:<([^>\n]+)>|(\S+))/gm;
  const prose = body.replace(destinations, (_, inlineAngle, inline, referenceAngle, reference) => {
    const destination = inlineAngle ?? inline ?? referenceAngle ?? reference;
    if (/^(?:https?:\/\/|mailto:|#)/i.test(destination)) return '';
    try {
      const decoded = decodeURIComponent(destination.split(/[?#]/, 1)[0]);
      const target = decoded.startsWith('/') ? decoded.slice(1) : posix.join(posix.dirname(file), decoded);
      check(target, 'リンク先がリポジトリにありません: ' + destination + '（消えた・移したなら書き直す）');
    } catch {
      fail('リンクの書き方が正しくありません: ' + destination);
    }
    return '';
  }).replace(/https?:\/\/[^\s)>]+/g, '');
  if (/<\/?[a-z][\w:-]*(?:\s|\/?>)|<!--/i.test(prose)) fail('HTML は使わず、素の Markdown で書いてください');
  const topFolders = new Set(roots.filter(([root]) => root.includes('/')).map(([root]) => root.split('/')[0]));
  for (const match of prose.matchAll(/(?:^|[ \t「（('"\x60])((?:\.{1,2}\/)?[.\w-]+(?:\/[.\w-]+)*\/?)(?=$|[ \t\n、。）」),:\x60])/gm)) {
    const candidate = match[1];
    const relative = /^\.{1,2}\//.test(candidate);
    const hasExtension = /\.(?:mdx?|[cm]?[jt]sx?|json|ya?ml|css|html|sh|kt|swift|py|dart|toml|png|svg)$/i.test(candidate);
    const top = candidate.split('/')[0];
    const looksLikePath = relative || (candidate.includes('/') && (topFolders.has(top) || hasExtension)) ||
      (hasExtension && match[0].startsWith('\x60'));
    if (!looksLikePath) continue;
    const target = relative ? posix.join(posix.dirname(file), candidate) : candidate;
    check(target, '本文のパスがリポジトリにありません: ' + candidate + '（消えた・移したなら書き直す。パスでない語なら ` を外す）');
  }
}

async function loadLibs() {
  try {
    return await Promise.all([import('ajv'), import('yaml')]);
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error('ajv と yaml が見つかりません。リポジトリの直下で npm install（CI は npm ci --ignore-scripts）を実行してください。worktree なら、メインの node_modules へのリンクか npm ci が要ります');
    }
    throw error;
  }
}

async function checkTree(files, readFile) {
  const [{ default: Ajv }, { parseDocument }] = await loadLibs();
  const errors = [];
  const folders = new Set();
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) folders.add(dir);
  }
  const exists = value => (value.endsWith('/') ? folders.has(value.slice(0, -1)) : files.has(value) || folders.has(value));
  const read = file => {
    if (!files.has(file)) throw new Error('リポジトリに無いファイルです');
    return readFile(file).replace(/\r\n/g, '\n');
  };
  const { roots, limits, allowed } = readPolicy(read);
  const ajv = new Ajv({ allErrors: true });
  ajv.addSchema(readJson(read, SCHEMA), SCHEMA);
  const validators = {
    Decision: ajv.compile({ $ref: SCHEMA + '#/definitions/decision' }),
    Spec: ajv.compile({ $ref: SCHEMA + '#/definitions/spec' }),
  };
  const usage = new Map(Object.keys(limits).map(area => [area, { decisions: 0, specBytes: 0 }]));
  const uncovered = new Set();
  for (const file of files) {
    const fail = message => errors.push(file + ': ' + message);
    const entry = managedPath(file);
    if (!roots.some(([root]) => owns(root, file))) uncovered.add(posix.dirname(file) === '.' ? file : posix.dirname(file) + '/');
    if (!entry) {
      if (markdown.test(file) && !allowed.has(file)) {
        fail('Markdown の置き場所が許されていません。決定は ' + DECISIONS + '、今の動きの仕様は ' + SPECS + ' に書く。どうしても別の場所に置くなら ' + AREAS + ' の allowedMarkdown に足す（コミットの末尾に ' + allowlistTrailer + ' が要る）');
      }
      continue;
    }
    const { kind, id } = entry;
    if (!id) {
      fail('1 階層で、小文字とハイフンの名前の .md にしてください');
      continue;
    }
    try {
      const source = read(file);
      const [meta, body] = frontmatter(source, parseDocument);
      const validate = validators[kind];
      if (!validate(meta)) {
        fail('前置きが ' + SCHEMA + ' に合いません: ' + ajv.errorsText(validate.errors, { separator: '; ' }));
        continue;
      }
      const area = kind === 'Decision' ? meta.area : id;
      const budget = usage.get(area);
      if (!budget) {
        fail('分野 ' + area + ' が ' + AREAS + ' にありません（分野を足すなら ' + LIMITS + ' にも同じ名前で足す）');
        continue;
      }
      const bytes = Buffer.byteLength(source);
      if (kind === 'Decision') {
        budget.decisions += 1;
        if (!decisionBody(body)) fail('本文は「## 決定」「## 理由」「## 守り方」の 3 節だけを、この順で、どれも中身を入れて書いてください');
        if (bytes > MAX_DECISION_BYTES || source.replace(/\n$/, '').split('\n').length > MAX_DECISION_LINES) {
          fail('決定が ' + MAX_DECISION_LINES + ' 行か ' + MAX_DECISION_BYTES + ' バイトを超えています。1 件 1 決定に分けるか、今の動きの説明は ' + SPECS + ' へ移す');
        }
      } else {
        budget.specBytes = bytes;
        if (!body.startsWith('## ') || !body.split('\n').some(line => line.trim() && !line.trimStart().startsWith('#'))) {
          fail('仕様は「## 」の見出しで始め、今の動きを書いてください');
        }
      }
      if (/^ *(?:~~~|\x60{3}|[-=]{3,} *$)/m.test(body)) {
        fail('コードブロックと下線の見出しは使わず、素の Markdown で書いてください');
      }
      for (const path of meta.paths) {
        if (!repoPath(path) || !exists(path)) fail('paths のパスがリポジトリにありません: ' + path);
      }
      if (!meta.paths.some(path => roots.some(([root, owner]) =>
        owner === area && (owns(root, path) || (folders.has(path) && owns(root, path + '/')))))) {
        fail('paths に、分野 ' + area + ' に属するパスを 1 つ入れてください');
      }
      checkReferences(body, file, exists, roots, fail);
    } catch (error) {
      fail(error.message);
    }
  }
  for (const where of [...uncovered].sort()) {
    errors.push(where + ': どの分野にも入っていません。' + AREAS + ' の areas のどれかにこのパスを足す（コミットの末尾に Decision: が要るかは検査が示す）');
  }
  const limitUpdates = [];
  if (errors.length) return { errors, limitUpdates, usage, uncovered: uncovered.size };
  const areas = Object.keys(limits);
  for (const [i, area] of areas.entries()) {
    const used = usage.get(area);
    let needsUpdate = false;
    for (const field of limitFields) {
      const limit = limits[area][field];
      if (used[field] !== limit) {
        needsUpdate = true;
        errors.push(area + ': ' + field + ' が ' + used[field] + '（' + LIMITS + ' は ' + limit + '）');
      }
    }
    if (needsUpdate) {
      const comma = i === areas.length - 1 ? '' : ',';
      limitUpdates.push(`  "${area}": { "decisions": ${used.decisions}, "specBytes": ${used.specBytes} }${comma}`);
    }
  }
  return { errors, limitUpdates, usage, uncovered: uncovered.size };
}

function changes(parent, commit) {
  const options = ['--no-renames', '--name-status', '-z'];
  const output = !commit ? git(['diff', '--cached', ...options, ...(parent ? [parent] : []), '--'])
    : parent ? git(['diff', ...options, parent, commit, '--'])
    : git(['diff-tree', '--root', '--no-commit-id', '-r', ...options, commit]);
  const parts = nulList(output);
  const result = new Map();
  for (let i = 0; i < parts.length; i += 2) result.set(parts[i + 1], parts[i]);
  return result;
}

function expectedTrailers(delta, parent, commit, fail) {
  const expected = new Set();
  for (const [file, status] of delta) {
    const entry = managedPath(file);
    if (entry?.id) {
      const id = entry.kind === 'Spec' ? 'spec/' + entry.id : entry.id;
      const action = status === 'A' ? 'add' : status === 'D' ? 'remove' : 'edit';
      expected.add('Decision: ' + id + ' ' + action);
    } else if (entry) {
      fail('台帳のパスが正しくありません: ' + file);
    }
  }
  if (delta.has(LIMITS)) expected.add(limitsTrailer);
  if (delta.has(AREAS) && delta.get(AREAS) !== 'D') {
    const before = parent && delta.get(AREAS) !== 'A' ? readJson(file => git(['show', parent + ':' + file]), AREAS) : null;
    const after = readJson(file => git(['show', (commit ?? '') + ':' + file]), AREAS);
    if (after.allowedMarkdown.some(file => !before?.allowedMarkdown.includes(file))) expected.add(allowlistTrailer);
  }
  return expected;
}

function checkTrailers(delta, parent, commit, message, fail) {
  const expected = expectedTrailers(delta, parent, commit, fail);
  const trailers = git(['interpret-trailers', '--parse'], message).trim().split('\n');
  const tracked = trailers.filter(line => /^Decision:/i.test(line));
  const missing = [...expected].filter(line => !tracked.includes(line));
  if (expected.size && !trailers.some(line => /^Why: \S/.test(line) && line !== whyTemplate)) missing.push(whyTemplate);
  if (missing.length) fail('コミットメッセージの末尾（空行の後）に次の行を足してください。Why には理由を書く:\n' + missing.join('\n'));
  for (const [i, line] of tracked.entries()) {
    if (!expected.has(line) || tracked.indexOf(line) !== i) fail('この変更に要らない、または重複した Decision: 行です: ' + line);
  }
}

function newChanges(first, otherParents, commit) {
  const delta = changes(first, commit);
  const otherChanges = otherParents.map(parent => changes(parent, commit));
  // 別の親からそのまま入ってきた変更は、もとのコミットで検査済み。
  for (const file of delta.keys()) {
    if (otherChanges.some(diff => !diff.has(file))) delta.delete(file);
  }
  return delta;
}

function stagedChanges() {
  const mergeHead = git(['rev-parse', '--git-path', 'MERGE_HEAD']).trim();
  const parents = existsSync(mergeHead) ? readFileSync(mergeHead, 'utf8').trim().split(/\s+/) : [];
  return newChanges(null, parents);
}

function checkHistory(base, head) {
  const errors = [];
  const resolve = ref => git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
  const range = ZERO.test(base) ? resolve(head) : resolve(base) + '..' + resolve(head);
  const commits = git(['rev-list', '--reverse', '--topo-order', '--parents', range]).trim();
  for (const line of commits ? commits.split('\n') : []) {
    const [commit, first, ...otherParents] = line.split(' ');
    const fail = message => errors.push(commit.slice(0, 12) + ': ' + message);
    const message = git(['show', '-s', '--format=%B', commit]);
    checkTrailers(newChanges(first, otherParents, commit), first, commit, message, fail);
  }
  return errors;
}

async function main(args) {
  if (args.length === 2 && args[0] === '--commit-msg') {
    const message = readFileSync(args[1], 'utf8');
    const delta = stagedChanges();
    if (![...delta.keys()].some(file => managedPath(file) || file === AREAS || file === LIMITS)) return 0;
    const errors = [];
    checkTrailers(delta, 'HEAD', null, message, error => errors.push(error));
    for (const error of errors) console.error(error);
    return errors.length ? 1 : 0;
  }
  const staged = args.length === 1 && args[0] === '--staged';
  const range = args.length === 3 && args[0] === '--range';
  if (args.length && !staged && !range) {
    throw new Error('使い方: node scripts/lint-decisions.mjs [--staged | --range BASE HEAD | --commit-msg FILE]');
  }
  process.chdir(git(['rev-parse', '--show-toplevel']).trim());
  const fileArgs = ['ls-files', '-z', '--cached'];
  if (!staged) fileArgs.push('--others', '--exclude-standard');
  const files = new Set(nulList(git(fileArgs)));
  if (!staged) {
    for (const file of nulList(git(['ls-files', '-z', '--deleted']))) files.delete(file);
  }
  const readFile = staged ? file => git(['show', ':' + file]) : file => readFileSync(file, 'utf8');
  const { errors, limitUpdates, usage, uncovered } = await checkTree(files, readFile);
  if (limitUpdates.length) {
    const trailers = staged ? expectedTrailers(stagedChanges(), 'HEAD', null, () => {}) : new Set();
    trailers.add(limitsTrailer);
    errors.push(LIMITS + ' の次の項目を置き換えてください:', ...limitUpdates,
      'コミットメッセージの末尾に次の行を足してください（Why には理由を書く）:', ...trailers, whyTemplate);
  }
  if (range) errors.push(...checkHistory(args[1], args[2]));
  for (const error of errors) console.error(error);
  if (errors.length) return 1;
  const totals = [...usage.values()];
  console.log('決定台帳: 決定 ' + totals.reduce((sum, area) => sum + area.decisions, 0) +
    ' 件・仕様 ' + totals.filter(area => area.specBytes).length + ' 本・分野 ' + usage.size + ' 個。');
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error.stderr?.trim() || error.message);
  process.exitCode = 1;
}
