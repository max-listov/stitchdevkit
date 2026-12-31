import type { VocabularyWords } from '../document-vocabulary.ts';

/**
 * The ready Chinese vocabulary of task and journal markup.
 *
 * Data only: what each canonical key is written as in a Chinese document. A label is typed with
 * the full-width colon, which every reader takes for the ASCII one.
 */
export const zh: VocabularyWords = {
  origin: '来源',
  why: '为什么',
  result: '结果',
  plan: '计划',
  acceptance: '验收',
  done: '完成',
  verified: '验证',
  otherwise: '否则',
  rollout: '发布',
  moved: '已转移',
  rejected: '已拒绝',
  slice: '切片',
  audit: '审计',
  epochSummary: ['纪元总结', '最终记录'],
  epochReleases: '纪元发布',
  epochAttribution: {
    openedBy: '开启者',
    conductedBy: '执行者',
    closedBy: '关闭者',
  },
  placeholders: [
    'ok',
    'todo',
    'tbd',
    'n/a',
    '好',
    '是',
    '完成',
    '已完成',
    '待定',
    '见上',
  ],
  transferStopWords: ['任务', '条件', '检查', '添加', '之后', '剩余', 'task', 'next'],
  absentModel: ['未知', '未提供', '未说明', '未报告', '不详'],
  researchItem: { task: '任务', before: '之前', after: '之后' },
  checkList: {
    from: '来源',
    how: '检查方式',
    afterRelease: '发布之后',
    returned: '退回',
  },
};
