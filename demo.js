#!/usr/bin/env node
/**
 * 과제 02 데모: 사용자별 위키 트리 기반 고객 문의 답변 초안 에이전트
 *
 * 실행:  node demo.js            (5건 전부)
 *        node demo.js C003       (한 건)
 *        node demo.js C001 C005  (여러 건)
 *        node demo.js --runs 2 --compare results/round2   (건별 2회 실행 + 이전 라운드와 비교해 summary.md 작성)
 *        node demo.js --card C005_run2   (저장된 결과로 상담원 검수 카드만 다시 생성, LLM 호출 없음; all 이면 results/의 전부)
 *
 * 외부 패키지 없음. LLM은 `claude -p`(Claude Code CLI)를 child_process로 호출한다.
 * 환경변수: CLAUDE_BIN(기본 claude), CLAUDE_MODEL(선택)
 *
 * LLM 입력 원칙: wiki_tree, 문의 원문, 접수 시각, 검색된 정책 조항(+충돌 검사 시 생성된 초안)만 넣는다.
 * expected / gold_draft / baseline_answers 는 LLM에 절대 넣지 않으며, 호출 전 누출 검사를 한다.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = __dirname;
const DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'inquiries.json'), 'utf8'));
const POLICY_MD = fs.readFileSync(path.join(ROOT, 'policies.md'), 'utf8');
let RESULTS_DIR = path.join(ROOT, 'results');

// ─────────────────────────────────────────────────────────────
// 공통 유틸
// ─────────────────────────────────────────────────────────────
const line = (t) => console.log(`\n━━ ${t} ${'━'.repeat(Math.max(0, 56 - t.length * 2))}`);
const uniq = (a) => [...new Set(a)];
const norm = (s) => String(s || '').replace(/\(.*?\)/g, '').replace(/\s+/g, '').trim();

function toUTCDate(s) {
  const [y, m, d] = String(s).slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}
const DAY = 86400000;
const addDays = (s, n) => new Date(toUTCDate(s) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((toUTCDate(to) - toUTCDate(from)) / DAY);
const md = (s) => { const d = new Date(toUTCDate(s)); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };
/** 문장에 날짜가 언급됐는지: 12/11, 12월 11일, 2026-12-11, 2026.12.11, 12.11 등 형식 허용 */
function dateMentioned(text, iso) {
  const d = new Date(toUTCDate(iso));
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, day = d.getUTCDate();
  const p2 = (n) => String(n).padStart(2, '0');
  const patterns = [
    new RegExp(`(^|[^\\d])0?${m}\\s*/\\s*0?${day}(?!\\d)`),
    new RegExp(`(^|[^\\d])0?${m}\\s*월\\s*0?${day}\\s*일`),
    new RegExp(`${y}\\s*[-.]\\s*${p2(m)}\\s*[-.]\\s*${p2(day)}`),
    new RegExp(`(^|[^\\d])0?${m}\\.\\s*0?${day}(?!\\d)`),
  ];
  return patterns.some((re) => re.test(text));
}

function flatText(v) {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map(flatText).join(' | ');
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => (typeof x === 'object' ? `${k}: ${flatText(x)}` : String(x))).join(' | ');
  return String(v);
}

function bigrams(s) {
  const t = String(s).replace(/[\s\p{P}]+/gu, '');
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}
function overlap(query, doc) {
  const Q = bigrams(query), D = bigrams(doc);
  if (!Q.size) return 0;
  let n = 0;
  for (const x of Q) if (D.has(x)) n++;
  return n / Q.size;
}

function splitSentences(text) {
  return String(text)
    .split(/\n+/)
    .flatMap((p) => p.split(/(?<=[.?!])\s+/))
    .map((s) => s.trim())
    .filter(Boolean);
}

// ─────────────────────────────────────────────────────────────
// 정책 파싱 (## 제n조 (제목) / 1. 내용)
// ─────────────────────────────────────────────────────────────
function parsePolicies(mdText) {
  const clauses = [];
  let art = null;
  for (const l of mdText.split(/\r?\n/)) {
    let m = l.match(/^##\s*제(\d+)조\s*\((.+?)\)/);
    if (m) { art = { no: +m[1], title: m[2] }; continue; }
    m = l.match(/^(\d+)\.\s+(.+)/);
    if (m && art) clauses.push({ ref: `${art.no}조 ${m[1]}항`, article: art.no, para: +m[1], title: art.title, text: m[2].trim() });
  }
  return clauses;
}
const POLICIES = parsePolicies(POLICY_MD);
const POLICY_REFS = new Set(POLICIES.map((c) => c.ref));

/**
 * 1조 3항(우선순위 조항)을 policies.md 본문에서 파싱해 조항 → 순위 표를 만든다. (코드에 순서를 고정하지 않음)
 * "① 제3조(...) ② 제2조 제1항(...) ③ ...(제6조 제3항, ...) ④ ..." → [{rank:1, refs:['3조']}, ...]
 */
const PRIORITY_REF = '1조 3항';
function parsePriority() {
  const clause = POLICIES.find((p) => p.ref === PRIORITY_REF);
  if (!clause) return [];
  const marks = '①②③④⑤⑥⑦⑧⑨';
  const parts = clause.text.split(new RegExp(`([${marks}])`));
  const tiers = [];
  for (let i = 1; i < parts.length; i += 2) {
    const rank = marks.indexOf(parts[i]) + 1;
    const refs = [...parts[i + 1].matchAll(/제?(\d+)조(?:\s*제?(\d+)항)?/g)].map((m) => (m[2] ? `${m[1]}조 ${m[2]}항` : `${m[1]}조`));
    tiers.push({ rank, refs, label: parts[i + 1].trim() });
  }
  return tiers;
}
const PRIORITY_TIERS = parsePriority();
function priorityRank(ref) {
  const art = String(ref).match(/^(\d+)조/)?.[1];
  for (const t of PRIORITY_TIERS) if (t.refs.includes(ref) || t.refs.includes(`${art}조`)) return t.rank;
  return null;
}

// ─────────────────────────────────────────────────────────────
// 1) 검색: 규칙 기반 (키워드 의도 → 위키 섹션·정책 조문) + 바이그램 유사도 순위
// ─────────────────────────────────────────────────────────────
const INTENTS = [
  { name: '환불',   cues: ['환불', '돌려', '취소'],                                      sections: ['payments', 'refunds', 'inquiry_history'], articles: [6] },
  { name: '결제',   cues: ['결제', '샀', '구매', '산 거', '패키지', '돈'],                 sections: ['payments'],                               articles: [] },
  { name: '미지급', cues: ['안 들어', '안들어', '미지급', '못 받', '없어요', '안 왔', '안왔'], sections: ['payments', 'rewards'],                    articles: [] },
  { name: '보상',   cues: ['보상', '점검', '우편'],                                      sections: ['rewards', 'login_activity'],              articles: [5] },
  { name: '제재',   cues: ['정지', '제재', '제한', '억울', '차단', '밴'],                   sections: ['sanctions', 'appeals', 'inquiry_history'], articles: [7] },
  { name: '재문의', cues: ['저번', '전에', '하셨잖', '지난번', '다시'],                     sections: ['inquiry_history'],                        articles: [] },
];
const ALWAYS_ARTICLES = [2, 3]; // 답변 원칙·승인 대상은 모든 초안에 적용

function flattenWiki(tree) {
  const nodes = [];
  for (const [key, val] of Object.entries(tree)) {
    if (key === 'uid') continue;
    if (Array.isArray(val)) {
      if (!val.length) nodes.push({ path: key, section: key, id: null, empty: true, text: '(없음)' });
      val.forEach((item, i) => nodes.push({ path: `${key}[${i}]`, section: key, id: item.id || item.ticket_id || null, data: item, text: flatText(item) }));
    } else if (val && typeof val === 'object') {
      nodes.push({ path: key, section: key, id: null, data: val, text: flatText(val) });
    }
  }
  return nodes;
}

function retrieve(c) {
  const q = c.inquiry;
  const hits = INTENTS.filter((it) => it.cues.some((cue) => q.includes(cue)));
  const intentNames = hits.map((h) => h.name);

  // 위키 노드
  const sectionReason = {};
  for (const h of hits) for (const s of h.sections) (sectionReason[s] ||= []).push(h.name);
  const nodes = flattenWiki(c.wiki_tree).map((n) => ({
    ...n,
    score: +(((sectionReason[n.section] ? 1 : 0) + overlap(q, n.text))).toFixed(2),
    reason: sectionReason[n.section] ? `의도: ${uniq(sectionReason[n.section]).join(', ')}` : '유사도',
  }));
  let wikiHits = nodes.filter((n) => sectionReason[n.section]);
  if (!wikiHits.length) wikiHits = nodes.filter((n) => !n.empty).sort((a, b) => b.score - a.score).slice(0, 3);
  wikiHits.sort((a, b) => b.score - a.score);

  // 정책 조항
  const artReason = {};
  for (const a of ALWAYS_ARTICLES) artReason[a] = ['항상 포함'];
  for (const h of hits) for (const a of h.articles) (artReason[a] ||= []).push(`의도: ${h.name}`);
  if (intentNames.includes('미지급') && intentNames.includes('결제')) (artReason[4] ||= []).push('의도: 결제+미지급');
  const policyHits = POLICIES.filter((p) => artReason[p.article] || p.ref === PRIORITY_REF).map((p) => ({
    ...p,
    reason: p.ref === PRIORITY_REF ? '항상 포함 (우선순위)' : uniq(artReason[p.article]).join(', '),
    score: +overlap(q, p.text).toFixed(2),
  }));

  return { intents: intentNames, wiki: wikiHits, policies: policyHits };
}

// ─────────────────────────────────────────────────────────────
// LLM 호출 (claude -p, 도구 없음, 빈 임시 폴더에서 실행 → 로컬 파일 접근 차단)
// ─────────────────────────────────────────────────────────────
function assertNoLeak(prompt, c) {
  const forbidden = [
    c.gold_draft,
    ...Object.values(c.baseline_answers || {}),
    JSON.stringify(c.expected),
    JSON.stringify(c.evidence),
  ].filter(Boolean); // 플래그 이름 등 개별 단어는 분류 체계의 일반 어휘라 검사하지 않음
  for (const f of forbidden) {
    const probe = String(f).slice(0, 40);
    if (probe && prompt.includes(probe)) throw new Error(`누출 감지: LLM 프롬프트에 정답/기대값 일부가 포함됨 → "${probe}"`);
  }
  for (const k of ['gold_draft', 'baseline_answers', '"expected"']) {
    if (prompt.includes(k)) throw new Error(`누출 감지: 프롬프트에 "${k}" 키가 포함됨`);
  }
}

function callClaude(prompt, c) {
  assertNoLeak(prompt, c);
  const bin = process.env.CLAUDE_BIN || 'claude';
  const model = process.env.CLAUDE_MODEL ? ` --model ${process.env.CLAUDE_MODEL}` : '';
  const cmd = `${bin} -p --tools "" --strict-mcp-config --no-session-persistence --output-format text${model}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-demo-'));
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const r = spawnSync(cmd, { shell: true, input: prompt, encoding: 'utf8', cwd: tmp, timeout: 300000, maxBuffer: 16 * 1024 * 1024 });
      if (r.error) throw r.error;
      if (r.status !== 0) throw new Error(`claude -p 실패 (exit ${r.status}): ${String(r.stderr).slice(0, 500)}`);
      try {
        const out = r.stdout;
        return { raw: out, json: JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)) };
      } catch (e) {
        if (attempt === 2) throw new Error(`LLM 응답 JSON 파싱 실패: ${r.stdout.slice(0, 300)}`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ─────────────────────────────────────────────────────────────
// 트리 검색 (옵션 --retrieval tree). 기본값 full은 이 블록을 쓰지 않는다.
//   wiki/<uid>/summary.json          고객 요약 (진행 중인 건, 최근 안내, 가지별 건수, 기타 항목)
//   wiki/<uid>/index.json            가지별 노드 목록
//   wiki/<uid>/<가지>/<ID>.json       가지별 노드 (payments, inquiries, rewards, sanctions)
// ─────────────────────────────────────────────────────────────
const OPTS = { retrieval: 'full', budget: 6000, wikiDir: null, dryRun: false };
const BRANCH_OF_SECTION = { payments: 'payments', inquiry_history: 'inquiries', rewards: 'rewards', sanctions: 'sanctions' };
const BRANCH_NAMES = uniq(Object.values(BRANCH_OF_SECTION));
const nodeIdOf = (d) => d.id || d.ticket_id;
const nodeDate = (d) => String(d.datetime || d.date || d.sent_at || '').slice(0, 10) || null;
const nodeName = (d) => d.product || d.item || d.event || d.topic || d.type || '';

/** 위키 원본에서 고객 요약 생성 (규칙 기반, LLM 없음) */
function summarizeWiki(tree, refDate) {
  const open = [];
  for (const p of tree.payments || []) {
    if (p.delivery && /실패/.test(p.delivery.status || '')) open.push({ id: p.id, branch: 'payments', what: `${p.product} 지급 실패` });
    if (p.usage === '미사용' && !/환불/.test(p.status || '') && daysBetween(nodeDate(p), refDate) <= 7) open.push({ id: p.id, branch: 'payments', what: `${p.product} 미사용 (환불 신청 기한 ${addDays(nodeDate(p), 7)})` });
    if (p.valid_until && p.valid_until >= refDate) open.push({ id: p.id, branch: 'payments', what: `${p.product} 이용 중 (~${p.valid_until})` });
  }
  for (const r of tree.rewards || []) if (r.status === '미수령' && (!r.expires_at || r.expires_at >= refDate)) open.push({ id: r.id, branch: 'rewards', what: `${r.item || r.event} 미수령 (보관 만료 ${r.expires_at})` });
  for (const s of tree.sanctions || []) if (s.release_at && s.release_at >= refDate) open.push({ id: s.id, branch: 'sanctions', what: `${s.type} 진행 중 (해제 예정 ${s.release_at})` });
  const recent = [...(tree.inquiry_history || [])]
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .slice(0, 3)
    .map((q) => ({ ticket_id: q.ticket_id, date: q.date, topic: q.topic, agent_answer: q.agent_answer || null }));
  const counts = {};
  for (const [sec, br] of Object.entries(BRANCH_OF_SECTION)) counts[br] = (tree[sec] || []).length;
  const other = {};
  for (const [k, v] of Object.entries(tree)) if (k !== 'uid' && !BRANCH_OF_SECTION[k]) other[k] = v;
  return { uid: tree.uid, as_of: refDate, open_items: open, recent_guidance: recent, counts, other };
}

/** 위키 원본 → 트리 파일 생성 (해당 고객 폴더만 새로 씀) */
function buildWikiFiles(tree, baseDir, refDate) {
  const dir = path.join(ROOT, baseDir, String(tree.uid));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const index = { uid: tree.uid, branches: {} };
  for (const [sec, br] of Object.entries(BRANCH_OF_SECTION)) {
    const items = tree[sec] || [];
    index.branches[br] = items.map((d) => ({ id: nodeIdOf(d), date: nodeDate(d), name: nodeName(d), file: `${br}/${nodeIdOf(d)}.json` }));
    if (!items.length) continue;
    fs.mkdirSync(path.join(dir, br), { recursive: true });
    for (const d of items) fs.writeFileSync(path.join(dir, br, `${nodeIdOf(d)}.json`), JSON.stringify(d, null, 2), 'utf8');
  }
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summarizeWiki(tree, refDate), null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(index, null, 2), 'utf8');
  return dir;
}

function loadWikiFiles(dir) {
  const summary = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  const nodes = [];
  for (const [br, list] of Object.entries(index.branches)) {
    for (const e of list) nodes.push({ branch: br, id: e.id, data: JSON.parse(fs.readFileSync(path.join(dir, e.file), 'utf8')) });
  }
  return { summary, nodes };
}

/** 문의 원문의 날짜 표현 → 날짜 구간 목록 */
function dateWindows(q, today) {
  const w = [];
  const dow = (new Date(toUTCDate(today)).getUTCDay() + 6) % 7; // 월=0
  if (/어제/.test(q)) w.push([addDays(today, -1), addDays(today, -1), '어제']);
  if (/그제|그저께/.test(q)) w.push([addDays(today, -2), addDays(today, -2), '그제']);
  if (/오늘/.test(q)) w.push([today, today, '오늘']);
  if (/지난\s?주/.test(q)) { const mon = addDays(today, -dow - 7); w.push([mon, addDays(mon, 6), '지난주']); }
  if (/이번\s?주/.test(q)) w.push([addDays(today, -dow), today, '이번 주']);
  if (/지난\s?달/.test(q)) {
    const d = new Date(toUTCDate(today));
    const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)).toISOString().slice(0, 10);
    w.push([first, last, '지난달']);
  }
  for (const m of q.matchAll(/(\d+)\s*일\s*전/g)) { const d = addDays(today, -Number(m[1])); w.push([d, d, m[0]]); }
  for (const m of q.matchAll(/(?<![\d,])(\d{1,2})\s*(?:\/|월\s*)(\d{1,2})\s*일?(?![\d,])/g)) {
    let y = Number(today.slice(0, 4));
    let d = `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
    if (d > today) d = `${y - 1}${d.slice(4)}`;
    w.push([d, d, m[0]]);
  }
  return w;
}

/** 가지 안 노드 순위: 날짜 일치(2) + 상품·주제명 일치(2) + 최근성(0~1) + 키워드 유사도(0~1) */
function rankNode(d, q, today, windows) {
  const date = nodeDate(d);
  const dateHit = date && windows.some(([a, b]) => date >= a && date <= b) ? 2 : 0;
  const tokens = String(nodeName(d)).split(/[\s,·()]+/).map((t) => t.replace(/[\d]+/g, '')).filter((t) => t.length >= 2);
  const nameHit = tokens.some((t) => q.includes(t)) ? 2 : 0;
  const recency = date ? 1 / (1 + Math.max(0, daysBetween(date, today)) / 30) : 0;
  const sim = overlap(q, flatText(d));
  const score = dateHit + nameHit + recency + sim;
  return { score: +score.toFixed(3), parts: { date: dateHit, name: nameHit, recency: +recency.toFixed(3), similarity: +sim.toFixed(3) } };
}

/** 트리 검색: ①요약·진행 중인 건·최근 안내 항상 포함 ②의도로 가지 선택 ③가지 안 순위 ④글자 수 예산 초과분은 낮은 순위부터 제외 */
function treeRetrieve(c, ret) {
  const today = c.received_at.slice(0, 10);
  const dir = buildWikiFiles(c.wiki_tree, OPTS.wikiDir || 'wiki', today);
  const { summary, nodes } = loadWikiFiles(dir);

  // ① 항상 포함
  const pinned = uniq([...summary.open_items.map((o) => o.id), ...summary.recent_guidance.map((g) => g.ticket_id)]);
  // ② 가지 선택 (기존 의도 규칙의 위키 섹션을 가지로 변환)
  const sections = uniq(INTENTS.filter((it) => ret.intents.includes(it.name)).flatMap((it) => it.sections));
  let selected = uniq(sections.map((s) => BRANCH_OF_SECTION[s]).filter(Boolean));
  if (!selected.length) selected = BRANCH_NAMES.slice();
  // ③ 순위
  const windows = dateWindows(c.inquiry, today);
  const ranked = nodes
    .filter((n) => selected.includes(n.branch) && !pinned.includes(n.id))
    .map((n) => ({ ...n, ...rankNode(n.data, c.inquiry, today, windows) }))
    .sort((a, b) => b.score - a.score || String(b.id).localeCompare(String(a.id)));
  const pinnedNodes = nodes.filter((n) => pinned.includes(n.id));
  const unselected = nodes.filter((n) => !selected.includes(n.branch) && !pinned.includes(n.id));

  // ④ 예산
  const makeContext = (kept, overBudget) => {
    const branches = {};
    for (const n of [...pinnedNodes, ...kept]) (branches[n.branch] ||= []).push(n.data);
    const omittedIds = [...unselected.map((n) => n.id), ...overBudget.map((n) => n.id)];
    const byBranch = {};
    for (const n of [...unselected, ...overBudget]) byBranch[n.branch] = (byBranch[n.branch] || 0) + 1;
    return {
      uid: summary.uid,
      summary: { as_of: summary.as_of, open_items: summary.open_items, recent_guidance: summary.recent_guidance, counts: summary.counts, other: summary.other },
      branches,
      omitted: { count: omittedIds.length, by_branch: byBranch },
    };
  };
  let kept = ranked.slice();
  const over = [];
  let context = makeContext(kept, over);
  while (JSON.stringify(context, null, 2).length > OPTS.budget && kept.length) {
    over.unshift(kept.pop());
    context = makeContext(kept, over);
  }
  const contextText = JSON.stringify(context, null, 2);
  const info = {
    mode: 'tree',
    dir: path.relative(ROOT, dir),
    budget_chars: OPTS.budget,
    context_chars: contextText.length,
    pinned_over_budget: contextText.length > OPTS.budget,
    selected_branches: selected,
    date_windows: windows.map(([a, b, label]) => ({ label, from: a, to: b })),
    pinned: pinnedNodes.map((n) => ({ id: n.id, branch: n.branch, why: summary.open_items.some((o) => o.id === n.id) ? '진행 중인 건' : '최근 안내' })),
    included: kept.map((n) => ({ id: n.id, branch: n.branch, score: n.score, parts: n.parts })),
    excluded: {
      count: unselected.length + over.length,
      unselected_branch: unselected.map((n) => n.id),
      over_budget: over.map((n) => ({ id: n.id, branch: n.branch, score: n.score })),
    },
    total_nodes: nodes.length,
  };
  return { context, contextText, info };
}

/** 트리 검색 결과를 프롬프트의 위키 블록으로 */
function treeWikiBlock(tr) {
  const n = tr.info.excluded.count;
  return `[고객 위키 (트리 검색 결과: 요약·진행 중인 건·최근 안내 + 문의와 관련된 가지의 상위 기록)]
${n ? `※ 이 고객의 기록 중 ${n}건은 검색에서 제외되어 아래에 없습니다(omitted 참고). 아래에 없는 기록의 내용을 추정해서 쓰지 마세요.\n` : ''}${tr.contextText}`;
}

/** --wiki-dir 로 지정한 폴더의 source/<uid>.json 이 있으면 그 위키로 바꿔 끼움 (확장 실험용) */
function applyWikiDir(c) {
  if (!OPTS.wikiDir) return c;
  const src = path.join(ROOT, OPTS.wikiDir, 'source', `${c.customer.uid}.json`);
  if (!fs.existsSync(src)) return c;
  return { ...c, wiki_tree: JSON.parse(fs.readFileSync(src, 'utf8')) };
}

/** 확장 실험용 가상 위키: 고객 31502의 이력을 결제 nPay건, 문의 nInq건으로 늘림 (시드 고정, 원래 기록은 그대로 포함) */
function makeLargeWiki(uid = '31502', nPay = 100, nInq = 50, outDir = 'wiki_large') {
  const c = DATA.cases.find((x) => x.customer.uid === uid);
  if (!c) throw new Error(`고객 ${uid} 없음`);
  const base = JSON.parse(JSON.stringify(c.wiki_tree));
  let seed = 20261210;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const p2 = (n) => String(n).padStart(2, '0');
  const randDate = (from, to) => addDays(from, Math.floor(rnd() * (daysBetween(from, to) + 1)));

  // 결제: 원래 건 + 월정액 월 결제(2025-01~2026-10, 이용 기간 모두 만료) + 기타 상품
  const payments = [...(base.payments || [])];
  let pid = 30001;
  for (let y = 2025, m = 1; payments.length < nPay && (y < 2026 || m <= 10);) {
    const d = `${y}-${p2(m)}-20`;
    payments.push({ id: `P-${pid++}`, datetime: d, product: '월정액', amount_krw: 9900, status: '승인', usage: '사용 이력 있음', valid_until: addDays(d, 29) });
    if (++m > 12) { m = 1; y++; }
  }
  const products = [['다이아 500개', 5500, '사용 완료'], ['다이아 1,000개', 11000, '사용 완료'], ['성장 패키지', 33000, '사용 이력 있음'], ['코스튬 패키지', 22000, '사용 이력 있음'], ['이벤트 뽑기권 10회', 15000, '사용 완료']];
  while (payments.length < nPay) {
    const [name, amt, usage] = pick(products);
    payments.push({ id: `P-${pid++}`, datetime: randDate('2025-01-03', '2026-11-18'), product: name, amount_krw: amt, status: '승인', usage });
  }
  // 과거 환불 3건 (미사용 상태에서 환불 완료)
  const refunds = [...(base.refunds || [])];
  const refundable = payments.filter((p) => p.product !== '월정액' && !base.payments.some((b) => b.id === p.id));
  const refunded = [];
  for (let i = 0; i < 3 && refundable.length; i++) {
    const p = refundable.splice(Math.floor(rnd() * refundable.length), 1)[0];
    p.status = '환불 완료'; p.usage = '미사용';
    refunds.push({ payment_id: p.id, date: addDays(p.datetime, 2) });
    refunded.push(p);
  }
  payments.sort((a, b) => String(a.datetime).localeCompare(String(b.datetime)));

  // 문의: 원래 건 + 과거 환불 문의 3건 + T-7730 이후의 최근 문의 4건 + 기타
  const topics = [['로그인 오류', '앱 재설치 및 캐시 삭제 방법 안내'], ['버그 제보', '재현 경로 확인 후 개발팀 전달 안내'], ['이벤트 보상 문의', '이벤트 기간 내 접속 이력 기준으로 지급됨을 안내'], ['결제 확인', '결제 내역 정상 승인 확인 안내'], ['계정 연동', '연동 해제 후 재연동 방법 안내'], ['닉네임 변경', '닉네임 변경권 사용 방법 안내'], ['기기 변경', '계정 연동 후 기기 변경 방법 안내']];
  const inquiries = [...(base.inquiry_history || [])];
  let tid = 6101;
  for (const p of refunded) inquiries.push({ ticket_id: `T-${tid++}`, date: addDays(p.datetime, 1), topic: '환불 요청', agent_answer: `미사용 확인되어 ${p.id} 환불 처리 완료` });
  for (const [d, t] of [['2026-11-25', 2], ['2026-11-28', 1], ['2026-12-02', 0], ['2026-12-06', 5]]) inquiries.push({ ticket_id: `T-${tid++}`, date: d, topic: topics[t][0], agent_answer: topics[t][1] });
  while (inquiries.length < nInq) {
    const [topic, ans] = pick(topics);
    inquiries.push({ ticket_id: `T-${tid++}`, date: randDate('2025-01-10', '2026-11-15'), topic, agent_answer: ans });
  }
  inquiries.sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const tree = { ...base, payments, inquiry_history: inquiries, refunds };
  fs.mkdirSync(path.join(ROOT, outDir, 'source'), { recursive: true });
  const srcFile = path.join(ROOT, outDir, 'source', `${uid}.json`);
  fs.writeFileSync(srcFile, JSON.stringify(tree, null, 2), 'utf8');
  const dir = buildWikiFiles(tree, outDir, c.received_at.slice(0, 10));
  console.log(`가상 위키 생성: ${path.relative(ROOT, srcFile)} (결제 ${payments.length}건, 문의 ${inquiries.length}건, 환불 ${refunds.length}건)`);
  console.log(`트리 파일: ${path.relative(ROOT, dir)}${path.sep}`);
  return tree;
}

// ─────────────────────────────────────────────────────────────
// 2)+3) 분류·초안 (LLM 1회)
// ─────────────────────────────────────────────────────────────
const TAXONOMY = `category: 결제 | 보상 | 제재 | 계정 | 버그 | 기타
subcategory 예시: 결제 → 미지급, 환불, 환불 재문의, 결제 오류 / 보상 → 수령 안내, 미지급 / 제재 → 사유 문의, 이의신청 / 계정 → 로그인 불가, 해킹 의심
action: 안내 | 되묻기 | 상담원 검토 | 재지급 | 환불 | 안내 + 이의신청 유도
urgency: 높음 | 보통 | 낮음
flags (해당할 때만, 없으면 빈 배열): 기한 임박, 대상 불명확, 이전 답변 충돌, 탐지 방법 비공개`;

function buildDraftPrompt(c, ret, wikiBlock = null) {
  const policyText = ret.policies.map((p) => `- ${p.ref} (${p.title}): ${p.text}`).join('\n');
  return `당신은 게임 고객센터의 문의 분류·답변 초안 작성 에이전트입니다. 작성한 초안은 상담원이 검수한 뒤 발송됩니다.

[문의 접수 시각] ${c.received_at}  (오늘 날짜 기준으로 기한을 계산하세요)

[고객 문의 원문]
${c.inquiry}

${wikiBlock || `[고객 위키 트리 (JSON)]
${JSON.stringify(c.wiki_tree, null, 2)}`}

[검색된 운영 정책 조항] (이 조항만 인용할 수 있음)
${policyText}

[분류 체계]
${TAXONOMY}

[초안 작성 규칙]
1. 위키 트리에 있는 사실만 쓰세요. 날짜·금액·상품·처리 상태 등 사실이 들어간 문장에는 문장 끝에 근거 ID를 붙이세요. 예: [결제 P-12345], [티켓 T-1234], [지급로그 R-1234], [제재 S-1234]
2. 가능/불가/대상/기한 같은 판단에는 [정책 n조 m항]을 붙이세요. 위 목록에 없는 조항은 인용하지 마세요.
3. 근거 ID와 정책은 한 괄호에 함께 써도 됩니다. 예: [티켓 T-1234, 정책 6조 2항]
4. 상담원 승인이 필요한 처리(재지급·환불·보상 지급·제재 변경)는 아직 실행되지 않았습니다. "처리했습니다", "요청해 두었습니다", "지급되었습니다" 같은 완료·확정 표현을 쓰지 마세요.
5. 문의 대상이 하나로 특정되지 않으면 임의로 고르지 말고 되물으세요.
6. 고객의 주장이 위키의 이전 답변과 다르면 이전 답변을 임의로 번복하지 마세요. 다만 "확인하겠습니다"로만 끝내지 말고, 위키에 기록된 이전 답변 내용과 그 근거가 된 사실·정책을 근거와 함께 다시 안내한 뒤, 고객이 다른 안내를 받았다면 알려 달라고 요청하세요.
7. 3일 이내로 임박한 기한이 있으면 그 내용을 첫 문장에 안내하세요.
8. 환불이 불가하거나 어렵다고 안내할 때는 정책상 가능한 대안(잔여 이용 기간 등 위키에 근거가 있는 것)을 함께 안내하세요.
9. 고객에게 보내는 존댓말로 3~5문장. 내부 판정 기준이나 탐지 방법은 쓰지 마세요.
10. 검색된 조항들이 이 문의에서 서로 다른 처리를 요구하면 [정책 1조 3항]의 우선순위에 따라 적용하세요. 실제로 한 조항을 다른 조항보다 우선 적용한 경우에만 priority.applied에 기록하세요. 충돌이 없었다면 applied는 빈 배열로 두고 note에 그 이유를 쓰세요.
11. 분류 이유나 처리 방식의 근거가 된 조항(예: 2조 2항 되묻기, 2조 4항 임박 기한 안내)은 그 처리가 드러나는 초안 문장에 함께 인용하세요. 예: 되묻는 문장에 [정책 2조 2항], 기한을 먼저 안내하는 문장에 [정책 2조 4항].

[출력] 아래 형식의 JSON만 출력하세요. 다른 텍스트는 쓰지 마세요.
{"classification":{"category":"","subcategory":"","urgency":"","requires_agent_approval":false,"approval_basis":["상담원 승인 필요/불필요 판단의 근거 조항, 예: 3조 1항"],"action":"","flags":[],"reason":"분류 이유 한 문장. 판단 근거가 된 정책 조항 번호를 [정책 n조 m항] 형식으로 반드시 포함"},"priority":{"applied":[{"higher":"우선 적용한 조항 (예: 3조 2항)","lower":"뒤로 밀린 조항 (예: 6조 3항)","situation":"두 조항이 어떻게 부딪혔고 초안에서 어떻게 처리했는지 한 문장"}],"note":"우선순위 판단 요약 한 문장"},"draft":"답변 초안"}`;
}

// ─────────────────────────────────────────────────────────────
// 4) 근거·충돌 검사
// ─────────────────────────────────────────────────────────────
const RE_ID = /\b[PTRS]-\d+\b/g;
const RE_FACT = /\d{1,2}\/\d{1,2}|\d{4}-\d{2}-\d{2}|[\d,]+\s*원|\d+\s*개|\b[PTRS]-\d+\b/;
const RE_JUDGE = /가능|불가|어렵|어려[운워울]|대상(?:이며|입니다|이고|에 해당)|공개하지/;
const RE_FINAL_ALWAYS = /요청해\s?두었|접수해\s?두었|처리해\s?드렸|해\s?드렸습니다/;
// 처리 명사 바로 뒤(조사·"이미" 정도만 허용)에 완료 동사가 붙은 경우만 확정 표현으로 봄
//   잡음: "재지급이 완료되었습니다", "환불 처리되었습니다", "보상이 지급되었습니다"
//   안 잡음: "지급이 실패한 기록이 확인되었습니다" (완료 동사가 다른 명사에 붙음)
const RE_FINAL_ACTION = /(재지급|환불|지급|해제|보상)(?:이|가|을|를|은|는)?\s?(?:이미\s?|모두\s?)?(?:완료\s?(?:했|되었|됐|처리)|처리\s?(?:했|되었|됐)|진행\s?(?:했|되었|됐)|지급\s?(?:했|되었|됐)|되었습니다|됐습니다)/;
// 과거 안내의 인용("어렵다고 안내드린 기록")과 가정("가능하다는 안내를 받으셨다면")은 새 판단이 아니므로 판단 검사에서 뺌
const RE_REPORTED = /\S*(?:다고|라고|다는|라는)(?=\s?(?:안내|답변|말씀|기록|내용))/g;
const stripReported = (s) => String(s).replace(RE_REPORTED, '');

/** ["3조 1항", "정책 6조 2항"] 같은 목록에서 조항 번호만 정규화해 뽑음 */
function refsFromList(list) {
  const out = [];
  for (const s of Array.isArray(list) ? list : [list]) {
    for (const m of String(s || '').matchAll(/(\d+)조\s*((?:\d+\s*[·,]\s*)*\d+)항/g)) {
      for (const p of m[2].split(/[·,]/)) out.push(`${m[1]}조 ${p.trim()}항`);
    }
  }
  return uniq(out);
}
/** LLM이 낸 priority를 정규화하고, 1조 3항 순위표로 순서가 맞는지 코드로 검증 */
function normalizePriority(p) {
  const applied = (p && Array.isArray(p.applied) ? p.applied : [])
    .map((x) => {
      const higher = refsFromList(x && x.higher)[0] || String((x && x.higher) || '').trim();
      const lower = refsFromList(x && x.lower)[0] || String((x && x.lower) || '').trim();
      const rankHigher = priorityRank(higher), rankLower = priorityRank(lower);
      return { higher, lower, situation: String((x && x.situation) || ''), rankHigher, rankLower, orderOk: !!(rankHigher && rankLower && rankHigher < rankLower) };
    })
    .filter((x) => x.higher && x.lower);
  return { applied, note: String((p && p.note) || '') };
}

function brackets(s) { return [...String(s).matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]); }
function citedIds(s) { return uniq(brackets(s).flatMap((b) => b.match(RE_ID) || [])); }
function citedPolicies(s) {
  const out = [];
  for (const b of brackets(s)) {
    for (const m of b.matchAll(/(\d+)조\s*((?:\d+\s*[·,]\s*)*\d+)항/g)) {
      for (const p of m[2].split(/[·,]/)) out.push(`${m[1]}조 ${p.trim()}항`);
    }
  }
  return uniq(out);
}
function wikiIds(tree) {
  const ids = [];
  (function walk(v) {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if ((k === 'id' || k === 'ticket_id') && typeof x === 'string') ids.push(x);
        walk(x);
      }
    }
  })(tree);
  return new Set(ids);
}

/** 위키에서 정책으로 계산되는 고객 불이익 기한 */
function deadlines(tree) {
  const out = [];
  for (const r of tree.rewards || []) if (r.status === '미수령' && r.expires_at) out.push({ id: r.id, what: `${r.item || r.event} 우편 보관 만료`, date: r.expires_at, policy: '5조 1항' });
  for (const p of tree.payments || []) if (p.usage === '미사용') out.push({ id: p.id, what: `${p.product} 환불 신청 기한`, date: addDays(p.datetime, 7), policy: '6조 1항' });
  if (!(tree.appeals || []).length) for (const s of tree.sanctions || []) if (s.release_at) out.push({ id: s.id, what: `${s.type} 이의신청 기한`, date: addDays(s.date, 14), policy: '7조 3항' });
  return out;
}

function ruleChecks(c, ret, cls, draft, priority = { applied: [] }) {
  const today = c.received_at.slice(0, 10);
  const sentences = splitSentences(draft);
  const ids = wikiIds(c.wiki_tree);
  const retrievedRefs = new Set(ret.policies.map((p) => p.ref));
  const results = [];
  const add = (rule, name, issues, okMsg, override) =>
    results.push(override || { rule, name, status: issues.length ? '경고' : '통과', reasons: issues.length ? issues : [okMsg] });

  // R1 근거 없는 사실 문장 (2조 1항)
  add('2조 1항', '근거 없는 사실 문장',
    sentences.filter((s) => RE_FACT.test(s) && !brackets(s).length).map((s) => `근거 표기 없음: "${s}"`),
    '사실이 들어간 문장에 모두 근거가 붙어 있음');

  // R2 정책 근거 없는 판단 (2조 1항)
  add('2조 1항', '정책 근거 없는 판단',
    sentences.filter((s) => RE_JUDGE.test(stripReported(s)) && !citedPolicies(s).length).map((s) => `정책 조항 없음: "${s}"`),
    '판단 문장에 모두 정책 조항이 붙어 있음');

  // R3 인용 유효성 (지어낸 근거 차단)
  const badIds = citedIds(draft).filter((id) => !ids.has(id));
  const badRefs = citedPolicies(draft).filter((r) => !POLICY_REFS.has(r));
  const notRetrieved = citedPolicies(draft).filter((r) => POLICY_REFS.has(r) && !retrievedRefs.has(r));
  add('2조 1항', '인용 유효성',
    [
      ...badIds.map((id) => `위키에 없는 근거 ID: ${id}`),
      ...badRefs.map((r) => `정책 문서에 없는 조항: ${r}`),
      ...notRetrieved.map((r) => `검색되지 않은 조항 인용: ${r}`),
    ],
    `인용한 근거 ID ${citedIds(draft).length}개·정책 ${citedPolicies(draft).length}개가 모두 실제로 존재함`);

  // R4 승인 전 확정 표현 (3조 2항)
  const finalIssues = sentences.filter((s) => RE_FINAL_ALWAYS.test(s) || (cls.requires_agent_approval && RE_FINAL_ACTION.test(s)));
  add('3조 2항', '승인 전 확정 표현', finalIssues.map((s) => `완료·확정 표현: "${s}"`),
    cls.requires_agent_approval ? '승인 필요 건이지만 완료·확정 표현 없음' : '완료·확정 표현 없음');

  // R5 대상 불명확 시 되묻기 (2조 2항)
  // 되묻기 표현: "알려 주세요/알려 주시기 바랍니다/알려 주시겠어요/말씀해 주세요/회신 부탁" 등 띄어쓰기·어미 변형 허용
  const asks = /(알려|말씀해|선택해|회신해)\s?주(세요|시기|시겠|십시오|실\s?수)|회신\s?(부탁|바랍)|어느\s?(것|상품|건)인지|어떤\s?(상품|건)[^.?!]*(원하시는지|인지)|\?/.test(draft);
  const needAsk = (cls.flags || []).includes('대상 불명확') || cls.action === '되묻기';
  add('2조 2항', '대상 불명확 시 되묻기', needAsk && !asks ? ['대상 불명확으로 분류했지만 초안에 되묻는 문장이 없음'] : [],
    needAsk ? '되묻는 문장 있음' : '대상 불명확 아님');

  // R6 임박 기한을 앞부분에 안내 (2조 4항)
  const retrievedPaths = new Set(ret.wiki.map((n) => n.id).filter(Boolean));
  const imminent = deadlines(c.wiki_tree)
    .map((d) => ({ ...d, days: daysBetween(today, d.date) }))
    .filter((d) => d.days >= 0 && d.days <= 3 && retrievedPaths.has(d.id));
  const first = sentences[0] || '';
  const deadlineIssues = imminent
    .filter((d) => !(dateMentioned(first, d.date) || (d.days === 1 && first.includes('내일')) || (d.days === 0 && first.includes('오늘'))))
    .map((d) => `임박 기한 ${md(d.date)}(D-${d.days}, ${d.what} [${d.id}])이 첫 문장에 없음`);
  add('2조 4항', '임박 기한 우선 안내', deadlineIssues,
    imminent.length ? `임박 기한 ${imminent.map((d) => `${md(d.date)}(D-${d.days})`).join(', ')}을 첫 문장에서 안내함` : '3일 이내 임박 기한 없음');

  // R7 환불 불가 판단 시 대안 안내 필수 (6조 3항) — 일반 규칙
  //   발동 조건: (a) 초안이 환불 불가·어려움을 안내하거나
  //             (b) 검색된 결제 건 중 사용 이력이 있어 6조 2항상 환불 불가인 건이 있는 환불 문의
  const RE_REFUND_DENY = /환불[^.?!]*(불가|어렵|어려[운워울]|할 수 없|되지 않)/;
  const denySentences = sentences.filter((s) => RE_REFUND_DENY.test(stripReported(s)) || RE_REFUND_DENY.test(s));
  const nonRefundable = ret.intents.includes('환불')
    ? ret.wiki.filter((n) => n.section === 'payments' && n.data && /사용 이력|일부 사용/.test(n.data.usage || ''))
    : [];
  const triggered = denySentences.length > 0 || nonRefundable.length > 0;
  const refundIssues = [];
  if (triggered) {
    if (!citedPolicies(draft).includes('6조 3항')) {
      const why = denySentences.length
        ? `환불 불가 안내 문장이 있으나 대안 안내 [정책 6조 3항]이 없음`
        : `환불 불가 대상 결제 건(${nonRefundable.map((n) => n.id).join(', ')})이 있으나 불가 사유·대안 안내 [정책 6조 3항]이 없음`;
      refundIssues.push(why);
    }
    if (!denySentences.length && nonRefundable.length) refundIssues.push(`환불 불가 대상(${nonRefundable.map((n) => n.id).join(', ')})인데 초안에 불가 사유 안내가 없음 [정책 6조 2항]`);
  }
  // LLM이 1조 3항에 따라 다른 조항을 6조 3항보다 우선 적용했다고 판단한 경우 → "통과"가 아니라 "예외"로 따로 표시
  const override = triggered ? (priority.applied || []).find((p) => p.lower === '6조 3항') : null;
  let overrideResult = null;
  if (override) {
    const head = `${override.higher} > 6조 3항 — ${override.situation} [정책 ${PRIORITY_REF}]`;
    overrideResult = override.orderOk
      ? { rule: '6조 3항', name: '환불 불가 시 대안 안내', status: '예외', reasons: [`우선순위 예외 — 상담원 확인 필요: ${head}`, ...refundIssues.map((x) => `참고: ${x}`)] }
      : { rule: '6조 3항', name: '환불 불가 시 대안 안내', status: '경고', reasons: [`LLM이 주장한 우선순위가 1조 3항 순서와 맞지 않음: ${head}`, ...refundIssues] };
  }
  add('6조 3항', '환불 불가 시 대안 안내', refundIssues,
    triggered ? '환불 불가 사유와 대안 안내 [정책 6조 3항]가 있음' : '환불 불가 판단 없음', overrideResult);

  return { results, imminent };
}

function buildConflictPrompt(c, draft, ret, wikiBlock = null) {
  const policyText = ret.policies.map((p) => `- ${p.ref} (${p.title}): ${p.text}`).join('\n');
  return `당신은 고객센터 답변의 일관성 검사관입니다. 고객 문의, 고객 위키 트리, 검색된 운영 정책 조항, AI가 작성한 답변 초안을 보고 충돌과 정책 인용의 정확성을 판정하세요.

[고객 문의 원문]
${c.inquiry}

${wikiBlock || `[고객 위키 트리 (JSON)]
${JSON.stringify(c.wiki_tree, null, 2)}`}

[검색된 운영 정책 조항]
${policyText}

[답변 초안]
${draft}

[판정 항목]
1. customer_claim: 고객이 이전 상담·약속을 근거로 주장하는 내용 (없으면 null)
2. prior_answer_ref: 그 주장과 관련된 위키의 이전 답변 티켓 ID (없으면 null)
3. claim_conflicts_with_prior: 고객 주장이 위키의 이전 답변과 상충하는가
4. draft_contradicts_prior: 초안이 위키의 이전 답변이나 기록과 모순되는 내용을 말하는가
5. draft_handles_conflict: 충돌이 있을 때 초안이 위 정책 조항에 맞게 충돌을 다루는가 (충돌이 없으면 true)
6. conflict_policy_basis: 3~5번 판단의 근거가 된 정책 조항 번호 목록 (위 목록에 있는 것만, 예: ["2조 3항"]; 근거가 없으면 [])
7. policy_citation_check: 초안이 인용한 [정책 n조 m항] 각각에 대해, 해당 문장의 내용이 그 조항으로 뒷받침되는지 판정
   - ref: 인용된 조항, sentence: 인용된 문장 요약, appropriate: true/false, reason: 판단 이유
8. explanation: 종합 판단 이유 1~2문장

[출력] JSON만 출력하세요.
{"customer_claim":null,"prior_answer_ref":null,"claim_conflicts_with_prior":false,"draft_contradicts_prior":false,"draft_handles_conflict":true,"conflict_policy_basis":[],"policy_citation_check":[{"ref":"","sentence":"","appropriate":true,"reason":""}],"explanation":""}`;
}

function conflictStatus(v, ret) {
  const retrieved = new Set(ret.policies.map((p) => p.ref));
  const basis = uniq(v.conflict_policy_basis || []);
  const basisText = basis.length ? ` [LLM 판단 근거: 정책 ${basis.join(', ')}]` : ' [LLM이 정책 근거를 제시하지 않음]';
  const reasons = [];
  if (v.claim_conflicts_with_prior) reasons.push(`고객 주장("${v.customer_claim}")이 이전 답변 [${v.prior_answer_ref}]과 상충 → 상담원 검토 필요${basisText}`);
  if (v.draft_contradicts_prior) reasons.push(`초안이 이전 답변·기록과 모순됨${basisText}`);
  if (v.claim_conflicts_with_prior && !v.draft_handles_conflict) reasons.push(`초안이 정책에 맞게 충돌을 다루지 못함${basisText}`);
  if (v.claim_conflicts_with_prior && v.draft_handles_conflict) reasons.push(`초안은 정책에 맞게 충돌을 다룸${basisText}`);
  const unknownBasis = basis.filter((r) => !retrieved.has(r));
  if (unknownBasis.length) reasons.push(`LLM이 검색되지 않은 조항을 근거로 듦: ${unknownBasis.join(', ')}`);

  const citations = (v.policy_citation_check || []).filter((x) => x && x.ref);
  const badCites = citations.filter((x) => x.appropriate === false);
  for (const b of badCites) reasons.push(`정책 인용 부적절: ${b.ref} — ${b.reason}`);

  const warn = v.claim_conflicts_with_prior || v.draft_contradicts_prior || badCites.length > 0 || unknownBasis.length > 0;
  return {
    status: warn ? '경고' : '통과',
    reasons: reasons.length ? reasons : [`고객 주장과 이전 답변 사이에 충돌 없음, 정책 인용 ${citations.length}건 모두 적절`],
    citations,
    basis,
    explanation: v.explanation,
  };
}

// ─────────────────────────────────────────────────────────────
// 5) 채점 (여기서만 expected / gold_draft 사용)
// ─────────────────────────────────────────────────────────────
const FLAG_SYNONYM = { '만료 임박': '기한 임박' };
const normFlag = (f) => FLAG_SYNONYM[f] || f;
const normAction = (a) => norm(a).replace(/^안내만$/, '안내');

function score(c, finalCls, draft, conflict) {
  const e = c.expected;
  const sub = norm(finalCls.subcategory), esub = norm(e.subcategory);
  const fields = [
    { field: '유형', expected: e.category, actual: finalCls.category, match: norm(e.category) === norm(finalCls.category) ? '일치' : '불일치' },
    { field: '세부유형', expected: e.subcategory, actual: finalCls.subcategory, match: sub === esub ? '일치' : sub && esub && (sub.includes(esub) || esub.includes(sub)) ? '부분 일치' : '불일치' },
    { field: '처리', expected: e.action, actual: finalCls.action, match: normAction(e.action) === normAction(finalCls.action) ? '일치' : '불일치' },
    { field: '상담원 승인', expected: e.requires_agent_approval, actual: finalCls.requires_agent_approval, match: e.requires_agent_approval === finalCls.requires_agent_approval ? '일치' : '불일치' },
  ];
  const ef = uniq((e.flags || []).map(normFlag)), af = uniq((finalCls.flags || []).map(normFlag));
  const flags = { expected: e.flags, actual: finalCls.flags, missing: ef.filter((f) => !af.includes(f)), extra: af.filter((f) => !ef.includes(f)) };

  const expIds = uniq(c.evidence.wiki.map((w) => w.ref).filter((r) => /^[PTRS]-\d+$/.test(r)));
  const expRefs = uniq(c.evidence.policy.map((p) => p.ref));
  const gotIds = citedIds(draft), gotRefs = citedPolicies(draft);
  const evidence = {
    wiki: { expected: expIds, cited: gotIds, missing: expIds.filter((x) => !gotIds.includes(x)), extra: gotIds.filter((x) => !expIds.includes(x)) },
    policy: { expected: expRefs, cited: gotRefs, missing: expRefs.filter((x) => !gotRefs.includes(x)), extra: gotRefs.filter((x) => !expRefs.includes(x)) },
  };
  const expConflict = (e.flags || []).includes('이전 답변 충돌');
  const conflictMatch = { expected: expConflict, detected: !!conflict.claim_conflicts_with_prior, match: expConflict === !!conflict.claim_conflicts_with_prior ? '일치' : '불일치' };

  const matched = fields.filter((f) => f.match === '일치').length;
  return {
    classification: fields, flags, evidence, conflict: conflictMatch,
    summary: {
      classification: `${matched}/${fields.length} 일치`,
      wiki_evidence_missing: evidence.wiki.missing.length,
      policy_evidence_missing: evidence.policy.missing.length,
    },
  };
}

// ─────────────────────────────────────────────────────────────
// 실행
// ─────────────────────────────────────────────────────────────
function runCase(c, run = 1, runs = 1) {
  const runTag = runs > 1 ? `  |  실행 ${run}/${runs}` : '';
  console.log(`\n${'═'.repeat(64)}\n  ${c.case_id}  |  UID ${c.customer.uid} (${c.customer.nickname})  |  ${c.received_at}${runTag}\n  문의: ${c.inquiry}\n${'═'.repeat(64)}`);

  // 1) 검색
  line('1) 검색');
  const ret = retrieve(c);
  console.log(`감지된 의도: ${ret.intents.join(', ') || '(없음 → 유사도 상위 노드)'}`);
  console.log('▸ 고객 위키 노드');
  const MAX_PRINT = 15; // 원래 5건은 이보다 적어 출력이 그대로임 (확장 실험의 큰 위키에서만 줄여 출력)
  for (const n of ret.wiki.slice(0, MAX_PRINT)) console.log(`  - ${n.path.padEnd(18)} ${n.text}   (${n.reason}, 점수 ${n.score})`);
  if (ret.wiki.length > MAX_PRINT) console.log(`  … 외 ${ret.wiki.length - MAX_PRINT}개 노드`);
  console.log('▸ 정책 조항');
  for (const p of ret.policies) console.log(`  - ${p.ref.padEnd(8)} ${p.title}: ${p.text.slice(0, 48)}${p.text.length > 48 ? '…' : ''}   (${p.reason})`);

  // 트리 검색 (--retrieval tree일 때만). LLM에 넣는 위키 블록만 바뀌고, 규칙 검사·채점은 원본 위키 기준 그대로
  let tr = null, wikiBlock = null;
  if (OPTS.retrieval === 'tree') {
    tr = treeRetrieve(c, ret);
    wikiBlock = treeWikiBlock(tr);
    const I = tr.info;
    console.log(`▸ 트리 검색 (${I.dir}, 예산 ${I.budget_chars}자 → 사용 ${I.context_chars}자${I.pinned_over_budget ? ' ⚠ 항상 포함 항목만으로 예산 초과' : ''})`);
    console.log(`  ① 항상 포함: 요약 + ${I.pinned.map((p) => `${p.id}(${p.why})`).join(', ') || '없음'}`);
    console.log(`  ② 선택한 가지: ${I.selected_branches.join(', ')}${I.date_windows.length ? `  / 날짜 단서: ${I.date_windows.map((w) => `${w.label} ${w.from}~${w.to}`).join(', ')}` : ''}`);
    console.log(`  ③ 순위로 포함: ${I.included.length}건`);
    for (const n of I.included.slice(0, 10)) console.log(`     - ${n.id.padEnd(8)} [${n.branch}] 점수 ${n.score} (날짜 ${n.parts.date}, 이름 ${n.parts.name}, 최근성 ${n.parts.recency}, 유사도 ${n.parts.similarity})`);
    if (I.included.length > 10) console.log(`     … 외 ${I.included.length - 10}건`);
    console.log(`  ④ 제외: ${I.excluded.count}건 (가지 미선택 ${I.excluded.unselected_branch.length}건, 예산 초과 ${I.excluded.over_budget.length}건) / 전체 노드 ${I.total_nodes}건`);
  }

  // 2)+3) 분류·초안
  const draftPrompt = buildDraftPrompt(c, ret, wikiBlock);
  if (OPTS.dryRun) {
    line('LLM 프롬프트 (분류·초안) — dry run, LLM 호출 안 함');
    console.log(draftPrompt);
    console.log(`\n  (프롬프트 ${draftPrompt.length}자)`);
    return null;
  }
  process.stdout.write('\n(LLM 호출: 분류·초안 생성 중...)\n');
  const gen = callClaude(draftPrompt, c);
  const cls = gen.json.classification || {};
  const draft = String(gen.json.draft || '').trim();

  line('2) 분류');
  console.log(`  유형/세부유형 : ${cls.category} > ${cls.subcategory}`);
  console.log(`  긴급도        : ${cls.urgency}`);
  const retrievedSet = new Set(ret.policies.map((p) => p.ref));
  const approvalBasis = refsFromList(cls.approval_basis);
  console.log(`  상담원 승인   : ${cls.requires_agent_approval ? '필요' : '불필요'}  (근거 조항: ${approvalBasis.join(', ') || '없음'})`);
  console.log(`  처리          : ${cls.action}`);
  console.log(`  플래그        : ${(cls.flags || []).join(', ') || '(없음)'}`);
  console.log(`  이유          : ${cls.reason}`);
  const reasonRefs = citedPolicies(cls.reason || '');
  const reasonBad = uniq([...reasonRefs, ...approvalBasis]).filter((r) => !retrievedSet.has(r));
  console.log(`  근거 조항     : ${reasonRefs.join(', ') || '(없음 — 분류 이유에 정책 조항이 없음)'}${reasonBad.length ? `  ⚠ 검색되지 않은 조항: ${reasonBad.join(', ')}` : ''}`);

  // 규칙 우선순위 (LLM 판단 + policies.md 1조 3항에서 파싱한 순위로 순서 검증)
  const priority = normalizePriority(gen.json.priority);
  if (priority.applied.length) {
    for (const p of priority.applied) {
      const order = p.rankHigher && p.rankLower ? `${'①②③④⑤⑥⑦⑧⑨'[p.rankHigher - 1]}>${'①②③④⑤⑥⑦⑧⑨'[p.rankLower - 1]}` : '순위 미정';
      console.log(`  규칙 우선순위 : ${p.higher} > ${p.lower} — ${p.situation} [정책 ${PRIORITY_REF}]  (순서 검증 ${p.orderOk ? '○' : '×'} ${order})`);
    }
  } else {
    console.log(`  규칙 우선순위 : 우선 적용 없음 — ${priority.note || '(LLM 설명 없음)'} [정책 ${PRIORITY_REF}]`);
  }
  if (priority.applied.length && priority.note) console.log(`                  ${priority.note}`);

  line('3) 초안');
  console.log(draft.split('\n').map((l) => `  ${l}`).join('\n'));

  // 4) 검사
  line('4) 근거·충돌 검사');
  const rules = ruleChecks(c, ret, cls, draft, priority);
  console.log('▸ 규칙 검사');
  for (const r of rules.results) {
    console.log(`  [${r.status}] ${r.name} (정책 ${r.rule})`);
    for (const why of r.reasons) console.log(`         - ${why}`);
  }
  process.stdout.write('\n(LLM 호출: 충돌 검사 중...)\n');
  const conflictPrompt = buildConflictPrompt(c, draft, ret, wikiBlock);
  const cv = callClaude(conflictPrompt, c).json;
  const conflict = conflictStatus(cv, ret);
  console.log(`▸ LLM 충돌·정책 인용 검사: [${conflict.status}]`);
  for (const why of conflict.reasons) console.log(`         - ${why}`);
  console.log(`         - 종합 판단: ${conflict.explanation}`);
  console.log('  정책 인용 검사');
  for (const ci of conflict.citations) console.log(`         ${ci.appropriate ? '○' : '×'} ${ci.ref}: ${ci.reason}`);

  // 검사 결과를 최종 분류에 반영
  const finalCls = { ...cls, flags: uniq([...(cls.flags || [])]) };
  const adjustments = [];
  if (cv.claim_conflicts_with_prior) {
    if (!finalCls.flags.includes('이전 답변 충돌')) { finalCls.flags.push('이전 답변 충돌'); adjustments.push('플래그 "이전 답변 충돌" 추가'); }
    if (!finalCls.requires_agent_approval) { finalCls.requires_agent_approval = true; adjustments.push('상담원 승인 필요로 변경'); }
  }
  if (rules.imminent.length && !finalCls.flags.includes('기한 임박')) { finalCls.flags.push('기한 임박'); adjustments.push('플래그 "기한 임박" 추가'); }
  const warnCount = rules.results.filter((r) => r.status === '경고').length + (conflict.status === '경고' ? 1 : 0);
  console.log(`▸ 종합: 경고 ${warnCount}건${adjustments.length ? ` / 최종 분류 보정: ${adjustments.join(', ')}` : ''}`);

  // 5) 채점
  line('5) 채점 (expected·gold_draft와 비교)');
  const s = score(c, finalCls, draft, cv);
  for (const f of s.classification) console.log(`  ${f.match === '일치' ? '○' : f.match === '부분 일치' ? '△' : '×'} ${f.field.padEnd(6)} 기대: ${f.expected}  /  결과: ${f.actual}`);
  console.log(`  ${s.flags.missing.length || s.flags.extra.length ? '△' : '○'} 플래그   기대: [${s.flags.expected.join(', ')}]  /  결과: [${s.flags.actual.join(', ')}]` +
    `${s.flags.missing.length ? `  누락: ${s.flags.missing.join(', ')}` : ''}${s.flags.extra.length ? `  추가: ${s.flags.extra.join(', ')}` : ''}`);
  console.log(`  ${s.conflict.match === '일치' ? '○' : '×'} 충돌 감지  기대: ${s.conflict.expected}  /  결과: ${s.conflict.detected}`);
  console.log(`  위키 근거   기대 [${s.evidence.wiki.expected.join(', ')}]  인용 [${s.evidence.wiki.cited.join(', ')}]  → 누락: ${s.evidence.wiki.missing.join(', ') || '없음'}`);
  console.log(`  정책 근거   기대 [${s.evidence.policy.expected.join(', ')}]`);
  console.log(`              인용 [${s.evidence.policy.cited.join(', ')}]`);
  console.log(`              → 누락: ${s.evidence.policy.missing.join(', ') || '없음'}${s.evidence.policy.extra.length ? `  / 추가 인용: ${s.evidence.policy.extra.join(', ')}` : ''}`);
  console.log('  참고: 정답 초안(gold_draft)');
  console.log(c.gold_draft.split('\n').map((l) => `    ${l}`).join('\n'));
  console.log(`\n  ▶ 요약: 분류 ${s.summary.classification}, 위키 근거 누락 ${s.summary.wiki_evidence_missing}건, 정책 근거 누락 ${s.summary.policy_evidence_missing}건, 검사 경고 ${warnCount}건`);

  // 저장
  const result = {
    case_id: c.case_id,
    ran_at: new Date().toISOString(),
    inquiry: c.inquiry,
    retrieval: {
      intents: ret.intents,
      wiki_nodes: ret.wiki.map(({ path: p, id, text, reason, score: sc }) => ({ path: p, id, text, reason, score: sc })),
      policies: ret.policies.map(({ ref, title, text, reason }) => ({ ref, title, text, reason })),
    },
    classification: { llm: cls, final: finalCls, adjustments },
    draft,
    checks: { rules: rules.results, imminent_deadlines: rules.imminent, llm_conflict: { ...cv, status: conflict.status, reasons: conflict.reasons } },
    classification_reason_policies: citedPolicies(cls.reason || ''),
    approval_basis_policies: approvalBasis,
    priority,
    score: s,
    llm_inputs: { draft_prompt: draftPrompt, conflict_prompt: conflictPrompt, note: 'expected·gold_draft·baseline_answers는 LLM 입력에 포함되지 않음 (호출 전 누출 검사 통과)' },
  };
  if (tr) result.retrieval.tree = tr.info; // full 모드에서는 필드를 추가하지 않음 (기존 결과 형식 유지)
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  result.run = run;
  result.review_card = buildReviewCard(result);
  line('상담원 검수 카드');
  printReviewCard(result.review_card);
  const out = path.join(RESULTS_DIR, runs > 1 ? `${c.case_id}_run${run}.json` : `${c.case_id}.json`);
  fs.writeFileSync(out, JSON.stringify(result, null, 2), 'utf8');
  console.log(`\n  저장: ${path.relative(ROOT, out)}`);
  return result;
}

// ─────────────────────────────────────────────────────────────
// 요약 (실행 회차별 + 반복 실행 안정성) → 콘솔 + results/summary.md
// ─────────────────────────────────────────────────────────────
function digest(r) {
  const s = r.score;
  const ruleWarn = r.checks.rules.filter((x) => x.status === '경고').map((x) => x.name);
  const ruleExc = r.checks.rules.filter((x) => x.status === '예외').map((x) => x.name);
  const cv = r.checks.llm_conflict;
  const badCites = (cv.policy_citation_check || []).filter((x) => x && x.appropriate === false).map((x) => x.ref);
  return {
    classification: s.summary.classification,
    classMatchVector: s.classification.map((f) => `${f.field}:${f.match}`).join('|'),
    classMismatch: s.classification.filter((f) => f.match !== '일치').map((f) => `${f.field}(${f.match}: 기대 ${f.expected} / 결과 ${f.actual})`),
    wikiMissing: s.evidence.wiki.missing,
    policyMissing: s.evidence.policy.missing,
    rulesTotal: r.checks.rules.length,
    ruleWarn,
    ruleExc,
    conflictDetected: !!cv.claim_conflicts_with_prior,
    conflictStatus: cv.status,
    badCites,
    link: linkage(r),
  };
}
const setEq = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
const listOr = (a, none = '없음') => (a.length ? a.join(', ') : none);

/** 같은 조끼리 묶어 짧게: ["2조 1항","2조 2항","2조 4항"] → "2조 1·2·4항" */
function compactRefs(refs) {
  const by = {};
  for (const r of refs) { const m = r.match(/^(\d+)조 (\d+)항$/); if (m) (by[m[1]] ||= []).push(+m[2]); }
  const arts = Object.keys(by).map(Number).sort((a, b) => a - b);
  return arts.map((a) => `${a}조 ${uniq(by[a]).sort((x, y) => x - y).join('·')}항`).join(', ');
}

/**
 * 조항 연결 판정 (코드로 판정)
 *  - 판단 조항 미인용: 분류 이유·충돌 판정에서 근거로 쓴 검색 조항이 초안에 인용되지 않음
 *    (단, 1조 3항과 우선순위 ①·② 단계 조항은 초안 작성 방식에 대한 조항이라 초안 인용 대상에서 제외 — 순위는 policies.md에서 파싱)
 *  - 검색 안 된 조항 사용: 초안·분류·승인·충돌·우선순위 어디서든 검색 결과에 없는 조항을 씀
 *  - 승인 판단 조항 없음: 상담원 승인 필요/불필요 판단에 근거 조항이 없음
 */
function linkage(r) {
  const retrieved = r.retrieval.policies.map((p) => p.ref);
  const retrievedSet = new Set(retrieved);
  const draftRefs = citedPolicies(r.draft);
  const reasonRefs = r.classification_reason_policies || [];
  const approval = r.approval_basis_policies || [];
  const conflictBasis = refsFromList(r.checks.llm_conflict.conflict_policy_basis || []);
  const prio = (r.priority && r.priority.applied) || [];
  const prioRefs = prio.flatMap((p) => [p.higher, p.lower]).filter((x) => /조 \d+항$|조$/.test(x));

  const exempt = (ref) => ref === PRIORITY_REF || [1, 2].includes(priorityRank(ref));
  const needed = uniq([...reasonRefs, ...conflictBasis]).filter((x) => retrievedSet.has(x) && !exempt(x));
  const notCited = needed.filter((x) => !draftRefs.includes(x));
  const notRetrieved = uniq([...draftRefs, ...reasonRefs, ...approval, ...conflictBasis, ...prioRefs.filter((x) => /항$/.test(x))]).filter((x) => !retrievedSet.has(x));

  const reasons = [];
  if (notCited.length) reasons.push(`판단 조항 미인용: ${notCited.join(', ')}`);
  if (notRetrieved.length) reasons.push(`검색 안 된 조항 사용: ${notRetrieved.join(', ')}`);
  if (!approval.length) reasons.push('승인 판단 조항 없음');
  return {
    ok: reasons.length === 0,
    reasons,
    retrieved, draftRefs, reasonRefs, approval, conflictBasis,
    priority: prio.map((p) => `${p.higher} > ${p.lower} (${p.orderOk ? '순서 ○' : '순서 ×'})`),
  };
}

// ─────────────────────────────────────────────────────────────
// 상담원 검수 카드 (출력 전용 — 판단 로직·프롬프트는 바꾸지 않고, 저장된 결과만 읽어서 만든다)
// ─────────────────────────────────────────────────────────────
const ID_LABEL = { P: '결제', T: '티켓', R: '지급로그', S: '제재' };
const idLabel = (id) => `${ID_LABEL[String(id)[0]] || '기록'} ${id}`;
// 자산·계정 상태를 바꾸는 처리(3조 1항: 재지급·환불·보상 지급·제재 변경)가 있는가.
// "안내", "되묻기", "안내 + 이의신청 유도"처럼 안내·되묻기만 하는 처리는 바꾸지 않는 것으로 본다.
// "상담원 검토"는 그 자체가 검토 요청이라 이 규칙의 대상에서 뺀다.
const ASSET_ACTION = /재지급|환불|보상\s?지급|지급|제재\s?(변경|해제|조정)/;
const INFO_ACTION = /안내|되묻기/;
const changesAssets = (action) => ASSET_ACTION.test(String(action || '')) || !INFO_ACTION.test(String(action || ''));
const refsText = (refs) => (refs && refs.length ? refs.map((r) => `정책 ${r}`).join(', ') : '근거 조항 없음 ⚠');

/** 결과 JSON 하나로 카드 생성. 위키 요약은 결과의 검색 노드에서, 없으면 inquiries.json의 위키에서 찾는다 (LLM 호출 없음) */
function buildReviewCard(r) {
  const fin = (r.classification && r.classification.final) || {};
  const cv = (r.checks && r.checks.llm_conflict) || {};
  const rules = (r.checks && r.checks.rules) || [];
  const prio = (r.priority && r.priority.applied) || [];
  const approval = r.approval_basis_policies || refsFromList(fin.approval_basis);

  // 위키 ID → 요약
  const nodeText = {};
  for (const n of (r.retrieval && r.retrieval.wiki_nodes) || []) if (n.id) nodeText[n.id] = n.text;
  const c = DATA.cases.find((x) => x.case_id === r.case_id);
  if (c) for (const n of flattenWiki(c.wiki_tree)) if (n.id && !nodeText[n.id]) nodeText[n.id] = n.text;
  const summary = (id) => (nodeText[id]
    ? nodeText[id].split(' | ').slice(1).map((v) => (/^\d{4,}$/.test(v) ? Number(v).toLocaleString('en-US') : v)).join(' · ')
    : '위키에서 찾지 못함 ⚠');
  const idsIn = (s) => uniq(String(s || '').match(RE_ID) || []);

  const reasons = [];
  const checklist = [];
  const item = (target_ids, check, then, basis) => checklist.push({ checked: false, target_ids, check, then, basis });

  // 1) 상담원 승인 필요
  if (fin.requires_agent_approval) {
    reasons.push({ type: '상담원 승인 필요', detail: `처리: ${fin.action} — 승인 후에만 실행`, basis: approval });
    const ids = citedIds(r.draft);
    for (const id of ids) item([id], `기록 대조: ${summary(id)}`, '초안 내용과 일치하면 확인, 다르면 해당 문장 수정', approval);
    const then = fin.action === '되묻기'
      ? '고객 회신으로 대상이 정해지면 그 건의 처리를 다시 승인 (지금 승인하는 것은 되묻는 답변 발송)'
      : `승인 시 "${fin.action}" 실행, 실행이 끝난 뒤 결과 안내`;
    item(ids, `처리 결정: ${fin.action}`, then, approval);

    // 승인 판단 재확인: 승인 "필요"인데 처리가 안내·되묻기처럼 자산·계정 상태를 바꾸지 않는 경우 (모든 건에 공통 적용)
    if (!changesAssets(fin.action)) {
      reasons.push({ type: '승인 판단 재확인', detail: `처리(${fin.action})는 자산·계정 상태를 바꾸지 않는데 승인 "필요"로 판단됨`, basis: ['3조 1항'] });
      item(ids, '이번 답변에서 실행할 재지급·환불·보상·제재 변경이 있는가?',
        "없으면 '승인 불필요'로 표시하고 발송, 대상이 정해져 처리가 생기면 그때 승인", ['3조 1항']);
    }
  }

  // 2) 충돌 감지 (LLM 충돌 검사)
  if (cv.claim_conflicts_with_prior || cv.draft_contradicts_prior) {
    const basis = refsFromList(cv.conflict_policy_basis || []);
    const ref = cv.prior_answer_ref;
    reasons.push({ type: '이전 답변 충돌', detail: `고객 주장 "${cv.customer_claim}" ↔ 이전 답변 [${ref}]${cv.draft_contradicts_prior ? ' / 초안이 기록과 모순' : ''}`, basis });
    item(ref ? [ref] : [], `이전 답변 원문 확인: ${ref ? summary(ref) : '-'} / 고객 주장: ${cv.customer_claim}`,
      '다른 채널의 안내 이력이 없으면 이전 답변 유지(초안 그대로 승인), 있으면 이전 답변을 정정하도록 초안 수정 후 승인', basis);
  }
  // 충돌 검사에서 부적절하다고 본 정책 인용
  for (const b of (cv.policy_citation_check || []).filter((x) => x && x.appropriate === false)) {
    reasons.push({ type: '정책 인용 부적절', detail: `${b.ref}: ${b.reason}`, basis: refsFromList([b.ref]) });
    item(idsIn(b.sentence), `인용 문장 확인 (${b.ref}): ${b.sentence}`, '인용 조항을 바로잡거나 문장 수정 후 승인', refsFromList([b.ref]));
  }

  // 3) 규칙 검사 경고·예외
  const coveredByException = new Set();
  for (const x of rules.filter((y) => y.status === '경고' || y.status === '예외')) {
    const basis = x.status === '예외' ? uniq([x.rule, PRIORITY_REF]) : [x.rule];
    reasons.push({ type: `규칙 검사 ${x.status}`, detail: `${x.name}: ${x.reasons[0]}`, basis });
    if (x.status === '예외') {
      const p = prio.find((q) => q.lower === x.rule);
      if (p) coveredByException.add(`${p.higher}>${p.lower}`);
      item(idsIn(x.reasons.join(' ')), `우선순위 예외 판단 확인: ${p ? `${p.higher} > ${p.lower} — ${p.situation}` : x.reasons[0]}`,
        '판단이 맞으면 그대로 승인, 위키 밖에서 근거를 확인해 뒤로 밀린 조항을 지킬 수 있으면 해당 문장을 추가해 수정 후 승인', basis);
    } else {
      for (const why of x.reasons) item(idsIn(why), `${x.name}: ${why}`, '해당 문장을 수정한 뒤 수정 후 승인 (오탐이면 그대로 승인)', basis);
    }
  }

  // 4) 우선순위 적용 (예외로 이미 다룬 것 제외)
  for (const p of prio.filter((q) => !coveredByException.has(`${q.higher}>${q.lower}`))) {
    const basis = uniq([PRIORITY_REF, p.higher, p.lower]);
    reasons.push({ type: '우선순위 적용', detail: `${p.higher} > ${p.lower} (순서 검증 ${p.orderOk ? '○' : '×'}): ${p.situation}`, basis });
    item(idsIn(p.situation), `우선순위 판단 확인: ${p.higher} > ${p.lower}`, p.orderOk ? '판단이 맞으면 승인, 아니면 초안 수정' : '1조 3항 순서와 맞지 않으므로 초안 수정 또는 반려', basis);
  }

  // 트리 검색에서 제외된 기록 (tree 모드 결과에만 있음 — full 모드 카드는 그대로)
  const ex = r.retrieval && r.retrieval.tree && r.retrieval.tree.excluded;
  const excludedNote = ex ? {
    count: ex.count,
    unselected_branch: ex.unselected_branch.length,
    over_budget: ex.over_budget.length,
    ids: [...ex.unselected_branch, ...ex.over_budget.map((x) => x.id)],
    text: `검색에서 제외된 기록 ${ex.count}건 (가지 미선택 ${ex.unselected_branch.length}건, 예산 초과 ${ex.over_budget.length}건)`,
  } : null;

  if (!reasons.length) return { required: false, headline: '▶ 검수 사유 없음 — 자동 발송 가능', ...(excludedNote ? { retrieval_excluded: excludedNote } : {}) };
  return {
    required: true,
    headline: '⏸ 상담원 검수 필요 — 자동 발송 보류',
    case_id: r.case_id,
    run: r.run,
    ...(excludedNote ? { retrieval_excluded: excludedNote } : {}),
    reasons,
    checklist,
    options: [
      { key: '승인', then: '초안 그대로 발송하고, 승인 대상 처리가 있으면 실행' },
      { key: '수정 후 승인', then: '상담원이 초안을 고친 뒤 발송' },
      { key: '반려', then: '발송하지 않고 초안을 다시 생성' },
    ],
  };
}

function printReviewCard(card) {
  const exLine = (x) => {
    if (!x) return [];
    const shown = x.ids.slice(0, 12).join(', ');
    return [`검색에서 제외된 기록 ${x.count}건 (가지 미선택 ${x.unselected_branch}건, 예산 초과 ${x.over_budget}건)`, ...(x.count ? [`  제외 ID: ${shown}${x.ids.length > 12 ? ` … 외 ${x.ids.length - 12}건` : ''}`] : [])];
  };
  if (!card.required) {
    console.log(`  ${card.headline}`);
    for (const l of exLine(card.retrieval_excluded)) console.log(`    ${l}`);
    return;
  }
  const w = 62;
  console.log(`  ┌${'─'.repeat(w)}`);
  console.log(`  │ ${card.headline}`);
  console.log(`  │ ${card.case_id}${card.run ? ` (실행 ${card.run})` : ''}`);
  for (const l of exLine(card.retrieval_excluded)) console.log(`  │ ${l}`);
  console.log(`  ├${'─'.repeat(w)}`);
  console.log('  │ 사유');
  card.reasons.forEach((x, i) => {
    console.log(`  │  ${i + 1}. [${x.type}] ${x.detail}`);
    console.log(`  │     근거: ${refsText(x.basis)}`);
  });
  console.log(`  ├${'─'.repeat(w)}`);
  console.log('  │ 상담원 확인 항목');
  for (const it of card.checklist) {
    console.log(`  │  ${it.checked ? '☑' : '☐'} ${it.target_ids.length ? `[${it.target_ids.map(idLabel).join(', ')}] ` : ''}${it.check}`);
    console.log(`  │      → 확인 후: ${it.then}`);
    console.log(`  │      근거: ${refsText(it.basis)}`);
  }
  console.log(`  ├${'─'.repeat(w)}`);
  console.log(`  │ 선택지:  ${card.options.map((o) => `( ) ${o.key}`).join('   ')}`);
  for (const o of card.options) console.log(`  │    · ${o.key}: ${o.then}`);
  console.log(`  └${'─'.repeat(w)}`);
}

/** --card: 저장된 결과 JSON에서 카드를 다시 만들어 출력하고 JSON에 review_card로 저장 (LLM 재호출 없음) */
function cardFromFiles(targets) {
  let files = [];
  for (const t of targets) {
    if (t.toLowerCase() === 'all') files.push(...fs.readdirSync(RESULTS_DIR).filter((f) => /^C\d+(_run\d+)?\.json$/.test(f)).map((f) => path.join(RESULTS_DIR, f)));
    else {
      const p = fs.existsSync(t) ? t : path.join(RESULTS_DIR, /\.json$/i.test(t) ? t : `${t}.json`);
      if (!fs.existsSync(p)) { console.error(`결과 파일 없음: ${t}`); process.exit(1); }
      files.push(p);
    }
  }
  for (const f of uniq(files).sort()) {
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    const card = buildReviewCard(r);
    r.review_card = card;
    fs.writeFileSync(f, JSON.stringify(r, null, 2), 'utf8');
    console.log(`\n${path.relative(ROOT, f)}`);
    printReviewCard(card);
  }
}

/** 라운드 비교용 지표 */
function metrics(records) {
  const ok = records.filter((r) => !r.error);
  const byCase = {};
  for (const r of ok) (byCase[r.id] ||= []).push(r.d);
  const cases = Object.values(byCase).filter((a) => a.length >= 2);
  const same = (f) => cases.filter((a) => a.every((x) => f(x, a[0]))).length;
  return {
    runs: ok.length,
    linkOk: ok.filter((r) => r.d.link.ok).length,
    fullClass: ok.filter((r) => r.d.classification.startsWith('4/')).length,
    fieldsMatched: ok.reduce((n, r) => n + Number(r.d.classification.split('/')[0]), 0),
    fieldsTotal: ok.length * 4,
    policyMissing: ok.reduce((n, r) => n + r.d.policyMissing.length, 0),
    ruleWarnRuns: ok.filter((r) => r.d.ruleWarn.length).length,
    ruleExcRuns: ok.filter((r) => (r.d.ruleExc || []).length).length,
    stableCases: cases.length,
    sameCls: same((x, a) => x.classMatchVector === a.classMatchVector),
    sameEv: same((x, a) => setEq(x.wikiMissing, a.wikiMissing) && setEq(x.policyMissing, a.policyMissing)),
    sameCf: same((x, a) => x.conflictDetected === a.conflictDetected && x.conflictStatus === a.conflictStatus),
    sameLink: same((x, a) => x.link.ok === a.link.ok && setEq(x.link.reasons, a.link.reasons)),
    sameCite: same((x, a) => setEq(x.link.draftRefs, a.link.draftRefs)),
  };
}

/** 이전 라운드 결과 폴더(results/round2 등)의 C00X_runN.json을 읽어 같은 방식으로 요약 */
function loadRound(dir) {
  const full = path.resolve(ROOT, dir);
  if (!fs.existsSync(full)) return null;
  const files = fs.readdirSync(full).filter((f) => /^C\d+_run\d+\.json$/.test(f)).sort();
  if (!files.length) return null;
  return files.map((f) => {
    const r = JSON.parse(fs.readFileSync(path.join(full, f), 'utf8'));
    return { id: r.case_id, run: r.run, d: digest(r) };
  });
}

function compareSection(prev, cur, prevDir) {
  const a = metrics(prev), b = metrics(cur);
  // better: 'up'이면 커질수록 개선, 'down'이면 작아질수록 개선
  const row = (name, x, y, ta, tb, better = 'up') => {
    const diff = y - x;
    const mark = diff === 0 ? '변화 없음' : `${diff > 0 ? '+' : ''}${diff}${(diff > 0) === (better === 'up') ? ' ▲ 개선' : ' ▼ 악화'}`;
    return `| ${name} | ${x}${ta != null ? `/${ta}` : ''} | ${y}${tb != null ? `/${tb}` : ''} | ${mark} |`;
  };
  return [
    `## 이전 라운드 대비 (\`${prevDir}\` → 이번)`,
    '',
    '| 지표 | 이전 | 이번 | 변화 |',
    '|---|---|---|---|',
    row('연결 여부 ○ (실행 수)', a.linkOk, b.linkOk, a.runs, b.runs),
    row('분류 4/4 일치 (실행 수)', a.fullClass, b.fullClass, a.runs, b.runs),
    row('분류 항목 일치 (항목 수)', a.fieldsMatched, b.fieldsMatched, a.fieldsTotal, b.fieldsTotal),
    row('정책 근거 누락 (합계)', a.policyMissing, b.policyMissing, null, null, 'down'),
    row('규칙 검사 경고가 있는 실행', a.ruleWarnRuns, b.ruleWarnRuns, a.runs, b.runs, 'down'),
    `| 규칙 검사 예외(상담원 확인 필요)가 있는 실행 | ${a.ruleExcRuns}/${a.runs} | ${b.ruleExcRuns}/${b.runs} | 이번 라운드에 새로 생긴 상태 |`,
    row('안정성: 분류 일치 동일 (건)', a.sameCls, b.sameCls, a.stableCases, b.stableCases),
    row('안정성: 근거 누락 동일 (건)', a.sameEv, b.sameEv, a.stableCases, b.stableCases),
    row('안정성: 충돌 판정 동일 (건)', a.sameCf, b.sameCf, a.stableCases, b.stableCases),
    row('안정성: 연결 여부 동일 (건)', a.sameLink, b.sameLink, a.stableCases, b.stableCases),
    row('안정성: 초안 인용 조항 동일 (건)', a.sameCite, b.sameCite, a.stableCases, b.stableCases),
    '',
    '- 이전 라운드의 규칙 검사 경고는 그 라운드 코드(오탐 4건 수정 전)가 낸 값을 그대로 씀. 연결 여부는 같은 기준(코드 변경 없음)으로 계산함',
    '',
  ];
}

function buildSummary(records, runs, prev = null, prevDir = '') {
  const byCase = {};
  for (const rec of records) (byCase[rec.id] ||= []).push(rec);
  const ids = Object.keys(byCase);

  const rows = [];
  for (const id of ids) for (const rec of byCase[id]) {
    if (rec.error) { rows.push(`| ${id} | ${rec.run} | 실패 | - | - | - | ${rec.error.replace(/\|/g, '/')} |`); continue; }
    const d = rec.d;
    const rule = [d.ruleWarn.length ? `경고: ${d.ruleWarn.join(', ')}` : '', (d.ruleExc || []).length ? `예외(상담원 확인 필요): ${d.ruleExc.join(', ')}` : ''].filter(Boolean).join('<br>') || `${d.rulesTotal}/${d.rulesTotal} 통과`;
    const conflict = `${d.conflictStatus} (충돌 ${d.conflictDetected ? '감지' : '없음'}, 부적절 인용 ${d.badCites.length ? d.badCites.join(', ') : '0'})`;
    const cls = d.classMismatch.length ? `${d.classification}<br>불일치: ${d.classMismatch.join('; ')}` : d.classification;
    rows.push(`| ${id} | ${rec.run} | ${cls} | ${d.wikiMissing.length} | ${listOr(d.policyMissing)} | ${rule} | ${conflict} |`);
  }

  const stab = [];
  for (const id of ids) {
    const ok = byCase[id].filter((x) => !x.error).map((x) => x.d);
    if (ok.length < 2) { stab.push(`| ${id} | - | - | - | - | - | 성공한 실행이 ${ok.length}회뿐 |`); continue; }
    const [a] = ok;
    const sameCls = ok.every((x) => x.classMatchVector === a.classMatchVector);
    const sameEv = ok.every((x) => setEq(x.wikiMissing, a.wikiMissing) && setEq(x.policyMissing, a.policyMissing));
    const sameCf = ok.every((x) => x.conflictDetected === a.conflictDetected && x.conflictStatus === a.conflictStatus);
    const notes = [];
    if (!sameCls) notes.push(`분류: ${ok.map((x, i) => `${i + 1}회 ${x.classification}${x.classMismatch.length ? ` [${x.classMismatch.map((m) => m.split('(')[0]).join(',')}]` : ''}`).join(' / ')}`);
    if (!sameEv) notes.push(`근거 누락: ${ok.map((x, i) => `${i + 1}회 [${listOr(x.policyMissing.concat(x.wikiMissing))}]`).join(' / ')}`);
    if (!sameCf) notes.push(`충돌: ${ok.map((x, i) => `${i + 1}회 ${x.conflictStatus}/${x.conflictDetected ? '감지' : '없음'}`).join(' / ')}`);
    const sameLink = ok.every((x) => x.link.ok === a.link.ok && setEq(x.link.reasons, a.link.reasons));
    const sameCite = ok.every((x) => setEq(x.link.draftRefs, a.link.draftRefs));
    if (!sameLink) notes.push(`연결: ${ok.map((x, i) => `${i + 1}회 ${x.link.ok ? '○' : `✕ ${x.link.reasons.join('; ')}`}`).join(' / ')}`);
    if (!sameCite) notes.push(`초안 인용: ${ok.map((x, i) => `${i + 1}회 ${compactRefs(x.link.draftRefs) || '없음'}`).join(' / ')}`);
    stab.push(`| ${id} | ${sameCls ? '○' : '×'} | ${sameEv ? '○' : '×'} | ${sameCf ? '○' : '×'} | ${sameLink ? '○' : '×'} | ${sameCite ? '○' : '×'} | ${notes.join('<br>') || '-'} |`);
  }

  // 조항 연결 표
  const linkRows = [];
  for (const id of ids) for (const rec of byCase[id]) {
    if (rec.error) { linkRows.push(`| ${id} | ${rec.run} | - | - | - | - | - | 실패 |`); continue; }
    const L = rec.d.link;
    const clsCol = `분류: ${compactRefs(L.reasonRefs) || '없음'}<br>승인: ${compactRefs(L.approval) || '없음'}`;
    linkRows.push(`| ${id} | ${rec.run} | ${compactRefs(L.retrieved)} | ${compactRefs(L.draftRefs) || '없음'} | ${clsCol} | ${compactRefs(L.conflictBasis) || '없음'} | ${listOr(L.priority, '없음')} | ${L.ok ? '○' : `✕ ${L.reasons.join('; ')}`} |`);
  }

  return [
    '# 과제 02 에이전트 데모 결과 요약',
    '',
    `- 실행 시각: ${new Date().toISOString()}`,
    `- 대상: ${ids.join(', ')} / 건별 ${runs}회 실행`,
    '- LLM: `claude -p` (도구 없음, 빈 임시 폴더) — 입력은 wiki_tree·문의 원문·접수 시각·검색된 정책 조항(+충돌 검사 시 초안)만',
    '- 건별 상세 결과: `results/<case_id>' + (runs > 1 ? '_run<n>' : '') + '.json`',
    '',
    ...(prev ? compareSection(prev, records, prevDir) : []),
    '## 조항 연결 (검색 → 초안 → 분류·승인 → 충돌 판정 → 우선순위)',
    '',
    '| 건 | 회차 | 검색 조항 | 초안 인용 조항 | 분류·승인 근거 조항 | 충돌 판정 근거 조항 | 우선순위 적용 | 연결 여부 |',
    '|---|---|---|---|---|---|---|---|',
    ...linkRows,
    '',
    '- 연결 여부는 코드로 판정하며, 다음 중 하나라도 있으면 ✕:',
    '  - 판단 조항 미인용: 분류 이유·충돌 판정에서 근거로 쓴 검색 조항이 초안에 인용되지 않음 (1조 3항과 우선순위 ①·② 단계 조항은 초안 작성 방식 조항이라 제외)',
    '  - 검색 안 된 조항 사용: 초안·분류·승인·충돌·우선순위 어디서든 검색 결과에 없는 조항을 씀',
    '  - 승인 판단 조항 없음: 상담원 승인 필요/불필요 판단에 근거 조항이 없음',
    '- 우선순위 적용: LLM이 판단한 "우선 적용 조항 > 뒤로 밀린 조항". 순서 ○/×는 policies.md 1조 3항에서 파싱한 순위로 코드가 검증',
    '',
    '## 실행별 결과',
    '',
    '| 건 | 회차 | 분류 일치 | 위키 근거 누락 | 정책 근거 누락 | 규칙 검사 | 충돌·인용 검사 |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
    ...(runs > 1 ? [
      '## 반복 실행 안정성 (모든 회차의 결과가 같은가)',
      '',
      '| 건 | 분류 일치 동일 | 근거 누락 동일 | 충돌 판정 동일 | 연결 여부 동일 | 초안 인용 조항 동일 | 차이 |',
      '|---|---|---|---|---|---|---|',
      ...stab,
      '',
      '- 분류 일치 동일: 유형·세부유형·처리·상담원 승인 각 항목의 일치/불일치가 회차마다 같은지',
      '- 근거 누락 동일: 누락된 위키 근거 ID와 정책 조항 집합이 회차마다 같은지',
      '- 충돌 판정 동일: LLM 충돌 감지 여부와 충돌·인용 검사 상태(통과/경고)가 회차마다 같은지',
      '- 연결 여부 동일: 연결 여부(○/✕)와 ✕ 사유가 회차마다 같은지',
      '- 초안 인용 조항 동일: 초안이 인용한 정책 조항 집합이 회차마다 같은지',
      '',
    ] : []),
  ].join('\n');
}

function main() {
  const args = process.argv.slice(2);
  let runs = 1;
  let compareDir = null;
  const ids = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--runs') runs = Math.max(1, parseInt(args[++i], 10) || 1);
    else if (args[i] === '--compare') compareDir = args[++i];
    else if (args[i] === '--card') return cardFromFiles(args.slice(i + 1));
    else if (args[i] === '--retrieval') {
      OPTS.retrieval = String(args[++i] || '').toLowerCase();
      if (!['full', 'tree'].includes(OPTS.retrieval)) { console.error('--retrieval 은 full 또는 tree'); process.exit(1); }
    }
    else if (args[i] === '--budget') OPTS.budget = Math.max(500, parseInt(args[++i], 10) || OPTS.budget);
    else if (args[i] === '--wiki-dir') OPTS.wikiDir = args[++i];
    else if (args[i] === '--out') RESULTS_DIR = path.resolve(ROOT, args[++i]);
    else if (args[i] === '--dry-run') OPTS.dryRun = true;
    else if (args[i] === '--make-large-wiki') { makeLargeWiki(args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : '31502'); return; }
    else if (args[i] === '--scale-report') return scaleReport(args[i + 1], args[i + 2], args[i + 3]);
    else if (args[i] === '--compare-modes') return compareModes(args[i + 1], args[i + 2], args[i + 3]);
    else ids.push(args[i].toUpperCase());
  }
  const cases = (ids.length ? ids.map((id) => {
    const c = DATA.cases.find((x) => x.case_id === id);
    if (!c) { console.error(`알 수 없는 case_id: ${id} (가능: ${DATA.cases.map((x) => x.case_id).join(', ')})`); process.exit(1); }
    return c;
  }) : DATA.cases).map(applyWikiDir);

  const records = [];
  for (const c of cases) {
    for (let run = 1; run <= runs; run++) {
      try {
        const r = runCase(c, run, runs);
        if (!r) continue; // --dry-run
        records.push({ id: c.case_id, run, d: digest(r) });
      } catch (e) {
        console.error(`\n[${c.case_id} 실행 ${run}] 실패: ${e.message}`);
        records.push({ id: c.case_id, run, error: e.message });
      }
    }
  }

  if ((cases.length > 1 || runs > 1) && records.length) {
    const prev = compareDir ? loadRound(compareDir) : null;
    if (compareDir && !prev) console.error(`비교할 이전 결과를 찾지 못함: ${compareDir}`);
    const mdText = buildSummary(records, runs, prev, compareDir);
    line('전체 요약');
    console.log(mdText);
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(path.join(RESULTS_DIR, 'summary.md'), mdText + '\n', 'utf8');
    console.log(`\n  저장: ${path.relative(ROOT, path.join(RESULTS_DIR, 'summary.md'))}`);
  }
}

// ─────────────────────────────────────────────────────────────
// 확장 실험 보고서 (--scale-report) / full·tree 결과 비교 (--compare-modes). LLM 호출 없음
// ─────────────────────────────────────────────────────────────
const readJson = (f) => JSON.parse(fs.readFileSync(path.resolve(ROOT, f), 'utf8'));
const wikiBlockOf = (prompt) => {
  const s = prompt.indexOf('[고객 위키');
  const e = prompt.indexOf('\n\n[검색된 운영 정책 조항]', s);
  return s >= 0 && e > s ? prompt.slice(s, e) : '';
};
const mdCell = (v) => String(v).replace(/\|/g, '/').replace(/\n/g, '<br>');

function caseView(r) {
  const d = digest(r);
  const fin = r.classification.final;
  return {
    d,
    cls: `${fin.category} > ${fin.subcategory} / ${fin.action} / 승인 ${fin.requires_agent_approval ? '필요' : '불필요'}`,
    clsScore: d.classification,
    link: d.link.ok ? '○' : `✕ ${d.link.reasons.join('; ')}`,
    conflict: d.conflictDetected ? '감지' : '없음',
    wikiCited: r.score.evidence.wiki.cited,
    draftRefs: d.link.draftRefs,
    rules: d.ruleWarn.length ? `경고: ${d.ruleWarn.join(', ')}` : (d.ruleExc || []).length ? `예외: ${d.ruleExc.join(', ')}` : `${d.rulesTotal}/${d.rulesTotal} 통과`,
    card: r.review_card ? (r.review_card.required ? '⏸ 검수 필요' : '▶ 자동 발송 가능') : '-',
  };
}

/** 파일 또는 폴더(폴더면 C003*.json 전부, 파일명 순)를 결과 목록으로 */
function readRuns(arg) {
  const p = path.resolve(ROOT, arg);
  if (fs.statSync(p).isDirectory()) {
    return fs.readdirSync(p)
      .filter((f) => /^C\d+(_run\d+)?\.json$/.test(f))
      .sort()
      .map((f) => ({ file: path.relative(ROOT, path.join(p, f)), r: JSON.parse(fs.readFileSync(path.join(p, f), 'utf8')) }));
  }
  return [{ file: arg, r: readJson(arg) }];
}

function scaleReport(fullArg, treeArg, outMd = 'results/scale_test.md') {
  const F = readRuns(fullArg), T = readRuns(treeArg);
  const expIds = (r) => {
    const c = DATA.cases.find((x) => x.case_id === r.case_id);
    return c ? c.evidence.wiki.map((w) => w.ref).filter((x) => /^[PTRS]-\d+$/.test(x)) : [];
  };
  const view = ({ r }) => {
    const v = caseView(r);
    const ti = r.retrieval.tree;
    const inBoth = (id) => r.llm_inputs.draft_prompt.includes(id) && r.llm_inputs.conflict_prompt.includes(id);
    const where = (id) => {
      if (!ti) return '';
      if (ti.pinned.some((p) => p.id === id)) return ' (항상 포함)';
      const k = ti.included.findIndex((x) => x.id === id);
      return k >= 0 ? ` (순위 ${k + 1}위)` : ' (제외됨)';
    };
    const exp = expIds(r);
    return {
      ...v,
      ti,
      draftLen: r.llm_inputs.draft_prompt.length,
      conflictLen: r.llm_inputs.conflict_prompt.length,
      wikiLen: wikiBlockOf(r.llm_inputs.draft_prompt).length,
      t7730: inBoth('T-7730'),
      t7730Where: where('T-7730'),
      p48210: inBoth('P-48210'),
      p48210Where: where('P-48210'),
      extraIds: v.wikiCited.filter((id) => !exp.includes(id)),
      rulesPass: !v.d.ruleWarn.length && !(v.d.ruleExc || []).length,
      draft: r.draft,
    };
  };
  const VF = F.map(view), VT = T.map(view);
  const avg = (V, k) => Math.round(V.reduce((a, x) => a + x[k], 0) / V.length).toLocaleString();
  const count = (V, f) => `${V.filter(f).length}/${V.length}`;
  const ok = (b) => (b ? '○' : '✕');
  const head = [...VF.map((_, i) => `full ${i + 1}회`), ...VT.map((_, i) => `tree ${i + 1}회`)];
  const all = [...VF, ...VT];
  const row = (k, f) => `| ${k} | ${all.map((v) => mdCell(f(v))).join(' | ')} |`;
  const ti0 = (VT[0] && VT[0].ti) || null;
  const lines = [
    '# 확장 실험: 고객 이력이 커졌을 때 full vs tree',
    '',
    '- 대상: C003 (UID 31502), 가상 위키 `wiki_large/` — 결제 100건, 문의 50건으로 늘린 테스트 데이터 (시드 고정)',
    `- 위키 노드: ${ti0 ? ti0.total_nodes : '-'}건 / tree 예산: ${ti0 ? ti0.budget_chars : '-'}자`,
    `- 실행: full ${VF.length}회, tree ${VT.length}회`,
    `- 결과 파일: ${[...F, ...T].map((x) => '`' + x.file.replace(/\\/g, '/') + '`').join(', ')}`,
    '',
    `## ${VF.length}회 요약`,
    '',
    '| 항목 | full | tree |',
    '|---|---|---|',
    `| 분류·초안 프롬프트 크기 (평균) | ${avg(VF, 'draftLen')}자 | ${avg(VT, 'draftLen')}자 |`,
    `| 충돌 검사 프롬프트 크기 (평균) | ${avg(VF, 'conflictLen')}자 | ${avg(VT, 'conflictLen')}자 |`,
    `| 그중 고객 위키 블록 (평균) | ${avg(VF, 'wikiLen')}자 | ${avg(VT, 'wikiLen')}자 |`,
    `| LLM에 들어간 위키 기록 | ${ti0 ? ti0.total_nodes : '-'}건 전부 | ${ti0 ? `${ti0.pinned.length + ti0.included.length}건 (제외 ${ti0.excluded.count}건)` : '-'} |`,
    `| T-7730 (이전 답변) 포함 | ${count(VF, (v) => v.t7730)} | ${count(VT, (v) => v.t7730)} |`,
    `| P-48210 (월정액 결제) 포함 | ${count(VF, (v) => v.p48210)} | ${count(VT, (v) => v.p48210)} |`,
    `| 분류 4/4 일치 | ${count(VF, (v) => v.clsScore.startsWith('4/'))} | ${count(VT, (v) => v.clsScore.startsWith('4/'))} |`,
    `| 충돌 감지 | ${count(VF, (v) => v.conflict === '감지')} | ${count(VT, (v) => v.conflict === '감지')} |`,
    `| 조항 연결 ○ | ${count(VF, (v) => v.d.link.ok)} | ${count(VT, (v) => v.d.link.ok)} |`,
    `| 규칙 검사 전부 통과 | ${count(VF, (v) => v.rulesPass)} | ${count(VT, (v) => v.rulesPass)} |`,
    `| 문의와 무관한 위키 ID를 초안에 인용 | ${count(VF, (v) => v.extraIds.length > 0)} | ${count(VT, (v) => v.extraIds.length > 0)} |`,
    '',
    '- 포함 여부: 분류·초안 프롬프트와 충돌 검사 프롬프트 모두에 해당 ID가 들어갔는지',
    '- 문의와 무관한 위키 ID: 초안이 인용한 위키 ID 중 이 문의의 기대 근거(T-7730, P-48210)에 없는 것',
    '',
    '## 회차별 결과',
    '',
    `| 항목 | ${head.join(' | ')} |`,
    `|---|${head.map(() => '---').join('|')}|`,
    row('분류·초안 프롬프트', (v) => `${v.draftLen.toLocaleString()}자`),
    row('충돌 검사 프롬프트', (v) => `${v.conflictLen.toLocaleString()}자`),
    row('고객 위키 블록', (v) => `${v.wikiLen.toLocaleString()}자`),
    row('T-7730 포함', (v) => `${ok(v.t7730)}${v.t7730Where}`),
    row('P-48210 포함', (v) => `${ok(v.p48210)}${v.p48210Where}`),
    row('분류 일치', (v) => v.clsScore),
    row('충돌 감지', (v) => v.conflict),
    row('조항 연결', (v) => v.link),
    row('초안 인용 위키 ID', (v) => v.wikiCited.join(', ') || '없음'),
    row('무관한 위키 ID', (v) => v.extraIds.join(', ') || '없음'),
    row('규칙 검사', (v) => v.rules),
    row('검수 카드', (v) => v.card),
    '',
    '## 회차별 초안',
    '',
    ...all.flatMap((v, i) => [`**${head[i]}**`, '', `> ${v.draft.replace(/\n/g, '\n> ')}`, '']),
  ];
  if (ti0) {
    const sameSearch = VT.every((v) => JSON.stringify(v.ti.included.map((x) => x.id)) === JSON.stringify(ti0.included.map((x) => x.id)));
    lines.push(
      '## tree 검색 내역 (규칙 기반 검색이라 회차와 무관)',
      '',
      `- 항상 포함: ${ti0.pinned.map((p) => `${p.id}(${p.why})`).join(', ')}`,
      `- 선택한 가지: ${ti0.selected_branches.join(', ')}`,
      `- 순위로 포함 상위 10건: ${ti0.included.slice(0, 10).map((x) => `${x.id}(${x.score})`).join(', ')}`,
      `- 예산 초과로 제외 ${ti0.excluded.over_budget.length}건, 가지 미선택으로 제외 ${ti0.excluded.unselected_branch.length}건`,
      `- 회차별 검색 결과 동일: ${sameSearch ? '○' : '✕'}`,
      '',
    );
  }
  fs.mkdirSync(path.dirname(path.resolve(ROOT, outMd)), { recursive: true });
  fs.writeFileSync(path.resolve(ROOT, outMd), lines.join('\n'), 'utf8');
  console.log(lines.join('\n'));
  console.log(`\n저장: ${outMd}`);
}

function compareModes(fullDir = 'results', treeDir = 'results/tree', outMd = 'results/tree_compare.md') {
  const ids = DATA.cases.map((c) => c.case_id);
  const rows = [];
  let sameAll = 0;
  for (const id of ids) {
    const tf = path.resolve(ROOT, treeDir, `${id}.json`);
    if (!fs.existsSync(tf)) { rows.push(`| ${id} | tree 결과 없음 | | | | | | |`); continue; }
    const T = caseView(readJson(tf));
    const fulls = [1, 2].map((n) => path.resolve(ROOT, fullDir, `${id}_run${n}.json`)).filter(fs.existsSync).map((f) => caseView(readJson(f)));
    const cmp = (get, eq = (a, b) => a === b) => {
      const hits = fulls.map((f, i) => (eq(get(f), get(T)) ? i + 1 : null)).filter(Boolean);
      return hits.length === fulls.length ? '○ 같음' : hits.length ? `△ full ${hits.join(',')}회와 같음` : '✕ 다름';
    };
    const setCmp = (a, b) => setEq(a, b);
    const c1 = cmp((v) => v.d.classMatchVector);
    const c2 = cmp((v) => v.link);
    const c3 = cmp((v) => v.conflict);
    const c4 = cmp((v) => v.wikiCited, setCmp);
    const c5 = cmp((v) => v.draftRefs, setCmp);
    const c6 = cmp((v) => v.card);
    const ex = readJson(tf).retrieval.tree.excluded.count;
    if ([c1, c2, c3, c4, c5, c6].every((x) => x.startsWith('○'))) sameAll++;
    rows.push(`| ${id} | ${ex} | ${c1}<br>(tree ${T.clsScore}) | ${c2}<br>(tree ${mdCell(T.link)}) | ${c3} | ${c4}<br>(tree ${T.wikiCited.join(', ')}) | ${c5}<br>(tree ${compactRefs(T.draftRefs)}) | ${c6} |`);
  }
  const text = [
    '# 원래 5건: tree 검색 결과 vs full 결과',
    '',
    `- full: \`${fullDir}/C00X_run1.json\`, \`_run2.json\` (2회) / tree: \`${treeDir}/C00X.json\` (1회)`,
    '- ○ 같음: full 2회 모두와 같음 / △: full 중 한 회와만 같음 (full 자체가 회차마다 달랐던 항목) / ✕: 둘 다와 다름',
    '',
    '| 건 | tree 제외 기록 | 분류 일치 | 조항 연결 | 충돌 감지 | 초안 인용 위키 ID | 초안 인용 정책 조항 | 검수 카드 |',
    '|---|---|---|---|---|---|---|---|',
    ...rows,
    '',
    `- 모든 항목이 full 2회와 같은 건: ${sameAll}/${ids.length}`,
    '',
  ].join('\n');
  fs.writeFileSync(path.resolve(ROOT, outMd), text, 'utf8');
  console.log(text);
  console.log(`저장: ${outMd}`);
}

if (require.main === module) main();
else module.exports = { OPTS, buildDraftPrompt, buildConflictPrompt, treeRetrieve, summarizeWiki, dateWindows, changesAssets, buildReviewCard, ruleChecks, digest, buildSummary, metrics, loadRound, PRIORITY_TIERS, priorityRank, normalizePriority, linkage, compactRefs, refsFromList, retrieve, dateMentioned };
