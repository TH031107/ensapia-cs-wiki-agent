#!/usr/bin/env node
/**
 * 정적 결과 뷰어 빌드: results/의 최종 결과 JSON과 요약 보고서를 읽어
 * scripts/viewer.template.html 안에 데이터로 넣고 docs/index.html을 만든다.
 * (fetch 없이 열리고 외부 라이브러리 없음. LLM 호출 없음, demo.js 동작은 바꾸지 않음)
 *
 *   node scripts/build-viewer.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { digest } = require(path.join(ROOT, 'demo.js'));
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const DATA = JSON.parse(read('inquiries.json'));

const CASES = ['C001', 'C002', 'C003', 'C004', 'C005'];
const RUNS = [1, 2];

/** 결과 JSON에서 화면에 필요한 부분만 (프롬프트 원문은 빼서 크기를 줄임) */
function pick(r) {
  const c = DATA.cases.find((x) => x.case_id === r.case_id);
  const d = digest(r);
  return {
    case_id: r.case_id,
    run: r.run,
    ran_at: r.ran_at,
    received_at: c.received_at,
    customer: c.customer,
    inquiry: r.inquiry,
    retrieval: { intents: r.retrieval.intents, wiki_nodes: r.retrieval.wiki_nodes, policies: r.retrieval.policies },
    classification: r.classification.final,
    adjustments: r.classification.adjustments,
    score: r.score,
    draft: r.draft,
    rules: r.checks.rules,
    imminent: r.checks.imminent_deadlines,
    conflict: r.checks.llm_conflict,
    priority: r.priority,
    link: { ok: d.link.ok, reasons: d.link.reasons, draftRefs: d.link.draftRefs, reasonRefs: d.link.reasonRefs, approval: d.link.approval, conflictBasis: d.link.conflictBasis },
    card: r.review_card,
  };
}

/** md 파일에서 "## 제목"으로 시작하는 섹션 본문 */
function section(md, heading) {
  const lines = md.split(/\r?\n/);
  const i = lines.findIndex((l) => l.startsWith('## ') && l.includes(heading));
  if (i < 0) throw new Error(`섹션 없음: ${heading}`);
  const j = lines.findIndex((l, k) => k > i && l.startsWith('## '));
  return lines.slice(i + 1, j < 0 ? undefined : j).join('\n').trim();
}

const runs = [];
for (const id of CASES) for (const n of RUNS) runs.push(pick(JSON.parse(read(`results/${id}_run${n}.json`))));

const summaryMd = read('results/summary.md');
const scaleMd = read('results/scale_test.md');
const payload = {
  built_at: new Date().toISOString(),
  reference_date: DATA.meta && DATA.meta.reference_date,
  runs,
  reports: {
    round: section(summaryMd, '이전 라운드 대비'),
    perRun: section(summaryMd, '실행별 결과'),
    stability: section(summaryMd, '반복 실행 안정성'),
    scaleSummary: section(scaleMd, '회 요약'),
    scaleRuns: section(scaleMd, '회차별 결과'),
    scaleMeta: scaleMd.split(/\r?\n/).filter((l) => l.startsWith('- ')).slice(0, 3).join('\n'),
  },
};

// </script> 등이 데이터 안에서 스크립트를 끝내지 않도록 < 를 이스케이프
const json = JSON.stringify(payload).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const tpl = read('scripts/viewer.template.html');
if (!tpl.includes('/*__DATA__*/null')) throw new Error('템플릿에 데이터 자리 없음');
const out = tpl.replace('/*__DATA__*/null', () => json);
fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'docs/index.html'), out, 'utf8');
console.log(`docs/index.html 생성: 실행 ${runs.length}건, ${(out.length / 1024).toFixed(0)} KB`);
